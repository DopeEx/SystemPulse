"""System Pulse — native session history from the Hermes state store.

Strictly read-only: opens ``/opt/data/state.db`` (the gateway's session
store) in ``mode=ro`` and serves the history page's data door. The
``sessions`` table carries everything the native history view needs:
per-session token counters, cache-read tokens (→ cache-hit rate), message/
tool/API-call counts, timestamps (→ duration) and the estimated cost.
Per-session TTFT and tool time are not recorded there and stay out.
"""

from __future__ import annotations

import os
import sqlite3
import time
from typing import Any, Dict, List

STATE_DB = os.environ.get("SYSTEM_PULSE_STATE_DB", "/opt/data/state.db")
DEFAULT_LIMIT = 50
MAX_LIMIT = 200
_QUERY_TIMEOUT_S = 5.0

_COLUMNS = (
    "id, model, billing_provider, display_name, title, source, end_reason, "
    "started_at, ended_at, last_activity_at, message_count, tool_call_count, api_call_count, "
    "input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, "
    "estimated_cost_usd"
)

_SQL = (
    f"SELECT {_COLUMNS} FROM sessions WHERE hidden = 0 "
    "ORDER BY COALESCE(ended_at, last_activity_at, started_at) DESC LIMIT ?"
)


def _cache_hit_pct(cache_read, fresh_input):
    """cache_read / (cache_read + fresh input) in percent — the same formula
    the live pane's cache-hit readout uses."""
    total = (cache_read or 0) + (fresh_input or 0)
    if total <= 0:
        return None
    return round((cache_read or 0) / total * 100, 1)


def session_view(row: sqlite3.Row) -> Dict[str, Any]:
    """One sessions-table row as a history-view dict (field names keep the
    shape the frontend already sorts and formats on)."""
    end = row["ended_at"] if row["ended_at"] is not None else row["last_activity_at"]
    start = row["started_at"]
    updated = end if end is not None else start
    duration_ms = None
    if start is not None and updated is not None:
        duration_ms = round(max(0.0, updated - start) * 1000)
    return {
        "session_id": row["id"],
        "model": row["model"],
        "provider": row["billing_provider"],
        "title": row["display_name"] or row["title"],
        "source": row["source"],
        "end_reason": row["end_reason"],
        "started_at": start,
        "updated_at": updated,
        "duration_ms": duration_ms,
        "input_tokens": row["input_tokens"],
        "output_tokens": row["output_tokens"],
        "cache_read_tokens": row["cache_read_tokens"],
        "reasoning_tokens": row["reasoning_tokens"],
        "cache_hit_pct": _cache_hit_pct(row["cache_read_tokens"], row["input_tokens"]),
        "message_count": row["message_count"],
        "tool_call_count": row["tool_call_count"],
        "api_call_count": row["api_call_count"],
        "cost_usd": row["estimated_cost_usd"],
    }


def history(limit: int | None = None) -> Dict[str, Any]:
    """The history door's payload: sessions (newest activity first) + store meta."""
    limit = max(1, min(int(limit or DEFAULT_LIMIT), MAX_LIMIT))
    t0 = time.monotonic()
    store: Dict[str, Any] = {"path": STATE_DB, "sessions": None, "max_sessions": limit, "last_error": None}
    sessions: List[Dict[str, Any]] = []
    try:
        con = sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True, timeout=_QUERY_TIMEOUT_S)
        con.row_factory = sqlite3.Row
        try:
            rows = con.execute(_SQL, (limit,)).fetchall()
            sessions = [session_view(r) for r in rows]
            store["sessions"] = con.execute("SELECT COUNT(*) FROM sessions WHERE hidden = 0").fetchone()[0]
        finally:
            con.close()
    except Exception as exc:
        store["last_error"] = f"{type(exc).__name__}: {exc}"
    return {
        "ok": store["last_error"] is None,
        "sessions": sessions,
        "store": store,
        "query_ms": round((time.monotonic() - t0) * 1000, 1),
    }
