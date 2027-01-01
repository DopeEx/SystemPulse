"""System Pulse — Strata sampler (stdlib only, strictly read-only).

A daemon poller samples the local Strata control API:

  - GET <strata_url>/api/monitor : engine phase/queue/throughput, context
    usage, expert cache, conversation cache, the full hardware block (GPU
    utilisation, VRAM, temperature, power, clock, fan, PCIe, CPU load, RAM,
    disk I/O, energy) and the recent request log.
  - GET <strata_url>/api/native : engine version + running/installed
    instances (dynamic port, status, phase, free VRAM).

Both endpoints answer without authentication on the control port. The
poller NEVER posts anything: polling cannot wake, load or unload the engine
(gaming mode stays untouched).

All state is in memory (nothing is persisted):
  - the latest snapshot (+ age + reachability)
  - a ring buffer of the last ``ring_size`` hardware samples (sparkline data)
  - the tail of Strata's request log (for the detail pane)

Auto-pause: when no UI client has requested anything for
``client_idle_pause_s`` seconds, sampling stops. The next request triggers
one immediate synchronous sample and resumes the loop.

Configuration is env-driven (the plugin.yaml config_schema documents the
same knobs; the gateway does not inject plugin config yet):
  SYSTEM_PULSE_STRATA_URL, SYSTEM_PULSE_POLL_INTERVAL,
  SYSTEM_PULSE_RING_SIZE, SYSTEM_PULSE_CLIENT_IDLE_PAUSE,
  SYSTEM_PULSE_PROBE_TIMEOUT, SYSTEM_PULSE_RECENT_REQUESTS
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.request
from collections import deque

DEFAULT_STRATA_URL = "http://127.0.0.1:47831"

STRATA_URL = os.environ.get("SYSTEM_PULSE_STRATA_URL", DEFAULT_STRATA_URL).rstrip("/")
POLL_INTERVAL_S = float(os.environ.get("SYSTEM_PULSE_POLL_INTERVAL", "5"))
RING_SIZE = int(os.environ.get("SYSTEM_PULSE_RING_SIZE", "60"))
CLIENT_IDLE_PAUSE_S = float(os.environ.get("SYSTEM_PULSE_CLIENT_IDLE_PAUSE", "60"))
PROBE_TIMEOUT_S = float(os.environ.get("SYSTEM_PULSE_PROBE_TIMEOUT", "3"))
RECENT_REQUESTS = int(os.environ.get("SYSTEM_PULSE_RECENT_REQUESTS", "20"))


def _get_json(url: str, timeout: float):
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def _ring_point(monitor: dict) -> dict:
    """Sparkline-relevant metrics of one monitor frame."""
    hw = monitor.get("hardware") or {}
    expert = monitor.get("expertCache") or {}
    conv = monitor.get("conversationCache") or {}
    return {
        "ts": time.time(),
        "phase": monitor.get("phase"),
        "gpu_load": hw.get("gpuLoad"),
        "vram_used_gb": hw.get("vramUsedGb"),
        "vram_total_gb": hw.get("vramTotalGb"),
        "cpu_load": hw.get("cpuLoad"),
        "ram_used_gb": hw.get("ramUsedGb"),
        "ram_total_gb": hw.get("ramTotalGb"),
        "gpu_temp_c": hw.get("gpuTempC"),
        "power_w": hw.get("powerW"),
        "pcie_rx_mbs": hw.get("pcieRxMbs"),
        "disk_read_gbs": hw.get("diskReadGbs"),
        "disk_write_mbs": hw.get("diskWriteMbs"),
        "expert_cache_used": expert.get("used"),
        "conv_cache_used": conv.get("used"),
        "conv_cache_total": conv.get("total"),
    }


def _cache_view(cache) -> dict:
    """Normalise a Strata cache block (expert or conversation) for the UI.

    Strata reports ``{"source": "unavailable"}`` when the engine is not
    running; the numeric keys are then absent or null.
    """
    if not isinstance(cache, dict):
        return {"source": None, "used": None, "total": None}
    return {"source": cache.get("source"), "used": cache.get("used"), "total": cache.get("total")}


def _request_view(r: dict) -> dict:
    return {
        "id": r.get("id"),
        "at": r.get("at"),
        "state": r.get("state"),
        "tokens_in": r.get("tokensIn"),
        "tokens_out": r.get("tokensOut"),
        "duration_ms": r.get("durationMs"),
        "tps": r.get("tps"),
        "prompt_tps": r.get("promptTps"),
        "model": r.get("model"),
        "client": r.get("client"),
    }


def _engine_view(native: dict) -> dict:
    installed = native.get("installed")
    models = (installed.get("models") if isinstance(installed, dict) else installed) or []
    return {
        "version": native.get("version"),
        "summary": native.get("summary"),
        "instances": [
            {
                "id": i.get("id"),
                "model": i.get("model") or i.get("apiModelId"),
                "port": i.get("port"),
                "status": i.get("status"),
                "phase": i.get("phase"),
                "vram_free_mib": (i.get("metrics") or {}).get("vram_free_mib"),
            }
            for i in (native.get("instances") or [])
        ],
        "installed_models": [
            {"model_name": m.get("model_name"), "ready": m.get("ready"), "disk_gb": m.get("disk_gb")}
            for m in models[:12]
        ],
    }


def _build_snapshot(monitor: dict, native: dict) -> dict:
    hw = monitor.get("hardware") or {}
    gpus = hw.get("gpus") or []
    queue = monitor.get("queue") or {}
    ctx = monitor.get("context") or {}
    return {
        "ts": time.time(),
        "phase": monitor.get("phase"),
        "phase_label": monitor.get("phaseLabel"),
        "engine_status": (monitor.get("engine") or {}).get("status"),
        "queue": {"running": queue.get("running"), "waiting": queue.get("waiting")},
        "output_tps": monitor.get("outputTps"),
        "prompt_tps": monitor.get("promptTps"),
        "context": {"used": ctx.get("usedTokens"), "max": ctx.get("maxTokens"), "pct": ctx.get("pct")},
        "expert_cache": _cache_view(monitor.get("expertCache")),
        "conversation_cache": _cache_view(monitor.get("conversationCache")),
        "hardware": {
            "gpu_load": hw.get("gpuLoad"),
            "vram_used_gb": hw.get("vramUsedGb"),
            "vram_total_gb": hw.get("vramTotalGb"),
            "gpu_temp_c": hw.get("gpuTempC"),
            "temp_limit_c": hw.get("tempLimitC"),
            "power_w": hw.get("powerW"),
            "power_limit_w": hw.get("powerLimitW"),
            "cpu_load": hw.get("cpuLoad"),
            "ram_used_gb": hw.get("ramUsedGb"),
            "ram_total_gb": hw.get("ramTotalGb"),
            "disk_read_gbs": hw.get("diskReadGbs"),
            "disk_write_mbs": hw.get("diskWriteMbs"),
            "pcie_rx_mbs": hw.get("pcieRxMbs"),
            "ssd_temp_c": hw.get("ssdTempC"),
            "cpu_temp_c": hw.get("cpuTempC"),
            "energy_wh": hw.get("energyWh"),
            "gpus": [
                {
                    "utilization_pct": g.get("utilizationPct"),
                    "temperature_c": g.get("temperatureC"),
                    "memory_used_gb": g.get("memoryUsedGb"),
                    "power_w": g.get("powerW"),
                    "clock_mhz": g.get("clockMhz"),
                    "fan_pct": g.get("fanPct"),
                    "pcie_gen": g.get("pcieGen"),
                    "pcie_gen_max": g.get("pcieGenMax"),
                    "pcie_width": g.get("pcieWidth"),
                    "pcie_rx_mbs": g.get("pcieRxMbs"),
                }
                for g in gpus
            ],
        },
        "engine": _engine_view(native or {}),
        "requests": [_request_view(r) for r in (monitor.get("requests") or [])[:RECENT_REQUESTS]],
    }


class Sampler:
    """In-memory Strata sampler with auto-pause (see module docstring)."""

    def __init__(self) -> None:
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
        monitor = None
        native = None
        errors = []
        try:
            monitor = _get_json(STRATA_URL + "/api/monitor", PROBE_TIMEOUT_S)
        except Exception as exc:
            errors.append(f"monitor: {type(exc).__name__}: {exc}")
        try:
            native = _get_json(STRATA_URL + "/api/native", PROBE_TIMEOUT_S)
        except Exception as exc:
            errors.append(f"native: {type(exc).__name__}: {exc}")
        with self._lock:
            if monitor is not None:
                self._ring.append(_ring_point(monitor))
                self._latest = _build_snapshot(monitor, native or {})
                self._last_sample_ts = time.time()
                self._samples_taken += 1
                self._reachable = True
                self._last_error = None
            else:
                self._reachable = False
                self._last_error = " | ".join(errors) or "strata unreachable"
        return self.latest()

    def latest(self) -> dict | None:
        with self._lock:
            return dict(self._latest) if self._latest else None

    def ring(self) -> list[dict]:
        with self._lock:
            return [dict(point) for point in self._ring]

    def status(self) -> dict:
        with self._lock:
            now = time.time()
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
            }


_sampler = None


def get_sampler() -> Sampler:
    global _sampler
    if _sampler is None:
        _sampler = Sampler()
    return _sampler
