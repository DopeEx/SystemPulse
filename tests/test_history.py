"""Tests for the native history module (state.db reader).

Offline only: builds a temporary SQLite store with the sessions columns
the module reads; the real state.db is never touched.
"""

import importlib.util
import os
import sqlite3
import tempfile
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_HISTORY = os.path.join(_ROOT, "history.py")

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


def _load_history(state_db):
    os.environ["SYSTEM_PULSE_STATE_DB"] = state_db
    spec = importlib.util.spec_from_file_location("system_pulse_history", _HISTORY)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.STATE_DB = state_db  # the module reads the env at import; pin it anyway
    return mod


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
        self.tmp.close()
        con = sqlite3.connect(self.tmp.name)
        con.executescript(_SCHEMA)
        con.execute(
            "INSERT INTO sessions (id, model, billing_provider, started_at, last_activity_at, ended_at,"
            " message_count, tool_call_count, api_call_count, input_tokens, output_tokens,"
            " cache_read_tokens, reasoning_tokens, estimated_cost_usd, source, end_reason)"
            " VALUES ('s-new', 'qwen4-35b', 'anthropic', 1000.0, 1600.0, NULL,"
            " 42, 7, 9, 58837, 1200, 556070, 300, 0.25, 'gui', NULL)"
        )
        con.execute(
            "INSERT INTO sessions (id, model, billing_provider, started_at, last_activity_at, ended_at,"
            " message_count, tool_call_count, api_call_count, input_tokens, output_tokens,"
            " cache_read_tokens, reasoning_tokens, estimated_cost_usd, source, end_reason)"
            " VALUES ('s-old', 'llama3', 'openai', 500.0, 900.0, 950.0,"
            " 3, 0, 2, 100, 50, 0, 0, NULL, 'cli', 'user_exit')"
        )
        con.execute(
            "INSERT INTO sessions (id, hidden, model, started_at, last_activity_at) VALUES ('s-hidden', 1, 'x', 10.0, 20.0)"
        )
        con.commit()
        con.close()
        self.mod = _load_history(self.tmp.name)

    def tearDown(self):
        os.unlink(self.tmp.name)

    def test_returns_sessions_newest_activity_first(self):
        out = self.mod.history(50)
        ids = [s["session_id"] for s in out["sessions"]]
        self.assertEqual(ids, ["s-new", "s-old"])  # hidden session excluded

    def test_computed_fields(self):
        out = self.mod.history(50)
        s = out["sessions"][0]
        self.assertEqual(s["duration_ms"], 600000)  # (1600 - 1000) * 1000
        self.assertEqual(s["cache_hit_pct"], 90.4)  # 556070 / (556070 + 58837)
        self.assertEqual(s["api_call_count"], 9)
        self.assertEqual(s["message_count"], 42)
        self.assertEqual(s["tool_call_count"], 7)
        self.assertEqual(s["provider"], "anthropic")
        self.assertEqual(s["cost_usd"], 0.25)
        self.assertEqual(s["updated_at"], 1600.0)

    def test_cache_hit_pct_helper(self):
        self.assertIsNone(self.mod._cache_hit_pct(None, None))
        self.assertIsNone(self.mod._cache_hit_pct(0, 0))
        self.assertAlmostEqual(self.mod._cache_hit_pct(3, 1), 75.0)

    def test_limit_clamped(self):
        out = self.mod.history(0)
        self.assertEqual(out["store"]["max_sessions"], self.mod.DEFAULT_LIMIT)
        out = self.mod.history(10_000)
        self.assertEqual(out["store"]["max_sessions"], self.mod.MAX_LIMIT)

    def test_missing_db_records_error(self):
        mod = _load_history("/nonexistent/state.db")
        out = mod.history(10)
        self.assertFalse(out["ok"])
        self.assertEqual(out["sessions"], [])
        self.assertIn("last_error", out["store"])


if __name__ == "__main__":
    unittest.main()
