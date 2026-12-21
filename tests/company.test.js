/**
 * Company-list tests: field provenance in the domain, TTM ROE from local metric
 * rows, batched quote enrichment/cache fallback, and directory reveal guards.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { loadConfig } from '../lib/infra/base/config.js'
import { createStore } from '../lib/infra/db/store.js'
import { registerWebApi } from '../lib/interaction/api/webApi.js'
import { buildCompanyRecord } from '../lib/domain/company/service.js'
import {
  clearCompanyCache,
  listCompanies,
  revealCompanyDirectory,
  roeFromRows
} from '../lib/application/company/service.js'
import { tempHome, routeContext } from './helpers/workspace.js'

test('company domain: snapshot fields, explicit bases and derivations', () => {
  const company = { ticker: 'AAPL', market: 'US', name: 'Apple', currency: 'USD' }
  const record = buildCompanyRecord({
    company,
    snapshot: {
      name: 'Apple Inc.',
      lastPrice: 200,
      issuedShares: 100,
      outstandingShares: 90,
      peTtm: 20,
      pe: 22,
      netProfit: 15,
      netAsset: 0,
      updateTime: '2026-12-21 10:00:00'
    },
    roe: { roe: null, roeBasis: null }
  })
  assert.equal(record.name, 'Apple')
  assert.equal(record.shares, 100)
  assert.equal(record.sharesBasis, '已发行股本')
  assert.equal(record.marketCap, 20000)
  assert.equal(record.marketCapBasis, '推导：股价×股本')
  assert.equal(record.pe, 20)
  assert.equal(record.peBasis, 'PE(TTM)')
  assert.equal(record.roe, null, 'non-positive equity must not produce an ROE')
  assert.equal(record.quoteSource, 'futu')
  const fallback = buildCompanyRecord({
    company,
    snapshot: { lastPrice: 12, outstandingShares: 50, pe: 8, netProfit: 5, netAsset: 100 }
  })
  assert.equal(fallback.sharesBasis, '流通股本')
  assert.equal(fallback.peBasis, 'PE(静态)')
  assert.equal(fallback.roe, 5)
  assert.equal(fallback.roeBasis, '快照净利润 / 净资产')
  const sparse = buildCompanyRecord({ company, snapshot: null })
  assert.equal(sparse.price, null)
  assert.equal(sparse.name, 'Apple')
  assert.equal(sparse.quoteSource, null)
})

test('company ROE: four single quarters form TTM net income over latest equity', () => {
  const rows = []
  for (const quarter of ['2025Q1', '2025Q2', '2025Q3', '2025Q4']) {
    rows.push({ fiscal_period: quarter, period_type: 'SINGLE_Q', metric_code: 'NET_INCOME', value: 10 })
  }
  rows.push({ fiscal_period: '2025Q4', period_type: 'SINGLE_Q', metric_code: 'TOTAL_EQUITY', value: 100 })
  rows.push({ fiscal_period: '2025Q3', period_type: 'SINGLE_Q', metric_code: 'TOTAL_EQUITY', value: 90 })
  const result = roeFromRows(rows)
  assert.equal(result.roe, 40)
  assert.match(result.roeBasis, /^TTM（2025Q1 \+ 2025Q2 \+ 2025Q3 \+ 2025Q4） \/ 权益 2025Q4$/)
  assert.deepEqual(roeFromRows([{ fiscal_period: '2025Q4', period_type: 'SINGLE_Q', metric_code: 'NET_INCOME', value: 10 }]), { roe: null, roeBasis: null })
})

function seedCompany(config, ticker, extra = {}) {
  const store = createStore(config)
  store.upsertCompany({ ticker, market: extra.market ?? 'US', name: extra.name ?? ticker, currency: extra.currency ?? 'USD', fy_end_month: 12 })
  return store
}

test('company list: batches quotes, computes ROE locally and keeps last success on refresh failure', async () => {
  clearCompanyCache()
  const home = tempHome('company-list-')
  const config = loadConfig({ home, company: { cacheTtlMs: 60000, batchSize: 2, quoteTimeoutMs: 1234 } })
  const store = seedCompany(config, 'AAPL', { name: 'Apple' })
  for (const quarter of ['2025Q1', '2025Q2', '2025Q3', '2025Q4']) {
    store.upsertMetricValue('AAPL', {
      fiscal_period: quarter, period_type: 'SINGLE_Q', metric_code: 'NET_INCOME', value: 10, source: 'TEST'
    })
  }
  store.upsertMetricValue('AAPL', {
    fiscal_period: '2025Q4', period_type: 'SINGLE_Q', metric_code: 'TOTAL_EQUITY', value: 100, source: 'TEST'
  })
  for (const ticker of ['00700', 'MSFT']) seedCompany(config, ticker, { market: ticker === '00700' ? 'HK' : 'US' }).close()
  store.close()
  fs.mkdirSync(path.join(config.paths.reports, 'AAPL'), { recursive: true })
  fs.mkdirSync(config.paths.diagnosisReports, { recursive: true })
  const earningsDir = path.join(config.paths.earningsCall, 'AAPL')
  fs.mkdirSync(earningsDir, { recursive: true })
  fs.writeFileSync(path.join(earningsDir, '2024-Q4.md'), '# old transcript')
  fs.writeFileSync(path.join(earningsDir, '2025-Q1.md'), '# latest transcript')
  const chunks = []
  let round = 1
  const fetchQuotes = async ({ tickers, timeoutMs }) => {
    chunks.push({ tickers: [...tickers], timeoutMs })
    if (round === 2) throw new Error('OpenD down')
    return tickers.map((ticker) => ({
      ticker, code: ticker, snapshot: { name: ticker + ' Quote', lastPrice: 200, issuedShares: 100, totalMarketVal: 25000,
        peTtm: 20, updateTime: '2026-12-21 10:00:00', netProfit: 5, netAsset: 100 }
    }))
  }
  const first = await listCompanies(config, { fetchQuotes })
  assert.equal(first.ok, true)
  assert.equal(first.configSource, 'bundle')
  assert.equal(chunks.length, 2)
  assert.deepEqual(chunks.map((c) => c.tickers.length), [2, 1])
  assert.equal(chunks[0].timeoutMs, 1234)
  const apple = first.companies.find((c) => c.ticker === 'AAPL')
  assert.equal(apple.roe, 40)
  assert.equal(apple.marketCap, 25000)
  assert.equal(apple.directories.filings.exists, true)
  assert.equal(apple.directories.diagnosis.exists, true)
  assert.equal(apple.directories.earnings.exists, true)
  assert.equal(apple.directories.earnings.path, path.join(earningsDir, '2025-Q1.md'))
  const hk = first.companies.find((c) => c.ticker === '00700')
  assert.equal(hk.roe, 5)
  assert.equal(hk.roeBasis, '快照净利润 / 净资产')
  const again = await listCompanies(config, { fetchQuotes })
  assert.equal(again.cached, true)
  assert.equal(chunks.length, 2)
  round = 2
  const refreshed = await listCompanies(config, { refresh: true, fetchQuotes })
  assert.ok(refreshed.warnings.some((warning) => warning.includes('行情刷新失败')))
  assert.equal(refreshed.companies.find((c) => c.ticker === 'AAPL').price, 200)
  assert.ok(refreshed.companies.find((c) => c.ticker === 'AAPL').warnings.some((warning) => warning.includes('上次成功数据')))
})

test('company reveal: whitelisted report targets, latest transcript file, invalid kind and missing target', async () => {
  const home = tempHome('company-reveal-')
  const config = loadConfig({ home })
  const store = seedCompany(config, 'AAPL')
  store.close()
  const filing = path.join(config.paths.reports, 'AAPL')
  fs.mkdirSync(filing, { recursive: true })
  let opened = null
  const open = async (target) => { opened = target }
  const ok = await revealCompanyDirectory(config, { ticker: 'AAPL', kind: 'filings' }, { open })
  assert.equal(ok.ok, true)
  assert.equal(opened, filing)
  assert.equal((await revealCompanyDirectory(config, { ticker: 'AAPL', kind: 'other' })).code, 'INVALID_KIND')
  assert.equal((await revealCompanyDirectory(config, { ticker: 'AAPL', kind: 'earnings' }, { open })).code, 'FILE_NOT_FOUND')
  const transcriptDir = path.join(config.paths.earningsCall, 'AAPL')
  const transcript = path.join(transcriptDir, '2025-Q1.md')
  fs.mkdirSync(transcriptDir, { recursive: true })
  fs.writeFileSync(path.join(transcriptDir, '2024-Q4.md'), '# old transcript')
  fs.writeFileSync(transcript, '# latest transcript')
  const latest = await revealCompanyDirectory(config, { ticker: 'AAPL', kind: 'earnings' }, { open })
  assert.equal(latest.ok, true)
  assert.equal(opened, transcript)
  assert.equal((await revealCompanyDirectory(config, { ticker: 'ZZZZ', kind: 'filings' })).code, 'COMPANY_NOT_FOUND')
})

test('company API: GET list works without quotes and reveal rejects bad requests', async () => {
  clearCompanyCache()
  const { routes, ctx } = routeContext()
  const dispose = registerWebApi(ctx, { home: tempHome('company-api-') })
  try {
    const list = await routes.get('/invest/api/companies').resource(new Request('http://x/invest/api/companies'))
    assert.equal(list.status, 200)
    assert.deepEqual((await list.json()).companies, [])
    const reveal = (method, body) => routes.get('/invest/api/company/reveal').resource(
      new Request('http://x/invest/api/company/reveal', { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    )
    const invalid = await reveal('POST', { ticker: 'AAPL', kind: 'other' })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).code, 'INVALID_KIND')
    assert.equal((await reveal('GET')).status, 405)
    const listPost = await routes.get('/invest/api/companies').resource(new Request('http://x/invest/api/companies', { method: 'POST' }))
    assert.equal(listPost.status, 405)
  } finally {
    dispose()
  }
})
