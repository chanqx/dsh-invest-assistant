/**
 * @module tests/diagnosis-forensics
 * Accounting-quality scores: Piotroski F, Altman Z, Beneish M and Sloan accruals
 * over a synthetic statement block, so the arithmetic and every degradation path
 * are pinned without touching the network or the local database.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { computeForensics } from '../lib/application/diagnosis/forensics.js'

/**
 * Build a financial block shaped like evidence.financial. Defaults describe a
 * business improving on every axis a year over year, except share count.
 */
function financial(overrides = {}) {
  const cells = {
    REVENUE: { '2026Q3': 1200, '2025Q3': 1000 },
    GROSS_PROFIT: { '2026Q3': 600, '2025Q3': 450 },
    NET_INCOME: { '2026Q3': 120, '2025Q3': 100 },
    OPERATING_CF: { '2026Q3': 200, '2025Q3': 180 },
    TOTAL_ASSETS: { '2026Q3': 2000, '2025Q3': 1800 },
    TOTAL_LIABILITIES: { '2026Q3': 800, '2025Q3': 800 },
    TOTAL_CURRENT_ASSETS: { '2026Q3': 800, '2025Q3': 600 },
    TOTAL_CURRENT_LIABILITIES: { '2026Q3': 400, '2025Q3': 400 },
    RETAINED_EARNINGS: { '2026Q3': 500 },
    OPERATING_INCOME: { '2026Q3': 200 },
    ACCOUNTS_RECEIVABLE: { '2026Q3': 240, '2025Q3': 200 },
    PPE: { '2026Q3': 600, '2025Q3': 500 },
    DEPRECIATION_AMORTIZATION: { '2026Q3': 60, '2025Q3': 50 },
    SGA_EXPENSE: { '2026Q3': 180, '2025Q3': 150 },
    LONG_TERM_BORROWING: { '2026Q3': 300, '2025Q3': 400 },
    SHARE_CAPITAL: { '2026Q3': 120, '2025Q3': 100 },
    ...overrides
  }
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
    currency: 'CNY',
    periods: [...periods].sort().reverse(),
    rows: [],
    values
  }
}

test('forensics: the four scores read the newest period against the same quarter last year', () => {
  const result = computeForensics({ financial: financial(), marketCap: 4000 })
  assert.equal(result.available, true)
  assert.deepEqual(result.piotroski.basis, { current: '2026Q3', prior: '2025Q3' })
  // Nine signals, eight passed: the share count grew, so dilution is scored as a fail.
  assert.equal(result.piotroski.maxScore, 9)
  assert.equal(result.piotroski.evaluable, 9)
  assert.equal(result.piotroski.score, 8)
  const failed = result.piotroski.signals.filter((row) => row.passed === false).map((row) => row.id)
  assert.deepEqual(failed, ['noNewShares'])
  assert.equal(result.altman.z, 4.52)
  assert.equal(result.altman.zone, 'safe')
  assert.equal(result.beneish.m, -2.564)
  assert.equal(result.beneish.flag, false)
  assert.equal(result.accruals.ratio, -0.04)
  assert.equal(result.accruals.high, false)
})

test('forensics: Altman Z refuses to guess without a market cap', () => {
  const result = computeForensics({ financial: financial(), marketCap: null })
  assert.equal(result.altman.available, false)
  // X4 wants market value of equity; the book variant is a different score.
  assert.match(result.altman.note, /缺 X4/)
  assert.match(result.altman.note, /不用账面权益替代/)
  // The other three scores do not depend on the market cap and keep working.
  assert.equal(result.piotroski.score, 8)
  assert.equal(result.beneish.available, true)
})

test('forensics: a missing prior-year period nulls the year-over-year signals instead of scoring them', () => {
  const onlyCurrent = financial()
  for (const key of Object.keys(onlyCurrent.values)) {
    if (key.startsWith('2025Q3|')) delete onlyCurrent.values[key]
  }
  onlyCurrent.periods = ['2026Q3']
  const result = computeForensics({ financial: onlyCurrent, marketCap: 4000 })
  const unscored = result.piotroski.signals.filter((row) => row.passed === null).map((row) => row.id)
  assert.deepEqual(unscored, ['roaRising', 'leverageDown', 'currentRatioUp', 'noNewShares', 'marginUp', 'turnoverUp'])
  assert.equal(result.piotroski.evaluable, 3)
  assert.match(result.piotroski.note, /同比类信号无法评估/)
  // Beneish is a year-over-year score by construction, so it disables itself.
  assert.equal(result.beneish.available, false)
  assert.match(result.beneish.note, /缺上年同期数据/)
})

test('forensics: a filer without a current-liability line falls back to total liabilities, and says so', () => {
  const hk = financial()
  delete hk.values['2026Q3|TOTAL_CURRENT_LIABILITIES']
  delete hk.values['2025Q3|TOTAL_CURRENT_LIABILITIES']
  const result = computeForensics({ financial: hk, marketCap: 4000 })
  assert.equal(result.beneish.available, true)
  assert.match(result.beneish.note, /LVGI 缺流动负债或长期借款，改用负债总计作杠杆代理/)
  // The current ratio needs both sides, so that one signal stays unscored.
  const currentRatio = result.piotroski.signals.find((row) => row.id === 'currentRatioUp')
  assert.equal(currentRatio.passed, null)
})

test('forensics: a missing sign-carrying index disables Beneish rather than neutralising it', () => {
  const noSgi = financial()
  for (const period of ['2026Q3', '2025Q3']) delete noSgi.values[period + '|REVENUE']
  const result = computeForensics({ financial: noSgi, marketCap: 4000 })
  assert.equal(result.beneish.available, false)
  assert.match(result.beneish.note, /缺 SGI/)
  assert.match(result.beneish.note, /不做中性化/)
})

test('forensics: a missing neutral index is substituted with 1.0 and reported', () => {
  const noReceivables = financial()
  delete noReceivables.values['2026Q3|ACCOUNTS_RECEIVABLE']
  delete noReceivables.values['2025Q3|ACCOUNTS_RECEIVABLE']
  const result = computeForensics({ financial: noReceivables, marketCap: 4000 })
  assert.equal(result.beneish.available, true)
  assert.deepEqual(result.beneish.neutralised, ['DSRI'])
  assert.match(result.beneish.note, /按中性值 1 代入：DSRI/)
})

test('forensics: an empty statement block reports unavailable instead of scoring zero', () => {
  const result = computeForensics({ financial: { periods: [], values: {} } })
  assert.equal(result.available, false)
  assert.match(result.note, /会计质量评分不可用/)
})
