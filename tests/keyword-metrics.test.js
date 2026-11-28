
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { build, forceBuild, query, resolveTargets } from '../lib/domain/keywordMetrics/service.js'
import { createStore } from '../lib/infra/db/store.js'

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

test('resolveTargets defaults to capex / buyback / dividends with cn+tw+en keywords', () => {
  const config = workspace()
  const targets = resolveTargets(config, 'BABA')
  assert.deepEqual(targets.map((t) => t.code).sort(), ['DIVIDENDS_PAID', 'ICS_CAPEX', 'SHARE_BUYBACK'])
  const capex = targets.find((t) => t.code === 'ICS_CAPEX')
  assert.ok(capex.keywords.includes('资本开支'))
  assert.ok(capex.keywords.includes('資本開支'))
  assert.ok(capex.keywords.includes('capital expenditure'))
})

test('build extracts key metrics from local filings and skips when complete', async () => {
  const config = workspace()
  // Shareholder returns are bucketed by the fiscal quarter of the filing date.
  writeFiling(config, 'BABA', 'BABA_2025-06-26_20-F.html', 'Share Repurchase program: $12,500 million of shares were repurchased in fiscal 2024.')
  writeFiling(config, 'BABA', 'BABA_2024-06-26_20-F.html', 'Capital expenditures were $4,200 million for fiscal 2023.')
  const result = await build(config, 'BABA', { download: false })
  assert.equal(result.success, true)
  const buyback = result.rows.find((row) => row.metric_code === 'SHARE_BUYBACK')
  assert.ok(buyback)
  assert.equal(buyback.source, 'KEYWORD')
  assert.equal(buyback.period_type, 'SINGLE_Q')
  assert.equal(buyback.fiscal_period, '2025Q2')
  assert.equal(buyback.currency, 'USD')

  const store = createStore(config)
  assert.ok(store.listMetricValues('BABA', { source: 'KEYWORD' }).length > 0)
  store.close()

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
