import test from 'node:test'
import assert from 'node:assert/strict'
import { registerWebApi } from '../lib/api/webApi.js'

function routes() {
  const m = new Map()
  const ctx = {
    get: (k) => (k === 'webServer' ? { register(r) { m.set(r.path, r); return () => {} } } : undefined),
    logger: { warn() {} },
  }
  registerWebApi(ctx, { home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  return m
}

test('profile route reuses local data on normal query (no full rebuild)', async () => {
  const m = routes()
  const res = await m.get('/invest/api/profile').resource(
    new Request('http://x/invest/api/profile?ticker=00700&quarters=8&years=5'),
  )
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.build.message, '复用本地数据')
  assert.deepEqual(body.build.warnings, [])
})

test('profile route performs a full rebuild only on force=1', async () => {
  const m = routes()
  const res = await m.get('/invest/api/profile').resource(
    new Request('http://x/invest/api/profile?ticker=00700&quarters=8&years=5&force=1'),
  )
  const body = await res.json()
  assert.equal(body.ok, true)
  // A real rebuild reports the ticker and period/metric counts in its message.
  assert.match(body.build.message, /00700/)
  assert.ok(body.build.success === true)
})
