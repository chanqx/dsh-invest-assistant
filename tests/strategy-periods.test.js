/**
 * Per-period reporting tests: the pure slicer in `engine/periods.js` and the
 * facade route that re-slices a stored run without re-simulating.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { closeStore, createStore } from '../lib/infra/db/store.js'
import { computePeriodMetrics, normalizeGrain, periodKeyOf } from '../lib/domain/strategy/periods.js'
import { reportPeriods, runStrategy } from '../lib/application/strategy/routes.js'

let root
let config
let bars
let store

/** @param {Date} date */
function iso(date) {
  return date.toISOString().slice(0, 10)
}

/** Weekday daily bars with a steady uptrend and one gap-up bar. @param {number} count */
function makeBars(count) {
  const out = []
  const cursor = new Date(Date.UTC(2023, 0, 2))
  while (out.length < count) {
    const day = cursor.getUTCDay()
    if (day !== 0 && day !== 6) {
      const i = out.length
      const base = 100 * 1.002 ** i
      const close = i === 25 ? base * 1.05 : base
      out.push({
        timeKey: iso(cursor),
        date: iso(cursor),
        open: close * 0.995,
        high: close * 1.01,
        low: close * 0.99,
        close,
        volume: i === 25 ? 2000000 : 1000000
      })
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return out
}

/** @param {number} actual @param {number} expected */
function near(actual, expected, message) {
  assert.ok(Math.abs(Number(actual) - expected) < 1e-6, `${message}: ${actual} != ${expected}`)
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'invest-strategy-periods-'))
  config = {
    paths: { db: join(root, 'fin.db') },
    storage: { medium: 'sqlite' },
    sources: { futu: { enabled: false, openDHost: '127.0.0.1', openDPort: 11111 } },
    strategy: {
      kline: { ktype: 'K_DAY', autype: 'QFQ', maxCount: 1000, pageDelayMs: 0, maxAgeDays: 7, maxWindowYears: 20 },
      backtest: {
        defaultCapital: 1000000,
        fillModel: 'next_open',
        commissionBps: 3,
        minCommission: 0,
        slippageBps: 2,
        stampDutyBps: { CN: 5, HK: 0, US: 0 },
        riskFreeRatePct: 2,
        tradingDaysPerYear: 252,
        lotSize: { US: 1, HK: 100, CN: 100 }
      }
    }
  }
  bars = makeBars(600)
  store = createStore(config)
  store.upsertKlines('AAPL', 'US', 'K_DAY', 'QFQ', bars)
})

after(() => {
  closeStore(store)
  rmSync(root, { recursive: true, force: true })
})

test('grain names normalize and unknown ones are rejected', () => {
  assert.equal(normalizeGrain('quarter'), 'quarter')
  assert.equal(normalizeGrain('Q'), 'quarter')
  assert.equal(normalizeGrain('h'), 'half')
  assert.equal(normalizeGrain('FY'), 'year')
  assert.equal(normalizeGrain(undefined), 'quarter')
  assert.throws(() => normalizeGrain('month'), /unknown period grain/)
})

test('period labels follow the FY / H / Q convention', () => {
  assert.equal(periodKeyOf('2024-02-29', 'quarter'), '2024Q1')
  assert.equal(periodKeyOf('2024-12-31', 'quarter'), '2024Q4')
  assert.equal(periodKeyOf('2024-06-30', 'half'), '2024H1')
  assert.equal(periodKeyOf('2024-07-01', 'half'), '2024H2')
  assert.equal(periodKeyOf('2024-07-01', 'year'), 'FY2024')
})

test('period returns chain to the total and drawdown stays inside the period', () => {
  const report = computePeriodMetrics({
    equity: [
      { date: '2024-01-05', equity: 1100, exposure: 0 },
      { date: '2024-03-28', equity: 1200, exposure: 1 },
      { date: '2024-04-02', equity: 1080, exposure: 1 },
      { date: '2024-05-10', equity: 990, exposure: 1 },
      { date: '2024-06-28', equity: 1320, exposure: 1 }
    ],
    roundTrips: [
      { entryDate: '2024-02-10', pnl: 100, returnPct: 10, days: 20 },
      { entryDate: '2024-05-10', pnl: -40, returnPct: -4, days: 10 },
      { entryDate: '2024-06-20', pnl: 60, returnPct: 6, days: 5 }
    ],
    capital: 1000,
    grain: 'quarter',
    riskFreeRatePct: 0,
    tradingDaysPerYear: 252
  })
  assert.equal(report.grain, 'quarter')
  assert.deepEqual(report.periods.map((p) => p.period), ['2024Q1', '2024Q2'])

  const [q1, q2] = report.periods
  near(q1.returnPct, 20, 'Q1 return uses the initial capital')
  near(q1.maxDrawdownPct, 0, 'Q1 never dips below its own peak')
  near(q1.exposurePct, 50, 'Q1 holds a position on 1 of 2 days')
  equal_(q1.tradeCount, 1)

  // Q2 measures against Q1's close (1200) and its own peak (1080), not the run peak.
  near(q2.returnPct, 10, 'Q2 return chains from the previous close')
  near(q2.maxDrawdownPct, 8.3333, 'Q2 drawdown is measured inside the period')
  equal_(q2.tradeCount, 2)
  near(q2.winRatePct, 50, 'one winner, one loser')
  near(q2.endEquity, 1320, 'closing equity is reported')

  near(report.totals.returnPct, 32, 'totals chain back to the initial capital')
  equal_(report.totals.tradeCount, 3)
  equal_(report.totals.periodCount, 2)
})

test('coarser grains produce fewer, wider periods for the same curve', () => {
  const equity = []
  for (let month = 0; month < 24; month += 1) {
    const date = new Date(Date.UTC(2023, month, 15))
    equity.push({ date: iso(date), equity: 1000 * 1.01 ** month, exposure: 1 })
  }
  const quarters = computePeriodMetrics({ equity, capital: 1000, grain: 'quarter' })
  const halves = computePeriodMetrics({ equity, capital: 1000, grain: 'half' })
  const years = computePeriodMetrics({ equity, capital: 1000, grain: 'year' })
  equal_(quarters.periods.length, 8)
  equal_(halves.periods.length, 4)
  equal_(years.periods.length, 2)
  // Whatever the slicing, the total return is the same curve (1000 × 1.01^23).
  for (const report of [quarters, halves, years]) near(report.totals.returnPct, 25.7163, 'total return is grain-independent')
})

test('a curve without points reports a warning instead of throwing', () => {
  const report = computePeriodMetrics({ equity: [], capital: 1000, grain: 'year' })
  assert.deepEqual(report.periods, [])
  assert.equal(report.totals.returnPct, 0)
  assert.equal(report.warnings.length, 1)
})

test('periods stay chronological across year boundaries', () => {
  // Regression: the ordering rank used to strip the year at offset 2, which only
  // works for FY2024 — it made every 2024Q1/2024H1 rank 0 and the table came out
  // as 2024H1, 2025H1, 2024H2, 2025H2.
  const equity = []
  for (let month = 0; month < 30; month += 1) {
    equity.push({ date: iso(new Date(Date.UTC(2024, month, 15))), equity: 1000 + month, exposure: 1 })
  }
  const quarters = computePeriodMetrics({ equity, capital: 1000, grain: 'quarter' })
  assert.deepEqual(
    quarters.periods.map((p) => p.period),
    ['2024Q1', '2024Q2', '2024Q3', '2024Q4', '2025Q1', '2025Q2', '2025Q3', '2025Q4', '2026Q1', '2026Q2']
  )
  const halves = computePeriodMetrics({ equity, capital: 1000, grain: 'half' })
  assert.deepEqual(
    halves.periods.map((p) => p.period),
    ['2024H1', '2024H2', '2025H1', '2025H2', '2026H1']
  )
  const years = computePeriodMetrics({ equity, capital: 1000, grain: 'year' })
  assert.deepEqual(years.periods.map((p) => p.period), ['FY2024', 'FY2025', 'FY2026'])
  // Period returns must still chain: 1000 → 1029 is +2.9% overall.
  near(years.totals.returnPct, 2.9, 'totals stay stable regardless of ordering')
})

test('the facade re-slices a stored run without re-simulating it', async () => {
  const { start, end } = { start: bars[0].date, end: bars.at(-1).date }
  const first = await runStrategy(config, { ticker: 'AAPL', start, end, capital: 100000, period: 'quarter' })
  assert.equal(first.ok, true)
  assert.equal(first.period, 'quarter')
  assert.ok(first.periods.periods.length > 1)
  assert.equal(first.periods.totals.tradeCount, first.run.tradeCount)

  const byRunId = await reportPeriods(config, { runId: first.run.runId, period: 'year' })
  assert.equal(byRunId.runId, first.run.runId)
  assert.ok(byRunId.periods.periods.length < first.periods.periods.length)
  near(byRunId.periods.totals.returnPct, first.periods.totals.returnPct, 're-slicing keeps the total return')

  const byTicker = await reportPeriods(config, { ticker: 'AAPL', period: 'half' })
  assert.equal(byTicker.ticker, 'AAPL')
  assert.ok(byTicker.periods.periods.length >= 2)

  await assert.rejects(() => reportPeriods(config, { ticker: 'AAPL', period: 'month' }), /unknown period grain/)
  await assert.rejects(() => reportPeriods(config, { ticker: 'MSFT', period: 'year' }), /no stored backtest run/)
})

/** Integer comparison that prints the offending value. @param {any} actual @param {number} expected */
function equal_(actual, expected) {
  assert.equal(Number(actual), expected)
}
