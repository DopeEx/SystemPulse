/**
 * Static + API server for the System Pulse screenshot harness.
 *
 * Serves the repository root (so desktop/plugin.js resolves with its bare
 * import specifiers mapped by the harness import map) plus the two plugin
 * API routes backed by deterministic demo data.
 *
 * Usage: node tools/render-screenshots/server.mjs  [port]
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { systemPayload, historyPayload } from './demo-data.mjs'

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..')
const PORT = Number(process.argv[2] || process.env.PORT || 8765)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
}

function sendJson(res, body) {
  const payload = JSON.stringify(body)
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('not found')
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  const pathname = url.pathname

  if (pathname === '/api/plugins/system-pulse/system') return sendJson(res, systemPayload())
  if (pathname.startsWith('/api/plugins/system-pulse/history')) {
    const limit = Number(url.searchParams.get('limit') || 50)
    return sendJson(res, historyPayload(Number.isFinite(limit) && limit > 0 ? limit : 50))
  }

  const rel = normalize(pathname.replace(/^\/+/, ''))
  if (rel === '' || rel.includes('..')) return notFound(res)

  const file = join(ROOT, rel)
  try {
    const data = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' })
    res.end(data)
  } catch {
    notFound(res)
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`system-pulse screenshot harness serving on http://127.0.0.1:${PORT}`)
})