import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { build, forceBuild, query, resolveTargets } from '../lib/domain/keywordMetrics/service.js'
import { closeStore, createStore } from '../lib/infra/db/store.js'
import { hitsFromTables } from '../lib/domain/keywordMetrics/tableHits.js'

function workspace() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keymetrics-'))
  const config = loadConfig({ home })
  return config
}

function writeFiling(config, ticker, name, body) {
  const dir = path.join(config.paths.reports, ticker)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), '<html><body><p>' + body + '</p></body></html>')
}

test('resolveTargets defaults to capex / buyback / dividends with cn+tc+en keywords', () => {
  const config = workspace()
  const targets = resolveTargets(config, 'BABA')
  assert.deepEqual(targets.map((t) => t.code).sort(), ['DIVIDENDS_PAID', 'ICS_CAPEX', 'SHARE_BUYBACK'])
  const capex = targets.find((t) => t.code === 'ICS_CAPEX')
  assert.ok(capex.keywords.includes('资本开支'))
  assert.ok(capex.keywords.includes('資本開支'))
  assert.ok(capex.keywords.includes('capital expenditure'))
})

test('build extracts quarterly key metrics from local filings and skips when complete', async () => {
  const config = workspace()
  // Shareholder returns are read from quarterly reports and stored per quarter:
  // the period comes from the disclosure itself, and annual reports are ignored
  // because a full-year figure cannot be attributed to one quarter.
  writeFiling(
    config,
    'BABA',
    'BABA_2025-06-26_10-Q.html',
    'During the second quarter of 2025, the Company repurchased a total of 13.4 million ordinary shares for a total of US$162 million.'
  )
  writeFiling(config, 'BABA', 'BABA_2024-06-26_20-F.html', 'Capital expenditures were $4,200 million for fiscal 2023.')
  const result = await build(config, 'BABA', { download: false })
  assert.equal(result.success, true)
  const buyback = result.rows.find((row) => row.metric_code === 'SHARE_BUYBACK')
  assert.ok(buyback)
  assert.equal(buyback.source, 'KEYWORD')
  assert.equal(buyback.period_type, 'SINGLE_Q')
  assert.equal(buyback.fiscal_period, '2025Q2')
  assert.equal(buyback.value, 162)
  assert.equal(buyback.currency, 'USD')

  const store = createStore(config)
  assert.ok(store.listMetricValues('BABA', { source: 'KEYWORD' }).length > 0)
  await closeStore(store)

  const again = await build(config, 'BABA', { download: false })
  assert.equal(again.skipped, true)

  const forced = await forceBuild(config, 'BABA', { download: false })
  assert.equal(forced.skipped, false)
})

test('query reports stored key metrics without fetching', () => {
  const config = workspace()
  const result = query(config, '600519')
  assert.equal(result.ticker, '600519')
  assert.deepEqual(result.rows, [])
  assert.ok(result.message.includes('暂无'))
})

test('tableHits: Chinese PDF header rows resolve quarter and cumulative columns', () => {
  // Hong Kong filings put 資本開支 in a table whose header spans two rows:
  // 「二零二六年」/「九月三十日」, and repeat the end dates for the year-to-date group.
  const table = {
    tableId: 'page12_pdfplumber-text_t0',
    unit: 'million',
    currency: 'RMB',
    headerRows: [
      ['其他財務資料', '', '', '', '', ''],
      ['', '', '未經審核', '', '未經審核', ''],
      ['', '截至下', '列日期止三個月', '', '截至下列日期止九', '個月'],
      ['', '二零二六年', '二零二六年', '二零二五年', '二零二六年 二零', '二五年'],
      ['', '九月三十日', '六月三十日', '九月三十日', '九月三十日 九月', '三十日']
    ],
    dataRows: [['資本開支(d)', '81,433', '52,784', '12,983', '166,153', '59,566']]
  }
  const hits = hitsFromTables(
    [table],
    resolveTargets(workspace(), '00700').find((t) => t.code === 'ICS_CAPEX'),
    {}
  )
  const single = hits
    .filter((hit) => hit.months === 3)
    .map((hit) => `${hit.label}=${hit.value}`)
    .sort()
  assert.deepEqual(single, ['2025Q3=12983', '2026Q2=52784', '2026Q3=81433'])
  const cumulative = hits
    .filter((hit) => hit.months === 9)
    .map((hit) => `${hit.label}=${hit.value}`)
    .sort()
  assert.deepEqual(cumulative, ['2025Q3=59566', '2026Q3=166153'])
  assert.ok(hits.every((hit) => hit.currency === 'CNY'))
})

test('tableHits: a header dropped by the extractor is rebuilt from the page text', () => {
  const table = {
    tableId: 'page11_pdfplumber-plaintext_t0',
    unit: 'million',
    currency: 'RMB',
    headerRows: [],
    pageText: [
      '其他財務資料',
      '未經審核 未經審核',
      '截至下列日期止三個月 截至下列日期止九個月',
      '二零二三年 二零二三年 二零二二年 二零二三年 二零二二年',
      '九月三十日 六月三十日 九月三十日 九月三十日 九月三十日'
    ].join('\n'),
    dataRows: [['資本開支(d)', '8,005', '3,953', '2,377', '16,369', '12,363']]
  }
  const hits = hitsFromTables(
    [table],
    resolveTargets(workspace(), '00700').find((t) => t.code === 'ICS_CAPEX'),
    {}
  )
  const single = hits
    .filter((hit) => hit.months === 3)
    .map((hit) => `${hit.label}=${hit.value}`)
    .sort()
  assert.deepEqual(single, ['2022Q3=2377', '2023Q2=3953', '2023Q3=8005'])
})

test('a line with no period wording borrows the report end date, never the filing date', async () => {
  // A 6-K released 2026-11-19 reports the quarter ended 2026-09-30. The cash-flow
  // row that carries the capex figure sits under no period caption at all, so the
  // fallback has to be the period the document itself discloses — using the filing
  // date would file it as 2026Q4, a quarter not reported yet.
  const config = workspace()
  writeFiling(
    config,
    'BABA',
    'BABA_2026-11-19_6-K.html',
    'During the quarter ended September 30, 2026, capital expenditures were RMB50,477 million (US$7,529 million).'
  )
  writeFiling(
    config,
    'BABA',
    'BABA_2026-11-19_10-Q.html',
    'Less: Purchase of property and equipment | | | (31,428) | | | | (50,463) | | | | (7,527) |'
  )
  const result = await build(config, 'BABA', { codes: ['ICS_CAPEX'], download: false })
  const usd = result.rows.filter((row) => row.metric_code === 'ICS_CAPEX' && row.currency === 'USD')
  assert.deepEqual(usd.map((row) => row.fiscal_period), ['2026Q3'])
  assert.ok(!result.rows.some((row) => row.fiscal_period === '2026Q4'))
})
