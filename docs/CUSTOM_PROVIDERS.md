# Custom inference providers

System Pulse reads engine and hardware metrics through small, swappable
**provider adapters**. Each adapter is a single Python file that answers
with the stable snapshot schema — System Pulse itself never needs to change.

## Built-in adapters

| name | what it does |
| --- | --- |
| `strata` | the standard adapter — polls the local Strata control API (`/api/monitor` + `/api/native`), strictly read-only |
| `none` | the built-in fallback for setups without a local inference engine — answers a clean `disabled` snapshot (no networking); System Pulse keeps running on session history and native session data, and the engine/hardware chips hide |

## Selecting a provider

Set `inference_provider` in the plugin settings (Settings ▸ Plugins ▸
System Pulse) or via the environment:

```text
SYSTEM_PULSE_INFERENCE_PROVIDER=auto    # default
SYSTEM_PULSE_PROVIDER_PATH=             # optional: custom providers directory
```

- `auto` (default) — uses `strata` while it is reachable. The reachability
  is re-checked on every poll (never just once at start): when Strata is
  offline the sampler degrades to `none` (the UI hides the engine/hardware
  UI instead of showing errors) and retries Strata with a short backoff
  (5 s, doubling per consecutive failure up to a 15 s cap). Live data
  returns as soon as Strata comes back — including when Strata starts
  **after** Hermes.
- `strata` / `none` — pinned adapters, no fallback.
- `<name>` — any other value loads `<name>.py` from a providers directory
  (search order below).

## Where to put a custom adapter

Drop a single file named `<name>.py` into one of these locations
(searched in this order):

1. the path from `provider_path` (settings or `SYSTEM_PULSE_PROVIDER_PATH`)
   — a directory containing `<name>.py`, or a direct file path (its
   filename must match the provider name).
2. `~/.hermes/plugins/system-pulse/providers/` — the default user drop-in
   directory.

Then select it with `inference_provider = <name>`. Adapter modules are
cached per process — restart the gateway to pick up new or edited files.
A custom file with the same name as a built-in deliberately shadows it.

## The adapter contract

Every provider module exposes exactly one function:

```python
def fetch_snapshot(config: dict) -> dict: ...
```

(the `...` stands for the body — the signature is the contract)

- `config` carries the plugin's knobs (`strata_url`, `probe_timeout_s`,
  `recent_requests`, `provider_path`) — read what you need, ignore the
  rest. Adapter-specific settings (like an Ollama URL) can come from the
  adapter's own environment variables.
- The returned dict must follow the snapshot schema below. Every field
  except `status`, `provider` and `ts` may be `None` when your engine does
  not provide it — the UI hides what is missing.
- Never raise: answer `status: "error"` with an `error` message on failure
  (the sampler records it; `auto` degrades to `none` and backs off).

### Snapshot schema

| field | type | meaning |
| --- | --- | --- |
| `status` | `str` | `"ok"` (engine answered), `"disabled"` (no provider active), `"error"` (asked and failed) |
| `provider` | `str` | your adapter's name |
| `ts` | `float` | sample time, epoch seconds |
| `phase` | `str \| None` | engine state (`idle`, `generating`, …) |
| `phase_label` | `str \| None` | chip-ready label, e.g. `"Generating · 12.3 tok/s"` |
| `engine_status` | `str \| None` | engine/instance status word |
| `engine_live` | `dict \| None` | live instance telemetry — `output_tps` feeds the engine sparkline |
| `queue` | `dict \| None` | `{"running": int, "waiting": int}` (both may be null) |
| `output_tps` | `float \| None` | monitor-side throughput readout |
| `prompt_tps` | `float \| None` | prefill throughput |
| `context` | `dict \| None` | `{"used": int, "max": int, "pct": float}` |
| `expert_cache` | `dict \| None` | `{"source": str, "used": int, "total": int, "mib": float}` |
| `conversation_cache` | `dict \| None` | same shape, plus `hit_rate`, `requests`, … |
| `hardware` | `dict \| None` | `gpu_load`, `vram_used_gb`, `vram_total_gb`, `cpu_load`, `ram_used_gb`, `ram_total_gb`, `gpu_temp_c`, `power_w`, `pcie_rx_mbs`, `disk_read_gbs`, `disk_write_mbs`, `gpus` (list) — all fields optional |
| `engine` | `dict \| None` | `{"version", "summary", "instances": [...], "installed_models": [...]}` |
| `requests` | `list \| None` | recent request-log entries (`id`, `at`, `state`, `tokens_in`, `tokens_out`, `duration_ms`, `tps`, …) |
| `error` | `str \| None` | failure message — only for `status: "error"` |

## Minimal example — Ollama (`/api/ps`)

A complete, working drop-in adapter. Save it as
`~/.hermes/plugins/system-pulse/providers/ollama.py`, then set
`inference_provider = "ollama"` (or `SYSTEM_PULSE_INFERENCE_PROVIDER=ollama`):

```python
"""Ollama inference provider for System Pulse — minimal drop-in adapter.

Reads the loaded-models list from Ollama's /api/ps and maps it to the
System Pulse snapshot schema. Fields Ollama does not report stay None and
the UI hides them. Adapter-specific config comes from the environment
(SYSTEM_PULSE_OLLAMA_URL); shared knobs come from `config`.
"""

from __future__ import annotations

import json
import os
import time
import urllib.request

DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
PROVIDER_NAME = "ollama"


def _get_json(url: str, timeout: float):
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def _empty_snapshot(status: str, error: str | None = None) -> dict:
    """Schema-valid snapshot without any engine metrics."""
    return {
        "status": status,
        "provider": PROVIDER_NAME,
        "ts": time.time(),
        "phase": None,
        "phase_label": None,
        "engine_status": None,
        "engine_live": None,
        "queue": None,
        "output_tps": None,
        "prompt_tps": None,
        "context": None,
        "expert_cache": None,
        "conversation_cache": None,
        "hardware": None,
        "engine": None,
        "requests": None,
        "error": error,
    }


def fetch_snapshot(config: dict) -> dict:
    """One Ollama sample: loaded models from /api/ps, mapped to the schema.
    Never raises: an unreachable engine answers status 'error'."""
    url = (os.environ.get("SYSTEM_PULSE_OLLAMA_URL") or DEFAULT_OLLAMA_URL).rstrip("/")
    timeout = float(config.get("probe_timeout_s") or 3.0)

    try:
        payload = _get_json(url + "/api/ps")
    except Exception as exc:
        return _empty_snapshot("error", f"{type(exc).__name__}: {exc}")

    models = payload.get("models") or []
    return {
        "status": "ok",
        "provider": PROVIDER_NAME,
        "ts": time.time(),
        "phase": "loaded" if models else None,
        "phase_label": None,
        "engine_status": "loaded" if models else None,
        "engine_live": None,
        "queue": None,
        "output_tps": None,
        "prompt_tps": None,
        "context": None,
        "expert_cache": None,
        "conversation_cache": None,
        "hardware": None,  # /api/ps reports no host hardware
        "engine": {
            "version": None,
            "summary": None,
            "instances": [
                {
                    "id": None,
                    "model": m.get("name"),
                    "port": None,
                    "status": "loaded",
                    "phase": None,
                    "vram_free_mib": None,
                }
                for m in models[:12]
            ],
        },
        "requests": None,
        "error": None,
    }
```

### Tips for your own adapter

- Point it at any local HTTP API that answers without authentication
  (Strata's control port, Ollama, llama.cpp's server, …). Keep polling
  strictly read-only — never wake, load or unload anything.
- Feed the sparklines by filling the `hardware` fields; feed the engine
  chip's throughput sparkline with `engine_live.output_tps`.
- If your engine has nothing to report for a tick (e.g. it is idle), you
  may answer `status: "disabled"` instead — the UI then hides the
  engine/hardware UI cleanly, exactly like the `none` adapter.
- Test it offline first: the loader only needs your file to import cleanly
  and expose `fetch_snapshot(config) -> dict`.