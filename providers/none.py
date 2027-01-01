"""System Pulse — built-in 'none' provider.

For setups without a local inference engine: answers a clean ``disabled``
snapshot without any networking. The sampler serves it as the latest
snapshot, the UI hides the engine/hardware chips, pane section and board
tiles, and System Pulse keeps running on session history and native
session data.

Contract: fetch_snapshot(config) -> dict  (see providers/__init__.py)
"""

from __future__ import annotations

import time

PROVIDER_NAME = "none"


def fetch_snapshot(config: dict) -> dict:
    """One 'disabled' sample — stateless, no I/O."""
    return {
        "status": "disabled",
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
        "error": None,
    }
