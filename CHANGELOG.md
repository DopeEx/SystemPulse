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
