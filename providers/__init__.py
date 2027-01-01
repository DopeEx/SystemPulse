"""System Pulse — inference provider adapter layer.

Every provider is a single Python file exposing one function:

    fetch_snapshot(config: dict) -> dict

The sampler (``poller.py``) stays provider-agnostic: it calls the active
adapter, buffers the result in the ring buffer and serves it to the UI.

Snapshot schema (stable contract). Every field except ``status``,
``provider`` and ``ts`` may be ``None`` when the engine does not provide
it — the UI hides what is missing:

    {
      "status": "ok" | "disabled" | "error",
      "provider": "<adapter name>",
      "ts": <float>,                 # sample time, epoch seconds
      "phase": str | None,           # engine state (idle, generating, ...)
      "phase_label": str | None,     # chip-ready label, e.g. "Generating · 12.3 tok/s"
      "engine_status": str | None,   # engine/instance status word
      "engine_live": dict | None,    # live instance telemetry; output_tps feeds the sparkline
      "queue": dict | None,          # {"running": int|None, "waiting": int|None}
      "output_tps": float | None,    # monitor-side throughput readout
      "prompt_tps": float | None,    # prefill throughput
      "context": dict | None,        # {"used": int|None, "max": int|None, "pct": float|None}
      "expert_cache": dict | None,   # {"source": str|None, "used": ..., "total": ..., "mib": ...}
      "conversation_cache": dict | None,
      "hardware": dict | None,       # gpu_load, vram_used_gb, vram_total_gb, cpu_load,
                                     # ram_used_gb, ram_total_gb, gpu_temp_c, power_w,
                                     # pcie_rx_mbs, disk_read_gbs, disk_write_mbs, gpus
                                     # (list) — all fields optional
      "engine": dict | None,         # {"version", "summary", "instances": [...], "installed_models": [...]}
      "requests": list | None,       # recent request-log entries
      "error": str | None,           # failure message — only for status "error"
    }

``status`` semantics:
  - ``"ok"``       — the engine answered; individual fields may still be null.
  - ``"disabled"`` — no inference provider active (the built-in ``none``
    adapter, or ``auto`` while the configured engine is unreachable). The
    UI hides the engine/hardware UI cleanly instead of showing errors.
  - ``"error"``    — the configured engine was asked and failed.

Loader search order for a provider name:
  1. ``config["provider_path"]`` — a directory (``<name>.py`` inside it) or
     a direct file path (its filename must match the name).
  2. ``~/.hermes/plugins/system-pulse/providers/`` — the default user
     drop-in directory.
  3. the built-ins shipped with the plugin (``strata.py``, ``none.py``).

Custom adapters win over built-ins with the same name, so users can
deliberately override one. Adapter modules are cached per process; restart
the gateway to pick up edits. See ``docs/CUSTOM_PROVIDERS.md``.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

BUILTIN_PROVIDERS = ("strata", "none")
DEFAULT_CUSTOM_DIR = "~/.hermes/plugins/system-pulse/providers"


class ProviderLoadError(Exception):
    """A provider could not be found or does not implement the contract."""


def _load_module(path: Path):
    spec = importlib.util.spec_from_file_location(f"system_pulse_provider_{path.stem}", path)
    if spec is None or spec.loader is None:  # pragma: no cover - unreadable file
        raise ProviderLoadError(f"cannot load provider file: {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    try:
        spec.loader.exec_module(module)
    except Exception as exc:
        raise ProviderLoadError(f"provider file {path} failed to import: {exc}") from exc
    return module


def _validated(path: Path, name: str):
    module = _load_module(path)
    fn = getattr(module, "fetch_snapshot", None)
    if not callable(fn):
        raise ProviderLoadError(f"provider '{name}' ({path}) does not implement fetch_snapshot(config) -> dict")
    return module


def load_provider(name: str, config: dict):
    """Resolve and load the adapter module for ``name``.

    User directories come first (a custom file can deliberately shadow a
    built-in), then the built-ins shipped with the plugin.
    """
    name = (name or "").strip().lower()
    if not name or name == "auto":
        raise ProviderLoadError("provider name is empty or 'auto' (resolved per tick by the sampler)")

    raw = config.get("provider_path")
    if raw:
        path = Path(raw).expanduser()
        if path.is_file() and path.stem == name:
            return _validated(path, name)
        if path.is_dir():
            candidate = path / f"{name}.py"
            if candidate.is_file():
                return _validated(candidate, name)

    user_dir = Path(DEFAULT_CUSTOM_DIR).expanduser()
    candidate = user_dir / f"{name}.py"
    if candidate.is_file():
        return _validated(candidate, name)

    builtin = Path(__file__).resolve().parent / f"{name}.py"
    if builtin.is_file():
        return _validated(builtin, name)

    raise ProviderLoadError(f"unknown provider '{name}' (no {name}.py in any providers directory)")
