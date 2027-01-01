/**
 * Minimal React-compatible runtime for the System Pulse screenshot harness.
 *
 * Implements the subset that desktop/plugin.js relies on:
 *   useState / useEffect / useMemo / useRef / Fragment, jsx() / jsxs().
 *
 * Rendering rebuilds the whole tree on every state change (deterministic and
 * cheap for demo-sized trees). Hook slots persist per component position
 * across rebuilds, so effects, intervals and refs survive exactly like in
 * React. Position-based hook identity assumes a stable tree shape — fine for
 * the static demo data this harness serves.
 */

export const Fragment = Symbol('Fragment')

// ------------------------------------------------------------------ roots
const dirtyRoots = new Set()
let flushQueued = false

function scheduleFlush() {
  if (flushQueued) return
  flushQueued = true
  queueMicrotask(() => {
    flushQueued = false
    const roots = [...dirtyRoots]
    dirtyRoots.clear()
    for (const root of roots) commit(root)
  })
}

function commit(root) {
  root.pending = []
  root.pendingRefs = []
  const frag = document.createDocumentFragment()
  renderValue(root, root.element, frag, 'root')
  const kids = Array.from(frag.childNodes)
  root.container.replaceChildren(...kids)
  // refs attach after commit, like React: during render a ref still points at
  // the previously committed (connected) element — the chip popover relies on
  // anchorRef.current.isConnected to measure its anchor.
  for (const { ref, el } of root.pendingRefs) {
    if (typeof ref === 'function') ref(el)
    else ref.current = el
  }
  for (const effect of root.pending) {
    try {
      effect()
    } catch {
      // harness: an effect error must never break a screenshot
    }
  }
}

export function registerRoot(element, container) {
  const root = { element, container, slots: new Map(), pending: [], pendingRefs: [] }
  commit(root)
  return root
}

// --------------------------------------------------------- hook context
let hookCtx = null // { root, slots, idx }

function slotsFor(root, path) {
  let slots = root.slots.get(path)
  if (slots === undefined) {
    slots = []
    root.slots.set(path, slots)
  }
  return slots
}

function sameDeps(a, b) {
  if (a === undefined || b === undefined || a === null || b === null) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false
  return true
}

export function useState(initial) {
  const { root, slots } = hookCtx
  const idx = hookCtx.idx
  hookCtx.idx += 1
  if (idx >= slots.length) slots.push({ value: typeof initial === 'function' ? initial() : initial })
  const slot = slots[idx]
  const set = (value) => {
    const next = typeof value === 'function' ? value(slot.value) : value
    if (Object.is(next, slot.value)) return
    slot.value = next
    dirtyRoots.add(root)
    scheduleFlush()
  }
  return [slot.value, set]
}

export function useEffect(effect, deps) {
  const { root, slots } = hookCtx
  const idx = hookCtx.idx
  hookCtx.idx += 1
  if (idx >= slots.length) slots.push({ deps: undefined, cleanup: undefined })
  const slot = slots[idx]
  const changed = deps === undefined || deps === null || !Array.isArray(slot.deps) || !sameDeps(slot.deps, deps)
  if (changed) {
    root.pending.push(() => {
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.cleanup = typeof effect === 'function' ? effect() || undefined : undefined
      slot.deps = Array.isArray(deps) ? [...deps] : undefined
    })
  }
}

export function useMemo(factory, deps) {
  const { slots } = hookCtx
  const idx = hookCtx.idx
  hookCtx.idx += 1
  if (idx >= slots.length) slots.push({ deps: undefined, value: undefined })
  const slot = slots[idx]
  const changed = deps === undefined || deps === null || !Array.isArray(slot.deps) || !sameDeps(slot.deps, deps)
  if (changed) {
    slot.value = factory()
    slot.deps = Array.isArray(deps) ? [...deps] : undefined
  }
  return slot.value
}

export function useRef(initial) {
  const { slots } = hookCtx
  const idx = hookCtx.idx
  hookCtx.idx += 1
  if (idx >= slots.length) slots.push({ current: initial })
  return slots[idx]
}

// ------------------------------------------------------------- elements
export function jsx(type, props) {
  return { type, props: props || {} }
}
export const jsxs = jsx
export const jsxDEV = jsx

// ---------------------------------------------------------- DOM helpers
const SVG_TAGS = new Set(['svg', 'path', 'polyline', 'line', 'circle', 'rect', 'g', 'text', 'tspan'])
const SVG_ATTR = {
  strokeWidth: 'stroke-width',
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  strokeDasharray: 'stroke-dasharray',
  fillOpacity: 'fill-opacity',
}

const camelToKebab = (name) => name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)

// style props that take bare numbers (no px suffix), mirroring React's list
const UNITLESS = new Set([
  'zIndex', 'opacity', 'flexShrink', 'flexGrow', 'fontWeight', 'lineHeight',
  'order', 'zoom', 'fillOpacity', 'flex', 'columnCount', 'columns',
])

function styleValue(prop, value) {
  if (typeof value !== 'number') return String(value)
  return UNITLESS.has(prop) ? String(value) : `${value}px`
}

function createElement(tag, props, root, path) {
  const el = SVG_TAGS.has(tag) ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key === 'children' || key === 'key' || value === undefined || value === null || value === false) continue
    if (key === 'ref') {
      root.pendingRefs.push({ ref: value, el })
      continue
    }
    if (key === 'className') {
      // SVG elements expose className as a read-only SVGAnimatedString
      if (SVG_TAGS.has(tag)) el.setAttribute('class', String(value))
      else el.className = String(value)
      continue
    }
    if (key === 'style') {
      for (const [prop, val] of Object.entries(value || {})) {
        if (val === undefined || val === null) continue
        el.style.setProperty(camelToKebab(prop), styleValue(prop, val))
      }
      continue
    }
    if (key.startsWith('on')) {
      el.addEventListener(key.slice(2).toLowerCase(), value)
      continue
    }
    if (typeof value === 'boolean') {
      if (value) el.setAttribute(key, '')
      continue
    }
    el.setAttribute(SVG_ATTR[key] || key, String(value))
  }
  renderValue(root, props.children, el, path)
  return el
}

function renderValue(root, value, parent, basePath) {
  if (value === null || value === undefined || typeof value === 'boolean') return
  if (Array.isArray(value)) {
    value.forEach((child, index) => renderNode(root, child, parent, `${basePath}/${index}`))
    return
  }
  renderNode(root, value, parent, basePath)
}

function renderNode(root, node, parent, path) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') {
    parent.appendChild(document.createTextNode(String(node)))
    return
  }
  const { type, props } = node
  if (type === Fragment) {
    renderValue(root, props.children, parent, path)
    return
  }
  if (typeof type === 'function') {
    const slots = slotsFor(root, path)
    const saved = hookCtx
    hookCtx = { root, slots, idx: 0 }
    let out
    try {
      out = type(props)
    } finally {
      hookCtx = saved
    }
    if (out !== undefined && out !== null && typeof out !== 'boolean') renderValue(root, out, parent, path)
    return
  }
  // string tag: plain DOM element
  const el = createElement(type, props, root, path)
  parent.appendChild(el)
}