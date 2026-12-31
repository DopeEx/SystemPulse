"""Smoke tests for the System Pulse poller.

Offline only: the pure helpers and the Sampler's in-memory state are
exercised; no request is ever sent to Strata.
"""

import importlib.util
import os
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_POLLER = os.path.join(_ROOT, "poller.py")


def _load_poller():
    spec = importlib.util.spec_from_file_location("system_pulse_poller", _POLLER)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class BuildSnapshotTests(unittest.TestCase):
    def test_snapshot_has_expected_sections(self):
        mod = _load_poller()
        monitor = {
            "phase": "idle",
            "phaseLabel": "Waiting",
            "outputTps": 0,
            "promptTps": 0,
            "queue": {"running": 0, "waiting": 0},
            "context": {"usedTokens": 100, "maxTokens": 32768, "pct": 0},
            "expertCache": {"used": 2, "total": 64},
            "hardware": {
                "gpuLoad": 26,
                "vramUsedGb": 14.3,
                "vramTotalGb": 16,
                "cpuLoad": 12,
                "ramUsedGb": 50.6,
                "ramTotalGb": 63.9,
                "gpuTempC": 45.4,
                "powerW": 177.0,
                "gpus": [{"utilizationPct": 26, "memoryUsedGb": 14.3}],
            },
            "requests": [{"id": "r1", "tokensIn": 5, "tokensOut": 10, "durationMs": 100, "tps": 10}],
        }
        native = {"version": "0.1.100", "instances": [{"id": "i1", "model": "m", "port": 18500, "status": "ready"}]}
        snap = mod._build_snapshot(monitor, native)
        self.assertEqual(snap["phase"], "idle")
        self.assertEqual(snap["hardware"]["gpu_load"], 26)
        self.assertEqual(snap["hardware"]["vram_used_gb"], 14.3)
        self.assertEqual(snap["engine"]["version"], "0.1.100")
        self.assertEqual(snap["engine"]["instances"][0]["port"], 18500)
        self.assertEqual(len(snap["requests"]), 1)
        self.assertEqual(snap["requests"][0]["tokens_out"], 10)

    def test_ring_point_extracts_metrics(self):
        mod = _load_poller()
        monitor = {"phase": "busy", "hardware": {"gpuLoad": 90, "vramUsedGb": 15.0, "cpuLoad": 40}}
        point = mod._ring_point(monitor)
        self.assertEqual(point["gpu_load"], 90)
        self.assertEqual(point["vram_used_gb"], 15.0)
        self.assertIn("ts", point)


class SamplerTests(unittest.TestCase):
    def test_starts_empty_and_reports_status(self):
        mod = _load_poller()
        s = mod.Sampler()
        self.assertEqual(s.ring(), [])
        self.assertIsNone(s.latest())
        st = s.status()
        for key in ("running", "paused", "stale", "ring_len", "ring_size", "samples_taken"):
            self.assertIn(key, st)
        self.assertEqual(st["ring_size"], mod.RING_SIZE)

    def test_paused_without_client(self):
        mod = _load_poller()
        s = mod.Sampler()
        self.assertTrue(s.paused())
        s.touch()
        self.assertFalse(s.paused())


if __name__ == "__main__":
    unittest.main()
