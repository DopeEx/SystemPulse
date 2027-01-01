# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Read-only Strata control-API sampler (`poller.py`) with a 60-sample in-memory
  ring buffer and idle auto-pause.
- Dashboard REST routes (`dashboard/plugin_api.py`): `GET /system`, `GET /status`,
  `POST /refresh` under `/api/plugins/system-pulse/`.
- Desktop plugin (`desktop/plugin.js`): live session pane, history page, rail-nav
  row, command palette entry and a status-bar chip.
- Hardware UI fed by the Strata poller: five individually toggleable status-bar
  chips (GPU load, VRAM, CPU load, RAM, engine phase) and a hardware detail
  section in the live pane with ring-buffer sparklines plus the full Strata
  readout (temps, power, disk I/O, expert/context caches, engine instances and
  recent requests).
- Hardware board on the System Pulse page: one tile per Strata metric (GPU
  load, VRAM, CPU load, RAM, engine status, GPU temp, power, PCIe, disk I/O,
  expert + conversation cache) with ring-buffer sparklines, rendered directly
  above the session history table.
- Poller sampling for the PCIe link (rx MB/s plus gen/width per GPU), SSD and
  CPU temperatures, the Strata conversation cache (with `source: unavailable`
  normalisation) and the engine process status; the pane's hardware detail
  section shows the two new rows as well.
- A subtle 12px Tabler icon in front of each of the five footer hardware chip
  values (GPU card, VRAM stick, CPU chip, RAM stack, engine pulse line) so the
  chips stay distinguishable at a glance.
- Native session history: the gateway backend serves `GET /history` from the
  Hermes state store (`/opt/data/state.db`, strictly read-only) — per-session
  tokens, cache-hit rate, messages, tool calls, API calls, duration and
  estimated cost, newest activity first (hidden sessions excluded).

### Changed

- The history page reads System Pulse's own native `/history` route instead of
  the perf-hud feed; the table and comparison use the native columns (cache,
  tokens, duration, calls, messages, tools) — per-session TPS/TTFT/tool-time
  are not recorded in the state store and were dropped.

### Fixed

- The plugin module loaded cleanly again: the runtime loader does not export
  React Query hooks from the SDK; the hardware/history queries now use plain
  React polling (`useState` + `useEffect` + `setInterval`).
- Engine status, expert cache and conversation cache now track the running
  instance's live metrics (the same blocks the Strata dashboard reads): the
  engine chip shows `Generating · <tok/s>` while generating, the expert cache
  shows the real slot/expert counts and the conversation cache shows
  prompt-token reuse and hit rate — instead of the frozen control-service
  monitor block (`Waiting for a request`, `0 / 64`, unavailable).
