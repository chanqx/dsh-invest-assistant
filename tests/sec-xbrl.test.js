import test from 'node:test'
import assert from 'node:assert/strict'
import { statementsFromFacts } from '../lib/acquisition/secXbrl.js'
import { mapStatements } from '../lib/processing/mapper.js'
import { loadConfig } from '../lib/core/config.js'

// A tiny companyfacts document shaped like SEC EDGAR's response.
function facts({
  revenue = [
    { start: '2024-01-01', end: '2024-12-31', val: 100e9, form: '20-F', fy: 2024, fp: 'FY' },
    { start: '2025-01-01', end: '2025-12-31', val: 120e9, form: '20-F', fy: 2025, fp: 'FY' },
  ],
  assets = [
    { end: '2024-12-31', val: 500e9 },
    { end: '2025-12-31', val: 600e9 },
  ],
} = {}) {
  return {
    facts: {
      'us-gaap': {
        RevenueFromContractWithCustomerExcludingAssessedTax: { units: { CNY: revenue } },
        GrossProfit: { units: { CNY: revenue.map((r) => ({ ...r, val: r.val / 2 })) } },
        OperatingIncomeLoss: { units: { CNY: revenue.map((r) => ({ ...r, val: r.val / 10 })) } },
        Assets: { units: { CNY: assets } },
        Liabilities: { units: { CNY: assets.map((r) => ({ ...r, val: r.val / 2 })) } },
        NetCashProvidedByUsedInOperatingActivities: { units: { CNY: revenue.map((r) => ({ ...r, val: r.val / 4 })) } },
      },
    },
  }
}

test('statementsFromFacts converts FY spans and instant facts', () => {
  const doc = statementsFromFacts({ ticker: 'LI', cik: 1, facts: facts() })
  assert.equal(doc.market, 'US')
  assert.equal(doc.currency, 'CNY')
  const income = doc.statements.income.reports
  assert.equal(income.length, 2)
  assert.ok(income.every((r) => r.ftype === 7))
  // Values are converted to millions.
  const rev2025 = income.at(-1).items.find((i) => i.fieldId === 8002)
  assert.equal(rev2025.value, 120000)
  // Balance sheet uses instant facts only, tagged as single-quarter.
  const balance = doc.statements.balance.reports
  assert.equal(balance.length, 2)
  assert.ok(balance.every((r) => r.ftype === 1))
})

test('statementsFromFacts ignores spans that are neither annual nor quarterly', () => {
  const doc = statementsFromFacts({
    ticker: 'X', cik: 1,
    facts: facts({ revenue: [{ start: '2025-01-01', end: '2025-06-30', val: 50e9 }] }),
  })
  // Half-year flows are not emitted (only ~330d FY and ~90d quarters are kept).
  const income = doc.statements.income.reports
  assert.ok(income.every((r) => r.items.every((i) => i.fieldId !== 8002)))
})

test('statementsFromFacts output maps through the standard mapper', () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const doc = statementsFromFacts({ ticker: 'LI', cik: 1, facts: facts() })
  const mapped = mapStatements(doc, { fieldMapping: config.fieldMapping, market: 'US', ticker: 'LI', applyDerived: true })
  assert.ok(mapped.rows.length > 0)
  assert.equal(mapped.fyEndMonth, 12)
  const rev = mapped.rows.filter((r) => r.metric_code === 'REVENUE' && r.period_type === 'FY')
  assert.equal(rev.length, 2)
  assert.deepEqual(rev.map((r) => r.value).sort((a, b) => a - b), [100000, 120000])
  const gross = mapped.rows.filter((r) => r.metric_code === 'GROSS_PROFIT' && r.period_type === 'FY')
  assert.equal(gross.length, 2)
  // Free cash flow is derived by the mapper when OCF exists (CAPEX absent here).
  assert.ok(mapped.rows.some((r) => r.metric_code === 'OPERATING_CF'))
})

test('statementsFromFacts rejects a document with no usable facts', () => {
  const doc = statementsFromFacts({ ticker: 'X', cik: 1, facts: { facts: { 'us-gaap': {} } } })
  const total = Object.values(doc.statements).reduce((n, b) => n + b.reports.length, 0)
  assert.equal(total, 0)
})

test('SEC snapshot cache: normal build reuses, force build refetches', async () => {
  // Use a self-contained fake snapshot so the test never touches the network.
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { loadConfig: lc } = await import('../lib/core/config.js')
  const { fetchStatements } = await import('../lib/acquisition/source.js')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-cache-test-'))
  try {
    const home = path.join(tmp, 'ws')
    fs.mkdirSync(path.join(home, 'fixtures', 'statements'), { recursive: true })
    const config = lc({ home })
    const doc = statementsFromFacts({ ticker: 'ZZTEST', cik: 1, facts: facts() })
    const cacheFile = path.join(config.paths.statements, 'ZZTEST_sec_xbrl.json')
    fs.writeFileSync(cacheFile, JSON.stringify(doc))
    // No network call is made: the fresh snapshot is served directly.
    const normal = await fetchStatements({ ticker: 'ZZTEST', periods: 4, config })
    assert.equal(normal.provider, 'sec-cache')
    assert.equal(normal.data.market, 'US')
    // A force build attempts the network; with no SEC CIK it falls back to cache.
    const forced = await fetchStatements({ ticker: 'ZZTEST', periods: 4, config, force: true })
    assert.equal(forced.provider, 'sec-cache')
    assert.equal(forced.data.statements.income.reports.length, 2)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('fetchText honours a case-insensitive User-Agent header', async () => {
  const { fetchText } = await import('../lib/core/util.js')
  // Local HTTP server echoes the UA back; no external network involved.
  const http = await import('node:http')
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/plain')
    res.end(String(req.headers['user-agent']))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const { text } = await fetchText(`http://127.0.0.1:${port}/`, { headers: { 'User-Agent': 'custom-agent/1.0' } })
    assert.equal(text, 'custom-agent/1.0')
    const lower = await fetchText(`http://127.0.0.1:${port}/`, { headers: { 'user-agent': 'lower-agent/2.0' } })
    assert.equal(lower.text, 'lower-agent/2.0')
  } finally {
    server.close()
  }
})

