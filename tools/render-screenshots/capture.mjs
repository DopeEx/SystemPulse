/**
 * Regenerate the docs/ screenshots with Playwright (optional tooling).
 *
 *   node tools/render-screenshots/server.mjs 8765 &
 *   node tools/render-screenshots/capture.mjs [8765]
 *
 * Requires: playwright with a Chromium browser (npm i -D playwright &&
 * npx playwright install chromium). Without Playwright, open
 * http://127.0.0.1:8765/tools/render-screenshots/index.html in any Chromium
 * and take 1920x1080 screenshots manually — see RENDER.md.
 */
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const PORT = Number(process.argv[2] || 8765)
const OUT = resolve(import.meta.url, '../../docs')

await mkdir(OUT, { recursive: true })

const browser = await chromium.launch()
const context = await browser.newContext({
  viewport: { width: 1920, height: 1080 }, // Full HD, 16:9
  deviceScaleFactor: 2, // crisp text and sparklines
})
const page = await context.newPage()

await page.goto(`http://127.0.0.1:${PORT}/tools/render-screenshots/index.html`)
await page.waitForFunction('window.__ready === true', null, { timeout: 15000 })
await page.waitForTimeout(600) // let the first poll settle

await page.screenshot({ path: resolve(OUT, 'screenshot-dashboard.png') })

await page.evaluate('window.__openChip(2)') // VRAM chip -> popover
await page.waitForTimeout(400)
await page.screenshot({ path: resolve(OUT, 'screenshot-chips.png') })

await browser.close()
console.log('screenshots written to docs/')