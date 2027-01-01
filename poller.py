"""System Pulse — sampler (stdlib only, strictly read-only).

Engine sampling lives in the swappable provider adapter layer
(``providers/``):

  - ``providers/strata.py`` — the standard adapter: the same Strata
    control-API endpoints and the same snapshot as before (extracted 1:1,
    functionally unchanged for existing Strata setups).
  - ``providers/none.py`` — the built-in fallback for setups without a
    local inference engine: a clean ``disabled`` snapshot, no networking.
  - custom adapters — single Python files in a providers directory
    (see ``docs/CUSTOM_PROVIDERS.md``).

This module stays provider-agnostic: in-memory ring buffer, client-idle
auto-pause, and provider resolution. The ``inference_provider`` knob
(env ``SYSTEM_PULSE_INFERENCE_PROVIDER``) selects the adapter:

  - ``auto`` (default) — resolved PER TICK while polling, never just once
    at start: it tries ``strata`` whenever it is not backing off; a failed
    strata tick degrades to the ``none`` adapter (the UI hides the
    engine/hardware UI instead of showing errors) and Strata is retried
    with a short backoff (5 s, doubling per consecutive failure up to a
    15 s cap). Live data returns as soon as Strata comes back — including
    when Strata starts AFTER Hermes. No restart, no config change.
  - ``strata`` / ``none`` / ``<custom name>`` — pinned adapters, no
    fallback (an explicitly configured but unreachable Strata keeps the
    previous error behaviour).

All state is in memory (nothing is persisted):
  - the latest snapshot (+ age + reachability)
  - a ring buffer of the last ``ring_size`` samples (sparkline data)
  - the tail of the provider's request log (for the detail pane)

Auto-pause: when no UI client has requested anything for
``client_idle_pause_s`` seconds, sampling stops. The next request triggers
one immediate synchronous sample and resumes the loop.

Configuration is env-driven (the plugin.yaml config_schema documents the
same knobs; the gateway does not inject plugin config yet):
  SYSTEM_PULSE_STRATA_URL, SYSTEM_PULSE_POLL_INTERVAL,
  SYSTEM_PULSE_RING_SIZE, SYSTEM_PULSE_CLIENT_IDLE_PAUSE,
  SYSTEM_PULSE_PROBE_TIMEOUT, SYSTEM_PULSE_RECENT_REQUESTS,
  SYSTEM_PULSE_INFERENCE_PROVIDER, SYSTEM_PULSE_PROVIDER_PATH
"""

from __future__ import annotations

import importlib.util
import os
import sys
import threading
import time
from collections import deque
from pathlib import Path

DEFAULT_STRATA_URL = "http://127.0.0.1:47831"

STRATA_URL = os.environ.get("SYSTEM_PULSE_STRATA_URL", DEFAULT_STRATA_URL).rstrip("/")
POLL_INTERVAL_S = float(os.environ.get("SYSTEM_PULSE_POLL_INTERVAL", "5"))
RING_SIZE = int(os.environ.get("SYSTEM_PULSE_RING_SIZE", "60"))
CLIENT_IDLE_PAUSE_S = float(os.environ.get("SYSTEM_PULSE_CLIENT_IDLE_PAUSE", "60"))
PROBE_TIMEOUT_S = float(os.environ.get("SYSTEM_PULSE_PROBE_TIMEOUT", "3"))
RECENT_REQUESTS = int(os.environ.get("SYSTEM_PULSE_RECENT_REQUESTS", "20"))
INFERENCE_PROVIDER = (os.environ.get("SYSTEM_PULSE_INFERENCE_PROVIDER", "auto") or "auto").strip().lower()
PROVIDER_PATH = os.environ.get("SYSTEM_PULSE_PROVIDER_PATH", "")

# Config handed to every provider's fetch_snapshot(config).
PROVIDER_CONFIG = {
    "strata_url": STRATA_URL,
    "probe_timeout_s": PROBE_TIMEOUT_S,
    "recent_requests": RECENT_REQUESTS,
    "provider_path": PROVIDER_PATH,
}

# Backoff for the auto provider: after a failed strata tick, strata is
# retried with a short delay that doubles per consecutive failure up to
# BACKOFF_CAP_S; any successful tick resets it. Read at call time so the
# values stay tunable (tests adjust them).
BACKOFF_BASE_S = 5.0
BACKOFF_CAP_S = 15.0

_PROVIDERS_LAYER_MODULE = "hermes_system_pulse_providers"
_providers_layer = None


def _load_providers_layer():
    """The providers package (contract + loader); imported exactly once."""
    global _providers_layer
    if _providers_layer is None:
        path = Path(__file__).resolve().parent / "providers" / "__init__.py"
        spec = importlib.util.spec_from_file_location(_PROVIDERS_LAYER_MODULE, path)
        if spec is None or spec.loader is None:  # pragma: no cover - broken install
            raise RuntimeError("system-pulse providers layer is missing")
        module = importlib.util.module_from_spec(spec)
        sys.modules[_PROVIDERS_LAYER_MODULE] = module
        spec.loader.exec_module(module)
        _providers_layer = module
    return _providers_layer


def _default_provider_loader(name: str, config: dict):
    return _load_providers_layer().load_provider(name, config)


def _ring_point(snapshot: dict) -> dict:
    """Sparkline-relevant metrics of one snapshot (provider-agnostic).

    Cache counters and output throughput come from the snapshot's
    engine-preferred views (identical values to the old Strata ring
    points); every field is optional — providers that do not report a
    metric leave it null and the sparkline simply skips it.
    """
    hw = snapshot.get("hardware") or {}
    eng = snapshot.get("engine_live") or {}
    ec = snapshot.get("expert_cache") or {}
    cc = snapshot.get("conversation_cache") or {}
    return {
        "ts": snapshot.get("ts"),
        "phase": snapshot.get("phase"),
        "gpu_load": hw.get("gpu_load"),
        "vram_used_gb": hw.get("vram_used_gb"),
        "vram_total_gb": hw.get("vram_total_gb"),
        "cpu_load": hw.get("cpu_load"),
        "ram_used_gb": hw.get("ram_used_gb"),
        "ram_total_gb": hw.get("ram_total_gb"),
        "gpu_temp_c": hw.get("gpu_temp_c"),
        "power_w": hw.get("power_w"),
        "pcie_rx_mbs": hw.get("pcie_rx_mbs"),
        "disk_read_gbs": hw.get("disk_read_gbs"),
        "disk_write_mbs": hw.get("disk_write_mbs"),
        "expert_cache_used": ec.get("used"),
        "conv_cache_used": cc.get("used"),
        "conv_cache_total": cc.get("total"),
        "output_tps": eng.get("output_tps"),
    }


class Sampler:
    """In-memory sampler with auto-pause and provider resolution (see module docstring)."""

    def __init__(self, provider_loader=None, provider: str | None = None) -> None:
        self._lock = threading.RLock()
        self._ring = deque(maxlen=RING_SIZE)
        self._latest = None
        self._last_sample_ts = 0.0
        self._last_client_ts = 0.0
        self._reachable = None
        self._last_error = None
        self._samples_taken = 0
        self._thread = None
        self._thread_lock = threading.Lock()
        self._provider_loader = provider_loader or _default_provider_loader
        self._provider = (provider or INFERENCE_PROVIDER or "auto").strip().lower()
        self._modules: dict[str, object] = {}
        self._backoff_failures = 0
        self._backoff_until = 0.0

    # --- UI activity ---------------------------------------------------
    def touch(self) -> None:
        with self._lock:
            self._last_client_ts = time.time()

    def paused(self) -> bool:
        with self._lock:
            return (time.time() - self._last_client_ts) > CLIENT_IDLE_PAUSE_S

    def stale(self) -> bool:
        with self._lock:
            return self._latest is None or (time.time() - self._last_sample_ts) > max(2.0 * POLL_INTERVAL_S, 10.0)

    # --- provider resolution -------------------------------------------
    def _module_for(self, name: str):
        with self._lock:
            if name not in self._modules:
                self._modules[name] = self._provider_loader(name, PROVIDER_CONFIG)
            return self._modules[name]

    def _active_provider(self) -> str:
        """Which adapter serves the next sample tick. ``auto`` is resolved
        per tick: strata unless a backoff window is active (then the clean
        ``none`` fallback), so a Strata that comes up later is picked up
        without any restart."""
        if self._provider == "none":
            return "none"
        if self._provider == "auto":
            return "strata" if time.time() >= self._backoff_until else "none"
        return self._provider  # explicit strata or a custom adapter name

    # --- poller thread ---------------------------------------------------
    def ensure_thread(self) -> None:
        with self._thread_lock:
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._loop, name="system-pulse-sampler", daemon=True)
                self._thread.start()

    def _loop(self) -> None:
        while True:
            time.sleep(POLL_INTERVAL_S)
            if self.paused():
                continue
            self.sample()

    # --- sampling ---------------------------------------------------------
    def sample(self) -> dict | None:
        """One sample round. Never raises: failures are recorded, not thrown."""
        name = self._active_provider()
        snapshot = None
        call_error = None
        try:
            module = self._module_for(name)
            snapshot = module.fetch_snapshot(PROVIDER_CONFIG)
        except Exception as exc:
            call_error = f"{type(exc).__name__}: {exc}"

        failed = snapshot is None or snapshot.get("status") == "error"
        if name == "strata" and failed:
            # Record the failure and open a short backoff window; in auto
            # mode the tick degrades to the clean 'none' snapshot instead.
            with self._lock:
                self._reachable = False
                self._last_error = call_error or (snapshot or {}).get("error") or "strata unreachable"
                self._backoff_failures += 1
                delay = min(BACKOFF_CAP_S, BACKOFF_BASE_S * (2 ** (self._backoff_failures - 1)))
                self._backoff_until = time.time() + delay
            if self._provider == "auto":
                snapshot = self._disabled_snapshot()

        with self._lock:
            if snapshot is not None and snapshot.get("status") == "ok":
                self._ring.append(_ring_point(snapshot))
                self._latest = snapshot
                self._last_sample_ts = time.time()
                self._samples_taken += 1
                self._reachable = True
                self._last_error = None
                self._backoff_failures = 0
                self._backoff_until = 0.0
            elif snapshot is not None and snapshot.get("status") == "disabled":
                # Clean disabled state: serve it so the UI hides the
                # engine/hardware UI; reachability/error stay untouched.
                self._latest = snapshot
                self._last_sample_ts = time.time()
            elif snapshot is not None:
                # status "error" from an explicitly configured provider:
                # record it and keep serving the last good snapshot (stale).
                self._reachable = False
                self._last_error = snapshot.get("error") or call_error or "provider failed"
            elif call_error:
                # The provider call itself failed (explicit provider): record.
                self._reachable = False
                self._last_error = call_error
        return self.latest()

    def _disabled_snapshot(self) -> dict | None:
        try:
            module = self._module_for("none")
            return module.fetch_snapshot(PROVIDER_CONFIG)
        except Exception:  # pragma: no cover - the none adapter is builtin
            return None

    def latest(self) -> dict | None:
        with self._lock:
            return dict(self._latest) if self._latest else None

    def ring(self) -> list[dict]:
        with self._lock:
            return [dict(point) for point in self._ring]

    def status(self) -> dict:
        with self._lock:
            now = time.time()
            backing_off = self._provider == "auto" and now < self._backoff_until
            return {
                "strata_url": STRATA_URL,
                "running": self._thread is not None and self._thread.is_alive(),
                "paused": (now - self._last_client_ts) > CLIENT_IDLE_PAUSE_S,
                "stale": self._latest is None or (now - self._last_sample_ts) > max(2.0 * POLL_INTERVAL_S, 10.0),
                "last_sample_age_s": round(now - self._last_sample_ts, 1) if self._latest else None,
                "strata_reachable": self._reachable,
                "last_error": self._last_error,
                "interval_s": POLL_INTERVAL_S,
                "ring_size": RING_SIZE,
                "ring_len": len(self._ring),
                "samples_taken": self._samples_taken,
                "idle_pause_s": CLIENT_IDLE_PAUSE_S,
                "provider_configured": self._provider,
                "provider": self._active_provider(),
                "retry_after_s": round(self._backoff_until - now, 1) if backing_off else None,
            }


_sampler = None


def get_sampler() -> Sampler:
    global _sampler
    if _sampler is None:
        _sampler = Sampler()
    return _sampler
