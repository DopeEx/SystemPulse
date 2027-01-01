/**
 * @hermes/plugin-sdk shim for the screenshot harness.
 *
 * Provides the exact surface desktop/plugin.js imports — host (state atoms,
 * RPC, navigate, events), haptic, cn, Button, Separator, Tip, usePluginI18n,
 * useValue and the area constants — backed by deterministic demo data only.
 * No network, no real host state.
 */
import { jsx, useState, useEffect } from './react.mjs'

const i18nStores = {}

export function __registerI18n(id, dicts) {
  i18nStores[id] = dicts
}

export const haptic = () => {}

export const cn = (...parts) => parts.filter(Boolean).join(' ')

export function Button({ variant, size, className, onClick, children }) {
  const base = 'inline-flex items-center justify-center rounded px-2 py-1 text-xs font-medium transition-colors'
  const variantCls = variant === 'ghost' ? 'hover:bg-(--chrome-action-hover) hover:text-foreground' : ''
  const sizeCls = size === 'sm' ? 'text-[0.6875rem]' : ''
  return jsx('button', { className: cn(base, variantCls, sizeCls, className), type: 'button', onClick, children })
}

export function Separator({ className }) {
  return jsx('div', {
    className,
    style: {
      height: '1px',
      background: 'var(--ui-stroke-secondary, rgba(255, 255, 255, 0.14))',
      margin: '4px 0',
    },
  })
}

export function Tip({ label, children }) {
  return jsx('span', { title: label, className: 'inline-flex', children })
}

export function usePluginI18n(id) {
  const dict = (i18nStores[id] && i18nStores[id].en) || {}
  return (key, arg) => {
    const entry = dict[key]
    if (entry === undefined) return key
    return typeof entry === 'function' ? entry(arg) : entry
  }
}

export function useValue(atom) {
  const [value, setValue] = useState(atom.value)
  useEffect(() => {
    const unsubscribe = typeof atom.subscribe === 'function' ? atom.subscribe(setValue) : undefined
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe()
    }
  }, [atom])
  return value
}

export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const PALETTE_AREA = 'palette'

export function makeAtom(value) {
  const subs = new Set()
  return {
    value,
    subscribe(fn) {
      subs.add(fn)
      return () => subs.delete(fn)
    },
    set(next) {
      value = next
      for (const fn of subs) fn(next)
    },
  }
}

export const host = {
  state: {
    focusedUsage: makeAtom(null),
    busy: makeAtom(false),
    model: makeAtom(null),
  },
  request(method, params) {
    if (method === 'plugins.manage' && params && params.action === 'list') {
      return Promise.resolve({
        plugins: [{ key: 'system-pulse', name: 'system-pulse', settings_schema: [{ key: 'show_memory_bars', value: true }] }],
      })
    }
    return Promise.reject(new Error(`unknown RPC: ${method}`))
  },
  navigate() {},
  onEvent() {},
}