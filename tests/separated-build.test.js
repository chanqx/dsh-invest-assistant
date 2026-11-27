import test from 'node:test'
import assert from 'node:assert/strict'
import { registerWebApi } from '../lib/interaction/api/webApi.js'

function routes() {
  const m = new Map()
  const ctx = {
    get: (k) => (k === 'webServer' ? { register(r) { m.set(r.path, r); return () => {} } } : undefined),
    logger: { warn() {} },
  }
  registerWebApi(ctx, { home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  return m
}

test('financial build (profile force) does not trigger segment build', async () => {
  const { buildAllData } = await import('../lib/interaction/api/webApi.js')
  const { loadConfig } = await import('../lib/core/config.js')
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const res = await buildAllData(config, '00700', { quarters: 16, years: 8, force: true })
  // A financial rebuild reports the ticker and never unleashes segment extraction.
  // Whether the statements fetch itself succeeds needs a live futu OpenD source.
  assert.match(String(res.message), /00700/)
  const segWarn = (res.warnings || []).find((w) => /分部|YTD 派生/.test(w))
  assert.equal(segWarn, undefined)
})

test('segments/build and fcf/build endpoints exist and return ok', async () => {
  const m = routes()
  const { loadConfig } = await import('../lib/core/config.js')
  const { Store } = await import('../lib/infra/db/store.js')
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const store = new Store(config.paths.db)
  let covered = 0
  try {
    covered = new Set(store.listSegmentValues('00700')
      .filter((v) => v.value != null && !String(v.fiscal_period).startsWith('FY'))
      .map((v) => v.fiscal_period)).size
  } finally { store.close() }
  assert.ok(covered > 0, '00700 needs persisted segment periods for this test')
  // The gate compares requested quarters with genuinely covered quarters.
  const seg = await m.get('/invest/api/segments/build').resource(
    new Request('http://x/invest/api/segments/build?ticker=00700&quarters=' + covered),
  )
  const segBody = await seg.json()
  assert.equal(segBody.ok, true)
  // With persisted segment data, a normal build intentionally skips extraction.
  assert.equal(segBody.skipped, true)
  assert.ok(segBody.segments == null || segBody.segments > 0)

  const fcf = await m.get('/invest/api/fcf/build').resource(
    new Request('http://x/invest/api/fcf/build?ticker=00700'),
  )
  const fcfBody = await fcf.json()
  assert.equal(fcfBody.ok, true)
  assert.ok(fcfBody.markdown.includes('经营现金流'))
})