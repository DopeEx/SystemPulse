"""Smoke tests for the System Pulse sampler.

Offline only: the pure helpers, the adapter layer and the Sampler's
in-memory state are exercised; no request is ever sent to an engine.
Engine snapshot building lives in the provider adapters (providers/),
the sampler (poller.py) is provider-agnostic.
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


def _load_strata(poller_mod):
    """The built-in strata adapter via the poller's own loader — the same
    module the gateway uses."""
    return poller_mod._load_providers_layer().load_provider("strata", {})


class BuildSnapshotTests(unittest.TestCase):
    def test_snapshot_has_expected_sections(self):
        mod = _load_poller()
        strata = _load_strata(mod)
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
        snap = strata._build_snapshot(monitor, native)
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

    def test_fetch_snapshot_wraps_ok_and_error(self):
        # The adapter's fetch_snapshot wraps _build_snapshot with status/provider
        # and never raises: an unreachable engine answers status "error".
        mod = _load_poller()
        strata = _load_strata(mod)
        monitor = {"phase": "idle", "hardware": {"gpuLoad": 10}, "requests": []}
        native = {"version": "0.1.0", "instances": []}
        strata._get_json = lambda url, timeout: monitor if url.endswith("/api/monitor") else native
        snap = strata.fetch_snapshot({"strata_url": "http://example.invalid"})
        self.assertEqual(snap["status"], "ok")
        self.assertEqual(snap["provider"], "strata")
        self.assertIsNone(snap["error"])
        self.assertEqual(snap["hardware"]["gpu_load"], 10)

        def _dead(url, timeout):
            raise ConnectionError("refused")

        strata._get_json = _dead
        snap = strata.fetch_snapshot({"strata_url": "http://example.invalid", "probe_timeout_s": 0.1})
        self.assertEqual(snap["status"], "error")
        self.assertIn("monitor:", snap["error"])
        self.assertIn("native:", snap["error"])
        self.assertIsNone(snap["hardware"])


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
        strata = _load_strata(mod)
        snap = strata._build_snapshot(self.MONITOR, self.NATIVE)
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
        strata = _load_strata(mod)
        view = strata._instance_engine_view(strata._pick_instance(self.NATIVE))
        self.assertEqual(view["port"], 18500)

    def test_monitor_fallback_without_instance_metrics(self):
        mod = _load_poller()
        strata = _load_strata(mod)
        native = {"version": "0.1.100", "instances": [{"id": "i1", "model": "m", "port": 18500, "status": "ready"}]}
        snap = strata._build_snapshot(self.MONITOR, native)
        self.assertEqual(snap["phase"], "idle")
        self.assertEqual(snap["engine_status"], "stopped")
        self.assertEqual(snap["phase_label"], "Waiting for a request")
        self.assertEqual(snap["expert_cache"], {"source": None, "used": 0, "total": 64})
        self.assertEqual(snap["conversation_cache"]["source"], "unavailable")
        self.assertIsNone(snap["engine_live"])


class RingPointTests(unittest.TestCase):
    """The sampler's ring point is derived from the snapshot (provider-
    agnostic): hardware fields, engine-preferred caches and the engine
    sparkline throughput. Every field is optional."""

    def test_ring_point_extracts_metrics(self):
        mod = _load_poller()
        strata = _load_strata(mod)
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
        point = mod._ring_point(strata._build_snapshot(monitor, {}))
        self.assertEqual(point["gpu_load"], 90)
        self.assertEqual(point["vram_used_gb"], 15.0)
        self.assertEqual(point["gpu_temp_c"], 60)
        self.assertEqual(point["power_w"], 200)
        self.assertEqual(point["pcie_rx_mbs"], 120)
        self.assertEqual(point["disk_write_mbs"], 80)
        self.assertEqual(point["expert_cache_used"], 5)
        self.assertEqual(point["conv_cache_used"], 12)
        self.assertIn("ts", point)
        self.assertIsNone(point["output_tps"])  # no engine view -> no throughput sample

    def test_ring_point_prefers_engine_caches(self):
        mod = _load_poller()
        strata = _load_strata(mod)
        monitor = {
            "hardware": {"gpuLoad": 90},
            "expertCache": {"used": 0, "total": 64},
            "conversationCache": {"source": "unavailable"},
        }
        snap = strata._build_snapshot(monitor, EngineLiveTests.NATIVE)
        point = mod._ring_point(snap)
        self.assertEqual(point["expert_cache_used"], 6969)
        self.assertEqual(point["conv_cache_used"], 35714296)
        self.assertEqual(point["conv_cache_total"], 43322476)
        self.assertEqual(point["output_tps"], 100.8)

    def test_disabled_snapshot_yields_empty_point(self):
        mod = _load_poller()
        disabled = {"status": "disabled", "provider": "none", "ts": 0.0}
        point = mod._ring_point(disabled)
        self.assertIsNone(point["gpu_load"])
        self.assertIsNone(point["output_tps"])
        self.assertIsNone(point["expert_cache_used"])


class SamplerTests(unittest.TestCase):
    def test_starts_empty_and_reports_status(self):
        mod = _load_poller()
        s = mod.Sampler()
        self.assertEqual(s.ring(), [])
        self.assertIsNone(s.latest())
        st = s.status()
        for key in (
            "running",
            "paused",
            "stale",
            "ring_len",
            "ring_size",
            "samples_taken",
            "provider_configured",
            "provider",
            "retry_after_s",
        ):
            self.assertIn(key, st)
        self.assertEqual(st["ring_size"], mod.RING_SIZE)

    def test_paused_without_client(self):
        mod = _load_poller()
        s = mod.Sampler()
        self.assertTrue(s.paused())
        s.touch()
        self.assertFalse(s.paused())


class ProviderResolutionTests(unittest.TestCase):
    """The sampler resolves the adapter per tick: 'auto' degrades to the
    clean 'none' snapshot while a strata backoff window is open, and picks
    strata up again as soon as it answers (the Strata-starts-after-Hermes
    case). Explicit names are pinned, no fallback."""

    def _stub_loader(self, fail):
        """Loader standing in for the adapter layer: 'none' always answers
        disabled; any other name answers error or ok per `fail`."""

        def loader(name, config):
            class _Adapter:
                def fetch_snapshot(self, config):
                    if name == "none":
                        return {"status": "disabled", "provider": "none", "ts": 0.0}
                    if fail[0]:
                        return {"status": "error", "provider": name, "ts": 0.0, "error": "down"}
                    return {
                        "status": "ok",
                        "provider": name,
                        "ts": 0.0,
                        "hardware": {"gpu_load": 42},
                        "engine_live": {"output_tps": 1.0},
                    }

            return _Adapter()

        return loader

    def test_auto_degrades_to_disabled_while_offline(self):
        mod = _load_poller()
        fail = [True]
        s = mod.Sampler(provider_loader=self._stub_loader(fail), provider="auto")
        out = s.sample()
        self.assertIsNotNone(out)
        self.assertEqual(out["status"], "disabled")
        self.assertEqual(out["provider"], "none")
        st = s.status()
        self.assertFalse(st["strata_reachable"])
        self.assertIsNotNone(st["last_error"])
        self.assertEqual(st["provider_configured"], "auto")
        self.assertEqual(st["provider"], "none")  # backing off
        self.assertGreater(st["retry_after_s"], 0)

    def test_auto_picks_strata_up_when_it_returns(self):
        mod = _load_poller()
        # Zero-length backoff (read at call time): set BEFORE the failure so
        # the open window expires immediately and the next tick retries.
        saved = (mod.BACKOFF_BASE_S, mod.BACKOFF_CAP_S)
        self.addCleanup(lambda: setattr(mod, "BACKOFF_BASE_S", saved[0]))
        self.addCleanup(lambda: setattr(mod, "BACKOFF_CAP_S", saved[1]))
        mod.BACKOFF_BASE_S = 0.0
        mod.BACKOFF_CAP_S = 0.0
        fail = [True]
        s = mod.Sampler(provider_loader=self._stub_loader(fail), provider="auto")
        s.sample()  # strata down -> backoff window opens
        fail[0] = False
        out = s.sample()  # window over -> retry picks strata up
        self.assertIsNotNone(out)
        self.assertEqual(out["status"], "ok")
        self.assertEqual(out["hardware"]["gpu_load"], 42)
        st = s.status()
        self.assertTrue(st["strata_reachable"])
        self.assertIsNone(st["last_error"])
        self.assertEqual(st["provider"], "strata")
        self.assertIsNone(st["retry_after_s"])
        self.assertGreater(st["ring_len"], 0)
        self.assertEqual(st["samples_taken"], 1)

    def test_explicit_strata_keeps_error_behaviour(self):
        mod = _load_poller()
        fail = [True]
        s = mod.Sampler(provider_loader=self._stub_loader(fail), provider="strata")
        out = s.sample()  # pinned provider: no fallback, latest stays None
        self.assertIsNone(out)
        st = s.status()
        self.assertFalse(st["strata_reachable"])
        self.assertIsNotNone(st["last_error"])
        self.assertEqual(st["provider"], "strata")  # pinned, never flips to none
        self.assertIsNone(st["retry_after_s"])

    def test_explicit_none_is_clean_disabled(self):
        mod = _load_poller()
        s = mod.Sampler(provider_loader=self._stub_loader([False]), provider="none")
        out = s.sample()
        self.assertEqual(out["status"], "disabled")
        st = s.status()
        self.assertIsNone(st["strata_reachable"])  # untouched — no engine asked
        self.assertIsNone(st["last_error"])

    def test_custom_name_routes_to_its_adapter(self):
        mod = _load_poller()
        seen = []

        def loader(name, config):
            seen.append(name)
            return self._stub_loader([False])(name, config)

        s = mod.Sampler(provider_loader=loader, provider="myllama")
        out = s.sample()
        self.assertEqual(out["status"], "ok")
        self.assertEqual(seen, ["myllama"])


if __name__ == "__main__":
    unittest.main()
