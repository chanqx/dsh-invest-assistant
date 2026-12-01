import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { build, forceBuild, periodsInRange, query } from '../lib/domain/statement/service.js'
import { SqliteStore } from '../lib/infra/db/store.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stmt-domain-'))
}

/** Two annual reports; the store keeps one row per field id. */
function annualDoc(revByYear) {
  const reports = Object.entries(revByYear).map(([year, rev]) => ({
    period: `${year}/FY`,
    periodEnd: `${year}-12-31`,
    ftype: 7,
    currency: 'USD',
    items: [
      { fieldId: 8002, value: rev },
      { fieldId: 8003, value: rev * 0.4 },
      { fieldId: 8004, value: rev * 0.6 },
      { fieldId: 8037, value: rev * 0.2 },
      { fieldId: 8015, value: rev * 0.3 },
      { fieldId: 8046, value: -rev * 0.1 }
    ]
  }))
  return {
    ticker: 'AAPL',
    code: 'US.AAPL',
    market: 'US',
    currency: 'USD',
    unit: 'million',
    financialType: 10,
    cumulative: false,
    statements: {
      income: { fields: [], reports },
      balance: { fields: [], reports: [] },
      cashflow: { fields: [], reports: [] }
    },
    errors: {}
  }
}

test('statement: query is a pure read and never calls the fetcher', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  let calls = 0
  const fetcher = async () => {
    calls += 1
    return { data: annualDoc({ 2024: 100, 2025: 110 }), provider: 'futu' }
  }
  await build(config, 'AAPL', { fetcher })
  assert.equal(calls, 1)

  const read = query(config, 'AAPL')
  assert.equal(read.ticker, 'AAPL')
  assert.equal(read.stored, true)
  assert.deepEqual(read.periods.sort(), ['FY2024', 'FY2025'])
  assert.equal(calls, 1, 'query must not fetch')
})

test('statement: build reuses stored data and skips the fetch', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  let calls = 0
  const fetcher = async () => {
    calls += 1
    return { data: annualDoc({ 2024: 100, 2025: 110 }), provider: 'futu' }
  }
  await build(config, 'AAPL', { periods: 2, fetcher })
  const second = await build(config, 'AAPL', { periods: 2, fetcher })
  assert.equal(second.success, true)
  assert.equal(second.skipped, true)
  assert.equal(calls, 1, 'a complete local store must not refetch')
})

test('statement: forceBuild demands an explicit period range', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  await assert.rejects(
    () => forceBuild(config, 'AAPL', { periods: 16 }),
    /forceBuild requires an explicit period range/
  )
})

test('statement: ranged build only rewrites the requested window', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  await build(config, 'AAPL', {
    fetcher: async () => ({ data: annualDoc({ 2024: 100, 2025: 110 }), provider: 'futu' })
  })

  // Forced rebuild of FY2025 only, with a sharply different revenue.
  const res = await forceBuild(config, 'AAPL', {
    startPeriod: 'FY2025',
    endPeriod: 'FY2025',
    fetcher: async () => ({ data: annualDoc({ 2025: 999 }), provider: 'futu' })
  })
  assert.equal(res.success, true)
  assert.equal(res.periodCount, 1)

  const store = new SqliteStore(config.paths.db)
  try {
    const rows = store.listMetricValues('AAPL', { metricCodes: ['REVENUE'] })
    const byPeriod = Object.fromEntries(rows.map((r) => [r.fiscal_period, r.value]))
    assert.equal(byPeriod.FY2025, 999)
    assert.equal(byPeriod.FY2024, 100, 'periods outside the window must survive a ranged rebuild')
  } finally {
    store.close()
  }
})

test('statement: periodsInRange enumerates quarters and fiscal years', () => {
  assert.deepEqual(periodsInRange({ startPeriod: '2025Q3', endPeriod: 'FY2025' }), ['2025Q3', '2025Q4', 'FY2025'])
  assert.deepEqual(periodsInRange({ startPeriod: 'FY2024', endPeriod: 'FY2024' }), ['FY2024'])
})
