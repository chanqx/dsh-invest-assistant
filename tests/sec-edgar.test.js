import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyIssuer,
  classifyEarningsRelease,
  scoreStatementHtml,
  findEdgar,
  pickStatementDocument,
  assertSoundPdf,
  ISSUER
} from '../lib/infra/sec/edgar.js'

const config = {
  download: { userAgent: 'test-agent/1.0', retries: 1, retryDelayMs: 0 }
}

/** Replace globalThis.fetch for the duration of one test. */
function withFetch(impl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original
    })
}

function jsonResponse(json) {
  const text = JSON.stringify(json)
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Map(),
    text: async () => text,
    async arrayBuffer() {
      return Buffer.from(text)
    }
  }
}

function htmlResponse(html) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Map(),
    text: async () => html,
    async arrayBuffer() {
      return Buffer.from(html)
    }
  }
}

test('sec: issuer is FPI when a 20-F is on file', () => {
  assert.equal(classifyIssuer(['10-K', '10-Q', '20-F']), ISSUER.FPI)
  assert.equal(classifyIssuer(['40-F']), ISSUER.FPI)
  assert.equal(classifyIssuer(['10-K', '10-Q', '8-K']), ISSUER.DOMESTIC)
  assert.equal(classifyIssuer([]), ISSUER.DOMESTIC)
})

test('sec: a 6-K cover page does not score as a statement document', () => {
  const cover = '<html><body><p>FORM 6-K. Li Auto Inc. EXHIBIT INDEX. 99.1 Press Release</p></body></html>'
  assert.ok(scoreStatementHtml(cover).score < 4)
  const statement =
    '<html><body><p>UNAUDITED CONDENSED CONSOLIDATED BALANCE SHEET</p>' +
    '<p>CONSOLIDATED STATEMENTS OF OPERATIONS Three months ended September 30, 2026</p>' +
    '<p>Revenue Net income Gross profit Operating income</p><p>Financial results</p></body></html>'
  assert.ok(scoreStatementHtml(statement).score >= 4)
})

test('sec: FPI tickers resolve 20-F for annual and the ex99-1 exhibit for quarterly', async () => {
  const rows = {
    form: ['6-K', '6-K', '20-F'],
    filingDate: ['2026-11-25', '2026-06-01', '2026-04-10'],
    accessionNumber: ['0001104659-26-131768', '0001104659-26-000001', '0001104659-26-000002'],
    primaryDocument: ['tm2630657d1_6k.htm', 'tm2611111d1_6k.htm', 'li-20f.htm']
  }
  const cover = '<html><body>FORM 6-K EXHIBIT INDEX 99.1 Press Release</body></html>'
  const exhibit =
    '<html><body><h1>Li Auto Inc. Announces Unaudited Third Quarter 2026 Financial Results</h1>' +
    'UNAUDITED CONDENSED CONSOLIDATED STATEMENTS OF OPERATIONS ' +
    'Three months ended September 30, 2026 Revenue Net income Gross profit Operating income financial results</body></html>'
  await withFetch(
    async (url) => {
      const u = String(url)
      if (u.includes('company_tickers.json'))
        return jsonResponse({ 0: { ticker: 'LI', cik_str: 1791706, title: 'Li Auto' } })
      if (u.includes('/submissions/')) return jsonResponse({ filings: { recent: rows }, sic: '3711' })
      if (u.endsWith('/index.json')) {
        if (u.includes('000110465926131768')) {
          return jsonResponse({
            directory: {
              item: [
                { name: 'tm2630657d1_ex99-1.htm', size: 275027 },
                { name: 'tm2630657d1_6k.htm', size: 12000 }
              ]
            }
          })
        }
        return jsonResponse({ directory: { item: [] } })
      }
      if (u.endsWith('tm2630657d1_ex99-1.htm')) return htmlResponse(exhibit)
      return htmlResponse(cover)
    },
    async () => {
      const annual = await findEdgar({ ticker: 'LI', type: '10-K', startYear: 2021, endYear: 2026, config })
      assert.equal(annual.issuer, ISSUER.FPI)
      assert.equal(annual.filings.length, 1)
      assert.equal(annual.filings[0].type, '20-F')

      const quarterly = await findEdgar({ ticker: 'LI', type: '10-Q', startYear: 2021, endYear: 2026, config })
      assert.equal(quarterly.filings.length, 1, 'only the 6-K with a qualifying exhibit is kept')
      assert.equal(quarterly.filings[0].type, '6-K')
      assert.equal(quarterly.filings[0].document, 'tm2630657d1_ex99-1.htm')
    }
  )
})

test('sec: domestic tickers resolve 10-Q and never accept 8-K', async () => {
  const rows = {
    form: ['8-K', '8-K', '10-Q'],
    filingDate: ['2026-11-09', '2026-07-30', '2026-07-31'],
    accessionNumber: ['0000320193-26-000001', '0000320193-26-000002', '0000320193-26-000020'],
    primaryDocument: ['a8k.htm', 'a8k2.htm', 'aapl-20260627.htm']
  }
  await withFetch(
    async (url) => {
      const u = String(url)
      if (u.includes('company_tickers.json')) return jsonResponse({ 0: { ticker: 'AAPL', cik_str: 320193 } })
      if (u.includes('/submissions/')) return jsonResponse({ filings: { recent: rows } })
      return htmlResponse('')
    },
    async () => {
      const quarterly = await findEdgar({ ticker: 'AAPL', type: '10-Q', startYear: 2021, endYear: 2026, config })
      assert.equal(quarterly.issuer, ISSUER.DOMESTIC)
      assert.equal(quarterly.filings.length, 1)
      assert.equal(quarterly.filings[0].type, '10-Q')
      assert.ok(quarterly.filings[0].url.endsWith('aapl-20260627.htm'))
    }
  )
})

test('sec: exhibit picker prefers the larger ex-99 document and skips the cover', async () => {
  const documents = [
    { name: 'tm1_6k.htm', size: 12000, url: 'https://x/cover.htm' },
    { name: 'tm1_ex99-1.htm', size: 275027, url: 'https://x/ex99.htm' }
  ]
  await withFetch(
    async (url) =>
      String(url).endsWith('ex99.htm')
        ? htmlResponse(
            'UNAUDITED CONDENSED CONSOLIDATED STATEMENTS OF OPERATIONS three months ended Revenue Net income financial results'
          )
        : htmlResponse('FORM 6-K EXHIBIT INDEX'),
    async () => {
      const picked = await pickStatementDocument(documents, config)
      assert.equal(picked.name, 'tm1_ex99-1.htm')
    }
  )
})

test('sec: a text-decoded PDF is rejected instead of saved as blank', () => {
  const good = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200, 0x41)])
  assert.equal(assertSoundPdf(good), true)
  const corrupted = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from(Array.from({ length: 40 }, () => [0xef, 0xbf, 0xbd]).flat())
  ])
  assert.throws(() => assertSoundPdf(corrupted), /corrupted by text decoding/)
  assert.throws(() => assertSoundPdf(Buffer.from('<html>nope</html>')), /not a PDF/)
})

test('sec: earnings release classifier requires a financial headline, finance terms and period', () => {
  const release = '<html><body><h1>Li Auto Inc. Announces Unaudited Third Quarter 2023 Financial Results</h1><p>Total revenues reached RMB34 billion. For the three months ended September 30, 2023 net income was positive.</p></body></html>'
  const result = classifyEarningsRelease(release)
  assert.equal(result.earningsRelease, true)
  assert.match(result.headline, /Announces.*Financial Results/)
  const forward = release + '<p>The company delivered vehicles and outlined other business highlights.</p>'.repeat(30) + '<p>Risk factors: an equity distribution agreement may dilute holders.</p>'
  assert.equal(classifyEarningsRelease(forward).earningsRelease, true)
  const nonReleases = [
    '<html><body>Li Auto Inc. Announces Financial Results. Revenue and net income for the three months ended September 30, 2023. Take no responsibility for the contents of this announcement.</body></html>',
    '<html><body>INDEX TO UNAUDITED CONDENSED CONSOLIDATED FINANCIAL STATEMENTS Three months ended September 30, 2023 Revenue Net income Announces results</body></html>',
    '<html><body>EX-101 IDEA: XBRL DOCUMENT Revenues for the three months ended September 30, 2023 net income</body></html>',
    '<html><body>Equity Distribution Agreement. Revenues and net income for the year ended December 31, 2025.</body></html>',
    '<html><body>Board notice. Revenue grew and net income improved for the three months ended September 30, 2023.</body></html>'
  ]
  for (const html of nonReleases) assert.equal(classifyEarningsRelease(html).earningsRelease, false)
})

test('sec: 6-K picker reads past a legal attachment and XBRL pages to find the actual release', async () => {
  const ref = { cik: 1791706, accession: '0001104659-26-000001' }
  const listed = [
    { name: 'R1.htm', size: 500000 },
    { name: 'ex99-1.htm', size: 400000 },
    { name: 'ex99-2.htm', size: 300000 }
  ]
  const visited = []
  await withFetch(async (url) => {
    const u = String(url)
    visited.push(u.split('/').pop())
    if (u.endsWith('/index.json')) return jsonResponse({ directory: { item: listed } })
    if (u.endsWith('/R1.htm')) return htmlResponse('<html><body>IDEA: XBRL DOCUMENT</body></html>')
    if (u.endsWith('/ex99-1.htm')) return htmlResponse('<html><body>Legal notice. Revenue for the three months ended September 30, 2026.</body></html>')
    return htmlResponse('<html><body>Li Auto Inc. Announces Unaudited Third Quarter 2026 Financial Results. Revenues and net income for the three months ended September 30, 2026.</body></html>')
  }, async () => {
    const { pickSixKExhibit } = await import('../lib/infra/sec/edgar.js')
    const picked = await pickSixKExhibit(ref, config)
    assert.equal(picked.name, 'ex99-2.htm')
    assert.equal(picked.earningsRelease, true)
    assert.deepEqual(visited, ['index.json', 'ex99-1.htm', 'ex99-2.htm'])
  })
})
