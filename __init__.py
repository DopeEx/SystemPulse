"""System Pulse — session telemetry + local Strata hardware monitor.

The Python half is a dashboard-API package: the FastAPI router in
``dashboard/plugin_api.py`` (mounted by the host at
``/api/plugins/system-pulse/``) and the desktop UI in ``desktop/plugin.js``.
Neither half needs agent tools, hooks or middleware, so the SDK declaration
is an empty ``Plugin()`` — the exported object is the plugin's entry point.
The legacy ``register(ctx)`` hook is gone; the host reads this module-level
``plugin`` object instead.
"""

from hermes_sdk import Plugin

plugin = Plugin()
