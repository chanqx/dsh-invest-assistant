import test from 'node:test'
import assert from 'node:assert/strict'
import { buildAllData } from '../lib/interaction/api/webApi.js'
import { loadConfig } from '../lib/infra/base/config.js'
import { SqliteStore } from '../lib/infra/db/store.js'
import { requireDataHome } from './helpers/workspace.js'

// Section builds follow one rule: a normal build first inspects fin.db and only
// acquires when the requested range is missing; a force build never inspects and
// always refreshes.
test('normal financial build reuses local data instead of re-acquiring', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const store = new SqliteStore(config.paths.db)
  let available = 0
  try {
    available = new Set(
      store
        .listMetricValues('00700')
        .filter((r) => r.metric_code === 'REVENUE' && r.value != null && !String(r.fiscal_period).startsWith('FY'))
        .map((r) => r.fiscal_period)
    ).size
  } finally {
    store.close()
  }
  assert.ok(available > 0, '00700 needs persisted revenue periods for this test')

  const normal = await buildAllData(config, '00700', { quarters: Math.max(1, available - 1) })
  assert.equal(normal.success, true)
  assert.equal(normal.skipped, true)
  assert.equal(normal.message, '本地已有数据，跳过构建')
  assert.deepEqual(normal.warnings, [])
})
