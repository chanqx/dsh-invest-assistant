import test from 'node:test'
import assert from 'node:assert/strict'
import { registerWebApi, buildAllData } from '../lib/interaction/api/webApi.js'
import { loadConfig } from '../lib/infra/base/config.js'
import { SqliteStore } from '../lib/infra/db/store.js'
import { routeContext, requireDataHome } from './helpers/workspace.js'

test('financial build (profile force) does not trigger segment build', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const res = await buildAllData(config, '00700', { quarters: 16, force: true })
  // A financial rebuild reports the ticker and never unleashes segment extraction.
  // Whether the statements fetch itself succeeds needs a live futu OpenD source.
  assert.match(String(res.message), /00700/)
  const segWarn = (res.warnings || []).find((w) => /分部|YTD 派生/.test(w))
  assert.equal(segWarn, undefined)
})

test('segments/build endpoint exists and returns ok', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const { routes, ctx } = routeContext()
  registerWebApi(ctx, { home })
  const config = loadConfig({ home })
  const store = new SqliteStore(config.paths.db)
  let covered = 0
  try {
    covered = new Set(
      store
        .listSegmentValues('00700')
        .filter((v) => v.value != null && !String(v.fiscal_period).startsWith('FY'))
        .map((v) => v.fiscal_period)
    ).size
  } finally {
    store.close()
  }
  assert.ok(covered > 0, '00700 needs persisted segment periods for this test')
  // The gate compares requested quarters with genuinely covered quarters.
  const seg = await routes
    .get('/invest/api/segments/build')
    .resource(new Request('http://x/invest/api/segments/build?ticker=00700&quarters=' + covered))
  const segBody = await seg.json()
  assert.equal(segBody.ok, true)
  // With persisted segment data, a normal build intentionally skips extraction.
  assert.equal(segBody.skipped, true)
  assert.ok(segBody.segments == null || segBody.segments > 0)
})
