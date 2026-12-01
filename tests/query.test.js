import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { build } from '../lib/domain/statement/service.js'
import { SqliteStore } from '../lib/infra/db/store.js'
import { financialDataQuery } from '../lib/application/query.js'

/** Statement fetcher stub: returns a recorded document instead of calling OpenD. */
function fakeFetcher(makeDoc) {
  return async () => ({ data: makeDoc(), provider: 'futu' })
}

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'invest-test-'))
}

function quarterReport(period, periodEnd, ftype, revenue, cost, gross, net, ocf, capex) {
  return {
    period,
    periodEnd,
    ftype,
    currency: 'USD',
    items: [
      { fieldId: 8002, value: revenue },
      { fieldId: 8004, value: gross },
      { fieldId: 8003, value: cost },
      { fieldId: 8037, value: net },
      { fieldId: 8015, value: ocf },
      { fieldId: 8046, value: -capex }
    ]
  }
}

function usFixture() {
  const quarters = []
  let rev = 1000
  for (let year = 2024; year <= 2025; year++) {
    for (let q = 1; q <= 4; q++) {
      rev = rev * 1.1
      const end = `${year}-${String(q * 3).padStart(2, '0')}-${['31', '30', '30', '31'][q - 1]}`
      quarters.push(quarterReport(`${year}/Q${q}`, end, 1, rev, rev * 0.4, rev * 0.6, rev * 0.2, rev * 0.3, rev * 0.1))
    }
  }
  const fy = quarterReport(
    '2025/FY',
    '2025-12-31',
    7,
    sum(
      quarters.filter((x) => x.period.startsWith('2025')),
      8002
    ),
    0,
    0,
    0,
    0,
    0
  )
  fy.items = [
    {
      fieldId: 8002,
      value: sum(
        quarters.filter((x) => x.period.startsWith('2025')),
        8002
      )
    },
    {
      fieldId: 8003,
      value: sum(
        quarters.filter((x) => x.period.startsWith('2025')),
        8003
      )
    },
    {
      fieldId: 8004,
      value: sum(
        quarters.filter((x) => x.period.startsWith('2025')),
        8004
      )
    },
    {
      fieldId: 8037,
      value: sum(
        quarters.filter((x) => x.period.startsWith('2025')),
        8037
      )
    },
    {
      fieldId: 8015,
      value: sum(
        quarters.filter((x) => x.period.startsWith('2025')),
        8015
      )
    },
    {
      fieldId: 8046,
      value: -sum(
        quarters.filter((x) => x.period.startsWith('2025')),
        8046
      )
    }
  ]
  const balance = [
    {
      period: '2024/FY',
      periodEnd: '2024-12-31',
      ftype: 7,
      currency: 'USD',
      items: [
        { fieldId: 8001, value: 4000 },
        { fieldId: 8101, value: 1000 },
        { fieldId: 8055, value: 3000 },
        { fieldId: 8100, value: 1000 }
      ]
    },
    {
      period: '2025/FY',
      periodEnd: '2025-12-31',
      ftype: 7,
      currency: 'USD',
      items: [
        { fieldId: 8001, value: 5000 },
        { fieldId: 8101, value: 1200 },
        { fieldId: 8055, value: 3800 },
        { fieldId: 8100, value: 1200 }
      ]
    }
  ]
  return {
    ticker: 'AAPL',
    code: 'US.AAPL',
    market: 'US',
    currency: 'USD',
    unit: 'million',
    financialType: 10,
    cumulative: false,
    statements: {
      income: { fields: [], reports: [...quarters, fy] },
      balance: { fields: [], reports: balance },
      cashflow: { fields: [], reports: quarters.map((q) => ({ ...q })) }
    },
    errors: {}
  }
}

function sum(reports, fieldId) {
  return reports.reduce((acc, r) => acc + (r.items.find((i) => i.fieldId === fieldId)?.value ?? 0), 0)
}

function hkHalfYearFixture() {
  const income = [
    {
      period: '2024/H1',
      periodEnd: '2024-06-30',
      ftype: 5,
      currency: 'HKD',
      items: [
        { fieldId: 5001, value: 200 },
        { fieldId: 5045, value: 40 }
      ]
    },
    {
      period: '2024/FY',
      periodEnd: '2024-12-31',
      ftype: 7,
      currency: 'HKD',
      items: [
        { fieldId: 5001, value: 450 },
        { fieldId: 5045, value: 90 }
      ]
    },
    {
      period: '2025/H1',
      periodEnd: '2025-06-30',
      ftype: 5,
      currency: 'HKD',
      items: [
        { fieldId: 5001, value: 240 },
        { fieldId: 5045, value: 50 }
      ]
    },
    {
      period: '2025/FY',
      periodEnd: '2025-12-31',
      ftype: 7,
      currency: 'HKD',
      items: [
        { fieldId: 5001, value: 520 },
        { fieldId: 5045, value: 110 }
      ]
    }
  ]
  return {
    ticker: '09992',
    code: 'HK.09992',
    market: 'HK',
    currency: 'HKD',
    unit: 'million',
    financialType: 11,
    cumulative: true,
    statements: {
      income: { fields: [], reports: income },
      balance: {
        fields: [],
        reports: [
          {
            period: '2025/FY',
            periodEnd: '2025-12-31',
            ftype: 7,
            currency: 'HKD',
            items: [
              { fieldId: 5001, value: 1000 },
              { fieldId: 5110, value: 400 }
            ]
          }
        ]
      },
      cashflow: { fields: [], reports: [] }
    },
    errors: {}
  }
}

test('build is idempotent and query renders default grid with derived margins', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const first = await build(config, 'AAPL', { fetcher: fakeFetcher(usFixture) })
  assert.equal(first.success, true, first.message)
  assert.ok(first.periodCount >= 8)
  const store = new SqliteStore(config.paths.db)
  const count1 = store.countMetricValues('AAPL')
  const result = await financialDataQuery(config, 'AAPL', { store })
  assert.ok(result.markdown.includes('AAPL'), result.markdown)
  assert.ok(result.markdown.includes('毛利率'), result.markdown)
  assert.ok(result.periods.length <= 6)
  const second = await build(config, 'AAPL', { fetcher: fakeFetcher(usFixture) })
  assert.equal(second.success, true)
  assert.equal(store.countMetricValues('AAPL'), count1)
  const batches = store.listBatches('AAPL')
  assert.equal(batches.length, 2)
  store.close()
})

test('explicit metric + period returns the ratio row and honors period_type', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  await build(config, 'AAPL', { fetcher: fakeFetcher(usFixture) })
  const store = new SqliteStore(config.paths.db)
  const result = await financialDataQuery(config, 'AAPL', { metrics: '毛利率', periods: '2025Q2', store })
  assert.ok(result.markdown.includes('毛利率'), result.markdown)
  assert.ok(result.markdown.includes('2025Q2'), result.markdown)
  assert.ok(/60\.00%/.test(result.markdown), result.markdown)
  store.close()
})

test('unknown metric and period produce notes, not a crash', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  await build(config, 'AAPL', { fetcher: fakeFetcher(usFixture) })
  const store = new SqliteStore(config.paths.db)
  const result = await financialDataQuery(config, 'AAPL', { metrics: '不存在的指标', periods: '2099Q1', store })
  assert.ok(result.notes.length >= 2)
  assert.ok(result.markdown.includes('注意'))
  store.close()
})

test('half-year-only issuer adapts to cumulative display', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  await build(config, '09992', { fetcher: fakeFetcher(hkHalfYearFixture) })
  const store = new SqliteStore(config.paths.db)
  const result = await financialDataQuery(config, '09992', { store })
  assert.equal(result.periodType, 'ADAPTIVE')
  assert.ok(result.markdown.includes('FY2025'), result.markdown)
  assert.ok(result.markdown.includes('2025Q2'), result.markdown)
  store.close()
})

test('default query renders an explicit YoY column for recent periods', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'invest-test-'))
  const config = loadConfig({ home })
  await build(config, 'AAPL', { fetcher: fakeFetcher(usFixture) })
  const store = new SqliteStore(config.paths.db)
  const result = await financialDataQuery(config, 'AAPL', { store })
  assert.ok(result.markdown.includes('同比变化'), result.markdown)
  assert.ok(/\| [+-]?\d+\.\d+% \|/.test(result.markdown), result.markdown)
  store.close()
})
