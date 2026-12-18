import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { createStore } from '../lib/infra/db/store.js'
import {
  buildShareReturns,
  forceBuildShareReturns,
  queryShareReturns,
  shareReturns,
  SHARE_RETURN_CODES
} from '../lib/application/shareholderReturns.js'

function tempStore(rawConfig) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shr-app-'))
  const config = loadConfig({ home, raw: rawConfig })
  const store = createStore(config)
  store.upsertCompany({ ticker: '00700', market: 'HK', currency: 'HKD', fy_end_month: 12 })
  return { config, store }
}

/** Minimal Futu corporate-actions payload: one final dividend inside FY2025 Q2. */
function dividendPayload() {
  return {
    issuedShares: 10_000_000_000,
    dividends: [{ statement: '末期息 5.3 港元', ex_date: '2025/06/10', pub_date: '2025/05/20' }],
    buybacks: [],
    path: '/tmp/00700_corporate_actions.json'
  }
}

/** A buy-back row as produced by the keywordMetrics domain service. */
function seedBuyback(store) {
  store.upsertMetricValue('00700', {
    fiscal_period: '2025Q2',
    period_type: 'SINGLE_Q',
    metric_code: 'SHARE_BUYBACK',
    value: 4000,
    source: 'KEYWORD',
    unit: 'million'
  })
}

test('shareReturns: query merges dividend and buy-back sources into one series', () => {
  const { config, store } = tempStore()
  try {
    store.upsertMetricValue('00700', {
      fiscal_period: '2025Q2',
      period_type: 'SINGLE_Q',
      metric_code: 'DIVIDENDS_PAID',
      value: 53000,
      source: 'FUTU_API',
      unit: 'million'
    })
    seedBuyback(store)
    const out = queryShareReturns(config, '00700', { store })
    assert.equal(out.stored, true)
    assert.deepEqual(out.codes, SHARE_RETURN_CODES)
    assert.equal(out.rows.length, 1)
    assert.equal(out.rows[0].period, '2025Q2')
    assert.equal(out.rows[0].dividend, 53000)
    assert.equal(out.rows[0].buyback, 4000)
  } finally {
    store.close()
  }
})

test('shareReturns: dividends build through corporate actions and leaves stored buy-backs alone', async () => {
  const { config, store } = tempStore()
  try {
    seedBuyback(store)
    const out = await buildShareReturns(config, '00700', {
      store,
      // The dispatcher wraps a provider payload with its provider name; a stub
      // fetcher must do the same, otherwise the rows are tagged eastmoney.
      fetcher: async () => ({ data: dividendPayload(), provider: 'futu', warnings: [] })
    })
    assert.equal(out.success, true)
    // Dividends had no rows: built. Buy-backs had one row: skipped.
    assert.equal(out.parts.dividends.skipped, false)
    assert.equal(out.parts.dividends.rows > 0, true)
    assert.equal(out.parts.buybacks.skipped, true)
    const dividendRows = store.listMetricValues('00700', { metricCodes: ['DIVIDENDS_PAID'] })
    assert.ok(dividendRows.some((r) => r.source === 'FUTU_API' && r.period_type === 'SINGLE_Q'))
    // The keyword-sourced buy-back row must survive the dividend build.
    const buybackRows = store.listMetricValues('00700', { metricCodes: ['SHARE_BUYBACK'] })
    assert.equal(buybackRows.length, 1)
    assert.equal(buybackRows[0].source, 'KEYWORD')
  } finally {
    store.close()
  }
})

test('shareReturns: a failing buy-back fetch does not take the dividends down', async () => {
  const { config, store } = tempStore()
  try {
    // Buy-backs fail (no filing text, no PDF parser in this environment); the
    // dividend half must still be built and reported as a success.
    const out = await buildShareReturns(config, '00700', {
      store,
      codes: ['DIVIDENDS_PAID'],
      fetcher: async () => dividendPayload()
    })
    assert.equal(out.parts.dividends.success, true)
    assert.equal(out.success, true)
    const dividends = store.listMetricValues('00700', { metricCodes: ['DIVIDENDS_PAID'] })
    assert.ok(dividends.length > 0)
    assert.equal(store.listMetricValues('00700', { metricCodes: ['SHARE_BUYBACK'] }).length, 0)
  } finally {
    store.close()
  }
})

test('shareReturns: US under provider:futu routes buy-backs to East Money', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shr-app-us-'))
  // Futu is explicit: the application must still route the US buy-back half to East Money.
  const config = loadConfig({ home, raw: { sources: { shareholderReturns: { provider: 'futu' } } } })
  const store = createStore(config)
  store.upsertCompany({ ticker: 'NVDA', market: 'US', currency: 'USD', fy_end_month: 1 })
  try {
    // Futu answers dividends but structurally cannot return US buy-backs.
    // The application must route the buy-back half to East Money before keywords.
    const out = await buildShareReturns(config, 'NVDA', {
      store,
      download: false,
      fetcher: async () => ({ data: dividendPayload(), provider: 'futu', warnings: [] }),
      buybackFallbackFetcher: async () => ({
        data: { totals: [{ period: '2025Q2', buyback: 8000, dividend: null }] },
        provider: 'eastmoney',
        warnings: []
      })
    })
    assert.equal(out.market, 'US')
    assert.equal(out.parts.dividends.success, true)
    assert.equal(out.parts.buybacks.success, true)
    assert.match(out.parts.buybacks.message, /东方财富/)
    assert.doesNotMatch(out.parts.buybacks.message, /富途企业行动|财报关键字兜底/)
    const buybacks = store.listMetricValues('NVDA', { metricCodes: ['SHARE_BUYBACK'] })
    assert.ok(buybacks.length > 0)
    assert.ok(buybacks.every((r) => r.source === 'EASTMONEY'))
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('shareReturns: HK under provider:futu keeps buy-backs on Futu', async () => {
  const { config, store } = tempStore({ sources: { shareholderReturns: { provider: 'futu' } } })
  try {
    // For HK the routed buy-back provider is futu, i.e. the provider that
    // already answered the corporate-actions fetch, so no East Money probe.
    let fallbackCalled = false
    const out = await buildShareReturns(config, '00700', {
      store,
      download: false,
      fetcher: async () => ({ data: dividendPayload(), provider: 'futu', warnings: [] }),
      buybackFallbackFetcher: async () => {
        fallbackCalled = true
        return { data: { totals: [] }, provider: 'eastmoney', warnings: [] }
      }
    })
    assert.equal(out.market, 'HK')
    // No buy-back rows from Futu, no fallback expected (same provider), keyword
    // extraction has no filings to work with here.
    assert.equal(fallbackCalled, false)
    assert.equal(out.parts.buybacks.success, false)
  } finally {
    store.close()
  }
})

test('shareReturns: buy-backs fall back to filing keywords only when corporate actions are empty', async () => {
  const { config, store } = tempStore()
  try {
    // Corporate actions return buy-backs: no keyword scan should be needed.
    const out = await buildShareReturns(config, '00700', {
      store,
      download: false,
      // Stub fetchers wrap their payload the way the provider dispatcher does.
      fetcher: async () => ({
        data: { ...dividendPayload(), buybacks: [{ buy_back_money: 3_000_000_000, end_date_str: '2025/06/15' }] },
        provider: 'futu',
        warnings: []
      })
    })
    assert.equal(out.parts.buybacks.success, true)
    assert.match(out.parts.buybacks.message, /富途企业行动/)
    const buybacks = store.listMetricValues('00700', { metricCodes: ['SHARE_BUYBACK'] })
    assert.ok(buybacks.length > 0)
    assert.ok(buybacks.every((r) => r.source === 'FUTU_API'))
  } finally {
    store.close()
  }
})

test('shareReturns: force rebuild of dividends retires only legacy dividend rows', async () => {
  const { config, store } = tempStore()
  try {
    store.upsertMetricValue('00700', {
      fiscal_period: 'FY2024',
      period_type: 'FY',
      metric_code: 'DIVIDENDS_PAID',
      value: 39907,
      source: 'KEYWORD',
      unit: 'million'
    })
    seedBuyback(store)
    const out = await forceBuildShareReturns(config, '00700', {
      store,
      codes: ['DIVIDENDS_PAID'],
      fetcher: async () => dividendPayload()
    })
    assert.equal(out.success, true)
    const dividends = store.listMetricValues('00700', { metricCodes: ['DIVIDENDS_PAID'] })
    assert.ok(
      dividends.every((r) => r.source !== 'KEYWORD'),
      'legacy annual dividend rows must be retired'
    )
    assert.equal(
      store.listMetricValues('00700', { metricCodes: ['SHARE_BUYBACK'] }).length,
      1,
      'buy-backs must be preserved'
    )
  } finally {
    store.close()
  }
})

test('shareReturns: both halves skipped when stored and not forced', async () => {
  const { config, store } = tempStore()
  try {
    seedBuyback(store)
    store.upsertMetricValue('00700', {
      fiscal_period: '2025Q2',
      period_type: 'SINGLE_Q',
      metric_code: 'DIVIDENDS_PAID',
      value: 53000,
      source: 'FUTU_API',
      unit: 'million'
    })
    let called = false
    const out = await shareReturns(config, '00700', {
      store,
      fetcher: async () => {
        called = true
        return dividendPayload()
      }
    })
    assert.equal(out.skipped, true)
    assert.equal(called, false)
    assert.equal(out.rows.length, 1)
  } finally {
    store.close()
  }
})

test('shareReturns: a provider that returns no dividends does not claim the stale rows', async () => {
  const { config, store } = tempStore()
  try {
    // Rows left behind by the other provider (East Money) for a company that
    // pays no dividend, e.g. 03690 before switching to futu.
    store.upsertMetricValue('00700', {
      fiscal_period: '2024Q4',
      period_type: 'SINGLE_Q',
      metric_code: 'DIVIDENDS_PAID',
      value: 3.19,
      source: 'EASTMONEY',
      unit: 'million'
    })
    const out = await forceBuildShareReturns(config, '00700', {
      store,
      codes: ['DIVIDENDS_PAID'],
      // Futu answers, but has no dividend announcement for this company.
      fetcher: async () => ({
        data: { issuedShares: 10_000_000_000, dividends: [], buybacks: [] },
        provider: 'futu',
        warnings: []
      })
    })
    assert.equal(out.parts.dividends.skipped, false)
    assert.equal(
      out.parts.dividends.message.includes('0 个股息指标值'),
      false,
      'no row of this provider was written, so it must not be counted'
    )
    assert.match(out.parts.dividends.message, /未返回股息记录/)
    // The stale East Money rows are preserved (never delete on an empty fetch).
    const rows = store.listMetricValues('00700', { metricCodes: ['DIVIDENDS_PAID'] })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].source, 'EASTMONEY')
  } finally {
    store.close()
  }
})
