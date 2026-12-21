/**
 * Standalone HTTP server for the interactive company-profile page.
 *
 * The host web server's port moves with the harness (it is a random port on each
 * desktop launch), so the page URL would keep changing. This server listens on a
 * fixed port instead: the routes are the very same ones webApi registers on the
 * host, only mounted on our own `node:http` server.
 *
 * @module lib/interaction/api/webServer
 */
import http from 'node:http'
import { registerWebApi } from './webApi.js'
import { DEFAULT_WEB } from '../../infra/base/config.js'

/** Route registry with the same `register(route)` contract as the host web server. */
function createRegistry() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    }
  }
}

/**
 * Turn a Node request into a Web Request so the routes stay host-agnostic.
 * Request bodies are buffered and forwarded, otherwise POST routes that parse
 * `request.json()` (e.g. company reveal) always see an empty body.
 */
async function toWebRequest(req, origin) {
  const url = new URL(req.url || '/', origin)
  const method = String(req.method || 'GET').toUpperCase()
  let body
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = []
    for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    body = Buffer.concat(chunks)
  }
  return new Request(url, { method, headers: req.headers, ...(body ? { body } : {}) })
}

/** Write a Web Response back to the Node response. */
async function writeResponse(res, response) {
  const headers = {}
  response.headers.forEach((value, key) => {
    headers[key] = value
  })
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : null
  if (body) headers['content-length'] = String(body.length)
  res.writeHead(response.status, headers)
  res.end(body ?? undefined)
}

/**
 * Start the fixed-port server for the interactive page.
 *
 * @param {object} pluginConfig plugin config (home / sources / query / download / llm)
 * @param {{port?: number, host?: string}} web effective web settings
 * @param {{logger?: any, onBindError?: (port: number, err: Error) => void}} [hooks]
 *   `onBindError` lets the caller fall back to the host web server when the port
 *   is taken, so the page never disappears silently.
 * @returns {() => void} disposer that closes the server
 */
export function startWebServer(pluginConfig, web = {}, hooks = {}) {
  const { logger, onBindError } = hooks
  const host = web.host || DEFAULT_WEB.host
  const port = Number.isFinite(Number(web.port)) ? Number(web.port) : DEFAULT_WEB.port

  const registry = createRegistry()
  // registerWebApi only needs a `webServer.register` + a logger; give it ours.
  const disposeRoutes = registerWebApi({ webServer: registry, logger }, pluginConfig)

  const server = http.createServer((req, res) => {
    void (async () => {
      const origin = `http://${req.headers.host || `${host}:${port}`}`
      try {
        const url = new URL(req.url || '/', origin)
        const route = registry.routes.get(url.pathname)
        if (!route) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'not found: ' + url.pathname }))
          return
        }
        await writeResponse(res, await route.resource(await toWebRequest(req, origin)))
      } catch (err) {
        if (res.headersSent) {
          res.end()
          return
        }
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(err?.stack || err) }))
      }
    })()
  })

  server.once('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      logger?.warn?.(`invest-assistant: 端口 ${port} 已被占用，交互页面改用宿主 Web 服务`)
    } else {
      logger?.warn?.('invest-assistant: 交互页面服务启动失败: ' + String(err?.message ?? err))
    }
    try {
      server.close()
    } catch {
      /* never bound */
    }
    onBindError?.(port, err)
  })

  server.listen(port, host, () => {
    logger?.info?.(`invest-assistant: 交互页面 http://${host}:${port}/invest/ui`)
  })
  // The real port can differ only when the caller passed 0 (random free port).
  server.on('listening', () => {
    const actual = server.address()?.port
    if (actual && actual !== port) logger?.info?.(`invest-assistant: 交互页面 http://${host}:${actual}/invest/ui`)
  })

  return () => {
    try {
      disposeRoutes()
    } catch {
      /* already torn down */
    }
    try {
      server.close()
    } catch {
      /* already closed */
    }
  }
}
