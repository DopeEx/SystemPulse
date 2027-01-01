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
            "conversationCache": {"source": "unavailable"},
            "engine": {"status": "stopped"},
            "hardware": {
                "gpuLoad": 26,
                "vramUsedGb": 14.3,
                "vramTotalGb": 16,
                "cpuLoad": 12,
                "ramUsedGb": 50.6,
                "ramTotalGb": 63.9,
                "gpuTempC": 45.4,
                "powerW": 177.0,
                "pcieRxMbs": 79,
                "diskReadGbs": 0.1,
                "diskWriteMbs": 50,
                "gpus": [
                    {
                        "utilizationPct": 26,
                        "memoryUsedGb": 14.3,
                        "pcieGen": 3,
                        "pcieGenMax": 3,
                        "pcieWidth": 16,
                        "pcieRxMbs": 7828,
                    }
                ],
            },
            "requests": [{"id": "r1", "tokensIn": 5, "tokensOut": 10, "durationMs": 100, "tps": 10}],
        }
        native = {"version": "0.1.100", "instances": [{"id": "i1", "model": "m", "port": 18500, "status": "ready"}]}
        snap = mod._build_snapshot(monitor, native)
        self.assertEqual(snap["phase"], "idle")
        self.assertEqual(snap["hardware"]["gpu_load"], 26)
        self.assertEqual(snap["hardware"]["vram_used_gb"], 14.3)
        self.assertEqual(snap["hardware"]["pcie_rx_mbs"], 79)
        self.assertEqual(snap["hardware"]["gpus"][0]["pcie_gen"], 3)
        self.assertEqual(snap["hardware"]["gpus"][0]["pcie_rx_mbs"], 7828)
        self.assertEqual(snap["engine"]["version"], "0.1.100")
        self.assertEqual(snap["engine"]["instances"][0]["port"], 18500)
        self.assertEqual(snap["engine_status"], "stopped")
        self.assertEqual(snap["conversation_cache"]["source"], "unavailable")
        self.assertIsNone(snap["conversation_cache"]["used"])
        self.assertEqual(len(snap["requests"]), 1)
        self.assertEqual(snap["requests"][0]["tokens_out"], 10)

    def test_ring_point_extracts_metrics(self):
        mod = _load_poller()
        monitor = {
            "phase": "busy",
            "expertCache": {"used": 5, "total": 64},
            "conversationCache": {"used": 12, "total": 40},
            "hardware": {
                "gpuLoad": 90,
                "vramUsedGb": 15.0,
                "cpuLoad": 40,
                "gpuTempC": 60,
                "powerW": 200,
                "pcieRxMbs": 120,
                "diskReadGbs": 0.05,
                "diskWriteMbs": 80,
            },
        }
        point = mod._ring_point(monitor)
        self.assertEqual(point["gpu_load"], 90)
        self.assertEqual(point["vram_used_gb"], 15.0)
        self.assertEqual(point["gpu_temp_c"], 60)
        self.assertEqual(point["power_w"], 200)
        self.assertEqual(point["pcie_rx_mbs"], 120)
        self.assertEqual(point["disk_write_mbs"], 80)
        self.assertEqual(point["expert_cache_used"], 5)
        self.assertEqual(point["conv_cache_used"], 12)
        self.assertIn("ts", point)
        self.assertIsNone(point["output_tps"])  # no engine view → no throughput sample


class EngineLiveTests(unittest.TestCase):
    """The running instance's metrics are the live truth for phase/status/
    caches; the monitor block (which describes the control service's own
    engine and freezes while an instance works) is the fallback."""

    MONITOR = {
        "phase": "idle",
        "phaseLabel": "Waiting for a request",
        "engine": {"status": "stopped"},
        "expertCache": {"used": 0, "total": 64},
        "conversationCache": {"source": "unavailable"},
        "hardware": {},
        "queue": {},
        "context": {},
        "requests": [],
    }

    NATIVE = {
        "version": "0.1.100",
        "instances": [
            {
                "id": "i-idle",
                "model": "m-idle",
                "port": 18501,
                "status": "ready",
                "metrics": {"engine": {}, "live": {"state": "idle"}},
            },
            {
                "id": "i-busy",
                "model": "qwen4-35b",
                "port": 18500,
                "status": "ready",
                "metrics": {
                    "engine": {
                        "expert_slots": 6969,
                        "experts": 10240,
                        "expert_cache_mib": 8186,
                        "max_context": 131072,
                        "version": "0.1.100",
                        "vram_free_mib": 1470,
                    },
                    "live": {
                        "state": "generating",
                        "phase": "writing a tool call",
                        "queued": 0,
                        "tok_s": 100.8,
                        "tok_s_mean": 100.8,
                        "prefill_tok_s_mean": 2697.4,
                        "prompt_tokens": 68820,
                        "generated": 734,
                        "elapsed_s": 9.6,
                    },
                    "conversation_cache": {
                        "enabled": True,
                        "budget_mib": 5888,
                        "slots": 4,
                        "parked": 2,
                        "requests": 500,
                        "requests_reused": 411,
                        "reused_tokens": 35714296,
                        "prompt_tokens": 43322476,
                    },
                },
            },
        ],
    }

    def test_snapshot_prefers_instance_metrics(self):
        mod = _load_poller()
        snap = mod._build_snapshot(self.MONITOR, self.NATIVE)
        self.assertEqual(snap["phase"], "generating")
        self.assertEqual(snap["engine_status"], "ready")
        self.assertTrue(snap["phase_label"].startswith("Generating"))
        self.assertIn("100.8", snap["phase_label"])
        self.assertEqual(snap["expert_cache"], {"source": "engine", "used": 6969, "total": 10240, "mib": 8186})
        cc = snap["conversation_cache"]
        self.assertEqual(cc["source"], "engine")
        self.assertEqual(cc["hit_rate"], 0.822)
        self.assertEqual(cc["reuse_rate"], 0.824)
        self.assertEqual(cc["used"], 35714296)
        self.assertEqual(cc["total"], 43322476)
        self.assertEqual(snap["engine_live"]["prefill_tps"], 2697.4)
        self.assertEqual(snap["engine_live"]["state"], "generating")

    def test_prefers_generating_instance(self):
        mod = _load_poller()
        view = mod._instance_engine_view(mod._pick_instance(self.NATIVE))
        self.assertEqual(view["port"], 18500)

    def test_monitor_fallback_without_instance_metrics(self):
        mod = _load_poller()
        native = {"version": "0.1.100", "instances": [{"id": "i1", "model": "m", "port": 18500, "status": "ready"}]}
        snap = mod._build_snapshot(self.MONITOR, native)
        self.assertEqual(snap["phase"], "idle")
        self.assertEqual(snap["engine_status"], "stopped")
        self.assertEqual(snap["phase_label"], "Waiting for a request")
        self.assertEqual(snap["expert_cache"], {"source": None, "used": 0, "total": 64})
        self.assertEqual(snap["conversation_cache"]["source"], "unavailable")
        self.assertIsNone(snap["engine_live"])

    def test_ring_point_prefers_engine_caches(self):
        mod = _load_poller()
        monitor = {
            "hardware": {"gpuLoad": 90},
            "expertCache": {"used": 0, "total": 64},
            "conversationCache": {"source": "unavailable"},
        }
        view = mod._instance_engine_view(mod._pick_instance(self.NATIVE))
        point = mod._ring_point(monitor, view)
        self.assertEqual(point["expert_cache_used"], 6969)
        self.assertEqual(point["conv_cache_used"], 35714296)
        self.assertEqual(point["conv_cache_total"], 43322476)
        self.assertEqual(point["output_tps"], 100.8)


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
