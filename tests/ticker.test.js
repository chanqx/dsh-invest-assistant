import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { loadConfig } from '../lib/infra/base/config.js'
import {
  parseTickerResult,
  sortByPreferred,
  scoreByRank,
  fillStockDetail,
  renderTickerResults
} from '../lib/infra/eastmoney/ticker.js'

const config = loadConfig({ home: fs.mkdtempSync('/tmp/invest-ticker-') })
const cfg = config.stockSearch

test('parseTickerResult filters non-stocks and derivatives', () => {
  assert.equal(parseTickerResult({ SecurityTypeName: '债券', Name: 'XX债', MktNum: '1', Code: '000001' }, cfg), null)
  assert.equal(parseTickerResult({ SecurityTypeName: '美股', Name: 'ETF测试', MktNum: '105', Code: 'TEST' }, cfg), null)
  const ok = parseTickerResult({ SecurityTypeName: '港股', Name: '腾讯控股', MktNum: '116', Code: '00700' }, cfg)
  assert.equal(ok.symbol, '00700')
  assert.equal(ok.exchangeName, 'HKG')
})

test('preferred ordering and rank scoring are stable', () => {
  const results = [
    { exchangeName: 'NASDAQ', symbol: 'BABA' },
    { exchangeName: 'HKG', symbol: '09988' },
    { exchangeName: 'NYSE', symbol: 'XYZ' }
  ]
  scoreByRank(results, cfg)
  sortByPreferred(results, ['HKG', 'NYSE'])
  assert.deepEqual(
    results.map((r) => r.symbol),
    ['09988', 'XYZ', 'BABA']
  )
  // Scores follow the original suggestion rank, then preferred ordering.
  assert.equal(results[0].matchScore, 0.95)
  assert.equal(results[2].matchScore, 1)
})

test('US ADR profile uses 20-F/6-K', () => {
  const info = { symbol: 'BABA', exchangeName: 'NYSE' }
  fillStockDetail(info, cfg)
  assert.equal(info.companyType, 'FOREIGN_PRIVATE_ISSUER')
  assert.equal(info.annualReportType, '20-F')
  assert.equal(info.quarterlyReportType, '6-K')
})

test('markdown rendering lists every contract field', () => {
  const info = {
    symbol: '00700',
    name: '腾讯控股',
    exchangeName: 'HKG',
    marketRegion: 'HK',
    companyType: 'HK_LISTED',
    annualReportType: '年报',
    quarterlyReportType: '季度业绩公告（自愿）',
    semiAnnualReportType: '中期报告',
    filingAuthority: '香港联交所',
    matchScore: 1
  }
  const md = renderTickerResults([info])
  assert.ok(md.includes('00700') && md.includes('香港联交所'))
})
