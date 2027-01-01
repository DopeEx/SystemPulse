# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Aligned the release workflow Python matrix with CI (3.11 and 3.14 instead of 3.12 and 3.13).
- Reworded the README backend description to state that GPU resources stay untouched when idle.

## [1.0.1] - 2027-01-01

### Added

- Marketplace banner `docs/banner.png` (1200×600, 2:1) for the Hermes plugin catalog entry.

### Changed

- Migrated the Python entry point from the legacy `register(ctx)` hook to the `hermes_sdk` plugin API: the module exports an empty `Plugin()` object instead of the no-op hook; dashboard routes and desktop UI are unchanged and no capabilities are added.
- Raised `requires_hermes` from `>=0.22.5` to `>=1.1.0` — the first release shipping `hermes_sdk`; older installs now skip the plugin instead of failing on the SDK import.

## [1.0.0] - 2027-01-01

### Added

- Read-only Strata control-API sampler (`poller.py`) with a 60-sample in-memory ring buffer and idle auto-pause.
- Dashboard REST routes (`dashboard/plugin_api.py`): `GET /system`, `GET /status`, `POST /refresh` under `/api/plugins/system-pulse/`.
- Desktop plugin (`desktop/plugin.js`): live session pane, history page, rail-nav row and command palette entry.
- Hardware UI fed by the Strata poller: five individually toggleable status-bar chips (GPU load, VRAM, CPU load, RAM, engine phase) and a hardware detail section in the live pane with ring-buffer sparklines plus the full Strata readout (temps, power, disk I/O, expert/context caches, engine instances and recent requests).
- Hardware board on the System Pulse page: one tile per Strata metric (GPU load, VRAM, CPU load, RAM, engine status, GPU temp, power, PCIe, disk I/O, expert + conversation cache) with ring-buffer sparklines, rendered directly above the session history table.
- Poller sampling for the PCIe link (rx MB/s plus gen/width per GPU), SSD and CPU temperatures, the Strata conversation cache (with `source: unavailable` normalisation) and the engine process status; the pane's hardware detail section shows the two new rows as well.
- A subtle 12px Tabler icon in front of each of the five footer hardware chip values (GPU card, VRAM stick, CPU chip, RAM stack, engine pulse line) so the chips stay distinguishable at a glance.
- Native session history: the gateway backend serves `GET /history` from the Hermes state store (`/opt/data/state.db`, strictly read-only) — per-session tokens, cache-hit rate, messages, tool calls, API calls, duration and estimated cost, newest activity first (hidden sessions excluded).
- Footer-chip popovers: clicking a status-bar chip opens a compact popover anchored directly above the chip (fixed position, auto height — it hugs its content instead of stretching up the viewport): a ring-buffer sparkline plus the detail rows belonging to the metric (GPU temp/power, engine queue/prefill/version). Hover tooltips carry only the metric's short label — the live value stays in the chip itself, no duplication.
- `show_memory_bars` option (default on) in the plugin's `config_schema` — it sits on the ONE Settings ▸ Plugins ▸ System Pulse page next to the backend knobs, no separate page or switcher: with it on, the VRAM and RAM chips render in the native context-chip style — `~14.5/16.0G [████░░] ~91%` — with it off, the compact `~14.5/16.0G`. The desktop half reads the persisted value through the gateway RPC and re-reads it live when the settings save announces `plugin.system-pulse.settings.changed`.
- Cache readouts with compact units and hit rate — e.g. `37.8M / 46.8M tokens (80.7% · 412/500)` — in the pane's hardware section and the page's hardware board, with a locale-aware decimal separator.
- The poller's ring buffer samples the engine's output throughput (`output_tps`), feeding the engine chip's popover sparkline.
- Swappable inference-provider adapter layer (`providers/`): the built-in `strata` adapter (the previous Strata sampler extracted 1:1 — same endpoints, same snapshot) and the built-in `none` adapter (a clean `disabled` snapshot for setups without a local engine — System Pulse keeps running on session history and native session data). Custom adapters are single Python files in a providers directory, searched first; see `docs/CUSTOM_PROVIDERS.md` for the snapshot contract and a minimal Ollama example.
- `inference_provider` option in the plugin's `config_schema` (env: `SYSTEM_PULSE_INFERENCE_PROVIDER`, default `auto`): `auto` resolves the adapter per poll — `strata` while reachable, else the clean `none` fallback — and re-checks reachability with a short backoff (5 s, doubling per consecutive failure up to a 15 s cap), so a Strata that starts after Hermes is picked up without a restart. `provider_path` (env: `SYSTEM_PULSE_PROVIDER_PATH`) points at the custom-adapter directory.
- Provider status in `/status`: `provider_configured`, the active `provider` (per tick) and `retry_after_s` while `auto` backs off.
- Reproducible screenshot harness (`tools/render-screenshots/`): serves the real `desktop/plugin.js` in a browser against deterministic, anonymised demo data (fixed PRNG seed, `demo-*` session ids, loopback-only server) with minimal React/SDK shims — `node server.mjs` + a 1920×1080 viewport captures `docs/screenshot-dashboard.png` and `docs/screenshot-chips.png`.

### Changed

- The gateway sampler (`poller.py`) is now provider-agnostic: engine sampling moved into the adapter layer, the sampler keeps ring buffer, auto-pause and provider resolution.
- The history page reads System Pulse's own native `/history` route instead of the perf-hud feed; the table and comparison use the native columns (cache, tokens, duration, calls, messages, tools) — per-session TPS/TTFT/tool-time are not recorded in the state store and were dropped.
- Footer chips no longer auto-navigate to the System Pulse page on click; the page stays reachable via sidebar navigation and the command palette.
- The session throughput chip (TPS · cache health) was removed from the status bar — the five Strata hardware chips (GPU, VRAM, CPU, RAM, engine) are the only footer chips now.
- Footer chip order: the five-chip block (engine → GPU → VRAM → CPU → RAM) sits leftmost in the status-bar right slot (orders 1-5, ahead of the native items). In the right-aligned bar only the leftmost item absorbs width changes, so the chips beside it no longer jump between polls.
- The engine chip no longer wraps (`white-space: nowrap`, tabular numerals); its width follows the content — no empty floor-width gap while idle.
- Hardware popovers now carry the ring-buffer sparkline for all four metrics (GPU, VRAM, CPU, RAM), not just the GPU. The VRAM/RAM popover headline is a bar-free one-liner (`14.3/16.0G · 89%`) so it never wraps inside the panel.
- VRAM/RAM chips use the compact native context-chip format: no spaces around the slash and a `~` prefix marking the 5 s sampling interval. The bar and percent ride the native context chip's muted detail tone (`text-muted-foreground/80`); the numbers keep the chip's own colour.
- The CI Python matrix follows the Hermes spec (`>=3.11,<3.15` → 3.11 + 3.14) instead of the EDFlightControl template's versions, and the README now carries the standard status badges (CI, Ruff, Python, license).
- Provider-neutral wording in the manifest and README: the config descriptions and the layout note say "provider" where they mean the adapter layer, not Strata specifically (the `strata` tag stays — the built-in adapter is named after it).

### Fixed

- The session-history page loads again: the `/history` route's lazy import kept its module cache and loader function under the single name `_history`, so the `def` rebound the cache to the function, the import guard never fired, and the route answered 500 (`'function' object has no attribute 'history'`). The cache now lives in `_history_module`, mirroring the `_poller`/`_sampler` pair — and a new `tests/test_plugin_api.py` covers the route wiring that `test_history.py` (standalone module tests) never exercised.
- The plugin module loaded cleanly again: the runtime loader does not export React Query hooks from the SDK; the hardware/history queries now use plain React polling (`useState` + `useEffect` + `setInterval`).
- Engine status, expert cache and conversation cache now track the running instance's live metrics (the same blocks the Strata dashboard reads): the engine chip shows `Generating · <tok/s>` while generating, the expert cache shows the real slot/expert counts and the conversation cache shows prompt-token reuse and hit rate — instead of the frozen control-service monitor block (`Waiting for a request`, `0 / 64`, unavailable).
