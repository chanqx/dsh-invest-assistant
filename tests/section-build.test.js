import test from 'node:test'
import assert from 'node:assert/strict'
import { buildAllData } from '../lib/interaction/api/webApi.js'
import { loadConfig } from '../lib/core/config.js'
import { Store } from '../lib/infra/db/store.js'
import { rebuildFcfOnly, storedFcfReports } from '../lib/application/profileData.js'

// Section builds follow one rule: a normal build first inspects fin.db and only
// acquires when the requested range is missing; a force build never inspects and
// always refreshes.
test('normal financial build reuses local data instead of re-acquiring', async () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const store = new Store(config.paths.db)
  let available = 0
  try {
    available = new Set(store.listMetricValues('00700')
      .filter((r) => r.metric_code === 'REVENUE' && r.value != null && !String(r.fiscal_period).startsWith('FY'))
      .map((r) => r.fiscal_period)).size
  } finally { store.close() }
  assert.ok(available > 0, '00700 needs persisted revenue periods for this test')

  const normal = await buildAllData(config, '00700', { quarters: Math.max(1, available - 1), years: 8 })
  assert.equal(normal.success, true)
  assert.equal(normal.skipped, true)
  assert.equal(normal.message, '本地已有数据，跳过构建')
  assert.deepEqual(normal.warnings, [])
})

test('FCF reports persist per analysed quarter and are reusable', async () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const first = await rebuildFcfOnly(config, '00700', { quarter: '2026Q3' })
  assert.equal(first.ok, true)
  assert.equal(first.period, '2026Q3')
  assert.equal(first.basePeriod, '2025Q3')
  assert.ok(first.markdown.includes('经营现金流'))
  const reports = storedFcfReports(config, '00700')
  const row = reports.find((r) => r.period === '2026Q3')
  assert.ok(row, 'stored report for 2026Q3')
  assert.ok(row.markdown.length > 100)
})
