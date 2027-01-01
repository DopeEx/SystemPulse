"""System Pulse — backend routes.

Mounted by the Hermes gateway at ``/api/plugins/system-pulse/`` and reached
from the desktop half through ``ctx.rest()`` (scoped by construction).

Routes:
  GET  /system  — latest snapshot + ring buffer + poller status. This is the
                  pane/chips data door; when the poller is paused or stale it
                  triggers one immediate synchronous sample first, so the UI
                  always gets fresh data on demand.
  GET  /history — native session history from the Hermes state store
                  (``history.py``, strictly read-only on /opt/data/state.db).
  GET  /status  — poller status only (cheap liveness probe).
  POST /refresh — force one synchronous sample.

The sampler itself (poller.py, one directory up) is stdlib-only and strictly
read-only: it GETs the Strata control API and never posts — it cannot wake,
load or unload the engine.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Any, Dict

from fastapi import APIRouter

router = APIRouter()

POLLER_MODULE = "hermes_system_pulse_poller"
HISTORY_MODULE = "hermes_system_pulse_history"
_sampler = None
_history_module = None


def _history():
    """The native history module; imports the sibling history.py exactly once.

    The cache lives in ``_history_module`` — a name distinct from this loader
    function. When both shared the single name ``_history``, the ``def`` below
    rebound the module global to the function, so the ``is None`` guard never
    fired: the loader handed back the function instead of the module and the
    ``/history`` route died with ``AttributeError`` (HTTP 500). Mirrors the
    ``_poller``/``_sampler`` pair, which keeps cache and function apart.
    """
    global _history_module
    if _history_module is None:
        path = Path(__file__).resolve().parent.parent / "history.py"
        spec = importlib.util.spec_from_file_location(HISTORY_MODULE, path)
        if spec is None or spec.loader is None:  # pragma: no cover - broken install
            raise RuntimeError("system-pulse history.py is missing")
        module = importlib.util.module_from_spec(spec)
        sys.modules[HISTORY_MODULE] = module
        spec.loader.exec_module(module)
        _history_module = module
    return _history_module


def _poller():
    """The sampler singleton; imports the sibling poller.py exactly once."""
    global _sampler
    if _sampler is None:
        path = Path(__file__).resolve().parent.parent / "poller.py"
        spec = importlib.util.spec_from_file_location(POLLER_MODULE, path)
        if spec is None or spec.loader is None:  # pragma: no cover - broken install
            raise RuntimeError("system-pulse poller.py is missing")
        module = importlib.util.module_from_spec(spec)
        sys.modules[POLLER_MODULE] = module
        spec.loader.exec_module(module)
        _sampler = module.get_sampler()
        _sampler.ensure_thread()
    return _sampler


@router.get("/system")
def system() -> Dict[str, Any]:
    sampler = _poller()
    sampler.touch()
    if sampler.paused() or sampler.stale():
        try:
            sampler.sample()
        except Exception:  # sample() records reachability; serve stale instead
            pass
    return {
        "ok": True,
        "snapshot": sampler.latest(),
        "samples": sampler.ring(),
        "poller": sampler.status(),
    }


@router.get("/status")
def status() -> Dict[str, Any]:
    sampler = _poller()
    sampler.touch()
    return {"ok": True, "poller": sampler.status()}


@router.get("/history")
def history(limit: int | None = None) -> Dict[str, Any]:
    mod = _history()
    return mod.history(limit)


@router.post("/refresh")
def refresh() -> Dict[str, Any]:
    sampler = _poller()
    sampler.touch()
    try:
        sampler.sample()
    except Exception:
        pass
    return {"ok": True, "snapshot": sampler.latest(), "poller": sampler.status()}
