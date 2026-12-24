/**
 * @module tests/half-year-profile
 * A company that publishes only an interim (30 June) and an annual report must
 * read as H1 + FY, never as a quarterly series whose Q4 columns are all empty.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../lib/infra/base/config.js'
import { SqliteStore } from '../lib/infra/db/store.js'
import { buildRichProfile } from '../lib/application/profileData.js'
import { tempHome } from './helpers/workspace.js'

/** Half-yearly issuer: one CUMULATIVE row per 30 June plus one FY row per year. */
function seedHalfYear(config) {
  const store = new SqliteStore(config.paths.db)
  store.upsertCompany({ ticker: '00001', market: 'HK', name: 'CKHH', currency: 'HKD', fy_end_month: 12 })
  const rows = []
  const flow = (period, type, revenue) => {
    for (const [code, share] of [
      ['REVENUE', 1],
      ['GROSS_PROFIT', 0.55],
      ['OPERATING_INCOME', 0.2],
      ['NET_INCOME', 0.15]
    ])
      rows.push({
        fiscal_period: period,
        period_type: type,
        metric_code: code,
        value: revenue * share,
        currency: 'HKD',
        unit: 'million',
        source: 'EASTMONEY'
      })
  }
  // A balance-sheet Q4 row exists for every year — the very row that used to leak
  // an empty 2024Q4 column into the income axis.
  const stock = (period, assets) =>
    rows.push({
      fiscal_period: period,
      period_type: 'SINGLE_Q',
      metric_code: 'TOTAL_ASSETS',
      value: assets,
      currency: 'HKD',
      unit: 'million',
      source: 'EASTMONEY'
    })
  for (const [year, revenue] of [
    [2023, 275575],
    [2024, 281351],
    [2025, 280036]
  ]) {
    flow(`${year}Q2`, 'CUMULATIVE', revenue / 2)
    flow(`FY${year}`, 'FY', revenue)
    stock(`${year}Q4`, revenue * 4)
  }
  // Legacy quarterly rows from before the issuer switched to half-year
  // reporting make SINGLE_Q look like the dossier's granularity; the income
  // axis still has to come from the CUMULATIVE H1 + FY rows only.
  for (const period of ['2014Q1', '2014Q2', '2014Q3', '2014Q4']) flow(period, 'SINGLE_Q', 100)
  flow('2026Q2', 'CUMULATIVE', 136485)
  stock('2026Q4', 1155673)
  store.replaceMetricValues('00001', rows)
  store.close()
}

test('a half-yearly issuer lists H1 and FY, never an empty Q4 column', async () => {
  const config = loadConfig({ home: tempHome('invest-half-year-') })
  seedHalfYear(config)
  const rich = await buildRichProfile(config, '00001', { quarters: 8 })

  // 收入和利润 axis: interim labelled H1, paired with the annual column.
  assert.deepEqual(rich.incomePeriods, [
    '2023H1',
    'FY2023',
    '2024H1',
    'FY2024',
    '2025H1',
    'FY2025',
    '2026H1'
  ])
  assert.ok(
    rich.incomePeriods.every((p) => /^\d{4}H1$/.test(p) || /^FY\d{4}$/.test(p)),
    'every column is either an interim half-year or an annual period'
  )
  // Composition columns are the same set, newest first.
  assert.deepEqual(rich.incomeCompositionPeriods, [...rich.incomePeriods].reverse())

  const revenue = rich.compositions.income.find((n) => n.code === 'REVENUE')
  assert.equal(revenue.cells.length, rich.incomeCompositionPeriods.length)
  assert.ok(
    revenue.cells.every((c) => c.value != null),
    'no empty column: a half-year reporter carries a value in every period'
  )
  assert.deepEqual(
    revenue.cells.map((c) => c.value),
    [136485, 280036, 140018, 281351, 140675.5, 275575, 137787.5]
  )

  // Margins follow the mixed axis and keep a percentage-point YoY.
  const margin = rich.compositions.income.find((n) => n.code === 'GROSS_MARGIN')
  assert.ok(margin.cells.every((c) => c.value != null))
  assert.equal(margin.cells[0].yoyPp, 0)

  // Dossier cards and the panel subtitle read the interim column.
  assert.equal(rich.profile.revenueProfit.latestPeriod, '2026H1')
  assert.equal(rich.profile.revenueProfit.basis, '半年度（H1）/ 年度（FY）')
  // profile.trend.periods keeps the historical newest-first order; the rich
  // payload's incomePeriods is the ascending chart order.
  assert.deepEqual(rich.profile.revenueProfit.periods, [...rich.incomePeriods].reverse())

  // Trend series: YoY of an H1 column compares with the same H1 a year earlier.
  const trend = rich.profile.revenueProfit.trend.metrics.find((m) => m.code === 'REVENUE')
  const yoyOf = (period) => trend.series.find((s) => s.period === period)?.yoy
  assert.equal(yoyOf('2024H1'), 2.1)
  assert.equal(yoyOf('FY2024'), 2.1)
  assert.equal(yoyOf('2023H1'), null, 'the first interim has no prior half-year')
})

test('the shared axis still drives the 现金及债务 panels unchanged', async () => {
  const config = loadConfig({ home: tempHome('invest-half-year-cash-') })
  seedHalfYear(config)
  const rich = await buildRichProfile(config, '00001', { quarters: 8 })
  // Only 收入和利润 gets its own axis; `periods` / `compositionPeriods` keep the
  // label-scoped list every other panel reads, so nothing else can shift.
  assert.deepEqual(rich.compositionPeriods, [...rich.periods].reverse())
  assert.notDeepEqual(rich.incomePeriods, rich.periods)
  // The balance sheet keeps its own composition columns, untouched by the split.
  const assets = rich.compositions.balance.find((n) => n.code === 'TOTAL_ASSETS')
  assert.equal(assets.cells.length, rich.compositionPeriods.length)
})

test('a quarterly reporter is never relabelled as half-yearly', async () => {
  const config = loadConfig({ home: tempHome('invest-quarterly-') })
  const store = new SqliteStore(config.paths.db)
  store.upsertCompany({ ticker: 'AAPL', market: 'US', name: 'Apple', currency: 'USD', fy_end_month: 12 })
  const rows = []
  for (const [period, revenue] of [
    ['2025Q1', 100],
    ['2025Q2', 110],
    ['2025Q3', 120],
    ['2025Q4', 130],
    ['FY2025', 460],
    ['2026Q1', 115]
  ])
    rows.push({
      fiscal_period: period,
      period_type: period.startsWith('FY') ? 'FY' : 'SINGLE_Q',
      metric_code: 'REVENUE',
      value: revenue,
      currency: 'USD',
      unit: 'million',
      source: 'EASTMONey'.replace('MONey', 'MONEY')
    })
  store.replaceMetricValues('AAPL', rows)
  store.close()

  const rich = await buildRichProfile(config, 'AAPL', { quarters: 8 })
  assert.deepEqual(rich.incomePeriods, rich.periods)
  assert.deepEqual(rich.incomeCompositionPeriods, rich.compositionPeriods)
  assert.equal(rich.profile.revenueProfit.basis, '最近季度')
  assert.ok(rich.incomePeriods.every((p) => /^\d{4}Q[1-4]$/.test(p)))
})
