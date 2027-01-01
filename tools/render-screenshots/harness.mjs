/**
 * Screenshot harness entry: loads the REAL desktop/plugin.js through the
 * shims, registers its contributions and renders them into a mock desktop
 * layout — history page on top, five status chips in a footer bar.
 *
 * window.__ready   -> true once the first data render happened
 * window.__openChip(i) -> clicks status chip i (0=engine … 4=ram), opening
 *                         its metric popover for the screenshot
 */
import { registerRoot } from './shims/react.mjs'
import { host, __registerI18n } from './shims/plugin-sdk.mjs'
import { demoUsage } from './demo-data.mjs'
import plugin from '/desktop/plugin.js'

// demo host state (anonymized)
host.state.focusedUsage.set(demoUsage)
host.state.model.set('qwen4-35b-a3b')

const contributions = []
const pluginApi = {
  i18n: {
    register(dicts) {
      __registerI18n('system-pulse', dicts)
    },
  },
  registerMany(list) {
    contributions.push(...list)
  },
}

plugin.register(pluginApi)

const app = document.getElementById('app')
const bar = document.getElementById('statusbar')

const page = contributions.find((c) => c.id === 'history-page')
registerRoot(page.render(), app)

const chips = contributions
  .filter((c) => c.area === 'statusBar.right')
  .sort((a, b) => a.order - b.order)

for (const chip of chips) {
  const slot = document.createElement('span')
  slot.id = chip.data.id
  bar.appendChild(slot)
  registerRoot(chip.data.render(), slot)
}

window.__openChip = (index) => {
  const buttons = [...bar.querySelectorAll('button')]
  if (buttons[index]) buttons[index].click()
}

window.__ready = false
// wait until the plugin's first poll rendered real (demo) data
const started = Date.now()
const timer = setInterval(() => {
  const rendered = app.querySelector('table, .grid') !== null && bar.querySelectorAll('button').length >= 5
  if (rendered || Date.now() - started > 8000) {
    clearInterval(timer)
    window.__ready = true
  }
}, 100)