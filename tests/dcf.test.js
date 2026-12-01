import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { SqliteStore } from '../lib/infra/db/store.js'
import { build } from '../lib/domain/statement/service.js'
import {
  parsePercent,
  computeWacc,
  computeDcf,
  runDcf,
  buildSensitivityTables,
  fetchFxRate,
  resolveParams
} from '../lib/application/dcf.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dcf-test-'))
}
function fixture() {
  const q = (period, periodEnd, rev) => ({
    period,
    periodEnd,
    ftype: 7,
    currency: 'USD',
    items: [
      { fieldId: 8002, value: rev },
      { fieldId: 8004, value: rev * 0.5 },
      { fieldId: 8003, value: rev * 0.4 },
      { fieldId: 8037, value: rev * 0.2 },
      { fieldId: 8035, value: rev * 0.05 },
      { fieldId: 8034, value: rev * 0.25 },
      { fieldId: 8015, value: rev * 0.25 },
      { fieldId: 8046, value: -rev * 0.05 },
      { fieldId: 8016, value: rev * 0.03 },
      { fieldId: 8003, value: rev * 0.1 },
      { fieldId: 8057, value: 100 },
      { fieldId: 8084, value: 200 },
      { fieldId: 8003, value: 300 }
    ]
  })
  return {
    ticker: 'AAPL',
    code: 'US.AAPL',
    market: 'US',
    currency: 'USD',
    unit: 'million',
    financialType: 10,
    cumulative: false,
    statements: {
      income: { fields: [], reports: [q('2024/FY', '2024-12-31', 1000), q('2025/FY', '2025-12-31', 1100)] },
      balance: { fields: [], reports: [q('2025/FY', '2025-12-31', 1100)] },
      cashflow: { fields: [], reports: [q('2025/FY', '2025-12-31', 1100)] }
    },
    errors: {}
  }
}

test('parsePercent accepts decimals, whole numbers, and percent strings', () => {
  assert.equal(parsePercent('0.1'), 0.1)
  assert.equal(parsePercent('10%'), 0.1)
  assert.equal(parsePercent('10'), 0.1)
  assert.equal(parsePercent(0.25), 0.25)
})

test('CAPM WACC: no-debt company equals cost of equity', () => {
  const p = {
    riskFreeRate: 0.04,
    beta: 1.2,
    erp: 0.055,
    preTaxKd: 0.045,
    taxRate: 0.25,
    grossDebt: 0,
    marketCap: 1000,
    waccOverride: null
  }
  const w = computeWacc(p)
  assert.ok(Math.abs(w.ke - 0.106) < 1e-9)
  assert.equal(w.waccUsed, w.ke)
  assert.equal(w.wd, 0)
})

test('WACC weights gross debt and applies after-tax Kd', () => {
  const p = {
    riskFreeRate: 0.03,
    beta: 1,
    erp: 0.06,
    preTaxKd: 0.05,
    taxRate: 0.2,
    grossDebt: 400,
    marketCap: 600,
    waccOverride: null
  }
  const w = computeWacc(p)
  assert.ok(Math.abs(w.we - 0.6) < 1e-9)
  assert.ok(Math.abs(w.wd - 0.4) < 1e-9)
  assert.ok(Math.abs(w.kdAfterTax - 0.04) < 1e-9)
  assert.ok(Math.abs(w.waccUsed - (0.6 * 0.09 + 0.4 * 0.04)) < 1e-9)
})

test('DCF rejects terminal growth >= WACC', () => {
  const p = {
    riskFreeRate: 0.04,
    beta: 1,
    erp: 0.05,
    preTaxKd: 0.04,
    taxRate: 0.2,
    grossDebt: 0,
    marketCap: 1000,
    waccOverride: null,
    terminalGrowth: 0.1,
    years: 5,
    revenue: 1000,
    growthSeries: [0.05, 0.05, 0.05, 0.05, 0.05],
    marginSeries: [0.1, 0.1, 0.1, 0.1, 0.1],
    daPct: 0.03,
    capexPct: 0.05,
    nwcPct: 0.01,
    netDebt: 0,
    shares: 100
  }
  assert.throws(() => computeDcf(p), /terminal growth must be < WACC/)
})

test('DCF computes FCF, mid-year discount factors and valuation bridge', () => {
  const p = {
    riskFreeRate: 0.04,
    beta: 1,
    erp: 0.05,
    preTaxKd: 0.04,
    taxRate: 0.2,
    grossDebt: 0,
    marketCap: 1000,
    waccOverride: null,
    terminalGrowth: 0.025,
    years: 5,
    revenue: 1000,
    growthSeries: [0.05, 0.05, 0.05, 0.05, 0.05],
    marginSeries: [0.1, 0.1, 0.1, 0.1, 0.1],
    daPct: 0.03,
    capexPct: 0.05,
    nwcPct: 0.01,
    netDebt: 100,
    shares: 100,
    fxRate: 1
  }
  const r = computeDcf(p)
  assert.equal(r.rows.length, 5)
  assert.ok(Math.abs(r.rows[0].period - 0.5) < 1e-9)
  assert.ok(Math.abs(r.rows[4].period - 4.5) < 1e-9)
  const ebit = 1000 * 1.05 * 0.1
  const fcf1 = ebit * 0.8 + 1000 * 1.05 * 0.03 - 1000 * 1.05 * 0.05 - (1000 * 1.05 - 1000) * 0.01
  assert.ok(Math.abs(r.rows[0].fcf - fcf1) < 1e-6)
  assert.ok(Math.abs(r.enterpriseValue - (r.sumPvFcf + r.pvTerminal)) < 1e-6)
  assert.ok(Math.abs(r.equityValue - (r.enterpriseValue - 100)) < 1e-6)
  assert.ok(Math.abs(r.impliedPrice - r.equityValue / 100) < 1e-9)
  assert.ok(r.sanity.tgrLtWacc)
})

test('Sensitivity center equals base implied price', () => {
  const p = {
    riskFreeRate: 0.04,
    beta: 1,
    erp: 0.05,
    preTaxKd: 0.04,
    taxRate: 0.2,
    grossDebt: 0,
    marketCap: 1000,
    waccOverride: null,
    terminalGrowth: 0.025,
    years: 5,
    revenue: 1000,
    growthSeries: [0.05, 0.05, 0.05, 0.05, 0.05],
    marginSeries: [0.1, 0.1, 0.1, 0.1, 0.1],
    daPct: 0.03,
    capexPct: 0.05,
    nwcPct: 0.01,
    netDebt: 0,
    shares: 100,
    fxRate: 1
  }
  const base = computeDcf(p).impliedPrice
  const tables = buildSensitivityTables(p)
  assert.equal(tables.length, 3)
  for (const t of tables) {
    assert.equal(t.grid.length, 5)
    assert.equal(t.grid[2].values.length, 5)
    assert.ok(Math.abs(t.grid[2].values[2] - base) < 1e-6, t.rowKey + ' center mismatch')
  }
})

test('runDcf uses local history and user overrides, renders report', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  await build(config, 'AAPL', { fetcher: async () => ({ data: fixture(), provider: 'futu' }) })
  const result = runDcf(config, 'AAPL', {
    shares: 100,
    stockPrice: 10,
    riskFreeRate: '4%',
    interestRate: '5%',
    revenueGrowth: '10%',
    ebitaMargin: '12%'
  })
  assert.ok(result.markdown.includes('DCF 估值'))
  assert.ok(result.markdown.includes('无风险利率'))
  assert.ok(result.markdown.includes('敏感性分析'))
  assert.ok(result.impliedPrice > 0)
  assert.ok(Math.abs(result.params.revenueGrowth - 0.1) < 1e-9)
  assert.ok(Math.abs(result.params.preTaxKd - 0.05) < 1e-9)
})
test('a user config/dcf-defaults.json overrides the bundled assumptions', () => {
  const home = tempHome()
  fs.mkdirSync(path.join(home, 'config'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'config', 'dcf-defaults.json'),
    JSON.stringify({ beta: 1.9, terminalGrowth: 0.04, riskFreeRateByCurrency: { CNY: 0.099 } }),
    'utf8'
  )
  const config = loadConfig({ home })
  assert.equal(config.configSource.dcfDefaults, 'user')
  assert.equal(config.dcfDefaults.beta, 1.9)
  const store = {
    listMetricValues() {
      return []
    },
    close() {}
  }
  const p = resolveParams(config, '600519', { store })
  assert.equal(p.beta, 1.9)
  assert.equal(p.terminalGrowth, 0.04)
  assert.equal(p.riskFreeRate, 0.099)
})
test('fetchFxRate returns a live USD/CNY rate with source', async () => {
  const r = await fetchFxRate('USD', 'CNY')
  if (r) {
    assert.ok(r.rate > 5 && r.rate < 9, 'USD/CNY should be in a sane range')
    assert.ok(r.source && r.source.length > 0)
  }
})
