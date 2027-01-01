/**
 * Hermes desktop plugin: "System Pulse".
 *
 * Session telemetry + local Strata hardware monitor.
 *
 * Contributions:
 *   1. A live pane in the right column — compact readout of the focused
 *      session's current numbers (native `host.state.focusedUsage` feed).
 *   2. A full page (sidebar nav row + ⌘K command) with the session
 *      history, per-row details and a two-session comparison.
 *   3. Footer status-bar chips — five individually toggleable Strata metrics
 *      (GPU, VRAM, CPU, RAM, engine): hover shows a short label tooltip,
 *      click opens a metric popover (sparkline + detail rows).
 *
 * Data sources:
 *   - live session: NATIVE — the SDK's `host.state.focusedUsage` atom: the
 *     streamed UsageStats of the focused session (TPS, cache-hit rate,
 *     context window, token counters, calls, cost). Fed by the gateway's
 *     `session.usage` frames; no RPC, no polling, follows the user between
 *     tiles. Null on a draft / unresolved session.
 *   - history: NATIVE — this plugin's own gateway backend
 *     `/api/plugins/system-pulse/history` reads the Hermes state store
 *     (`/opt/data/state.db`, sessions table) read-only: per-session tokens,
 *     cache-hit rate, messages, tool calls, API calls, duration and
 *     estimated cost. Per-session TTFT and tool time are not recorded in
 *     the state store and were dropped with the perf-hud transition.
 *   - system/hardware: the plugin's own gateway backend
 *     `/api/plugins/system-pulse/*` polls the local Strata control API
 *     read-only (GPU/VRAM/CPU/RAM/engine + 60-sample ring buffer, auto-pause
 *     when no UI client is active). It feeds the five hardware footer chips,
 *     the pane's hardware detail section and the page's hardware board
 *     (sparklines + full readout).
 *
 * Plain ESM, loaded uncompiled — UI is jsx() calls, not JSX syntax.
 * Only these imports resolve: @hermes/plugin-sdk, react, react/jsx-runtime.
 * After editing: reload the Webapp page, or ⌘K → "Reload desktop plugins".
 */

import {
  host,
  haptic,
  cn,
  Button,
  Separator,
  Tip,
  usePluginI18n,
  useValue,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  PALETTE_AREA,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useState, useMemo, useRef, Fragment } from 'react'

const ID = 'system-pulse' // must match the folder name
const ROUTE = '/system-pulse'
const HISTORY_LIMIT = 50

// ------------------------------------------------------------------ helpers

const num = (value, digits = 1) =>
  value === null || value === undefined || Number.isNaN(Number(value)) ? '—' : Number(value).toFixed(digits)

const int = (value) =>
  value === null || value === undefined ? '—' : Math.round(Number(value)).toLocaleString('en-US')

const pct = (value) =>
  value === null || value === undefined ? '—' : `${Math.round(Number(value))}%`

const tokens = (value) => {
  const n = Number(value || 0)
  if (!n) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

const duration = (ms) => {
  if (ms === null || ms === undefined) return '—'
  const total = Math.max(0, Math.round(Number(ms)))
  if (total < 1000) return `${total} ms`
  const s = total / 1000
  if (s < 60) return `${s.toFixed(1)} s`
  const m = Math.floor(s / 60)
  return `${m}m ${Math.round(s - m * 60)}s`
}

const clock = (ts) => {
  if (!ts) return '—'
  const d = new Date(Number(ts) * 1000)
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

const shortId = (id) => (id ? String(id).slice(0, 8) : '—')

/** Active UI language — the host mirrors it onto <html lang> (i18n context),
 *  so cache readouts can use the right decimal separator ("37,8M" vs "37.8M"). */
const isGerman = () => {
  try {
    return String(document.documentElement.lang || 'en').toLowerCase().startsWith('de')
  } catch {
    return false
  }
}

/** Compact count, locale decimal: 37,8M / 7,0K (de) — 37.8M / 7.0K (en). */
const fmtCompact = (value) => {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  const n = Number(value)
  const dec = isGerman() ? ',' : '.'
  const scaled = (div, suffix) => `${(n / div).toFixed(1).replace('.', dec)}${suffix}`
  if (n >= 1e9) return scaled(1e9, 'B')
  if (n >= 1e6) return scaled(1e6, 'M')
  if (n >= 1e3) return scaled(1e3, 'K')
  return String(Math.round(n))
}

/** Locale percent, one decimal: "80,7 %" (de) — "80.7%" (en). */
const fmtPct = (value) => {
  if (value == null || !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 1) return '—'
  const dec = isGerman() ? ',' : '.'
  const s = (Number(value) * 100).toFixed(1)
  return isGerman() ? `${s.replace('.', dec)} %` : `${s}%`
}

/** Cache readout: compact used/total + hit rate + request hits (the Strata
 *  dashboard's prompt-reuse line), e.g. "37,8M / 46,8M Tok (80,7 % · 412/500)". */
const cacheLine = (cache, unitLabel) => {
  const bits = []
  if (cache.hit_rate != null && Number.isFinite(Number(cache.hit_rate))) bits.push(fmtPct(cache.hit_rate))
  const reqs = Number(cache.requests)
  if (cache.requests != null && Number.isFinite(reqs) && reqs > 0 && Number.isFinite(Number(cache.requests_reused))) {
    bits.push(`${Math.round(Number(cache.requests_reused))}/${Math.round(reqs)}`)
  }
  let line = `${fmtCompact(cache.used)} / ${fmtCompact(cache.total)}`
  if (unitLabel) line += ` ${unitLabel}`
  if (bits.length) line += ` (${bits.join(' · ')})`
  return line
}

// ---------------------------------------------------------- plugin prefs

/** The memory-bar pref rides the plugin.yaml config_schema, so it lives on
 *  the ONE Settings ▸ Plugins ▸ System Pulse page next to the backend knobs
 *  (poll interval, Strata URL, …) — no second settings page, no switcher.
 *  The desktop half reads the persisted value through the gateway RPC and
 *  shares it with the chips via this tiny store: a settings save re-renders
 *  every consumer immediately. */
const prefListeners = new Set()
let showMemoryBars = true // manifest default until the first read lands

const setShowMemoryBars = (value) => {
  const next = Boolean(value)
  if (next === showMemoryBars) return
  showMemoryBars = next
  prefListeners.forEach((fn) => fn(showMemoryBars))
}

/** Pull show_memory_bars from the backend's persisted plugin settings
 *  (`plugins.manage list` -> our row -> settings_schema -> value ?? default).
 *  Best effort: while the gateway is still connecting (or on an older
 *  backend) the read fails silently and the manifest default stays. */
async function refreshMemoryBarsPref() {
  try {
    const result = await host.request('plugins.manage', { action: 'list' })
    const rows = (result && result.plugins) || []
    const row = rows.find((r) => r && (r.key === ID || r.name === ID))
    const schema = (row && row.settings_schema) || []
    const field = schema.find((f) => f && f.key === 'show_memory_bars')
    const raw = field && field.value !== null && field.value !== undefined ? field.value : field ? field.default : true
    setShowMemoryBars(raw)
  } catch {
    // gateway not up yet: keep the manifest default, the event re-read follows
  }
}

function useShowMemoryBars() {
  const [value, setValue] = useState(showMemoryBars)
  useEffect(() => {
    const fn = (v) => setValue(v)
    prefListeners.add(fn)
    return () => {
      prefListeners.delete(fn)
    }
  }, [])
  return value
}

// ---------------------------------------------------------------- data layer

/** Same-origin REST into the System Pulse backend namespace (this plugin's own
 *  gateway routes — hardware snapshot + native session history). The Webapp
 *  fetch rides the sign-in cookie. */
async function systemApi(path) {
  const res = await fetch(`/api/plugins/${ID}${path}`, { credentials: 'same-origin' })
  if (!res.ok) {
    throw new Error(res.status === 401 ? 'auth' : res.status === 404 ? 'missing' : `http-${res.status}`)
  }
  return res.json()
}

/** Minimal polling query — plain React only (useState + useEffect +
 *  setInterval + fetch). The runtime plugin loader cannot resolve the React
 *  Query hooks re-exported by the SDK; importing them here silently took the
 *  whole plugin module down (no nav item, no chips, no pane). */
function usePollingQuery(fetcher, intervalMs) {
  const [state, setState] = useState({ data: null, isError: false })
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const data = await fetcher()
        if (alive) setState({ data, isError: false })
      } catch {
        if (alive) setState((s) => ({ data: s.data, isError: true }))
      }
    }
    load()
    const timer = setInterval(load, intervalMs)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [intervalMs, nonce])
  const refresh = () => setNonce((n) => n + 1)
  return { data: state.data, isError: state.isError, refresh }
}

/** System data (snapshot + ring buffer + poller status) for every hardware
 *  chip and the pane's hardware section; each consumer mounts its own 5 s
 *  interval. The cadence also keeps the backend poller awake: GET /system
 *  touches it, and when no UI client polls any more the poller auto-pauses. */
function useSystemData() {
  const { data, isError } = usePollingQuery(() => systemApi('/system'), 5000)
  const snapshot = (data && data.snapshot) || null
  const samples = (data && data.samples) || []
  const poller = (data && data.poller) || null
  return { snapshot, samples, poller, isError }
}

/** True when the engine/hardware UI should render: a snapshot exists and its
 *  provider is not the cleanly disabled one (the built-in 'none' adapter, or
 *  'auto' while the configured engine is unreachable — then the backend
 *  serves status 'disabled' instead of errors). Individual null metric
 *  fields still render as '—'; only the whole disabled state hides the
 *  chips/section/tiles so no red errors appear. A null snapshot (backend not
 *  reachable yet, or an explicitly pinned provider that never answered)
 *  keeps the previous behaviour. */
const hasHardware = (snapshot) => !snapshot || snapshot.status !== 'disabled'

/** Compact memory readout in the native context-chip style: `~14.5/16.0G`
 *  plus, when the bars pref is on, `[████░░] ~91%` — no spaces around the
 *  slash, `~` marks the value as sampled (5 s poll interval, like the native
 *  chip's estimated-context marker). */
const MEMORY_BAR_WIDTH = 8

/** One-line popover headline for VRAM/RAM: `14.3/16.0G · 89%` — the bar is
 *  deliberately absent so the header never wraps inside the 248 px panel
 *  (the bar belongs to the statusbar chip, not to this popover). */
function popoverMemoryValue(hw, metric) {
  const used = metric === 'vram' ? hw.vram_used_gb : hw.ram_used_gb
  const total = metric === 'vram' ? hw.vram_total_gb : hw.ram_total_gb
  if (used == null) return '—'
  const base = total ? `${num(used)}/${num(total)}G` : `${num(used)}G`
  if (!total) return base
  const pctVal = Math.round(Math.max(0, Math.min(100, (Number(used) / Number(total)) * 100)))
  return `${base} · ${pctVal}%`
}

/** VRAM/RAM chip value in the native context chip's two tones: the numbers
 *  (`~14.3/16.0G`) inherit the chip's own text colour (tertiary, brighter on
 *  hover), while the bar plus percent (` [███████░] ~89%`) ride
 *  `text-muted-foreground/80` — the exact muted tone the native context chip
 *  puts its bar in (the detail span in statusbar-controls.tsx, ~43% ink).
 *  Returns null when the metric has no data. */
function memoryChipParts(hw, metric, showBars) {
  const used = metric === 'vram' ? hw.vram_used_gb : hw.ram_used_gb
  const total = metric === 'vram' ? hw.vram_total_gb : hw.ram_total_gb
  if (used == null) return null
  const base = total ? `~${num(used)}/${num(total)}G` : `~${num(used)}G`
  if (!showBars || !total) return { base, bar: '' }
  const pctVal = Math.max(0, Math.min(100, (Number(used) / Number(total)) * 100))
  const filled = Math.round((pctVal / 100) * MEMORY_BAR_WIDTH)
  return { base, bar: ` [${'█'.repeat(filled)}${'░'.repeat(MEMORY_BAR_WIDTH - filled)}] ~${Math.round(pctVal)}%` }
}

/** Compact one-line value for a hardware chip, derived from the snapshot. */
function chipValue(snapshot, metric, showBars) {
  const hw = (snapshot && snapshot.hardware) || {}
  const engine = (snapshot && snapshot.engine) || {}
  if (metric === 'gpu') {
    return hw.gpu_load == null ? '—' : `${Math.round(Number(hw.gpu_load))}%`
  }
  if (metric === 'cpu') {
    return hw.cpu_load == null ? '—' : `${Math.round(Number(hw.cpu_load))}%`
  }
  if (metric === 'vram' || metric === 'ram') {
    const parts = memoryChipParts(hw, metric, showBars)
    return parts ? (parts.bar ? `${parts.base}${parts.bar}` : parts.base) : '—'
  }
  if (metric === 'engine') {
    const label = snapshot && snapshot.phase_label
    const inst = (engine.instances || [])[0]
    return label || (inst && inst.status) || '—'
  }
  return '—'
}

// ------------------------------------------------------------------- pieces

function Row({ label, value, hint, accent }) {
  return jsxs('div', {
    className: 'flex items-baseline justify-between gap-3 border-b border-(--ui-stroke-secondary) py-1',
    children: [
      jsxs('span', {
        className: cn('text-(--ui-text-tertiary)', hint && 'cursor-help underline decoration-dotted'),
        title: hint || undefined,
        children: label,
      }),
      jsx('span', {
        className: cn('truncate tabular-nums', accent ? 'text-(--ui-accent)' : 'text-(--ui-text-secondary)'),
        children: value,
      }),
    ],
  })
}

function Section({ title, children }) {
  return jsxs('div', {
    className: 'flex flex-col',
    children: [
      jsx('div', {
        className: 'pt-2 text-[0.6875rem] font-medium uppercase tracking-wide text-(--ui-text-quaternary)',
        children: title,
      }),
      ...(Array.isArray(children) ? children : [children]),
    ],
  })
}

/** Dot indicator: amber while the focused chat is working, green when data flows. */
function Dot({ busy, hasData }) {
  return jsx('span', {
    className: cn(
      'inline-block h-1.5 w-1.5 rounded-full',
      busy ? 'bg-(--ui-warning,#fbbf24)' : hasData ? 'bg-(--ui-success,#4ade80)' : 'bg-(--ui-text-quaternary)'
    ),
  })
}

// ------------------------------------------------------------- hardware UI

/** Mini sparkline from the ring buffer: an SVG polyline of the last N samples.
 *  Auto-scales to the data range so small variations stay visible; flat data
 *  renders as a flat line. Pure jsx() SVG — no charting library. */
function Sparkline({ values, width = 110, height = 24, color }) {
  const pts = values.filter((v) => typeof v === 'number' && Number.isFinite(v))
  if (pts.length < 2) {
    return jsx('svg', { width, height, viewBox: `0 0 ${width} ${height}`, className: 'block', children: [] })
  }
  const min = Math.min(...pts)
  const max = Math.max(...pts)
  const range = max - min || 1
  const step = width / (pts.length - 1)
  const d = pts.map((v, i) => `${(i * step).toFixed(1)},${(height - ((v - min) / range) * height).toFixed(1)}`).join(' ')
  return jsx('svg', {
    width,
    height,
    viewBox: `0 0 ${width} ${height}`,
    className: 'block',
    children: [
      jsx('polyline', {
        points: d,
        fill: 'none',
        stroke: color || 'var(--ui-accent, #7c8cf0)',
        strokeWidth: 1.5,
        strokeLinejoin: 'round',
        strokeLinecap: 'round',
      }),
    ],
  })
}

// ------------------------------------------------------------- chip popover

/** Click popover state for a footer chip: opens on click, closes on outside
 *  pointerdown, Escape or resize. The anchor ref doubles as the positioning
 *  source for the fixed-position panel. */
function useChipPopover() {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef(null)
  const panelRef = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (e) => {
      const inAnchor = anchorRef.current && anchorRef.current.contains(e.target)
      const inPanel = panelRef.current && panelRef.current.contains(e.target)
      if (!inAnchor && !inPanel) setOpen(false)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false)
    }
    const onResize = () => setOpen(false)
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
    }
  }, [open])
  return { open, setOpen, anchorRef, panelRef }
}

/** Popover panel: host-styled surface (the pane's own CSS vars), anchored
 *  directly above the clicked chip. `position: fixed` keeps it out of the
 *  statusbar's flow; `top`/`height` stay auto so the box hugs its content
 *  instead of stretching up the viewport. A stale or zero-size anchor rect
 *  falls back to sitting just above the bar, right-aligned. */
function ChipPopoverPanel({ anchorRef, panelRef, children }) {
  const anchor = anchorRef.current
  const rect = anchor && anchor.isConnected ? anchor.getBoundingClientRect() : null
  const width = 248
  const style = {
    position: 'fixed',
    top: 'auto',
    height: 'auto',
    width,
    zIndex: 60,
    borderRadius: 10,
    border: '1px solid var(--ui-stroke-secondary, rgba(255, 255, 255, 0.14))',
    background: 'var(--ui-sidebar-surface-background, #16181d)',
    boxShadow: '0 10px 30px rgba(0, 0, 0, 0.35)',
    padding: '8px 10px',
    ...(rect && rect.height > 0
      ? {
          bottom: Math.max(8, window.innerHeight - rect.top + 6),
          left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
        }
      : { bottom: 36, left: Math.max(8, window.innerWidth - width - 8) }),
  }
  return jsx('div', { ref: panelRef, style, className: 'text-[11px] text-(--ui-text-secondary)', children })
}

/** Popover body for one hardware chip: headline value, ring-buffer sparkline
 *  (every hardware metric gets one) and the detail rows belonging to the
 *  metric (GPU temp/power, engine queue/prefill/version). The VRAM/RAM
 *  headline stays a bar-free one-liner so it never wraps. */
function ChipPopoverBody({ metric, labelKey, snapshot, samples }) {
  const t = usePluginI18n(ID)
  const hw = (snapshot && snapshot.hardware) || {}
  const engine = (snapshot && snapshot.engine_live) || {}
  const value = metric === 'vram' || metric === 'ram' ? popoverMemoryValue(hw, metric) : chipValue(snapshot, metric)
  const rows = []
  const push = (key, val, hint) => rows.push(jsx(Row, { key, label: t(key), value: val, hint }))

  let seriesKey = null
  if (metric === 'gpu') {
    seriesKey = 'gpu_load'
    push('hwTemp', hw.gpu_temp_c == null ? '—' : `${num(hw.gpu_temp_c, 0)} °C${hw.temp_limit_c ? ` / ${num(hw.temp_limit_c, 0)} °C` : ''}`)
    push('hwPower', hw.power_w == null ? '—' : `${num(hw.power_w, 0)} W${hw.power_limit_w ? ` / ${num(hw.power_limit_w, 0)} W` : ''}`)
  } else if (metric === 'vram') {
    seriesKey = 'vram_used_gb'
  } else if (metric === 'cpu') {
    seriesKey = 'cpu_load'
  } else if (metric === 'ram') {
    seriesKey = 'ram_used_gb'
  } else if (metric === 'engine') {
    seriesKey = 'output_tps'
    push('hwQueued', engine.queued == null ? '—' : String(Math.round(Number(engine.queued))))
    push('hwPrefill', engine.prefill_tps == null ? '—' : `${num(engine.prefill_tps)} tok/s`)
    push('hwEngine', engine.version ? String(engine.version) : '—')
  }

  const values = seriesKey ? (samples || []).map((s) => (typeof s[seriesKey] === 'number' ? s[seriesKey] : null)) : []
  return jsxs('div', {
    className: 'flex flex-col gap-1',
    children: [
      jsxs('div', {
        className: 'flex items-baseline justify-between gap-2 pb-1',
        children: [
          jsx('span', { className: 'font-medium text-(--ui-text-secondary)', children: t(labelKey) }),
          jsx('span', { className: 'tabular-nums', children: value }),
        ],
      }),
      ...(values.length >= 2 ? [jsx(Sparkline, { values, width: 228, height: 30 })] : []),
      ...rows,
    ],
  })
}

/** Label + current value + sparkline row for the pane's hardware section. */
function SparkRow({ label, value, values, color }) {
  return jsxs('div', {
    className: 'flex items-center justify-between gap-2 border-b border-(--ui-stroke-secondary) py-1',
    children: [
      jsx('span', { className: 'text-(--ui-text-tertiary)', children: label }),
      jsxs('span', {
        className: 'flex items-center gap-2',
        children: [
          jsx('span', { className: 'tabular-nums text-(--ui-text-secondary)', children: value }),
          jsx(Sparkline, { values, color }),
        ],
      }),
    ],
  })
}

/** Tabler icon paths (the app's own icon family, @tabler/icons-react 3.55),
 *  keyed by chip metric — a subtle 12px anchor so GPU/VRAM/CPU/RAM/Engine read
 *  at a glance even when two values look alike (e.g. GPU 97% vs CPU 97%). */
const CHIP_ICONS = {
  gpu: [
    'M3 4v14',
    'M3 6h17a1 1 0 0 1 1 1v8a1 1 0 0 1 -1 1h-17',
    'M9 13a2 2 0 1 0 0 -4a2 2 0 0 0 0 4',
    'M15 9v4',
    'M18 9v4',
    'M7 16v3h8v-3',
  ],
  vram: [
    'M12 11v2',
    'M16 11v2',
    'M3 7h18a1 1 0 0 1 1 1v1a1 1 0 0 1 -1 1a1 1 0 0 0 -1 1v1a1 1 0 0 0 1 1a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-18a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1a1 1 0 0 1 -1 -1v-1a1 1 0 0 1 1 -1',
    'M8 11v2',
    'M4 17v2',
    'M7 17v2',
    'M10 17v2',
    'M20 17v2',
    'M17 17v2',
    'M13 17v2',
  ],
  cpu: [
    'M5 6a1 1 0 0 1 1 -1h12a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-12a1 1 0 0 1 -1 -1l0 -12',
    'M9 9h6v6h-6l0 -6',
    'M3 10h2',
    'M3 14h2',
    'M10 3v2',
    'M14 3v2',
    'M21 10h-2',
    'M21 14h-2',
    'M14 21v-2',
    'M10 21v-2',
  ],
  ram: [
    'M4 6a8 3 0 1 0 16 0a8 3 0 1 0 -16 0',
    'M4 6v6a8 3 0 0 0 16 0v-6',
    'M4 12v6a8 3 0 0 0 16 0v-6',
  ],
  engine: ['M3 12h4.5l1.5 -6l4 12l2 -9l1.5 3h4.5'],
}

/** Decorative status-bar icon for one chip metric (aria-hidden; the Tip label
 *  carries the meaning). Inherits the chip's text colour, kept subtle. */
function ChipIcon({ metric }) {
  const paths = CHIP_ICONS[metric]
  if (!paths) return null
  return jsx('svg', {
    viewBox: '0 0 24 24',
    width: 12,
    height: 12,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    style: { flexShrink: 0, opacity: 0.7 },
    children: paths.map((d, i) => jsx('path', { d }, String(i))),
  })
}

/** One footer hardware chip: a single Strata metric, compact. Hover shows a
 *  short label tooltip (the live value stays in the chip itself); clicking
 *  opens a popover (sparkline + detail rows) instead of navigating to the
 *  System Pulse page. The engine chip does not wrap — its width simply
 *  follows the content. Registered via `data` (id + toggleLabel + render)
 *  so each chip opts into
 *  the statusbar right-click show/hide menu. */
function HardwareChip({ metric, labelKey }) {
  const t = usePluginI18n(ID)
  const { snapshot, samples } = useSystemData()
  const showBars = useShowMemoryBars()
  const { open, setOpen, anchorRef, panelRef } = useChipPopover()
  // No inference provider active (none adapter, or auto while the engine is
  // offline): the chip stays hidden instead of showing dashes or red errors.
  if (!hasHardware(snapshot)) return null
  const hw = (snapshot && snapshot.hardware) || {}
  const value = chipValue(snapshot, metric, showBars)
  // VRAM/RAM ride the native context chip's two tones: numbers in the chip's
  // own colour, bar + percent in the muted detail tone (no data -> plain value).
  const mem = metric === 'vram' || metric === 'ram' ? memoryChipParts(hw, metric, showBars) : null
  const label = t(labelKey)
  return jsx(Fragment, {
    children: [
      jsx(Tip, {
        key: 'tip',
        label: label,
        children: jsx('button', {
          ref: anchorRef,
          className: cn(
            'inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem] tabular-nums transition-colors',
            'text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground'
          ),
          type: 'button',
          'aria-haspopup': true,
          ...(metric === 'engine' ? { style: { whiteSpace: 'nowrap' } } : {}),
          onClick: () => {
            haptic('tap')
            setOpen(!open)
          },
          children: mem
            ? [
                jsx(ChipIcon, { metric }),
                jsx('span', { children: mem.base }),
                ...(mem.bar ? [jsx('span', { className: 'text-muted-foreground/80', children: mem.bar })] : []),
              ]
            : [jsx(ChipIcon, { metric }), value],
        }),
      }),
      ...(open
        ? [
            jsx(ChipPopoverPanel, {
              key: 'popover',
              anchorRef,
              panelRef,
              children: jsx(ChipPopoverBody, { metric, labelKey, snapshot, samples }),
            }),
          ]
        : []),
    ],
  })
}

/** Hardware detail section for the pane: ring-buffer sparklines plus the rest
 *  of the Strata readout (temps, power, disk I/O, caches, engine, requests). */
function HardwareSection({ t }) {
  const { snapshot, samples, poller, isError } = useSystemData()
  // No inference provider active: the whole hardware section hides (session
  // data above/below keeps working) instead of showing dashes + red errors.
  if (!hasHardware(snapshot)) return null
  const hw = (snapshot && snapshot.hardware) || {}
  const engine = (snapshot && snapshot.engine) || {}
  const gpu0 = (hw.gpus || [])[0] || {}
  const conv = snapshot && snapshot.conversation_cache
  const reachable = poller && poller.strata_reachable

  const series = {
    gpu: samples.map((s) => s.gpu_load),
    vram: samples.map((s) => s.vram_used_gb),
    cpu: samples.map((s) => s.cpu_load),
    ram: samples.map((s) => s.ram_used_gb),
  }

  const sparkRows = [
    [t('chipGpu'), hw.gpu_load == null ? '—' : `${Math.round(Number(hw.gpu_load))}%`, series.gpu],
    [t('chipVram'), hw.vram_used_gb == null ? '—' : `${num(hw.vram_used_gb)}G`, series.vram],
    [t('chipCpu'), hw.cpu_load == null ? '—' : `${Math.round(Number(hw.cpu_load))}%`, series.cpu],
    [t('chipRam'), hw.ram_used_gb == null ? '—' : `${num(hw.ram_used_gb)}G`, series.ram],
  ]

  const detailRows = [
    [t('hwTemp'), hw.gpu_temp_c == null ? '—' : `${num(hw.gpu_temp_c, 0)} °C${hw.temp_limit_c ? ` / ${num(hw.temp_limit_c, 0)} °C` : ''}`],
    [t('hwPower'), hw.power_w == null ? '—' : `${num(hw.power_w, 0)} W${hw.power_limit_w ? ` / ${num(hw.power_limit_w, 0)} W` : ''}`],
    [
      t('hwDisk'),
      hw.disk_read_gbs == null && hw.disk_write_mbs == null
        ? '—'
        : `${num(hw.disk_read_gbs)} R / ${num(hw.disk_write_mbs)} W MB/s`,
    ],
    [t('hwPcie'), hw.pcie_rx_mbs == null ? '—' : `${num(hw.pcie_rx_mbs, 0)} MB/s${pcieSuffix(gpu0)}`],
    [
      t('hwExpertCache'),
      snapshot && snapshot.expert_cache && snapshot.expert_cache.total
        ? cacheLine(snapshot.expert_cache)
        : '—',
    ],
    [
      t('hwConvCache'),
      conv && (conv.used != null || conv.total != null)
        ? cacheLine(conv, t('convCacheUnit'))
        : conv && conv.source === 'unavailable'
          ? t('convUnavailable')
          : '—',
    ],
    [
      t('hwContext'),
      snapshot && snapshot.context && snapshot.context.max
        ? `${tokens(snapshot.context.used)} / ${tokens(snapshot.context.max)} (${pct(snapshot.context.pct)})`
        : '—',
    ],
    [t('hwEngine'), engine.version ? `${engine.version}${engine.summary ? ` · ${engine.summary}` : ''}` : '—'],
    [
      t('hwInstances'),
      (engine.instances || []).length
        ? engine.instances.map((i) => `${i.model || i.id || '—'}:${i.status || i.phase || '?'}`).join(', ')
        : '—',
    ],
  ]

  const requests = (snapshot && snapshot.requests) || []
  const requestLines = requests.slice(0, 5).map((r) =>
    jsxs('div', {
      className: 'flex items-baseline justify-between gap-2 tabular-nums',
      children: [
        jsx('span', { className: 'text-(--ui-text-tertiary)', children: `${r.state || '?'} · ${tokens(r.tokens_in)}→${tokens(r.tokens_out)}` }),
        jsx('span', { className: 'text-(--ui-text-secondary)', children: `${num(r.tps)} t/s · ${duration(r.duration_ms)}` }),
      ],
    })
  )

  return jsxs('div', {
    className: 'flex flex-col gap-1',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-2 pt-2',
        children: [
          jsx('span', {
            className: 'text-[0.6875rem] font-medium uppercase tracking-wide text-(--ui-text-quaternary)',
            children: t('secHardware'),
          }),
          jsx('span', {
            className: cn(
              'text-[0.6875rem] tabular-nums',
              reachable ? 'text-(--ui-success,#4ade80)' : isError ? 'text-(--ui-danger,#f87171)' : 'text-(--ui-warning,#fbbf24)'
            ),
            children: poller
              ? poller.paused
                ? t('pollerPaused')
                : `${poller.ring_len}/${poller.ring_size} · ${poller.interval_s}s`
              : '—',
          }),
        ],
      }),
      ...(sparkRows.map(([label, value, values]) => jsx(SparkRow, { label, value, values }))),
      ...(detailRows.map(([label, value]) =>
        jsxs('div', {
          className: 'flex items-baseline justify-between gap-3 border-b border-(--ui-stroke-secondary) py-1',
          children: [
            jsx('span', { className: 'text-(--ui-text-tertiary)', children: label }),
            jsx('span', { className: 'truncate tabular-nums text-(--ui-text-secondary)', children: value }),
          ],
        })
      )),
      ...(requestLines.length ? [jsx(Section, { title: t('hwRecentRequests'), children: requestLines })] : []),
      ...(poller && poller.last_error
        ? [jsx('div', { className: 'text-(--ui-danger,#f87171)', children: poller.last_error })]
        : []),
    ],
  })
}

/** ' · Gen 3 x16'-style suffix for a PCIe value, from the first GPU block. */
function pcieSuffix(gpu) {
  if (!gpu || !gpu.pcie_gen) return ''
  const gen = gpu.pcie_gen_max && gpu.pcie_gen_max !== gpu.pcie_gen ? `${gpu.pcie_gen}/${gpu.pcie_gen_max}` : String(gpu.pcie_gen)
  return gpu.pcie_width ? ` · Gen ${gen} x${gpu.pcie_width}` : ` · Gen ${gen}`
}

/** One tile of the page's hardware board: label + current value + one or more
 *  ring-buffer sparklines (stacked when several series are given). */
function HardwareTile({ label, value, series, hint }) {
  return jsxs('div', {
    className: 'flex flex-col gap-1 border border-(--ui-stroke-secondary) p-2',
    children: [
      jsxs('div', {
        className: 'flex items-baseline justify-between gap-2',
        children: [
          jsx('span', {
            className: 'text-[0.6875rem] font-medium uppercase tracking-wide text-(--ui-text-quaternary)',
            children: label,
          }),
          jsx('span', {
            className: 'truncate tabular-nums text-(--ui-text-secondary)',
            title: value,
            children: value,
          }),
        ],
      }),
      ...(series.length
        ? [
            jsxs('div', {
              className: 'flex flex-col gap-0.5',
              children: series.map((values) => jsx(Sparkline, { values, width: 140, height: 22 })),
            }),
          ]
        : []),
      ...(hint ? [jsx('div', { className: 'text-[0.625rem] text-(--ui-text-quaternary)', children: hint })] : []),
    ],
  })
}

/** Hardware board above the session table on the System Pulse page: one tile
 *  per Strata metric (GPU load, VRAM, CPU load, RAM, engine status, GPU temp,
 *  power, PCIe, disk I/O, expert + conversation cache), each with a
 *  ring-buffer sparkline. The 5 s poll also keeps the backend sampler awake. */
function HardwareBoard({ t }) {
  const { snapshot, samples, poller, isError } = useSystemData()
  // No inference provider active: the board hides and the page keeps the
  // native session history instead of showing dashes + red errors.
  if (!hasHardware(snapshot)) return null
  const hw = (snapshot && snapshot.hardware) || {}
  const engine = (snapshot && snapshot.engine) || {}
  const gpu0 = (hw.gpus || [])[0] || {}
  const conv = snapshot && snapshot.conversation_cache
  const expert = snapshot && snapshot.expert_cache
  const reachable = poller && poller.strata_reachable

  const series = (key, scale = 1) => samples.map((s) => (typeof s[key] === 'number' ? s[key] * scale : null))

  const convValue =
    conv && (conv.used != null || conv.total != null)
      ? cacheLine(conv, t('convCacheUnit'))
      : conv && conv.source === 'unavailable'
        ? t('convUnavailable')
        : '—'

  const expertValue = expert && expert.total ? cacheLine(expert) : '—'
  const engineHint = [snapshot && snapshot.phase_label, engine.version, snapshot && snapshot.engine_status].filter(Boolean).join(' · ') || undefined

  const tiles = [
    { label: t('chipGpu'), value: hw.gpu_load == null ? '—' : `${Math.round(Number(hw.gpu_load))}%`, series: [series('gpu_load')] },
    {
      label: t('chipVram'),
      value: hw.vram_used_gb == null ? '—' : hw.vram_total_gb ? `${num(hw.vram_used_gb)} / ${num(hw.vram_total_gb)} G` : `${num(hw.vram_used_gb)} G`,
      series: [series('vram_used_gb')],
    },
    { label: t('chipCpu'), value: hw.cpu_load == null ? '—' : `${Math.round(Number(hw.cpu_load))}%`, series: [series('cpu_load')] },
    {
      label: t('chipRam'),
      value: hw.ram_used_gb == null ? '—' : hw.ram_total_gb ? `${num(hw.ram_used_gb)} / ${num(hw.ram_total_gb)} G` : `${num(hw.ram_used_gb)} G`,
      series: [series('ram_used_gb')],
    },
    {
      label: t('hwEngineStatus'),
      value: (snapshot && snapshot.phase) || '—',
      series: [],
      hint: engineHint,
    },
    {
      label: t('hwTemp'),
      value: hw.gpu_temp_c == null ? '—' : `${num(hw.gpu_temp_c, 0)} °C${hw.temp_limit_c ? ` / ${num(hw.temp_limit_c, 0)} °C` : ''}`,
      series: [series('gpu_temp_c')],
    },
    {
      label: t('hwPower'),
      value: hw.power_w == null ? '—' : `${num(hw.power_w, 0)} W${hw.power_limit_w ? ` / ${num(hw.power_limit_w, 0)} W` : ''}`,
      series: [series('power_w')],
    },
    {
      label: t('hwPcie'),
      value: hw.pcie_rx_mbs == null ? '—' : `${num(hw.pcie_rx_mbs, 0)} MB/s${pcieSuffix(gpu0)}`,
      series: [series('pcie_rx_mbs')],
    },
    {
      label: t('hwDisk'),
      value:
        hw.disk_read_gbs == null && hw.disk_write_mbs == null
          ? '—'
          : `${num(hw.disk_read_gbs * 1000, 1)} MB/s R · ${num(hw.disk_write_mbs, 1)} MB/s W`,
      series: [series('disk_read_gbs', 1000), series('disk_write_mbs')],
    },
    { label: t('hwExpertCache'), value: expertValue, series: [series('expert_cache_used')] },
    { label: t('hwConvCache'), value: convValue, series: [series('conv_cache_used')] },
  ]

  return jsxs('div', {
    className: 'flex flex-col gap-2 border border-(--ui-stroke-secondary) p-2',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-2',
        children: [
          jsx('span', {
            className: 'text-[0.6875rem] font-medium uppercase tracking-wide text-(--ui-text-quaternary)',
            children: t('secHardware'),
          }),
          jsx('span', {
            className: cn(
              'text-[0.6875rem] tabular-nums',
              reachable ? 'text-(--ui-success,#4ade80)' : isError ? 'text-(--ui-danger,#f87171)' : 'text-(--ui-warning,#fbbf24)'
            ),
            children: poller
              ? poller.paused
                ? t('pollerPaused')
                : `${poller.ring_len}/${poller.ring_size} · ${poller.interval_s}s`
              : '—',
          }),
        ],
      }),
      // auto-fill grid: no Tailwind breakpoint variants needed (the plugin is
      // not part of the app's build), tiles flow 2..n columns with width.
      jsx('div', {
        className: 'grid gap-2',
        style: { gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))' },
        children: tiles.map((tile) => jsx(HardwareTile, tile)),
      }),
      ...(poller && poller.last_error ? [jsx('div', { className: 'text-(--ui-danger,#f87171)', children: poller.last_error })] : []),
    ],
  })
}

// ------------------------------------------------------------------- pane

function LivePane() {
  const t = usePluginI18n(ID)
  // NATIVE source: the streamed UsageStats atom of the focused session —
  // live (session.usage frames), focus-following, no RPC/polling of our own.
  const usage = useValue(host.state.focusedUsage)
  const busy = useValue(host.state.busy)
  const model = useValue(host.state.model)

  const u = usage || {}
  const hasData = Boolean(usage)

  return jsxs('div', {
    className: 'flex h-full flex-col gap-1 overflow-auto p-3 text-xs',
    children: [
      // header: title + busy/data dot + focused model
      jsxs('div', {
        className: 'flex items-center justify-between gap-2 pb-1',
        children: [
          jsx('span', { className: 'font-medium text-(--ui-text-secondary)', children: t('paneTitle') }),
          jsxs('span', {
            className: 'flex items-center gap-1.5 text-(--ui-text-quaternary)',
            children: [jsx(Dot, { busy, hasData }), jsx('span', { className: 'max-w-[12em] truncate', children: model || '—' })],
          }),
        ],
      }),

      hasData
        ? null
        : jsx('div', { className: 'py-1 text-(--ui-text-quaternary)', children: t('waiting') }),

      jsx(Section, {
        title: t('secThroughput'),
        children: [
          jsx(Row, { label: t('tps'), value: `${num(u.avg_tps)} t/s`, accent: true }),
          jsx(Row, { label: t('latency'), value: u.avg_latency_s != null ? `${num(u.avg_latency_s)} s` : '—', hint: t('latencyHint') }),
          jsx(Row, { label: t('cacheHit'), value: pct(u.cache_hit_pct), hint: t('cacheHitHint') }),
        ],
      }),

      jsx(Section, {
        title: t('secContext'),
        children: [
          jsx(Row, {
            label: t('context'),
            value: u.context_percent != null ? `${Math.round(Number(u.context_percent))} %` : '—',
            accent: true,
            hint: t('contextHint'),
          }),
          ...(u.context_used != null && u.context_max != null
            ? [jsx(Row, { label: t('contextUsed'), value: `${tokens(u.context_used)} / ${tokens(u.context_max)}` })]
            : []),
          jsx(Row, { label: t('compressions'), value: int(u.compressions) }),
        ],
      }),

      jsx(Section, {
        title: t('secTokens'),
        children: [
          jsx(Row, { label: t('tokensIn'), value: tokens(u.input) }),
          jsx(Row, { label: t('tokensOut'), value: tokens(u.output) }),
          jsx(Row, { label: t('tokensTotal'), value: tokens(u.total) }),
        ],
      }),

      jsx(Section, {
        title: t('secCalls'),
        children: [
          jsx(Row, { label: t('llmCalls'), value: int(u.calls) }),
          jsx(Row, { label: t('cost'), value: u.cost_usd != null ? `$${num(u.cost_usd, 2)}` : '—' }),
        ],
      }),

      // Hardware detail: Strata readout + ring-buffer sparklines (this plugin's
      // own backend poller; the 5 s poll also keeps the backend sampler awake).
      jsx(HardwareSection, { t }),

      jsx(Separator, { className: 'my-1' }),
      jsx('div', {
        className: 'text-(--ui-text-quaternary)',
        children: t('sourceNote'),
      }),
    ],
  })
}

// ------------------------------------------------------------------- page

/** Metric bias for the comparison: 'up' = higher is better, 'down' = lower is better. */
const METRIC_BIAS = {
  cache_hit_pct: 'up',
  output_tokens: 'neutral',
  duration_ms: 'neutral',
  api_call_count: 'neutral',
  message_count: 'neutral',
  tool_call_count: 'neutral',
}

const COMPARE_METRICS = [
  ['cache_hit_pct', 'cacheHit'],
  ['input_tokens', 'tokensIn'],
  ['output_tokens', 'tokensOut'],
  ['duration_ms', 'colDuration'],
  ['api_call_count', 'colCalls'],
  ['message_count', 'colMessages'],
  ['tool_call_count', 'colTools'],
]

function fmtMetric(key, value) {
  if (key === 'cache_hit_pct') return pct(value)
  if (key === 'duration_ms') return duration(value)
  if (key === 'input_tokens' || key === 'output_tokens') return tokens(value)
  return int(value)
}

function HistoryPage() {
  const t = usePluginI18n(ID)

  const { data, isError, refresh } = usePollingQuery(() => systemApi(`/history?limit=${HISTORY_LIMIT}`), 30_000)

  const [sortKey, setSortKey] = useState('updated_at')
  const [sortDir, setSortDir] = useState(-1) // -1 = descending
  const [selected, setSelected] = useState([]) // up to two session ids, click order kept

  const rows = useMemo(() => {
    const list = [...((data && data.sessions) || [])]
    const val = (r) => {
      const v = r[sortKey]
      return typeof v === 'number' ? v : -Infinity
    }
    return list.sort((a, b) => (val(a) - val(b)) * sortDir)
  }, [data, sortKey, sortDir])

  const toggleSort = (key) => {
    if (key === sortKey) setSortDir((d) => -d)
    else {
      setSortKey(key)
      setSortDir(-1)
    }
  }

  const toggleSelect = (id) => {
    setSelected((sel) => {
      if (sel.includes(id)) return sel.filter((x) => x !== id)
      return [...sel, id].slice(-2)
    })
  }

  const selectedRows = rows.filter((r) => selected.includes(r.session_id))
  const store = data && data.store

  // header: title + refresh + store note
  const header = jsxs('div', {
    className: 'flex flex-wrap items-center justify-between gap-2',
    children: [
      jsx('span', { className: 'font-medium text-(--ui-text-secondary)', children: t('pageTitle') }),
      jsxs('div', {
        className: 'flex items-center gap-2 text-(--ui-text-quaternary)',
        children: [
          store
            ? jsx('span', {
                className: 'tabular-nums',
                title: store.path ? `History: ${store.path}` : undefined,
                children: t('storeNote', `${store.sessions}/${store.max_sessions}`),
              })
            : null,
          store && store.last_error
            ? jsx('span', { className: 'text-(--ui-warning,#fbbf24)', children: store.last_error })
            : null,
          jsx(Button, {
            variant: 'ghost',
            size: 'sm',
            onClick: () => refresh(),
            children: t('refresh'),
          }),
        ],
      }),
    ],
  })

  const body = isError
    ? jsx('div', { className: 'py-2 text-(--ui-danger,#f87171)', children: t('errorLoad') })
    : rows.length === 0
      ? jsx('div', { className: 'py-2 text-(--ui-text-quaternary)', children: t('emptyHint') })
      : jsx(HistoryTable, {
          t,
          rows,
          sortKey,
          sortDir,
          toggleSort,
          selected,
          toggleSelect,
        })

  const compare = selectedRows.length === 2 ? jsx(ComparePanel, { t, rows: selectedRows }) : null
  const detail = selectedRows.length >= 1 ? jsx(DetailPanel, { t, row: selectedRows[selectedRows.length - 1] }) : null

  return jsxs('div', {
    className: 'flex h-full flex-col gap-3 overflow-hidden p-4 text-xs',
    children: [
      header,
      // Hardware board: Strata tiles + ring-buffer sparklines, directly above
      // the session table (its 5 s poll also keeps the backend sampler awake).
      jsx(HardwareBoard, { t }),
      jsx('div', {
        className: 'flex-1 overflow-auto',
        children: [
          body,
          jsx('div', {
            className: 'pt-2 text-(--ui-text-quaternary)',
            children: selected.length === 1 ? t('selectHint') : selected.length === 0 ? t('selectHintNone') : '',
          }),
        ],
      }),
      compare,
      detail,
    ],
  })
}

function HistoryTable({ t, rows, sortKey, sortDir, toggleSort, selected, toggleSelect }) {
  const cell = (key, label) =>
    jsxs('th', {
      className: cn(
        'cursor-pointer select-none whitespace-nowrap px-2 py-1 font-medium',
        sortKey === key ? 'text-(--ui-accent)' : 'text-(--ui-text-tertiary)',
        'hover:text-foreground'
      ),
      onClick: () => toggleSort(key),
      children: [label, sortKey === key ? (sortDir === -1 ? ' ▼' : ' ▲') : ''],
    })

  const headerRow = jsxs('tr', {
    className: 'border-b border-(--ui-stroke-secondary)',
    children: [
      cell('updated_at', t('colStarted')),
      jsx('th', { className: 'px-2 py-1 font-medium text-(--ui-text-tertiary)', children: t('colModel') }),
      cell('cache_hit_pct', t('colCache')),
      jsx('th', { className: 'px-2 py-1 font-medium text-(--ui-text-tertiary)', children: t('colTokens') }),
      cell('duration_ms', t('colDuration')),
      cell('api_call_count', t('colCalls')),
      cell('message_count', t('colMessages')),
      cell('tool_call_count', t('colTools')),
    ],
  })

  const bodyRows = rows.map((r) => {
    const isSel = selected.includes(r.session_id)
    return jsxs('tr', {
      className: cn(
        'cursor-pointer border-b border-(--ui-stroke-secondary) hover:bg-(--chrome-action-hover)',
        isSel && 'bg-(--chrome-action-hover)'
      ),
      onClick: () => toggleSelect(r.session_id),
      title: r.session_id,
      children: [
        jsx('td', {
          className: cn('whitespace-nowrap px-2 py-1 tabular-nums', isSel ? 'text-(--ui-accent)' : 'text-(--ui-text-secondary)'),
          children: shortId(r.session_id),
        }),
        jsx('td', { className: 'max-w-[14em] truncate px-2 py-1 text-(--ui-text-secondary)', children: r.model || '—' }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: fmtMetric('cache_hit_pct', r.cache_hit_pct) }),
        jsx('td', { className: 'whitespace-nowrap px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: `${tokens(r.input_tokens)} → ${tokens(r.output_tokens)}` }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: fmtMetric('duration_ms', r.duration_ms) }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: int(r.api_call_count) }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: int(r.message_count) }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: int(r.tool_call_count) }),
      ],
    })
  })

  return jsxs('table', {
    className: 'w-full text-left text-xs',
    children: [jsx('thead', { children: headerRow }), jsx('tbody', { children: bodyRows })],
  })
}

function DetailPanel({ t, row }) {
  const fields = [
    [t('colSession'), row.session_id || '—'],
    [t('colModel'), row.model || '—'],
    ['Provider', row.provider || '—'],
    [t('colStarted'), clock(row.started_at)],
    [t('lastActivity'), clock(row.updated_at)],
    [t('colDuration'), duration(row.duration_ms)],
    [t('colCache'), pct(row.cache_hit_pct)],
    [t('tokensIn'), tokens(row.input_tokens)],
    [t('tokensOut'), tokens(row.output_tokens)],
    [t('tokensReasoning'), tokens(row.reasoning_tokens)],
    [t('colCalls'), int(row.api_call_count)],
    [t('colMessages'), int(row.message_count)],
    [t('colTools'), int(row.tool_call_count)],
    [t('cost'), row.cost_usd != null ? `$${num(row.cost_usd, 2)}` : '—'],
  ]

  return jsxs('div', {
    className: 'flex flex-col gap-1 border border-(--ui-stroke-secondary) p-2',
    children: [
      jsx('div', {
        className: 'text-[0.6875rem] font-medium uppercase tracking-wide text-(--ui-text-quaternary)',
        children: t('detailTitle'),
      }),
      jsx('div', {
        className: 'grid grid-cols-2 gap-x-4 gap-y-0.5 tabular-nums',
        children: fields.map(([label, value]) =>
          jsxs('div', {
            className: 'flex items-baseline justify-between gap-2',
            children: [
              jsx('span', { className: 'text-(--ui-text-tertiary)', children: label }),
              jsx('span', { className: 'truncate text-(--ui-text-secondary)', children: value }),
            ],
          })
        ),
      }),
    ],
  })
}

function ComparePanel({ t, rows }) {
  const [a, b] = rows // click order kept: A first, B second

  const deltaColor = (key, delta) => {
    const bias = METRIC_BIAS[key] || 'neutral'
    if (bias === 'neutral' || delta === 0) return 'text-(--ui-text-quaternary)'
    const good = bias === 'up' ? delta > 0 : delta < 0
    return good ? 'text-(--ui-success,#4ade80)' : 'text-(--ui-danger,#f87171)'
  }

  const metricRows = COMPARE_METRICS.map(([key, labelKey]) => {
    const av = Number(a[key]) || 0
    const bv = Number(b[key]) || 0
    const delta = bv - av
    return jsxs('div', {
      className: 'flex items-baseline justify-between gap-2 border-b border-(--ui-stroke-secondary) py-1',
      children: [
        jsx('span', { className: 'text-(--ui-text-tertiary)', children: t(labelKey) }),
        jsxs('span', {
          className: 'flex items-baseline gap-2 tabular-nums',
          children: [
            jsx('span', { className: 'text-(--ui-text-secondary)', children: fmtMetric(key, a[key]) }),
            jsx('span', { className: 'text-(--ui-text-quaternary)', children: '→' }),
            jsx('span', { className: 'text-(--ui-text-secondary)', children: fmtMetric(key, b[key]) }),
            jsx('span', {
              className: cn('tabular-nums', deltaColor(key, delta)),
              children: `${delta > 0 ? '+' : ''}${fmtMetric(key, delta)}`,
            }),
          ],
        }),
      ],
    })
  })

  const columnHeader = (row) =>
    jsxs('div', {
      className: 'flex items-center gap-1.5 text-(--ui-text-quaternary)',
      children: [jsx('span', { className: 'font-medium text-(--ui-text-secondary)', children: row.model || '—' }), jsx('span', { children: shortId(row.session_id) })],
    })

  return jsxs('div', {
    className: 'flex flex-col gap-1 border border-(--ui-stroke-secondary) p-2',
    children: [
      jsx('div', {
        className: 'text-[0.6875rem] font-medium uppercase tracking-wide text-(--ui-text-quaternary)',
        children: t('compareTitle'),
      }),
      jsxs('div', {
        className: 'flex justify-between gap-2',
        children: [columnHeader(a), columnHeader(b)],
      }),
      ...metricRows,
    ],
  })
}

// ------------------------------------------------------------------ contract

// ---------------------------------------------------------------- status chip

export default {
  id: ID, // must match the folder name
  name: 'System Pulse',
  description:
    'Session performance pane (native feed), Strata system-monitor backend, native session history/comparison page (state.db).',

  register(ctx) {
    ctx.i18n.register({
      en: {
        paneTitle: 'System Pulse',
        waiting: 'Waiting for usage data…',
        errorLoad: 'Could not load the session history.',
        secThroughput: 'Throughput',
        secContext: 'Context',
        secTokens: 'Tokens',
        secCalls: 'Calls & cost',
        tps: 'TPS',
        latency: 'Latency',
        latencyHint: 'mean API-call latency over the session',
        cacheHit: 'Cache-Hit-Rate',
        cacheHitHint: 'cache_read / (cache_read + fresh input)',
        context: 'Context',
        contextHint: 'provider-reported context window of the focused session',
        contextUsed: 'Used / Max',
        compressions: 'Compressions',
        tokensIn: 'Tokens In',
        tokensOut: 'Tokens Out',
        tokensReasoning: 'Reasoning',
        tokensTotal: 'Total',
        llmCalls: 'LLM-Calls',
        cost: 'Cost',
        sourceNote: 'Live: native dashboard feed (focused session) · History: System Pulse (state.db).',
        pageTitle: 'Session history',
        refresh: 'Refresh',
        storeNote: (count) => `${count} sessions`,
        selectHint: 'Select one more session to compare.',
        selectHintNone: 'Click rows to select up to two sessions for comparison.',
        emptyHint: 'No sessions recorded yet — the state store records metadata as you chat.',
        detailTitle: 'Session details',
        compareTitle: 'Comparison (A → B, Δ)',
        colSession: 'Session',
        colModel: 'Model',
        colStarted: 'Started',
        lastActivity: 'Last activity',
        colDuration: 'Duration',
        colCache: 'Cache',
        colTokens: 'Tokens',
        colCalls: 'Calls',
        colMessages: 'Messages',
        colTools: 'Tool calls',
        // hardware (Strata backend feed)
        chipGpu: 'GPU',
        chipVram: 'VRAM',
        chipCpu: 'CPU',
        chipRam: 'RAM',
        tipGpu: 'GPU usage',
        tipVram: 'VRAM',
        tipCpu: 'CPU usage',
        tipRam: 'Memory (RAM)',
        tipEngine: 'Strata engine',
        secHardware: 'Hardware',
        hwTemp: 'GPU temp',
        hwPower: 'Power',
        hwDisk: 'Disk I/O',
        hwExpertCache: 'Expert cache',
        hwContext: 'Context (Strata)',
        hwEngine: 'Engine',
        hwInstances: 'Instances',
        hwRecentRequests: 'Recent requests',
        hwEngineStatus: 'Engine status',
        hwPcie: 'PCIe',
        hwConvCache: 'Conversation cache',
        convCacheUnit: 'tokens',
        hwQueued: 'Queued',
        hwPrefill: 'Prefill',
        convUnavailable: 'not available',
        pollerPaused: 'poller paused',
      },
      de: {
        paneTitle: 'System-Puls',
        waiting: 'Warte auf Usage-Daten…',
        errorLoad: 'Verlaufsdaten konnten nicht geladen werden.',
        secThroughput: 'Durchsatz',
        secContext: 'Kontext',
        secTokens: 'Tokens',
        secCalls: 'Calls & Kosten',
        tps: 'TPS',
        latency: 'Latenz',
        latencyHint: 'mittlere API-Call-Latenz über die Session',
        cacheHit: 'Cache-Hit-Rate',
        cacheHitHint: 'cache_read / (cache_read + frischer Input)',
        context: 'Kontext',
        contextHint: 'vom Backend gemeldetes Kontextfenster der fokussierten Session',
        contextUsed: 'Belegt / Max',
        compressions: 'Kompressionen',
        tokensIn: 'Tokens In',
        tokensOut: 'Tokens Out',
        tokensReasoning: 'Reasoning',
        tokensTotal: 'Gesamt',
        llmCalls: 'LLM-Calls',
        cost: 'Kosten',
        sourceNote: 'Live: native Dashboard-Quelle (fokussierte Session) · Verlauf: System Pulse (state.db).',
        pageTitle: 'Session-Verlauf',
        refresh: 'Aktualisieren',
        storeNote: (count) => `${count} Sessions`,
        selectHint: 'Wähle eine weitere Session für den Vergleich.',
        selectHintNone: 'Klicke Zeilen, um bis zu zwei Sessions für den Vergleich zu wählen.',
        emptyHint: 'Noch keine Sessions erfasst — der State-Store sammelt Metadaten beim Chatten.',
        detailTitle: 'Session-Details',
        compareTitle: 'Vergleich (A → B, Δ)',
        colSession: 'Session',
        colModel: 'Modell',
        colStarted: 'Start',
        lastActivity: 'Letzte Aktivität',
        colDuration: 'Dauer',
        colCache: 'Cache',
        colTokens: 'Tokens',
        colCalls: 'Calls',
        colMessages: 'Nachrichten',
        colTools: 'Tool-Calls',
        // Hardware (Strata-Backend-Feed)
        chipGpu: 'GPU',
        chipVram: 'VRAM',
        chipCpu: 'CPU',
        chipRam: 'RAM',
        tipGpu: 'GPU-Auslastung',
        tipVram: 'VRAM',
        tipCpu: 'CPU-Auslastung',
        tipRam: 'Arbeitsspeicher (RAM)',
        tipEngine: 'Strata-Engine',
        secHardware: 'Hardware',
        hwTemp: 'GPU-Temp',
        hwPower: 'Watt',
        hwDisk: 'Disk I/O',
        hwExpertCache: 'Expert-Cache',
        hwContext: 'Kontext (Strata)',
        hwEngine: 'Engine',
        hwInstances: 'Instanzen',
        hwRecentRequests: 'Letzte Anfragen',
        hwEngineStatus: 'Engine-Status',
        hwPcie: 'PCIe',
        hwConvCache: 'Gesprächscache',
        convCacheUnit: 'Tok',
        hwQueued: 'Warteschlange',
        hwPrefill: 'Prefill',
        convUnavailable: 'nicht verfügbar',
        pollerPaused: 'Poller pausiert',
      },
    })

    ctx.registerMany([
      // 1. Live pane — stacks in the right column next to the other panes.
      {
        id: 'live-pane',
        area: 'panes',
        title: 'System Pulse',
        data: { placement: 'right', width: '240px' },
        render: () => jsx(LivePane, {}),
      },
      // 2. History page — mounted in the workspace pane at the route.
      {
        id: 'history-page',
        area: ROUTES_AREA,
        data: { path: ROUTE },
        render: () => jsx(HistoryPage, {}),
      },
      // 3. Sidebar nav row — below Artifacts/Library, lights up on the route.
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        data: { path: ROUTE, label: 'System Pulse', codicon: 'pulse' },
      },
      // 4. ⌘K command to jump to the page.
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'system-pulse.open',
          label: 'Open System Pulse',
          keywords: ['system', 'pulse', 'session', 'history', 'perf', 'tps', 'gpu', 'hardware', 'strata', 'vram'],
          run: () => host.navigate(ROUTE),
        },
      },
      // 5-9. Hardware chips — five individually toggleable Strata metrics in
      //    the status-bar right slot, orders 1-5: below every native item, so
      //    the block sits leftmost in the right slot (the host merges plugin
      //    extras ahead of the core items; the registry sorts by order).
      //    Engine (leftmost) → GPU → VRAM → CPU → RAM (rightmost). Only the
      //    leftmost item of a right-aligned bar absorbs width changes, so the
      //    chips beside it no longer jump. Registered via `data` (NOT
      //    top-level `render`):
      //    useStatusbarContributions (panes.tsx) drops everything but id+render
      //    for render-path contributions, so a `toggleLabel` there would never
      //    reach the bar. The data path opts each chip into the right-click
      //    show/hide menu ($statusbarHiddenIds); `StatusbarItem.render` is the
      //    escape hatch that OWNS the slot (statusbar-controls.tsx:105). All
      //    read the one shared system query.
      {
        id: 'chip-engine',
        area: 'statusBar.right',
        order: 1,
        data: { id: 'system-pulse-chip-engine', toggleLabel: 'Engine', render: () => jsx(HardwareChip, { metric: 'engine', labelKey: 'tipEngine' }) },
      },
      {
        id: 'chip-gpu',
        area: 'statusBar.right',
        order: 2,
        data: { id: 'system-pulse-chip-gpu', toggleLabel: 'GPU Load', render: () => jsx(HardwareChip, { metric: 'gpu', labelKey: 'tipGpu' }) },
      },
      {
        id: 'chip-vram',
        area: 'statusBar.right',
        order: 3,
        data: { id: 'system-pulse-chip-vram', toggleLabel: 'VRAM', render: () => jsx(HardwareChip, { metric: 'vram', labelKey: 'tipVram' }) },
      },
      {
        id: 'chip-cpu',
        area: 'statusBar.right',
        order: 4,
        data: { id: 'system-pulse-chip-cpu', toggleLabel: 'CPU Load', render: () => jsx(HardwareChip, { metric: 'cpu', labelKey: 'tipCpu' }) },
      },
      {
        id: 'chip-ram',
        area: 'statusBar.right',
        order: 5,
        data: { id: 'system-pulse-chip-ram', toggleLabel: 'RAM', render: () => jsx(HardwareChip, { metric: 'ram', labelKey: 'tipRam' }) },
      },
    ])

    // 10. Memory-bar pref: read the persisted config_schema value once, then
    //     re-read live on save — the backend announces
    //     plugin.system-pulse.settings.changed (no polling needed).
    void refreshMemoryBarsPref()
    host.onEvent(`plugin.${ID}.settings.changed`, () => {
      void refreshMemoryBarsPref()
    })
  },
}