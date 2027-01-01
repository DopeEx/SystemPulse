"""Tests for the gateway route wiring in ``dashboard/plugin_api.py``.

``test_history.py`` exercises ``history.py`` standalone; these tests cover the
plugin's own loader + route layer — the seam where the ``/history`` 500 lived:
the lazy-import cache and the loader function shared the single name
``_history``, so the ``def`` rebound the cache to the function, the ``is None``
guard never fired, and the route handed the function to ``.history()``.

``plugin_api.py`` imports FastAPI at module level, while CI runs on slim deps
(ruff only): a minimal inert-APIRouter stub stands in when the real FastAPI is
not installed. The code under test is plain importlib and runs identically
either way; with the real FastAPI present the module imports as it does in the
gateway.
"""

import importlib.util
import os
import sqlite3
import sys
import tempfile
import types
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_PLUGIN_API = os.path.join(_ROOT, "dashboard", "plugin_api.py")

_SCHEMA = """
CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    hidden INTEGER DEFAULT 0,
    model TEXT,
    billing_provider TEXT,
    display_name TEXT,
    title TEXT,
    source TEXT,
    end_reason TEXT,
    started_at REAL,
    ended_at REAL,
    last_activity_at REAL,
    message_count INTEGER DEFAULT 0,
    tool_call_count INTEGER DEFAULT 0,
    api_call_count INTEGER DEFAULT 0,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cache_read_tokens INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    reasoning_tokens INTEGER DEFAULT 0,
    estimated_cost_usd REAL
)
"""


def _ensure_fastapi():
    """Keep ``plugin_api.py`` importable without a usable FastAPI install: the
    real package when present and importable, otherwise an inert stub whose
    router decorators do nothing (the loader under test never touches the
    router)."""
    try:
        importlib.import_module("fastapi").APIRouter  # real package, usable
        return
    except Exception:  # missing, broken or shadowed install -> stub
        pass
    stub = types.ModuleType("fastapi")

    class _Router:
        def get(self, *args, **kwargs):
            def decorate(fn):
                return fn

            return decorate

        post = get

    stub.APIRouter = _Router
    sys.modules["fastapi"] = stub


def _load_plugin_api():
    _ensure_fastapi()
    spec = importlib.util.spec_from_file_location("system_pulse_plugin_api_test", _PLUGIN_API)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class PluginApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
        self.tmp.close()
        con = sqlite3.connect(self.tmp.name)
        con.executescript(_SCHEMA)
        con.execute(
            "INSERT INTO sessions (id, model, billing_provider, started_at, last_activity_at,"
            " message_count, tool_call_count, api_call_count, input_tokens, output_tokens,"
            " cache_read_tokens, source) VALUES"
            " ('s-route', 'qwen4-35b', 'anthropic', 1000.0, 1600.0, 42, 7, 9, 58837, 1200,"
            " 556070, 'gui')"
        )
        con.commit()
        con.close()
        os.environ["SYSTEM_PULSE_STATE_DB"] = self.tmp.name
        self.mod = _load_plugin_api()

    def tearDown(self):
        os.unlink(self.tmp.name)
        os.environ.pop("SYSTEM_PULSE_STATE_DB", None)

    def test_loader_returns_history_module_not_itself(self):
        # Regression guard: the loader must hand back the history MODULE, not
        # the loader function. Before the fix the shared ``_history`` name made
        # the guard dead and ``_history()`` returned the function itself.
        loaded = self.mod._history()
        self.assertIsInstance(loaded, types.ModuleType)
        self.assertTrue(callable(getattr(loaded, "history", None)))
        self.assertIsNot(loaded, self.mod._history)

    def test_loader_caches_the_module(self):
        first = self.mod._history()
        second = self.mod._history()
        self.assertIs(first, second)  # exactly once, like the poller loader

    def test_history_route_serves_payload(self):
        # The route handler FastAPI calls for GET /history?limit=N.
        out = self.mod.history(5)
        self.assertTrue(out["ok"])
        self.assertIsNone(out["store"]["last_error"])
        self.assertEqual(out["store"]["max_sessions"], 5)
        self.assertEqual(len(out["sessions"]), 1)
        row = out["sessions"][0]
        self.assertEqual(row["session_id"], "s-route")
        self.assertEqual(row["duration_ms"], 600000)
        self.assertEqual(row["cache_hit_pct"], 90.4)


if __name__ == "__main__":
    unittest.main()
