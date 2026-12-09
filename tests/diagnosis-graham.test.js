/**
 * @module tests/diagnosis-graham
 * Graham yardsticks: NCAV and the aggregate Graham Number over a synthetic
 * statement block, so both arithmetic paths and every degradation path are
 * pinned without touching the network or the local database.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { computeGraham } from '../lib/application/diagnosis/graham.js'

/** Build a financial block shaped like evidence.financial. */
function financial(cells, overrides = {}) {
  const values = {}
  const periods = new Set()
  for (const [code, byPeriod] of Object.entries(cells)) {
    for (const [period, value] of Object.entries(byPeriod)) {
      periods.add(period)
      values[period + '|' + code] = { value, unit: 'million' }
    }
  }
  return {
    available: true,
    periodType: 'SINGLE_Q',
    currency: 'USD',
    periods: [...periods].sort().reverse(),
    rows: [],
    values,
    ...overrides
  }
}

/** Four single quarters plus the balance-sheet lines, all on one grid. */
function standard(cells = {}) {
  return financial({
    NET_INCOME: { '2026Q3': 300, '2026Q2': 250, '2026Q1': 200, '2025Q4': 250 },
    TOTAL_EQUITY: { '2026Q3': 9000 },
    TOTAL_CURRENT_ASSETS: { '2026Q3': 4000 },
    TOTAL_LIABILITIES: { '2026Q3': 2500 },
    ACCOUNTS_RECEIVABLE: { '2026Q3': 800 },
    INVENTORY: { '2026Q3': 400 },
    ...cells
  })
}

const SETTINGS = { netIncomeMetric: 'NET_INCOME', equityMetrics: ['TOTAL_EQUITY'] }

test('graham: NCAV is current assets minus all liabilities, on one period', () => {
  const result = computeGraham({ financial: standard(), settings: SETTINGS })
  assert.equal(result.ncav.available, true)
  assert.equal(result.ncav.period, '2026Q3')
  assert.equal(result.ncav.ncav, 1500)
  // 75% of receivables and 50% of inventory are written off.
  assert.equal(result.ncav.ncavAdjusted, 1500 - 800 * 0.25 - 400 * 0.5)
  assert.equal(result.ncav.buyRatio, 0.6667)
  assert.deepEqual(result.ncav.discounts.applied, ['应收账款 × 0.75', '存货 × 0.5'])
})

test('graham: a negative NCAV is reported as a verdict, not as a failure', () => {
  const result = computeGraham({
    financial: standard({ TOTAL_LIABILITIES: { '2026Q3': 6000 } }),
    settings: SETTINGS
  })
  assert.equal(result.ncav.available, true)
  assert.equal(result.ncav.ncav, -2000)
  assert.match(result.ncav.note, /NCAV 为负/)
})

test('graham: NCAV refuses to mix periods when one line is missing from the newest quarter', () => {
  const block = standard()
  // The newest period holds current assets but no liability total, so the screen
  // must fall back to the newest period where BOTH exist rather than subtracting
  // a 2026Q2 liability from a 2026Q3 asset.
  block.values['2026Q2|TOTAL_LIABILITIES'] = { value: 2400, unit: 'million' }
  block.values['2026Q2|TOTAL_CURRENT_ASSETS'] = { value: 3900, unit: 'million' }
  delete block.values['2026Q3|TOTAL_LIABILITIES']
  const result = computeGraham({ financial: block, settings: SETTINGS })
  assert.equal(result.ncav.available, true)
  assert.equal(result.ncav.period, '2026Q2')
  assert.equal(result.ncav.ncav, 3900 - 2400)
})

test('graham: the Graham Number uses the aggregate form so no share count is needed', () => {
  const result = computeGraham({ financial: standard(), settings: SETTINGS })
  const g = result.grahamNumber
  assert.equal(g.available, true)
  assert.equal(g.netIncome, 1000)
  assert.equal(g.equity, 9000)
  assert.equal(g.value, Number(Math.sqrt(22.5 * 1000 * 9000).toFixed(2)))
  assert.match(g.netIncomeBasis, /^TTM/)
})

test('graham: the price ratio only appears when the cap shares the statement currency', () => {
  const same = computeGraham({ financial: standard(), marketCap: 3000, marketCapCurrency: 'USD', settings: SETTINGS })
  assert.equal(same.grahamNumber.priceToNumber, Number((3000 / same.grahamNumber.value).toFixed(4)))
  const other = computeGraham({ financial: standard(), marketCap: 3000, marketCapCurrency: 'CNY', settings: SETTINGS })
  assert.equal(other.grahamNumber.priceToNumber, null)
  assert.match(other.grahamNumber.note, /币种不一致/)
})

test('graham: a loss-making company has no Graham Number, and the reason says so', () => {
  const block = standard({ NET_INCOME: { '2026Q3': -300, '2026Q2': -250, '2026Q1': -200, '2025Q4': -250 } })
  const result = computeGraham({ financial: block, settings: SETTINGS })
  assert.equal(result.grahamNumber.available, false)
  assert.match(result.grahamNumber.note, /净利润/)
  // NCAV does not depend on earnings, so it must survive.
  assert.equal(result.ncav.available, true)
})

test('graham: negative equity disables the Graham Number instead of producing NaN', () => {
  const block = standard({ TOTAL_EQUITY: { '2026Q3': -500 } })
  const result = computeGraham({ financial: block, settings: SETTINGS })
  assert.equal(result.grahamNumber.available, false)
  assert.match(result.grahamNumber.note, /股东权益为负/)
})

test('graham: an empty statement block reports unavailable instead of zero', () => {
  const result = computeGraham({ financial: { available: false, periods: [], values: {} }, settings: SETTINGS })
  assert.equal(result.available, false)
  assert.match(result.note, /无财务数据/)
})
