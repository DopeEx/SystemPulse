"""Smoke test for the SDK plugin entry (``__init__.py``).

The package migrated from the legacy ``register(ctx)`` hook to the
``hermes_sdk`` plugin API: the module now exports a ``Plugin()`` object
instead of the old no-op hook. CI runs on slim deps without ``hermes_sdk``,
so a minimal stub stands in when the real package is unavailable — the
entry's shape (exports ``plugin``, no ``register``) is identical either way.
"""

import importlib.util
import os
import sys
import types
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_ENTRY = os.path.join(_ROOT, "__init__.py")


def _ensure_sdk():
    """Keep ``__init__.py`` importable without a usable ``hermes_sdk``
    install: the real package when present, otherwise a stub whose
    ``Plugin`` class is inert. The entry under test only constructs the
    object; the stub keeps the import seam identical in both environments."""
    try:
        importlib.import_module("hermes_sdk")
        return
    except ImportError:
        stub = types.ModuleType("hermes_sdk")

        class Plugin:
            """Inert stand-in for the SDK plugin object."""

        stub.Plugin = Plugin
        sys.modules.setdefault("hermes_sdk", stub)
        return stub


class PluginEntryTest(unittest.TestCase):
    def setUp(self):
        _ensure_sdk()

    def load_entry(self):
        """Load the package entry the same way the host does: from file."""
        spec = importlib.util.spec_from_file_location("system_pulse_entry", _ENTRY)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_exports_sdk_plugin_object(self):
        """The migrated entry exposes the SDK plugin object."""
        module = self.load_entry()
        import hermes_sdk

        self.assertTrue(hasattr(module, "plugin"), "SDK entry must export `plugin`")
        self.assertIsInstance(module.plugin, hermes_sdk.Plugin)

    def test_legacy_register_hook_is_gone(self):
        """The deprecated ``register(ctx)`` entry point was removed."""
        module = self.load_entry()
        self.assertFalse(hasattr(module, "register"), "legacy register(ctx) entry point removed")


if __name__ == "__main__":
    unittest.main()
