import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { build, forceBuild, query, toMarkdown } from '../lib/domain/earningsCall/service.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'earnings-call-domain-'))
}

/** Persist a stored transcript document so query can see it. */
function seed(config, ticker, period, body = 'seeded') {
  const dir = path.join(config.paths.earningsCall, ticker)
  fs.mkdirSync(dir, { recursive: true })
  const [year, quarter] = period.split('Q')
  const file = path.join(dir, `${year}-Q${quarter}.md`)
  fs.writeFileSync(file, body)
  return file
}

/** A fake index listing; test doubles keep the suite offline. */
function listingOf(quarters) {
  return async (ticker) => ({
    ticker: String(ticker).toUpperCase(),
    listing: null,
    indexUrl: 'https://example.test/transcripts/',
    quarters: quarters.map((p) => {
      const [year, quarter] = p.split('Q')
      return { year: Number(year), quarter: Number(quarter), url: `https://example.test/${year}-q${quarter}` }
    })
  })
}

/** A fake detail page fetch producing a minimum viable transcript. */
function fetcher(wordCount = 400) {
  const calls = []
  const fetch = async (url) => {
    calls.push(url)
    const sentences = Array.from({ length: 4 }, (_, i) => ({
      startSec: i * 30,
      endSec: i * 30 + 29,
      text: new Array(Math.ceil(wordCount / 4)).fill('word').join(' ')
    }))
    return {
      url,
      title: 'Fake call',
      heading: 'Earnings Call: Q3 2026',
      callDate: 'Dec 2, 2026',
      year: 2026,
      quarter: 3,
      turns: [{ speaker: 'Operator', startSec: 0, endSec: 120, text: sentences.map((s) => s.text).join(' '), sentences }],
      wordCount
    }
  }
  return { fetch, calls }
}

test('earningsCall: query lists stored quarters newest first and never fetches', () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  seed(config, 'TCOM', '2025Q4')
  seed(config, 'TCOM', '2025Q1')

  const result = query(config, 'TCOM')
  assert.equal(result.ticker, 'TCOM')
  assert.deepEqual(result.periods, ['2026Q3', '2025Q4', '2025Q1'])
  assert.equal(result.fileCount, 3)
  assert.equal(result.dir, path.join(config.paths.earningsCall, 'TCOM'))
})

test('earningsCall: build only fills the missing quarters', async () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  const { fetch, calls } = fetcher()

  const result = await build(config, 'TCOM', {
    periods: '2026Q3,2026Q2',
    list: listingOf(['2026Q3', '2026Q2']),
    fetch
  })

  assert.equal(result.success, true)
  assert.deepEqual(
    result.built.map((b) => b.period),
    ['2026Q2'],
    '2026Q3 already exists and must not be re-fetched'
  )
  assert.deepEqual(result.skipped, ['2026Q3'])
  assert.equal(calls.length, 1)
  assert.ok(fs.existsSync(path.join(config.paths.earningsCall, 'TCOM', '2026-Q2.md')))
})

test('earningsCall: build skips everything when the window is already stored', async () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  const { fetch, calls } = fetcher()

  const result = await build(config, 'TCOM', { periods: '2026Q3', list: listingOf(['2026Q3']), fetch })
  assert.equal(result.success, true)
  assert.equal(result.skippedBuild, true)
  assert.equal(result.built.length, 0)
  assert.equal(calls.length, 0)
})

test('earningsCall: forceBuild requires an explicit window', async () => {
  const config = loadConfig({ home: tempHome() })
  await assert.rejects(() => forceBuild(config, 'TCOM', {}), /explicit period range/)
  await assert.rejects(() => forceBuild(config, 'TCOM', { periods: '2026Q3' }), /explicit period range/)
})

test('earningsCall: forceBuild re-fetches inside the window', async () => {
  const config = loadConfig({ home: tempHome() })
  seed(config, 'TCOM', '2026Q3')
  const { fetch, calls } = fetcher()

  const result = await forceBuild(config, 'TCOM', {
    startPeriod: '2026Q3',
    endPeriod: '2026Q3',
    list: listingOf(['2026Q3']),
    fetch
  })
  assert.equal(result.success, true)
  assert.deepEqual(result.built.map((b) => b.period), ['2026Q3'])
  assert.equal(calls.length, 1)
})

test('earningsCall: build reports unavailability without throwing', async () => {
  const config = loadConfig({ home: tempHome() })
  const result = await build(config, '600519', { list: async () => ({ quarters: [], message: '无索引' }) })
  assert.equal(result.success, false)
  assert.match(result.message, /无索引/)
})

test('earningsCall: a thin transcript fails the quarter but keeps the report', async () => {
  const config = loadConfig({ home: tempHome() })
  const { fetch } = fetcher(10)

  const result = await build(config, 'TCOM', { periods: '2026Q3', list: listingOf(['2026Q3']), fetch })
  assert.equal(result.success, false)
  assert.equal(result.built.length, 0)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].reason, /疑似不完整/)
})

test('earningsCall: toMarkdown splits prepared remarks from Q&A and stamps turns', () => {
  const transcript = {
    year: 2026,
    quarter: 3,
    callDate: 'Dec 2, 2026',
    wordCount: 12,
    turns: [
      { speaker: 'Operator', startSec: 0, endSec: 5, text: 'Welcome to the call.' },
      { speaker: 'Jane Sun', startSec: 65, endSec: 70, text: 'Good morning, everyone.' },
      { speaker: 'Jane Sun', startSec: 71, endSec: 75, text: 'Please open the line for questions.' },
      { speaker: 'Operator', startSec: 80, endSec: 85, text: 'Our first question comes from Alice.' }
    ]
  }
  const md = toMarkdown(transcript, { ticker: 'TCOM', url: 'https://example.test/x', source: 'stockanalysis' })
  assert.match(md, /^# TCOM 2026Q3 电话会纪要/)
  const [remarks] = md.split('## 问答')
  assert.match(remarks, /## 业绩陈述/)
  assert.match(remarks, /Please open the line for questions/)
  assert.match(md.split('## 问答')[1], /first question comes from Alice/)
  assert.match(md, /\*\*Jane Sun\*\* `\[01:05\]`/)
})
