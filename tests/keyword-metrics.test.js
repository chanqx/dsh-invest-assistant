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

test('a sentence wrapped across lines still yields its capex figure', async () => {
  // Filings hard-wrap prose, so the keyword and its amount routinely land on
  // different lines. Scanning line by line misses the disclosure and falls back
  // to the free-cash-flow table, whose first column is the prior year.
  const config = workspace()
  const dir = path.join(config.paths.reports, 'BABA')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'BABA_2025-08-29_6-K.html'),
    '<html><body><p>During the quarter ended June 30, 2025, net cash provided by investing activities of RMB18,328 million. These cash inflows were partly offset by capital</p>' +
      '<p>expenditures of RMB38,676 million and cash outflow of RMB8,429 million.</p>' +
      '<p>Less: Purchase of property and equipment | | | (11,939) | | | | (38,629) | | | | (5,392) |</p></body></html>'
  )
  const result = await build(config, 'BABA', { codes: ['ICS_CAPEX'], download: false })
  const cny = result.rows.find((row) => row.fiscal_period === '2025Q2' && row.currency === 'CNY')
  assert.ok(cny)
  assert.equal(cny.value, 38676)
})

test('a total quoted before the capex figure is not stored as the capex', async () => {
  // 'net cash used in investing activities of RMB19,831 million ... primarily
  // reflected capital expenditures of RMB50,477 million': the sentence names two
  // amounts and only the second one belongs to the metric.
  const config = workspace()
  writeFiling(
    config,
    'BABA',
    'BABA_2026-11-19_6-K.html',
    'During the quarter ended September 30, 2026, net cash used in investing activities of RMB19,831 million (US$2,958 million) primarily reflected capital expenditures of RMB50,477 million (US$7,529 million).'
  )
  const result = await build(config, 'BABA', { codes: ['ICS_CAPEX'], download: false })
  const cny = result.rows.find((row) => row.fiscal_period === '2026Q3' && row.currency === 'CNY')
  assert.ok(cny)
  assert.equal(cny.value, 50477)
})

test('only the reporting currency is persisted when a filing quotes a translation', async () => {
  // The store key carries no currency, so keeping both rows would let the US$
  // translation overwrite the RMB figure the statements are kept in.
  const config = workspace()
  writeFiling(
    config,
    'BABA',
    'BABA_2026-08-20_6-K.html',
    'During the quarter ended June 30, 2026, capital expenditures were RMB67,678 million (US$9,975 million).'
  )
  const store = createStore(config)
  store.upsertCompany({
    ticker: 'BABA',
    market: 'US',
    name: 'Alibaba Group Holding Limited',
    currency: 'CNY',
    fy_end_month: 3
  })
  const result = await build(config, 'BABA', { codes: ['ICS_CAPEX'], download: false, store })
  const rows = store.listMetricValues('BABA', { source: 'KEYWORD', metricCodes: ['ICS_CAPEX'] })
  assert.deepEqual(
    rows.map((row) => row.fiscal_period + ':' + row.value + ':' + row.currency),
    ['2026Q2:67678:CNY']
  )
  assert.ok(result.rows.length > 0)
  await closeStore(store)
})

test('a full-year capex total is not filed as a single quarter', async () => {
  // 'In the year ended March 31, 2024 and 2025, our capital expenditures
  // totaled RMB32,087 million and RMB85,972 million' states annual totals;
  // reading them as single quarters puts the wrong figure in the year's column.
  const config = workspace()
  writeFiling(
    config,
    'BABA',
    'BABA_2025-05-15_6-K.html',
    'In the year ended March 31, 2024 and 2025, our capital expenditures totaled RMB32,087 million and RMB85,972 million, respectively.'
  )
  const result = await build(config, 'BABA', { codes: ['ICS_CAPEX'], download: false })
  assert.ok(!result.rows.some((row) => row.fiscal_period === '2024Q1' || row.fiscal_period === '2025Q1'))
})

test('fiscal-year quarter wording maps to natural quarters via fy_end_month', async () => {
  // NVDA labels quarters by fiscal year; FY2027 Q1 ends April 2026, so it is
  // natural 2026Q2. Paired fiscal-year disclosures ('during the first quarter
  // of fiscal years 2027 and 2026, respectively') must be split so the second
  // figure lands on FY2026 Q1 = natural 2025Q2, not on the same quarter.
  const config = workspace()
  writeFiling(
    config,
    'NVDA',
    'NVDA_2026-05-20_10-Q.html',
    'We repurchased 108 million and 126 million shares for $20.2 billion and $14.5 billion during the first quarter of fiscal years 2027 and 2026, respectively.'
  )
  const store = createStore(config)
  store.upsertCompany({ ticker: 'NVDA', market: 'US', name: 'NVIDIA Corporation', currency: 'USD', fy_end_month: 1 })
  const result = await build(config, 'NVDA', { codes: ['SHARE_BUYBACK'], download: false, store })
  const rows = store.listMetricValues('NVDA', { source: 'KEYWORD', metricCodes: ['SHARE_BUYBACK'] })
  assert.deepEqual(
    rows.map((row) => row.fiscal_period + ':' + row.value).sort(),
    ['2025Q2:14500', '2026Q2:20200']
  )
  assert.ok(result.rows.length > 0)
  await closeStore(store)
})

test('quarter plus first-half fiscal wording splits into separate periods', async () => {
  // 'during the second quarter and first half of fiscal year 2025' quotes the
  // quarter's figure first ('$7.0 billion') and the half-year total second
  // ('$15.1 billion'). FY2025 Q2 ends July 2024, so the quarter is 2024Q3.
  const config = workspace()
  writeFiling(
    config,
    'NVDA',
    'NVDA_2024-08-28_10-Q.html',
    'During the second quarter and first half of fiscal year 2025, we repurchased 62.8 million and 162.1 million shares of our common stock for $7.0 billion and $15.1 billion, respectively.'
  )
  const store = createStore(config)
  store.upsertCompany({ ticker: 'NVDA', market: 'US', name: 'NVIDIA Corporation', currency: 'USD', fy_end_month: 1 })
  await build(config, 'NVDA', { codes: ['SHARE_BUYBACK'], download: false, store })
  const rows = store.listMetricValues('NVDA', { source: 'KEYWORD', metricCodes: ['SHARE_BUYBACK'] })
  const single = rows.find((row) => row.fiscal_period === '2024Q3')
  assert.ok(single, 'expected the quarter figure on 2024Q3')
  assert.equal(single.value, 7000)
  await closeStore(store)
})

test('repurchases executed after the quarter end are not filed as a quarter', async () => {
  // 'From April 29, 2024 through May 24, 2024, we repurchased ... $2.1 billion'
  // is an execution window that sits after the quarter the filing reports, so
  // it must not be attributed to any quarter.
  const config = workspace()
  writeFiling(
    config,
    'NVDA',
    'NVDA_2024-05-29_10-Q.html',
    'From April 29, 2024 through May 24, 2024, we repurchased 2.3 million shares for $2.1 billion pursuant to a trading plan.'
  )
  const store = createStore(config)
  store.upsertCompany({ ticker: 'NVDA', market: 'US', name: 'NVIDIA Corporation', currency: 'USD', fy_end_month: 1 })
  const result = await build(config, 'NVDA', { codes: ['SHARE_BUYBACK'], download: false, store })
  assert.deepEqual(result.rows, [])
  await closeStore(store)
})

test('statement rows are never read as a period figure', async () => {
  // A statement row names the metric but not which column belongs to the reported
  // quarter: Alphabet prints the current period last ('2025 | 2026'), Microsoft
  // prints it first ('Three Months Ended March 31, | 2024 | 2023'). No fixed
  // column is right for both, so a figure is only taken from wording that names
  // the metric beside it — the table row is never read, whatever the config says.
  const config = workspace()
  const dir = path.join(config.paths.reports, 'MSFT')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'MSFT_2024-04-25_10-Q.html'),
    '<html><body><p>Three Months Ended March 31, 2024 | | | 2023 |</p>' +
      '<p>Additions to property and equipment | | | ( 10,952) | | | | ( 6,607) | | | | ( 30,604) | | | | ( 19,164) |</p></body></html>'
  )
  const result = await build(config, 'MSFT', { codes: ['ICS_CAPEX'], download: false })
  assert.deepEqual(result.rows, [])
  assert.ok(result.warnings.some((warning) => warning.includes('ICS_CAPEX')))
})

test('an HTML table with period headers yields capex figures per column and currency', async () => {
  // Vipshop's 6-K states capex only in its non-GAAP free-cash-flow table:
  // 'Capital expenditures | (333,464) | (481,300) | (71,788)'. Flattened, the
  // row loses both its period and its currency; read by column from the header
  // it names Sept 30, 2025 RMB'000 / Sept 30, 2026 RMB'000 / Sept 30, 2026 US$'000.
  const config = workspace()
  const dir = path.join(config.paths.reports, 'VIPS')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'VIPS_2026-11-24_6-K.html'),
    `<html><body><p>For the three months ended</p>
    <table>
      <tr><td colspan="13">For the three months ended</td></tr>
      <tr><td></td><td></td><td></td><td>Sept 30, 2025 RMB&#146;000</td><td></td><td></td>
        <td></td><td>Sept 30, 2026 RMB&#146;000</td><td></td><td></td><td></td>
        <td>Sept 30, 2026 US$&#146;000</td><td></td></tr>
      <tr><td>Capital expenditures</td><td></td><td></td><td>(333,464)</td><td></td><td></td>
        <td></td><td>(481,300)</td><td></td><td></td><td></td><td>(71,788)</td><td></td></tr>
    </table>`
  )
  const result = await build(config, 'VIPS', { codes: ['ICS_CAPEX'], download: false })
  assert.equal(result.success, true)
  const cny = result.rows.filter((row) => row.currency === 'CNY').sort((a, b) => a.fiscal_period.localeCompare(b.fiscal_period))
  assert.deepEqual(cny.map((r) => [r.fiscal_period, r.value]), [
    ['2025Q3', 333.46],
    ['2026Q3', 481.3]
  ])
  const usd = result.rows.find((row) => row.currency === 'USD')
  assert.equal(usd.value, 71.79)
})

test('an HTML table without a period caption is not read', async () => {
  // A balance sheet repeats date columns ('Dec 31, 2025 | Sept 30, 2026') and
  // carries 'Property and equipment, net', which matches the capex keyword.
  const config = workspace()
  const dir = path.join(config.paths.reports, 'VIPS')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'VIPS_2026-11-24_6-K.html'),
    `<html><body><table>
      <tr><td></td><td>Dec 31, 2025</td><td>Sept 30, 2026</td></tr>
      <tr><td></td><td>RMB'000</td><td>RMB'000</td></tr>
      <tr><td>Property and equipment, net</td><td>18,311,530</td><td>18,311,530</td></tr>
    </table></body></html>`
  )
  const result = await build(config, 'VIPS', { codes: ['ICS_CAPEX'], download: false })
  assert.deepEqual(result.rows, [])
})

test('tableHits: a table-level "all amounts in thousands" caption scales the figures', () => {
  // Li Auto's 6-K prints capex inside a free-cash-flow table. The unit is stated
  // once above the table ("All amounts in thousands") and never in the date
  // headers, so figures such as 1,267,266 must be read as CNY 1,267.266 million.
  const table = {
    tableId: 'html_table_44',
    caption: 'For the three months ended (All amounts in thousands)',
    headerRows: [
      ['For the Three Months Ended'],
      ['', 'September 30, 2026', 'September 30, 2025'],
      ['', 'RMB', 'RMB']
    ],
    dataRows: [['Capital expenditures', '(1,267,266)', '(1,516,607)']]
  }
  const hits = hitsFromTables(
    [table],
    resolveTargets(workspace(), 'LI').find((t) => t.code === 'ICS_CAPEX'),
    {}
  )
  assert.deepEqual(hits.map((hit) => [hit.label, hit.value]), [
    ['2026Q3', 1267.266],
    ['2025Q3', 1516.607]
  ])
})
