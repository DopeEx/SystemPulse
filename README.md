[![CI](https://github.com/DopeEx/SystemPulse/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/DopeEx/SystemPulse/actions/workflows/ci.yml)
[![Ruff](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/astral-sh/ruff/main/assets/badge/v2.json)](https://github.com/astral-sh/ruff)
[![Python](https://img.shields.io/badge/dynamic/yaml?url=https%3A%2F%2Fraw.githubusercontent.com%2FDopeEx%2FSystemPulse%2Fmain%2F.github%2Fworkflows%2Fci.yml&query=%24.jobs.checks.strategy.matrix%5B%27python-version%27%5D&label=python&color=blue)](.github/workflows/ci.yml)
[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-blue)](LICENSE)

# System Pulse

System Pulse is a Hermes desktop plugin that brings live session telemetry and
local hardware status into the Hermes Web UI.

- **Status-bar chips** — five individually toggleable chips (GPU load, VRAM,
  CPU load, RAM, engine status), each fed by the local inference engine
  through a swappable provider adapter. Hovering shows a tooltip with the
  live value; clicking opens a popover with a sparkline and detail rows
  instead of navigating away.
- **Detail pane** — GPU temperature, power draw, disk I/O, expert cache,
  conversation cache and recent requests, with mini-sparklines drawn from a
  60-sample in-memory ring buffer.
- **Backend** — a strictly read-only sampler polls the configured provider
  adapter every 5 seconds (auto-pausing when no UI client is active) and
  serves same-origin REST routes. It never wakes, loads or unloads the
  inference engine, so gaming mode stays untouched. With no local inference
  engine available the `none` adapter keeps the plugin alive on session
  history and native session data while the engine/hardware UI hides.
- **Swappable providers** — the built-in `strata` and `none` adapters, plus
  custom adapters as single Python files (e.g. an Ollama readout): see
  [docs/CUSTOM_PROVIDERS.md](docs/CUSTOM_PROVIDERS.md). `auto` (the default)
  re-checks reachability on every poll and degrades cleanly, so a provider
  that starts after Hermes is picked up without a restart.

## Screenshots

Captured at 1920×1080 by the repo's screenshot harness
([`tools/render-screenshots/`](tools/render-screenshots/RENDER.md)), which
renders the real `desktop/plugin.js` against deterministic, anonymised demo
data — no live system involved:

![System Pulse dashboard — hardware board above the session history table](docs/screenshot-dashboard.png)

![Status-bar hardware chips with the VRAM popover open](docs/screenshot-chips.png)

## Layout

- `poller.py`, `providers/`, `dashboard/` — gateway half (provider-agnostic
  sampler + adapter layer + REST routes).
- `desktop/plugin.js` — desktop half (chips, detail pane, history page).
- `docs/CUSTOM_PROVIDERS.md` — the provider adapter contract, the
  built-in adapters and a minimal Ollama example.

## License

Licensed under the Mozilla Public License 2.0 (MPL-2.0). See the [LICENSE](LICENSE) file.
