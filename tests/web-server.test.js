/**
 * The interactive page is served on a fixed port so its URL never follows the
 * host web server (which gets a new random port on each desktop launch).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { startWebServer } from '../lib/interaction/api/webServer.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'invest-web-'))
}

/** Read the bound port from a fresh server (port 0 is not usable directly). */
async function probePort() {
  const net = await import('node:net')
  const srv = net.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  await new Promise((resolve) => srv.close(resolve))
  return port
}

test('web config: the page port defaults to 18888', () => {
  const cfg = loadConfig({ home: tempHome() })
  assert.equal(cfg.web.port, 18888)
  assert.equal(cfg.web.host, '127.0.0.1')
  assert.equal(cfg.configSource.web, 'bundle')
})

test('web config: a user config/interaction/web.json overrides the bundled port', () => {
  const home = tempHome()
  const first = loadConfig({ home })
  fs.mkdirSync(path.join(first.paths.userConfig, 'interaction'), { recursive: true })
  fs.writeFileSync(path.join(first.paths.userConfig, 'interaction', 'web.json'), JSON.stringify({ port: 19999 }))
  const second = loadConfig({ home })
  assert.equal(second.web.port, 19999)
  // The bundled host is kept — the user file only overrides what it names.
  assert.equal(second.web.host, '127.0.0.1')
  assert.equal(second.configSource.web, 'user')
})

test('web config: runtime arguments win over config file and defaults', () => {
  const cfg = loadConfig({ home: tempHome(), raw: { web: { port: 20001 } } })
  assert.equal(cfg.web.port, 20001)
})

test('web server: serves the UI page and health JSON on its own port', async () => {
  const home = tempHome()
  const port = await probePort()
  const dispose = startWebServer({ home }, { host: '127.0.0.1', port }, { logger: { info() {}, warn() {} } })
  try {
    await waitFor(port)
    const ui = await fetch(`http://127.0.0.1:${port}/invest/ui`)
    assert.equal(ui.status, 200)
    const html = await ui.text()
    assert.match(html, /id="tickerInput"/)
    const health = await fetch(`http://127.0.0.1:${port}/invest/api/health`)
    const body = await health.json()
    assert.equal(body.ok, true)
    assert.equal(body.service, 'invest-assistant')
  } finally {
    dispose()
  }
})

test('web server: an unknown path is a 404, not a crash', async () => {
  const home = tempHome()
  const port = await probePort()
  const dispose = startWebServer({ home }, { host: '127.0.0.1', port }, { logger: { info() {}, warn() {} } })
  try {
    await waitFor(port)
    const res = await fetch(`http://127.0.0.1:${port}/nope`)
    assert.equal(res.status, 404)
    assert.equal((await res.json()).ok, false)
  } finally {
    dispose()
  }
})

test('web server: POST JSON bodies are forwarded to route handlers', async () => {
  const home = tempHome()
  const port = await probePort()
  const dispose = startWebServer({ home }, { host: '127.0.0.1', port }, { logger: { info() {}, warn() {} } })
  try {
    await waitFor(port)
    const res = await fetch(`http://127.0.0.1:${port}/invest/api/company/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticker: 'AAPL', kind: 'other' })
    })
    const body = await res.json()
    assert.equal(res.status, 400)
    assert.equal(body.code, 'INVALID_KIND')
  } finally {
    dispose()
  }
})

/** Poll until the port accepts a TCP connection. */
async function waitFor(port, timeoutMs = 3000) {
  const net = await import('node:net')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1')
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => {
        socket.destroy()
        resolve(false)
      })
    })
    if (ok) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`server did not listen on ${port}`)
}
