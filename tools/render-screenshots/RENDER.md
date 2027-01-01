# Reproducing the docs screenshots

The two screenshots in `docs/` (`screenshot-dashboard.png`, `screenshot-chips.png`)
were rendered from the **real** `desktop/plugin.js` — no mock UI, no screenshots
of a mock. This directory contains a small harness that makes that repeatable.

## What the harness is

- `shims/react.mjs` + `shims/jsx-runtime.mjs` — a minimal React-compatible
  runtime (useState/useEffect/useMemo/useRef/Fragment + jsx) so the plugin's
  plain-ESM UI code runs unmodified in a plain browser.
- `shims/plugin-sdk.mjs` — the `@hermes/plugin-sdk` surface the plugin
  imports (host atoms, RPC, Button/Separator/Tip, i18n, areas), backed by
  demo data only.
- `demo-data.mjs` — deterministic, anonymized demo data: fixed PRNG seed,
  fixed timestamps, `demo-` session ids, loopback URLs. No host names, no
  user paths, no real telemetry.
- `server.mjs` — serves the repo root plus the plugin's two API routes
  (`/api/plugins/system-pulse/system`, `/api/plugins/system-pulse/history`).
- `harness.mjs` + `index.html` — load the real plugin, register its
  contributions, and lay them out like the desktop: history page above,
  five status chips in a footer bar. `window.__openChip(i)` opens a chip's
  metric popover (chip order: engine, gpu, vram, cpu, ram).
- `theme.css` — dark chrome theme mapping the desktop variables and the
  utility classes the plugin uses.
- `capture.mjs` — optional Playwright script that regenerates both PNGs.

## Regenerate

```bash
# with Playwright (needs: npm i -D playwright && npx playwright install chromium)
node tools/render-screenshots/server.mjs 8765 &
node tools/render-screenshots/capture.mjs 8765
```

Without Playwright: start the server as above, open
`http://127.0.0.1:8765/tools/render-screenshots/index.html` in Chromium,
set the viewport to 1920x1080 (deviceScaleFactor 2 for crisp text), screenshot
the page for `screenshot-dashboard.png`, then run `window.__openChip(2)` in
the console and screenshot again for `screenshot-chips.png`.

## Notes

- The data is synthetic and deterministic — the same seed produces the same
  numbers, so re-renders are visually stable.
- The plugin code itself is never modified by the harness; only the import
  specifiers (`react`, `react/jsx-runtime`, `@hermes/plugin-sdk`) are mapped
  via the import map in `index.html`.