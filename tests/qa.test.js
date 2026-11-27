
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/core/config.js'
import { filingQa, extractKeywords, supplementKeywords } from '../lib/domain/filingQa/service.js'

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
  fs.writeFileSync(path.join(dir, '00700_2025-03-31_ANNUAL.html'),
    '<html><body><p>Share buyback during FY2025: 12,345 million HKD repurchased.</p><p>Revenue 600,000 million.</p></body></html>')
  const result = await filingQa(config, '00700 2025 回购了多少？', { ticker: '00700' })
  assert.equal(result.found, true)
  assert.ok(result.citations.includes('C1'))
  assert.ok(result.snippets[0].text.includes('buyback') || result.snippets[0].text.includes('回购'))
})

test('keyword extraction writes a KEYWORD-sourced metric', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-'))
  const config = loadConfig({ home })
  const dir = path.join(config.paths.reports, 'BABA')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'BABA_2025-03-31_20-F.html'),
    '<html><body><p>Share Repurchase program: $12,500 million of shares were repurchased in fiscal 2025.</p></body></html>')
  const result = await supplementKeywords(config, 'BABA')
  assert.ok(result.values.length > 0)
  assert.equal(result.values[0].source, 'KEYWORD')
  const { Store } = await import('../lib/infra/db/store.js')
  const store = new Store(config.paths.db)
  const rows = store.listMetricValues('BABA', { source: 'KEYWORD' })
  assert.ok(rows.length > 0)
  store.close()
})
