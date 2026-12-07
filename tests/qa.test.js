import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { filingQa, extractKeywords, readTextLines } from '../lib/domain/filingQa/service.js'

test('extractKeywords expands buyback and dividend synonyms', () => {
  const words = extractKeywords('腾讯 2025 财年回购了多少股份？')
  assert.ok(words.some((w) => w.includes('回购')))
  assert.ok(words.some((w) => w.toLowerCase().includes('repurchase')))
  const div = extractKeywords('BABA dividends paid 2025')
  assert.ok(div.some((w) => w.toLowerCase().includes('dividend')))
})

test('filing QA returns empty result without a ticker', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-'))
  const config = loadConfig({ home })
  const result = await filingQa(config, '请问毛利率是多少？')
  assert.equal(result.found, false)
  assert.ok(result.answer.includes('未检索到'))
})

test('filing QA finds and cites snippets from a local HTML filing', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-'))
  const config = loadConfig({ home })
  const dir = path.join(config.paths.reports, '00700')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, '00700_2025-03-31_ANNUAL.html'),
    '<html><body><p>Share buyback during FY2025: 12,345 million HKD repurchased.</p><p>Revenue 600,000 million.</p></body></html>'
  )
  const result = await filingQa(config, '00700 2025 回购了多少？', { ticker: '00700' })
  assert.equal(result.found, true)
  assert.ok(result.citations.includes('C1'))
  assert.ok(result.snippets[0].text.includes('buyback') || result.snippets[0].text.includes('回购'))
})

test('two filings under a deep workspace path keep their own text cache', async () => {
  // The cache key used to be a truncated encoding of the path, so every filing
  // below a deep workspace collapsed onto one entry and the second document was
  // read as a copy of the first.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-'))
  const deep = path.join(home, 'a-very-long-workspace-directory-name-for-the-cache-key', 'another-level')
  const config = loadConfig({ home: deep })
  const dir = path.join(config.paths.reports, 'BABA')
  fs.mkdirSync(dir, { recursive: true })
  const first = path.join(dir, 'BABA_2026-05-13_6-K.html')
  const second = path.join(dir, 'BABA_2026-08-20_6-K.html')
  fs.writeFileSync(first, '<html><body><p>capital expenditures were RMB26,887 million</p></body></html>')
  fs.writeFileSync(second, '<html><body><p>capital expenditures were RMB67,678 million</p></body></html>')
  const a = await readTextLines(config, first)
  const b = await readTextLines(config, second)
  assert.ok(a.join(' ').includes('26,887'))
  assert.ok(b.join(' ').includes('67,678'))
  assert.ok(!b.join(' ').includes('26,887'))
})
