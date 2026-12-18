import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { createStore } from '../lib/infra/db/store.js'
import { parseDividendPerShare } from '../lib/infra/futu/corporateActions.js'
import {
  build,
  forceBuild,
  normalizeActionDate,
  query,
  rowsFromCorporateActions
} from '../lib/domain/shareholderReturn/service.js'

function tempConfig() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shr-'))
  const config = loadConfig({ home })
  const store = createStore(config)
  store.upsertCompany({ ticker: '00700', market: 'HK', currency: 'HKD', fy_end_month: 12 })
  return { config, store, close: () => store.close() }
}

/** Futu corporate-actions payload: two dividends + two buybacks inside FY2025. */
function payload() {
  return {
    issuedShares: 10_000_000_000,
    dividends: [
      { statement: '末期息 5.3 港元', ex_date: '2025/06/10', pub_date: '2025/05/20' },
      { statement: '中期息 2.7 港元', ex_date: '2025/09/11', pub_date: '2025/08/21' },
      // In-kind distribution carries no cash and must be skipped.
      { statement: '每10股获发1股美团', ex_date: '2025/09/11' }
    ],
    buybacks: [
      { buy_back_money: 3_000_000_000, end_date_str: '2025/05/30' },
      { buy_back_money: 1_000_000_000, end_date_str: '2025/06/15' }
    ],
    path: '/tmp/00700_corporate_actions.json'
  }
}

test('shareholderReturn: per-share dividend text is parsed into a cash amount', () => {
  assert.deepEqual(parseDividendPerShare('末期息 5.3 港元'), { perShare: 5.3, currency: 'HKD' })
  assert.deepEqual(parseDividendPerShare('Cash Dividend: 0.25 USD Per Share'), { perShare: 0.25, currency: 'USD' })
  // "每 10 股派 2.5 港元" is 0.25 per share.
  assert.deepEqual(parseDividendPerShare('每 10 股派 2.5 港元'), { perShare: 0.25, currency: 'HKD' })
  // In-kind / scrip distributions are not cash dividends.
  assert.equal(parseDividendPerShare('每10股获发1股美团'), null)
  assert.equal(parseDividendPerShare('送股 1 股'), null)
  assert.equal(parseDividendPerShare(''), null)
})

test('shareholderReturn: several actions in one quarter accumulate into one value', () => {
  const { rows, warnings } = rowsFromCorporateActions(payload(), { fyEndMonth: 12, currency: 'HKD' })
  assert.deepEqual(warnings, [])
  const q2 = rows.find((r) => r.period === '2025Q2')
  const q3 = rows.find((r) => r.period === '2025Q3')
  assert.ok(q2 && q3)
  // 5.3 x 10bn = 53,000 million in Q2; both buy-backs (3,000m + 1,000m) fall in
  // Q2 as well and are accumulated into ONE value.
  assert.equal(q2.dividend, 53000)
  assert.equal(q2.buyback, 4000)
  // Q3 holds only the interim dividend (2.7 x 10bn = 27,000m).
  assert.equal(q3.dividend, 27000)
  assert.equal(q3.buyback, null)
})

test('shareholderReturn: a March fiscal-year end still labels quarters in natural years', () => {
  // BABA closes its fiscal year in March: an action on 2026-09-30 must land in
  // 2026Q3, never in the fiscal 2027Q2 (a quarter that has not happened yet).
  const { rows } = rowsFromCorporateActions(
    {
      issuedShares: 1_000_000_000,
      dividends: [{ statement: '每股派 0.5 元', ex_date: '2026/09/30' }],
      buybacks: [{ buy_back_money: 2598_000_000, end_date_str: '2026/09/30' }]
    },
    { fyEndMonth: 3, currency: 'CNY' }
  )
  assert.deepEqual(
    rows.map((r) => r.period),
    ['2026Q3']
  )
  assert.equal(rows[0].dividend, 500)
  assert.equal(rows[0].buyback, 2598)
})

test('shareholderReturn: build writes quarterly FUTU_API rows and skips when stored', async () => {
  const { config, store, close } = tempConfig()
  try {
    const first = await build(config, '00700', {
      store,
      // The dispatcher wraps a provider payload with its provider name; a stub
      // fetcher must do the same to keep the rows tagged FUTU_API.
      fetcher: async () => ({ data: payload(), provider: 'futu', warnings: [] })
    })
    assert.equal(first.success, true)
    assert.equal(first.skipped, false)
    assert.match(first.message, /富途企业行动/)
    const rows = store.listMetricValues('00700', { metricCodes: ['SHARE_BUYBACK', 'DIVIDENDS_PAID'] })
    assert.equal(rows.length, 3)
    assert.ok(rows.every((r) => r.period_type === 'SINGLE_Q'))
    assert.ok(rows.every((r) => r.source === 'FUTU_API'))

    // A second build short-circuits on the stored quarters (no network call).
    let called = false
    const second = await build(config, '00700', {
      store,
      fetcher: async () => {
        called = true
        return payload()
      }
    })
    assert.equal(second.skipped, true)
    assert.equal(called, false)
  } finally {
    close()
  }
})

test('shareholderReturn: an empty buy-back half never takes the dividends down', async () => {
  const { config, store, close } = tempConfig()
  try {
    // Futu answers with dividends but no buy-back records (the HK endpoint used
    // to fail outright; a market simply having none must degrade the same way).
    const out = await build(config, '00700', {
      store,
      fetcher: async () => ({
        data: {
          issuedShares: 10_000_000_000,
          dividends: payload().dividends,
          buybacks: [],
          path: '/tmp/ca.json'
        },
        provider: 'futu',
        warnings: []
      })
    })
    assert.equal(out.parts.dividends.success, true)
    assert.equal(out.parts.buybacks.success, false)
    assert.match(out.parts.buybacks.message, /未返回回购记录/)
    // One success is enough: the panel must not report the whole build as failed.
    assert.equal(out.success, true)
    const dividends = store.listMetricValues('00700', { metricCodes: ['DIVIDENDS_PAID'] })
    assert.ok(dividends.length > 0)
    assert.ok(dividends.every((r) => r.period_type === 'SINGLE_Q' && r.source === 'FUTU_API'))
  } finally {
    close()
  }
})

test('shareholderReturn: the window is counted in quarters, not years', async () => {
  const { config, store, close } = tempConfig()
  try {
    const out = await build(config, '00700', {
      quarters: 2,
      store,
      fetcher: async () => ({
        issuedShares: 10_000_000_000,
        dividends: [
          { statement: '末期息 5.3 港元', ex_date: '2024/06/10' },
          { statement: '中期息 2.7 港元', ex_date: '2024/09/11' },
          { statement: '末期息 5.3 港元', ex_date: '2025/06/10' },
          { statement: '中期息 2.7 港元', ex_date: '2025/09/11' }
        ],
        buybacks: [],
        path: '/tmp/ca.json'
      })
    })
    assert.equal(out.quarters, 2)
    assert.deepEqual(
      out.rows.map((r) => r.period),
      ['2025Q3', '2025Q2']
    )
    // Everything fetched is still stored; only the returned window is trimmed.
    assert.equal(store.listMetricValues('00700', { metricCodes: ['DIVIDENDS_PAID'] }).length, 4)
  } finally {
    close()
  }
})

test('shareholderReturn: forceBuild refetches and retires legacy annual rows', async () => {
  const { config, store, close } = tempConfig()
  try {
    // Legacy annual row produced by the old cash-flow extraction.
    store.upsertMetricValue('00700', {
      fiscal_period: 'FY2025',
      period_type: 'FY',
      metric_code: 'DIVIDENDS_PAID',
      value: 39907,
      source: 'KEYWORD',
      unit: 'million'
    })
    const out = await forceBuild(config, '00700', { store, fetcher: async () => payload() })
    assert.equal(out.success, true)
    const remaining = store.listMetricValues('00700', { metricCodes: ['DIVIDENDS_PAID'] })
    assert.ok(
      remaining.every((r) => r.source !== 'KEYWORD'),
      'legacy annual rows must be retired'
    )
    assert.ok(remaining.some((r) => r.fiscal_period === '2025Q2'))
  } finally {
    close()
  }
})

test('shareholderReturn: query is a pure read and never fetches', () => {
  const { config, store, close } = tempConfig()
  try {
    store.upsertMetricValue('00700', {
      fiscal_period: '2025Q2',
      period_type: 'SINGLE_Q',
      metric_code: 'DIVIDENDS_PAID',
      value: 100,
      source: 'FUTU_API',
      unit: 'million'
    })
    const out = query(config, '00700', { store })
    assert.equal(out.stored, true)
    assert.equal(out.rows[0].period, '2025Q2')
    assert.equal(out.rows[0].dividend, 100)
    const empty = query(config, 'BABA', { store })
    assert.equal(empty.stored, false)
    assert.deepEqual(empty.rows, [])
  } finally {
    close()
  }
})

test('shareholderReturn: a fetcher failure degrades without wiping stored rows', async () => {
  const { config, store, close } = tempConfig()
  try {
    store.upsertMetricValue('00700', {
      fiscal_period: '2025Q2',
      period_type: 'SINGLE_Q',
      metric_code: 'DIVIDENDS_PAID',
      value: 100,
      source: 'FUTU_API',
      unit: 'million'
    })
    const out = await forceBuild(config, '00700', {
      store,
      fetcher: async () => {
        throw new Error('opend unreachable')
      }
    })
    assert.equal(out.success, false)
    assert.match(out.message, /股东回报构建失败/)
    assert.equal(store.listMetricValues('00700', { metricCodes: ['DIVIDENDS_PAID'] }).length, 1)
  } finally {
    close()
  }
})

test('shareholderReturn: action dates normalize from slash and dash formats', () => {
  assert.equal(normalizeActionDate('2025/06/10'), '2025-06-10T00:00:00Z')
  assert.equal(normalizeActionDate('2025-6-3'), '2025-06-03T00:00:00Z')
  assert.equal(normalizeActionDate(''), null)
})

test('shareholderReturn: A-share "10派X元" announcements are per TEN shares, not per share', () => {
  // A-share filings drop 每 and 股: the leading 10 is the share count. Reading
  // the bare amount would inflate the payout tenfold.
  assert.deepEqual(parseDividendPerShare('10派280.24元（含税）'), { perShare: 28.024, currency: 'CNY' })
  assert.deepEqual(parseDividendPerShare('10派23.882元（含税）'), { perShare: 2.3882, currency: 'CNY' })
  // A plan qualifier between the share count and 派 keeps the per-ten reading;
  // falling through to the bare-amount branch would multiply the payout by ten.
  assert.deepEqual(parseDividendPerShare('10特殊派191.06元（含税）'), { perShare: 19.106, currency: 'CNY' })
  assert.deepEqual(parseDividendPerShare('10特殊派219.10元（含税）'), { perShare: 21.91, currency: 'CNY' })
  // The explicit form keeps winning when both appear.
  assert.deepEqual(parseDividendPerShare('每 10 股派 2.5 港元'), { perShare: 0.25, currency: 'HKD' })
})

test('shareCount: a split after the dividend date unwinds the pre-split per-share amount', () => {
  // NVDA paid $0.04/share before its 2024-06-10 10-for-1 split. Today's issued
  // count is post-split; multiplying 0.04 by it would overstate the payout 10x.
  const { rows, warnings } = rowsFromCorporateActions({
    issuedShares: 24_000_000_000,
    splits: [{ rate: '1→10', dir_deci_pub_date_str: '2024-06-10' }],
    dividends: [
      { statement: '1股派息0.04USD', ex_date: '2024/03/05' },
      { statement: '1股派息0.01USD', ex_date: '2024/06/11' }
    ],
    buybacks: []
  })
  assert.deepEqual(warnings, [])
  const q1 = rows.find((r) => r.period === '2024Q1')
  const q2 = rows.find((r) => r.period === '2024Q2')
  // 0.04 x (24bn / 10) = 96 million; 0.01 x 24bn = 240 million.
  assert.equal(q1.dividend, 96)
  assert.equal(q2.dividend, 240)
})

test('shareCount: reverse splits and pre-split share counts stay consistent', () => {
  const { rows } = rowsFromCorporateActions({
    issuedShares: 500_000_000,
    splits: [{ rate: '10→1', dir_deci_pub_date_str: '2025-01-15' }],
    dividends: [{ statement: '每股派息 2 USD', ex_date: '2024/12/01' }]
  })
  // Before a 1-for-10 reverse split there were 5bn shares: 2 x 5bn = 10,000m.
  assert.equal(rows.find((r) => r.period === '2024Q4').dividend, 10000)
  // A later dividend uses today's 500m shares: 2 x 0.5bn = 1,000m.
  const { rows: after } = rowsFromCorporateActions({
    issuedShares: 500_000_000,
    splits: [{ rate: '10→1', dir_deci_pub_date_str: '2025-01-15' }],
    dividends: [{ statement: '每股派息 2 USD', ex_date: '2025/06/01' }]
  })
  assert.equal(after.find((r) => r.period === '2025Q2').dividend, 1000)
})
