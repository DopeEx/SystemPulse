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
 *   3. Footer status-bar chips — each individually toggleable via the
 *      bar's right-click show/hide menu.
 *
 * Data sources:
 *   - live session: NATIVE — the SDK's `host.state.focusedUsage` atom: the
 *     streamed UsageStats of the focused session (TPS, cache-hit rate,
 *     context window, token counters, calls, cost). Fed by the gateway's
 *     `session.usage` frames; no RPC, no polling, follows the user between
 *     tiles. Null on a draft / unresolved session.
 *   - history (TRANSITIONAL): the perf-hud plugin REST feed
 *     (`/api/plugins/perf-hud/history`) until the native history view is
 *     verified live; then perf-hud is removed. Per-session TTFT, tool time
 *     and duration are NOT in the native usage frames.
 *   - system/hardware (backend shipped, UI wiring next): the plugin's own
 *     gateway backend `/api/plugins/system-pulse/*` polls the local Strata
 *     control API read-only (GPU/VRAM/CPU/RAM/engine + 60-sample ring
 *     buffer, auto-pause when no UI client is active) and will feed the
 *     hardware chips and the pane's detail section.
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
  useQuery,
  useQueryClient,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  PALETTE_AREA,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useState, useMemo } from 'react'

const ID = 'system-pulse' // must match the folder name
const ROUTE = '/system-pulse'
const SOURCE = 'perf-hud' // history page only — the live feed is native (see header)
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

const bytes = (n) => {
  const v = Number(n || 0)
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} kB`
  return `${(v / 1024 / 1024).toFixed(1)} MB`
}

const shortId = (id) => (id ? String(id).slice(0, 8) : '—')

// ---------------------------------------------------------------- data layer

/** Same-origin REST into the perf-hud namespace — HISTORY ONLY (the live feed
 *  is the native `host.state.focusedUsage` atom; no events, no polling).
 *  The Webapp fetch rides the sign-in cookie. */
async function api(path) {
  const res = await fetch(`/api/plugins/${SOURCE}${path}`, { credentials: 'same-origin' })
  if (!res.ok) {
    throw new Error(res.status === 401 ? 'auth' : res.status === 404 ? 'missing' : `http-${res.status}`)
  }
  return res.json()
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
  tps_core: 'up',
  ttft_ms: 'down',
  cache_hit_pct: 'up',
  output_tokens: 'neutral',
  duration_ms: 'neutral',
  llm_calls: 'neutral',
  tool_time_ms: 'neutral',
}

const COMPARE_METRICS = [
  ['tps_core', 'tps'],
  ['ttft_ms', 'ttft'],
  ['cache_hit_pct', 'cacheHit'],
  ['input_tokens', 'tokensIn'],
  ['output_tokens', 'tokensOut'],
  ['duration_ms', 'colDuration'],
  ['llm_calls', 'llmCalls'],
  ['tool_time_ms', 'toolTime'],
]

function fmtMetric(key, value) {
  if (key === 'tps_core') return `${num(value)} t/s`
  if (key === 'cache_hit_pct') return pct(value)
  if (key === 'ttft_ms' || key === 'duration_ms' || key === 'tool_time_ms') return duration(value)
  if (key === 'input_tokens' || key === 'output_tokens') return tokens(value)
  return int(value)
}

function HistoryPage() {
  const t = usePluginI18n(ID)
  const queryClient = useQueryClient()

  const { data, isError } = useQuery({
    queryKey: [ID, 'history'],
    queryFn: () => api(`/history?limit=${HISTORY_LIMIT}`),
    refetchInterval: 30_000,
    retry: false,
  })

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
                children: t('storeNote', `${store.sessions}/${store.max_sessions}`, bytes(store.bytes)),
              })
            : null,
          store && store.last_error
            ? jsx('span', { className: 'text-(--ui-warning,#fbbf24)', children: store.last_error })
            : null,
          jsx(Button, {
            variant: 'ghost',
            size: 'sm',
            onClick: () => queryClient.invalidateQueries({ queryKey: [ID, 'history'] }),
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
      cell('tps_core', t('colTps')),
      cell('ttft_ms', t('colTtft')),
      cell('cache_hit_pct', t('colCache')),
      jsx('th', { className: 'px-2 py-1 font-medium text-(--ui-text-tertiary)', children: t('colTokens') }),
      cell('duration_ms', t('colDuration')),
      cell('llm_calls', t('colCalls')),
      cell('tool_time_ms', t('colToolTime')),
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
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: fmtMetric('tps_core', r.tps_core) }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: fmtMetric('ttft_ms', r.ttft_ms) }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: fmtMetric('cache_hit_pct', r.cache_hit_pct) }),
        jsx('td', { className: 'whitespace-nowrap px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: `${tokens(r.input_tokens)} → ${tokens(r.output_tokens)}` }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: fmtMetric('duration_ms', r.duration_ms) }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: int(r.llm_calls) }),
        jsx('td', { className: 'px-2 py-1 tabular-nums text-(--ui-text-secondary)', children: fmtMetric('tool_time_ms', r.tool_time_ms) }),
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
    ['Updated', clock(row.updated_at)],
    [t('colDuration'), duration(row.duration_ms)],
    [t('colTps'), `${num(row.tps_core)} t/s`],
    [t('colTtft'), duration(row.ttft_ms)],
    [t('colCache'), pct(row.cache_hit_pct)],
    [t('tokensIn'), tokens(row.input_tokens)],
    [t('tokensOut'), tokens(row.output_tokens)],
    [t('colCalls'), int(row.llm_calls)],
    [t('toolTime'), duration(row.tool_time_ms)],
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

/** Compact footer chip: the focused session's throughput & cache health —
 *  NATIVE feed (`host.state.focusedUsage`). Click opens the history page.
 *  Contributes into statusBar.right and is merged into the REAL statusbar
 *  (see controller.tsx: "statusBar.left/right contributions merged in"). */
function StatusChip() {
  const t = usePluginI18n(ID)
  const usage = useValue(host.state.focusedUsage)
  const text = usage ? `${num(usage.avg_tps)} t/s · ${pct(usage.cache_hit_pct)}` : '—'

  return jsx(Tip, {
    label: t('paneTitle'),
    children: jsx('button', {
      className: cn(
        'inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem] tabular-nums transition-colors',
        'text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground'
      ),
      type: 'button',
      onClick: () => {
        haptic('tap')
        host.navigate(ROUTE)
      },
      children: text,
    }),
  })
}

export default {
  id: ID, // must match the folder name
  name: 'System Pulse',
  description:
    'Session performance pane (native feed), Strata system-monitor backend, history/comparison page (transitional: perf-hud).',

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
        ttft: 'TTFT',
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
        tokensTotal: 'Total',
        llmCalls: 'LLM-Calls',
        toolTime: 'Tool-Time',
        cost: 'Cost',
        sourceNote: 'Live: native dashboard feed (focused session) · History: perf-hud.',
        pageTitle: 'Session history',
        refresh: 'Refresh',
        storeNote: (count, size) => `${count} sessions · ${size}`,
        selectHint: 'Select one more session to compare.',
        selectHintNone: 'Click rows to select up to two sessions for comparison.',
        emptyHint: 'No sessions recorded yet — perf-hud stores metadata as you chat.',
        detailTitle: 'Session details',
        compareTitle: 'Comparison (A → B, Δ)',
        colSession: 'Session',
        colModel: 'Model',
        colStarted: 'Started',
        colDuration: 'Duration',
        colTps: 'TPS',
        colTtft: 'TTFT',
        colCache: 'Cache',
        colTokens: 'Tokens',
        colCalls: 'Calls',
        colToolTime: 'Tool time',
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
        ttft: 'TTFT',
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
        tokensTotal: 'Gesamt',
        llmCalls: 'LLM-Calls',
        toolTime: 'Tool-Zeit',
        cost: 'Kosten',
        sourceNote: 'Live: native Dashboard-Quelle (fokussierte Session) · Verlauf: perf-hud.',
        pageTitle: 'Session-Verlauf',
        refresh: 'Aktualisieren',
        storeNote: (count, size) => `${count} Sessions · ${size}`,
        selectHint: 'Wähle eine weitere Session für den Vergleich.',
        selectHintNone: 'Klicke Zeilen, um bis zu zwei Sessions für den Vergleich zu wählen.',
        emptyHint: 'Noch keine Sessions erfasst — perf-hud speichert Metadaten beim Chatten.',
        detailTitle: 'Session-Details',
        compareTitle: 'Vergleich (A → B, Δ)',
        colSession: 'Session',
        colModel: 'Modell',
        colStarted: 'Start',
        colDuration: 'Dauer',
        colTps: 'TPS',
        colTtft: 'TTFT',
        colCache: 'Cache',
        colTokens: 'Tokens',
        colCalls: 'Calls',
        colToolTime: 'Tool-Zeit',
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
      // 5. Footer status-bar chip — the focused session's TPS & cache health
      //    (NATIVE `host.state.focusedUsage` feed; statusBar.right).
      //    Registered via `data` (NOT top-level `render`): useStatusbarContributions
      //    (panes.tsx) drops everything but id+render for render-path contributions,
      //    so a `toggleLabel` there would never reach the bar. The data path keeps it,
      //    which opts the chip into the right-click show/hide menu ($statusbarHiddenIds).
      //    `StatusbarItem.render` is the escape hatch that OWNS the slot (statusbar-
      //    controls.tsx:105), so the custom rendering is preserved.
      {
        id: 'chip',
        area: 'statusBar.right',
        order: 210,
        data: {
          id: 'system-pulse-chip',
          toggleLabel: 'System Pulse',
          render: () => jsx(StatusChip, {}),
        },
      },
    ])
  },
}