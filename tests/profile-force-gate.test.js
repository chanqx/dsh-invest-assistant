import test from 'node:test'
import assert from 'node:assert/strict'
import { registerWebApi } from '../lib/interaction/api/webApi.js'
import { routeContext, requireDataHome } from './helpers/workspace.js'

function routes(home) {
  const { routes: m, ctx } = routeContext()
  registerWebApi(ctx, { home })
  return m
}

test('profile route reuses local data on normal query (no full rebuild)', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const m = routes(home)
  const res = await m
    .get('/invest/api/profile')
    .resource(new Request('http://x/invest/api/profile?ticker=00700&quarters=8'))
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.build.message, '复用本地数据')
  assert.deepEqual(body.build.warnings, [])
})

test('profile route performs a full rebuild only on force=1', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const m = routes(home)
  const res = await m
    .get('/invest/api/profile')
    .resource(new Request('http://x/invest/api/profile?ticker=00700&quarters=8&force=1'))
  const body = await res.json()
  assert.equal(body.ok, true)
  // force=1 bypasses the local-data gate: the rebuild is attempted (never "复用本地数据"),
  // and reports the ticker in its message. Data-source success itself needs live futu OpenD.
  assert.notEqual(body.build.message, '复用本地数据')
  assert.notEqual(body.build.skipped, true)
  assert.match(body.build.message, /00700/)
})
