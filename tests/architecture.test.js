import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { capexProxyFromBalance, roleMapFor } from '../lib/infra/rawReports.js'
import { annualizeReturns, capexRowsFromProxy, returnRowsFromSeries, returnsFromStore, persistDerived } from '../lib/infra/db/derivePersist.js'
import { ensureData, ensureMetricCoverage, ensureSegmentData, refreshAll } from '../lib/application/orchestrator.js'
import { Store } from '../lib/infra/db/store.js'

const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })

test('rawReports: role map resolves per market', () => {
  const hk = roleMapFor('HK')
  const ppe = hk.find((r) => r.key === 'ppe')
  assert.deepEqual(ppe.names, ['物业厂房及设备'])
  const cn = roleMapFor('CN').find((r) => r.key === 'ppe')
  assert.deepEqual(cn.names, ['FIXED_ASSET'])
})

test('rawReports: capex proxy is derived from PPE + CIP deltas', () => {
  const proxy = capexProxyFromBalance(config, '00700', 'HK', ['2026Q3'])
  assert.equal(proxy.series.length, 1)
  assert.equal(proxy.series[0].period, '2026Q3')
  assert.ok(proxy.source.endsWith('00700_hk_balance.json'))
})

test('derivePersist: returns round-trip through the store', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-'))
  const cfg = loadConfig({ home })
  const store = new Store(cfg.paths.db)
  store.upsertCompany({ ticker: 'TEST', market: 'US', currency: 'USD', fy_end_month: 12 })
  const source = { rows: [{ period: 'FY2025', buyback: 100, dividend: 50, buybackYoy: null, dividendYoy: null }], source: '/x/y_cashflow.json' }
  persistDerived(store, returnRowsFromSeries(source, { ticker: 'TEST', currency: 'USD' }))
  const back = returnsFromStore(store, 'TEST')
  assert.equal(back.length, 1)
  assert.equal(back[0].buyback, 100)
  assert.equal(back[0].dividend, 50)
  store.close()
})

test('derivePersist: quarterly rows roll up to a fiscal year', () => {
  const rows = annualizeReturns([
    { period: '2025Q1', buyback: 10, dividend: 5 },
    { period: '2025Q2', buyback: 20, dividend: 5 },
    { period: '2025Q3', buyback: 30, dividend: null },
    { period: '2025Q4', buyback: 40, dividend: 5 },
    { period: '2024Q4', buyback: 100, dividend: 15 },
  ])
  assert.equal(rows[0].period, 'FY2025')
  assert.equal(rows[0].buyback, 100)
  assert.equal(rows[0].dividend, 15)
  // An annual row (FY2024) is never re-summed from its quarters.
  assert.equal(rows[1].period, 'FY2024')
  assert.equal(rows[1].buyback, 100)
})

test('derivePersist: CAPEX proxy rows are tagged DERIVED with confidence', () => {
  const rows = capexRowsFromProxy({ series: [{ period: '2026Q3', value: 123 }], source: '/x/y_balance.json' }, { ticker: 'TEST', currency: 'USD' })
  assert.equal(rows[0].source, 'DERIVED')
  assert.equal(rows[0].confidence, 60)
  assert.equal(rows[0].document_id, 'y_balance.json')
})

test('orchestrator: exposes the acquisition entry points', () => {
  assert.equal(typeof ensureData, 'function')
  assert.equal(typeof ensureMetricCoverage, 'function')
  assert.equal(typeof ensureSegmentData, 'function')
  assert.equal(typeof refreshAll, 'function')
})

test('orchestrator: metric coverage skips a build when data is present', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arch2-'))
  const cfg = loadConfig({ home })
  const store = new Store(cfg.paths.db)
  store.upsertCompany({ ticker: 'TEST', market: 'US', currency: 'USD', fy_end_month: 12 })
  store.upsertMetricValue('TEST', { fiscal_period: '2025Q1', period_type: 'SINGLE_Q', metric_code: 'REVENUE', value: 100, source: 'FUTU_API', unit: 'million' })
  const res = await ensureMetricCoverage({ config: cfg, ticker: 'TEST', store, codes: ['REVENUE'], periods: ['2025Q1'] })
  assert.equal(res.built, false)
  assert.equal(res.missing, 0)
  store.close()
})

test('config: user workspace config overrides bundled defaults', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arch3-'))
  const cfg = loadConfig({ home })
  assert.equal(cfg.configSource.catalog, 'bundle')
  // Provide a user override and confirm it wins.
  fs.mkdirSync(cfg.paths.userConfig, { recursive: true })
  const bundle = JSON.parse(fs.readFileSync(path.join(cfg.packageRoot, 'config', 'metric-catalog.json'), 'utf8'))
  const metrics = Array.isArray(bundle) ? bundle : bundle.metrics
  const trimmed = { metrics: metrics.slice(0, 5) }
  fs.writeFileSync(path.join(cfg.paths.userConfig, 'metric-catalog.json'), JSON.stringify(trimmed))
  const cfg2 = loadConfig({ home })
  assert.equal(cfg2.configSource.catalog, 'user')
  assert.equal(cfg2.catalog.list.length, 5)
})

test('config: undefined runtime values do not erase defaults', () => {
  const cfg = loadConfig({ home: '../invest-assistant-workspace', raw: { sources: undefined, query: undefined } })
  assert.equal(typeof cfg.sources.futu.timeoutMs, 'number')
  assert.equal(typeof cfg.query.maxPeriods, 'number')
})

test('layout: fixtures and filings live in separate directories', () => {
  const cfg = loadConfig({ home: '../invest-assistant-workspace' })
  assert.ok(cfg.paths.fixtures.endsWith('fixtures'))
  assert.ok(cfg.paths.statements.endsWith(path.join('fixtures', 'statements')))
  assert.ok(cfg.paths.fixturesRaw.endsWith(path.join('fixtures', 'raw')))
  assert.ok(cfg.paths.reports.endsWith('financial_reports'))
  assert.ok(!cfg.paths.statements.includes('financial_reports'))
})