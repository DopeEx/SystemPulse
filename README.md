# System Pulse

System Pulse is a Hermes desktop plugin that brings live session telemetry and
local hardware status into the Hermes Web UI.

- **Status-bar chips** — five individually toggleable chips (GPU load, VRAM,
  CPU load, RAM, engine status), each fed by the local Strata control API.
- **Detail pane** — GPU temperature, power draw, disk I/O, expert cache,
  conversation cache and recent requests, with mini-sparklines drawn from a
  60-sample in-memory ring buffer.
- **Backend** — a strictly read-only poller samples the Strata control API
  every 5 seconds (auto-pausing when no UI client is active) and serves
  same-origin REST routes. It never wakes, loads or unloads the inference
  engine, so gaming mode stays untouched.

## Layout

- `poller.py`, `dashboard/` — gateway half (read-only Strata sampler + REST routes).
- `desktop/plugin.js` — desktop half (chips, detail pane, history page).

## License

Licensed under the Mozilla Public License 2.0 (MPL-2.0). See the [LICENSE](LICENSE) file.
