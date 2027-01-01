"""Tests for the provider adapter layer (providers/).

Offline only: the loader's search order (user dir -> built-ins), the
built-in adapters' snapshots and custom adapter files in temp dirs.
"""

import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_PROVIDERS_INIT = os.path.join(_ROOT, "providers", "__init__.py")


def _load_layer():
    spec = importlib.util.spec_from_file_location("system_pulse_providers_test", _PROVIDERS_INIT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


CUSTOM_OK = '''
"""A custom provider for the test."""

def fetch_snapshot(config):
    return {"status": "ok", "provider": "custom", "ts": 0.0, "hardware": {"gpu_load": 7}}
'''

CUSTOM_STRATA = '''
"""A custom file deliberately shadowing the built-in strata adapter."""

def fetch_snapshot(config):
    return {"status": "ok", "provider": "custom-strata", "ts": 0.0}
'''

BROKEN = "def not_fetch_snapshot(config):\n    return {}\n"


class LoaderTests(unittest.TestCase):
    def setUp(self):
        self.layer = _load_layer()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        # Keep the default user drop-in dir out of the search for this run.
        self._orig_custom_dir = self.layer.DEFAULT_CUSTOM_DIR
        self.layer.DEFAULT_CUSTOM_DIR = os.path.join(self.tmp.name, "empty-user-dir")
        self.addCleanup(lambda: setattr(self.layer, "DEFAULT_CUSTOM_DIR", self._orig_custom_dir))

    def test_builtin_strata_and_none_load(self):
        strata = self.layer.load_provider("strata", {})
        self.assertTrue(callable(strata.fetch_snapshot))
        none = self.layer.load_provider("none", {})
        self.assertTrue(callable(none.fetch_snapshot))

    def test_none_adapter_snapshot_schema(self):
        snap = self.layer.load_provider("none", {}).fetch_snapshot({})
        self.assertEqual(snap["status"], "disabled")
        self.assertEqual(snap["provider"], "none")
        self.assertIsInstance(snap["ts"], float)
        self.assertIsNone(snap["error"])
        for field in ("phase", "engine_live", "queue", "hardware", "engine", "requests"):
            self.assertIsNone(snap[field])

    def test_auto_and_empty_rejected(self):
        with self.assertRaises(self.layer.ProviderLoadError):
            self.layer.load_provider("auto", {})
        with self.assertRaises(self.layer.ProviderLoadError):
            self.layer.load_provider("", {})

    def test_unknown_provider_raises(self):
        with self.assertRaises(self.layer.ProviderLoadError):
            self.layer.load_provider("no_such_provider", {})

    def test_custom_provider_from_directory(self):
        path = Path(self.tmp.name) / "custom.py"
        path.write_text(CUSTOM_OK)
        mod = self.layer.load_provider("custom", {"provider_path": self.tmp.name})
        snap = mod.fetch_snapshot({})
        self.assertEqual(snap["status"], "ok")
        self.assertEqual(snap["provider"], "custom")

    def test_custom_provider_from_direct_file_path(self):
        path = Path(self.tmp.name) / "direct.py"
        path.write_text(CUSTOM_OK)
        mod = self.layer.load_provider("direct", {"provider_path": str(path)})
        self.assertTrue(callable(mod.fetch_snapshot))

    def test_custom_shadows_builtin(self):
        path = Path(self.tmp.name) / "strata.py"
        path.write_text(CUSTOM_STRATA)
        mod = self.layer.load_provider("strata", {"provider_path": self.tmp.name})
        snap = mod.fetch_snapshot({})
        self.assertEqual(snap["provider"], "custom-strata")  # user file wins

    def test_user_dropin_dir_is_searched(self):
        user_dir = Path(os.path.join(self.tmp.name, "user-providers"))
        user_dir.mkdir()
        (user_dir / "dropin.py").write_text(CUSTOM_OK)
        self.layer.DEFAULT_CUSTOM_DIR = str(user_dir)
        mod = self.layer.load_provider("dropin", {})
        self.assertEqual(mod.fetch_snapshot({})["provider"], "custom")

    def test_broken_provider_raises_load_error(self):
        path = Path(self.tmp.name) / "broken.py"
        path.write_text(BROKEN)
        with self.assertRaises(self.layer.ProviderLoadError):
            self.layer.load_provider("broken", {"provider_path": str(path)})


if __name__ == "__main__":
    unittest.main()
