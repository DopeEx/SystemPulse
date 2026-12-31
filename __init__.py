"""System Pulse — session telemetry + local Strata hardware monitor."""


def register(ctx) -> None:
    """No-op: this plugin is dashboard API routes + desktop UI only.

    The function's presence satisfies the host capability probe. The backend
    routes (dashboard/plugin_api.py, mounted at
    /api/plugins/system-pulse/) load independently of this hook.
    """
