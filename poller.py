"""System Pulse — Strata sampler (stdlib only, strictly read-only).

A daemon poller samples the local Strata control API:

  - GET <strata_url>/api/monitor : engine phase/queue/throughput, context
    usage, expert cache, conversation cache, the full hardware block (GPU
    utilisation, VRAM, temperature, power, clock, fan, PCIe, CPU load, RAM,
    disk I/O, energy) and the recent request log.
  - GET <strata_url>/api/native : engine version + running/installed
    instances (dynamic port, status, phase, free VRAM). A running instance
    carries the LIVE metrics the Strata dashboard reads: engine state/phase,
    output & prefill tok/s, expert cache (slots/experts/MiB), conversation
    cache (budget, parked slots, prompt-token reuse, hit rate) and the
    per-instance request log. The monitor block's engine/cache fields
    describe the control service's own managed engine and stay frozen while
    an instance does the work, so the snapshot prefers the instance metrics
    for those fields (monitor stays as the fallback).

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


def _first_not_none(*values):
    for v in values:
        if v is not None:
            return v
    return None


def _ring_point(monitor: dict, engine_view: dict | None = None) -> dict:
    """Sparkline-relevant metrics of one monitor frame. Cache counters and
    output throughput come from the running instance's live metrics when
    available (the monitor block's fields freeze while an instance works)."""
    hw = monitor.get("hardware") or {}
    expert = monitor.get("expertCache") or {}
    conv = monitor.get("conversationCache") or {}
    view = engine_view or {}
    eng_expert = view.get("expert_cache") or {}
    eng_conv = view.get("conversation_cache") or {}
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
        "expert_cache_used": _first_not_none(eng_expert.get("used"), expert.get("used")),
        "conv_cache_used": _first_not_none(eng_conv.get("used"), conv.get("used")),
        "conv_cache_total": _first_not_none(eng_conv.get("total"), conv.get("total")),
        "output_tps": view.get("output_tps"),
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


def _pick_instance(native: dict) -> dict | None:
    """The instance the Strata dashboard shows: the ready one that is busy,
    else the first ready one, else the first instance."""
    instances = [i for i in (native.get("instances") or []) if isinstance(i, dict)]
    ready = [i for i in instances if i.get("status") == "ready"]
    for i in ready:
        live = (i.get("metrics") or {}).get("live") or {}
        if live.get("state") == "generating":
            return i
    return ready[0] if ready else (instances[0] if instances else None)


def _instance_engine_view(instance: dict | None) -> dict | None:
    """Live engine telemetry from a running instance's metrics — the same
    blocks the Strata dashboard reads. Returns None when the instance
    exposes no metrics yet (the monitor block is then used instead)."""
    if not isinstance(instance, dict):
        return None
    metrics = instance.get("metrics") or {}
    eng = metrics.get("engine") or {}
    live = metrics.get("live") or {}
    if not eng and not live:
        return None
    cc = metrics.get("conversation_cache") or {}
    hit_rate = None
    if cc.get("requests"):
        hit_rate = round((cc.get("requests_reused") or 0) / cc["requests"], 3)
    reuse_rate = None
    if cc.get("prompt_tokens"):
        reuse_rate = round((cc.get("reused_tokens") or 0) / cc["prompt_tokens"], 3)
    return {
        "instance_id": instance.get("id"),
        "model": instance.get("model") or instance.get("apiModelId"),
        "port": instance.get("port"),
        "status": instance.get("status"),
        "state": live.get("state"),
        "phase": live.get("phase"),
        "queued": live.get("queued"),
        "output_tps": live.get("tok_s"),
        "output_tps_mean": live.get("tok_s_mean"),
        "prefill_tps": live.get("prefill_tok_s_mean"),
        "prompt_tokens": live.get("prompt_tokens"),
        "generated": live.get("generated"),
        "elapsed_s": live.get("elapsed_s"),
        "expert_cache": {
            "used": eng.get("expert_slots"),
            "total": eng.get("experts"),
            "mib": eng.get("expert_cache_mib"),
        },
        "conversation_cache": {
            "source": "engine",
            "enabled": cc.get("enabled"),
            # used/total = prompt tokens reused / seen since engine start
            # (the dashboard's prompt-token-reuse readout); hit_rate =
            # reused requests / all requests.
            "used": cc.get("reused_tokens"),
            "total": cc.get("prompt_tokens"),
            "hit_rate": hit_rate,
            "reuse_rate": reuse_rate,
            "requests": cc.get("requests"),
            "requests_reused": cc.get("requests_reused"),
            "mib": cc.get("budget_mib"),
            "slots": cc.get("slots"),
            "parked": cc.get("parked"),
        },
        "max_context": eng.get("max_context"),
        "version": eng.get("version"),
        "vram_free_mib": eng.get("vram_free_mib"),
    }


def _engine_cache_view(engine_view: dict | None) -> dict | None:
    """Expert-cache view from the instance metrics (None → monitor fallback)."""
    if not engine_view:
        return None
    ec = engine_view.get("expert_cache") or {}
    if ec.get("used") is None and ec.get("total") is None:
        return None
    return {"source": "engine", "used": ec.get("used"), "total": ec.get("total"), "mib": ec.get("mib")}


def _engine_conv_cache_view(engine_view: dict | None) -> dict | None:
    """Conversation-cache view from the instance metrics (None → monitor
    fallback). Keeps the ``used``/``total`` keys so older UI keeps working."""
    if not engine_view:
        return None
    cc = engine_view.get("conversation_cache") or {}
    if cc.get("source") != "engine":
        return None
    if cc.get("used") is None and cc.get("total") is None and cc.get("hit_rate") is None:
        return None
    return dict(cc)


def _engine_phase_label(engine_view: dict | None) -> str | None:
    """Chip label for the engine while a running instance provides metrics."""
    if not engine_view:
        return None
    state = engine_view.get("state") or engine_view.get("phase") or "idle"
    if not isinstance(state, str):
        state = str(state)
    if state == "generating":
        tps = engine_view.get("output_tps")
        if tps is None:
            tps = engine_view.get("output_tps_mean")
        if tps:
            return f"Generating · {float(tps):.1f} tok/s"
        return "Generating"
    return state[:1].upper() + state[1:]


def _build_snapshot(monitor: dict, native: dict) -> dict:
    hw = monitor.get("hardware") or {}
    gpus = hw.get("gpus") or []
    queue = monitor.get("queue") or {}
    ctx = monitor.get("context") or {}
    engine_view = _instance_engine_view(_pick_instance(native or {}))
    # Phase/status/caches: the running instance's live metrics win over the
    # monitor block (which describes the control service's own engine and
    # stays frozen while an instance does the work).
    phase = (engine_view or {}).get("state") or monitor.get("phase")
    engine_status = (engine_view or {}).get("status") or (monitor.get("engine") or {}).get("status")
    return {
        "ts": time.time(),
        "phase": phase,
        "phase_label": _engine_phase_label(engine_view) or monitor.get("phaseLabel"),
        "engine_status": engine_status,
        "engine_live": engine_view,
        "queue": {"running": queue.get("running"), "waiting": queue.get("waiting")},
        "output_tps": monitor.get("outputTps"),
        "prompt_tps": monitor.get("promptTps"),
        "context": {"used": ctx.get("usedTokens"), "max": ctx.get("maxTokens"), "pct": ctx.get("pct")},
        "expert_cache": _engine_cache_view(engine_view) or _cache_view(monitor.get("expertCache")),
        "conversation_cache": _engine_conv_cache_view(engine_view) or _cache_view(monitor.get("conversationCache")),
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
        engine_view = _instance_engine_view(_pick_instance(native or {}))
        with self._lock:
            if monitor is not None:
                self._ring.append(_ring_point(monitor, engine_view))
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
