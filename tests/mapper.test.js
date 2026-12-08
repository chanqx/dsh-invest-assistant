import test from 'node:test'
import assert from 'node:assert/strict'
import { mapStatements } from '../lib/domain/statement/mapper.js'

const fieldMapping = {
  markets: {
    hk: {
      financial_type: 11,
      cumulative: true,
      income: { REVENUE: [5001], NET_INCOME: [5045], COST_OF_REVENUE: [5008] },
      balance: { TOTAL_ASSETS: [5001] },
      cashflow: { OPERATING_CF: [5001], CAPEX: [5071, 5073] }
    },
    us: {
      financial_type: 10,
      cumulative: false,
      income: { REVENUE: [8002], GROSS_PROFIT: [8004], NET_INCOME: [8037], COST_OF_REVENUE: [] },
      balance: { TOTAL_ASSETS: [8001] },
      cashflow: { OPERATING_CF: [8015], CAPEX: [8046] }
    },
    cn: {
      financial_type: 12,
      cumulative: true,
      income: { REVENUE: [4001], NET_INCOME: [4045] },
      balance: { TOTAL_ASSETS: [4001] },
      cashflow: { OPERATING_CF: [4001], CAPEX: [4071] }
    }
  }
}

function report(period, periodEnd, ftype, fields) {
  return {
    period,
    periodEnd,
    ftype,
    currency: period.startsWith('FY') ? 'HKD' : 'HKD',
    items: Object.entries(fields).map(([fieldId, value]) => ({ fieldId: Number(fieldId), value, yoy: null, qoq: null }))
  }
}

function statements(market, incomeReports, balanceReports = [], cashflowReports = []) {
  return {
    ticker: '00700',
    market,
    currency: market === 'HK' ? 'HKD' : 'USD',
    statements: {
      income: { fields: [], reports: incomeReports },
      balance: { fields: [], reports: balanceReports },
      cashflow: { fields: [], reports: cashflowReports }
    }
  }
}

test('HK cumulative chain differences into single quarters (fye=12)', () => {
  const data = statements('HK', [
    report('2025/Q1', '2025-03-31', 1, { 5001: 100, 5045: 20 }),
    report('2025/H1', '2025-06-30', 5, { 5001: 250, 5045: 50 }),
    report('2025/Q9', '2025-09-30', 6, { 5001: 420, 5045: 90 }),
    report('2025/FY', '2025-12-31', 7, { 5001: 600, 5045: 130 })
  ])
  const out = mapStatements(data, { fieldMapping, market: 'HK' })
  const get = (p, t, c = 'REVENUE') =>
    out.rows.find((r) => r.fiscal_period === p && r.period_type === t && r.metric_code === c)
  assert.equal(get('2025Q1', 'SINGLE_Q').value, 100)
  assert.equal(get('2025Q2', 'SINGLE_Q').value, 150)
  assert.equal(get('2025Q3', 'SINGLE_Q').value, 170)
  assert.equal(get('2025Q4', 'SINGLE_Q').value, 180)
  assert.equal(get('2025Q2', 'CUMULATIVE').value, 250)
  assert.equal(get('FY2025', 'FY').value, 600)
  assert.equal(out.fyEndMonth, 12)
})

test('fiscal year ending March keeps natural labels and aligns the chain', () => {
  const data = statements('HK', [
    report('2026/Q1', '2025-06-30', 1, { 5001: 100 }),
    report('2026/H1', '2025-09-30', 5, { 5001: 220 }),
    report('2026/Q9', '2025-12-31', 6, { 5001: 360 }),
    report('2026/FY', '2026-03-31', 7, { 5001: 500 })
  ])
  const out = mapStatements(data, { fieldMapping, market: 'HK' })
  assert.equal(out.fyEndMonth, 3)
  const get = (p, t) =>
    out.rows.find((r) => r.fiscal_period === p && r.period_type === t && r.metric_code === 'REVENUE')
  assert.equal(get('2025Q2', 'SINGLE_Q').value, 100)
  assert.equal(get('2025Q3', 'SINGLE_Q').value, 120)
  assert.equal(get('2025Q4', 'SINGLE_Q').value, 140)
  assert.equal(get('2026Q1', 'SINGLE_Q').value, 140)
  assert.equal(get('FY2026', 'FY').value, 500)
})

test('half-year-only issuer never gets invented quarters', () => {
  const data = statements('HK', [
    report('2025/H1', '2025-06-30', 5, { 5001: 250 }),
    report('2025/FY', '2025-12-31', 7, { 5001: 600 })
  ])
  const out = mapStatements(data, { fieldMapping, market: 'HK' })
  const singles = out.rows.filter((r) => r.period_type === 'SINGLE_Q')
  assert.equal(singles.length, 0)
})

test('direct single-quarter rows win over differenced rows and CAPEX is absolute', () => {
  const data = statements(
    'HK',
    [report('2025/Q1', '2025-03-31', 1, { 5001: 100 }), report('2025/H1', '2025-06-30', 5, { 5001: 300 })],
    [],
    [
      report('2025/Q1', '2025-03-31', 1, { 5001: 80, 5071: -10, 5073: -5 }),
      report('2025/H1', '2025-06-30', 5, { 5001: 200, 5071: -30, 5073: -10 })
    ]
  )
  const out = mapStatements(data, { fieldMapping, market: 'HK' })
  const capex = out.rows.find(
    (r) => r.fiscal_period === '2025Q1' && r.period_type === 'SINGLE_Q' && r.metric_code === 'CAPEX'
  )
  assert.equal(capex.value, 15)
  // Direct H1 report is cumulative (250 diffed) but no direct Q2 single exists -> diff = 300-100 = 200
  const q2 = out.rows.find(
    (r) => r.fiscal_period === '2025Q2' && r.period_type === 'SINGLE_Q' && r.metric_code === 'REVENUE'
  )
  assert.equal(q2.value, 200)
})

test('US direct quarterly data is not differenced; derived gross profit and FCF are added', () => {
  const data = statements(
    'US',
    [
      report('2025/Q1', '2025-03-31', 1, { 8002: 1000, 8004: 450, 8037: 200 }),
      report('2025/FY', '2025-12-31', 7, { 8002: 4000, 8004: 1800, 8037: 800 })
    ],
    [report('2025/FY', '2025-12-31', 7, { 8001: 5000 })],
    [report('2025/Q1', '2025-03-31', 1, { 8015: 300, 8046: -80 })]
  )
  const out = mapStatements(data, { fieldMapping, market: 'US' })
  const q1fcf = out.rows.find(
    (r) => r.fiscal_period === '2025Q1' && r.period_type === 'SINGLE_Q' && r.metric_code === 'FREE_CASH_FLOW'
  )
  assert.equal(q1fcf.value, 220)
  const q1gp = out.rows.find((r) => r.fiscal_period === '2025Q1' && r.metric_code === 'GROSS_PROFIT')
  assert.equal(q1gp.value, 450)
  const q1rev = out.rows.find((r) => r.fiscal_period === '2025Q1' && r.metric_code === 'REVENUE')
  assert.equal(q1rev.yoy, null)
})

test('YoY is computed for differenced single quarters', () => {
  const data = statements('HK', [
    report('2024/Q1', '2024-03-31', 1, { 5001: 100 }),
    report('2024/H1', '2024-06-30', 5, { 5001: 220 }),
    report('2025/Q1', '2025-03-31', 1, { 5001: 120 }),
    report('2025/H1', '2025-06-30', 5, { 5001: 264 })
  ])
  const out = mapStatements(data, { fieldMapping, market: 'HK' })
  const q2 = out.rows.find(
    (r) => r.fiscal_period === '2025Q2' && r.period_type === 'SINGLE_Q' && r.metric_code === 'REVENUE'
  )
  assert.equal(q2.value, 144)
  assert.equal(q2.yoy, 20)
  assert.equal(q2.qoq, 20)
})

// --- cash-flow three-tier mapping: CAPEX sign, OCF_OTHER residual, HK placeholders ---

const tieredMapping = {
  markets: {
    us: {
      financial_type: 10,
      cumulative: false,
      income: { REVENUE: [8002] },
      balance: { TOTAL_ASSETS: [8001] },
      cashflow: {
        OPERATING_CF: [8015],
        OCF_NET_PROFIT: [8017],
        OCF_NONCASH: [8019],
        OCF_WORKING_CAPITAL: [8028],
        INVESTING_CF: [8042],
        CAPEX: [8046, 8047],
        CAPEX_PPE: [8046],
        CAPEX_INTANGIBLE: [8047]
      }
    },
    hk: {
      financial_type: 11,
      cumulative: true,
      income: { REVENUE: [5001] },
      balance: { TOTAL_ASSETS: [5001] },
      cashflow: {
        OPERATING_CF: [5001],
        OCF_NET_PROFIT: [5003],
        OCF_NONCASH: [5009],
        OCF_WORKING_CAPITAL: [5035],
        OCF_OTHER: [5061, 5066],
        INVESTING_CF: [5069],
        CAPEX: [5071, 5073]
      }
    }
  }
}

test('CAPEX and its L3 children all carry the same positive sign', () => {
  const data = statements(
    'US',
    [],
    [],
    [report('2025/FY', '2025-12-31', 7, { 8015: 300, 8042: -120, 8046: -100, 8047: -20 })]
  )
  const out = mapStatements(data, { fieldMapping: tieredMapping, market: 'US' })
  const get = (c) => out.rows.find((r) => r.fiscal_period === 'FY2025' && r.metric_code === c)
  assert.equal(get('CAPEX').value, 120)
  assert.equal(get('CAPEX_PPE').value, 100)
  assert.equal(get('CAPEX_INTANGIBLE').value, 20)
})

test('OCF_OTHER is backed out as a residual when the issuer does not disclose it', () => {
  const data = statements(
    'US',
    [],
    [],
    [report('2025/FY', '2025-12-31', 7, { 8015: 300, 8017: 200, 8019: 50, 8028: 20 })]
  )
  const out = mapStatements(data, { fieldMapping: tieredMapping, market: 'US' })
  const other = out.rows.find((r) => r.fiscal_period === 'FY2025' && r.metric_code === 'OCF_OTHER')
  assert.equal(other.value, 30)
  assert.equal(other.source, 'DERIVED')
})

test('OCF_OTHER is not invented when a block of the operating section is missing', () => {
  const data = statements('US', [], [], [report('2025/FY', '2025-12-31', 7, { 8015: 300, 8017: 200, 8019: 50 })])
  const out = mapStatements(data, { fieldMapping: tieredMapping, market: 'US' })
  assert.equal(
    out.rows.find((r) => r.metric_code === 'OCF_OTHER'),
    undefined
  )
})

test('OCF_OTHER keeps the disclosed value instead of the residual', () => {
  const data = statements(
    'HK',
    [],
    [],
    [report('2025/FY', '2025-12-31', 7, { 5001: 300, 5003: 200, 5009: 50, 5035: 20, 5061: -8 })]
  )
  const out = mapStatements(data, { fieldMapping: tieredMapping, market: 'HK' })
  const other = out.rows.find((r) => r.fiscal_period === 'FY2025' && r.metric_code === 'OCF_OTHER')
  assert.equal(other.value, -8)
  assert.equal(other.source, 'FUTU_API')
})

test('a thin HK report echoing the section total as "other" drops the placeholder', () => {
  const data = statements(
    'HK',
    [],
    [],
    [
      // 11-field filing: 5066 repeats the operating total, 5061 is absent.
      report('2025/Q1', '2025-03-31', 1, { 5001: 100, 5061: 100, 5069: -40, 5083: -40 })
    ]
  )
  const out = mapStatements(data, { fieldMapping: tieredMapping, market: 'HK' })
  assert.equal(
    out.rows.find((r) => r.metric_code === 'OCF_OTHER'),
    undefined
  )
  assert.equal(out.rows.find((r) => r.fiscal_period === '2025Q1' && r.metric_code === 'OPERATING_CF').value, 100)
  assert.ok(out.warnings.some((w) => w.includes('placeholder')))
})

test('exchange-level market codes (SH/SZ/BJ) resolve to the CN field mapping', () => {
  // The futu sidecar names the listing venue (SH), while field mappings and the
  // store are keyed by region (cn). A CN ticker must not lose its mapping just
  // because the provider reported the exchange instead of the region.
  for (const market of ['SH', 'SZ', 'BJ', 'sh']) {
    const data = statements(market, [report('2025/FY', '2025-12-31', 7, { 4001: 900, 4045: 300 })])
    data.currency = 'CNY'
    const out = mapStatements(data, { fieldMapping, market })
    assert.equal(out.market, 'CN')
    assert.equal(out.rows.find((r) => r.fiscal_period === 'FY2025' && r.metric_code === 'REVENUE').value, 900)
  }
})

test('an A-share statements document without an explicit option market still maps', () => {
  const data = statements('SH', [report('2025/FY', '2025-12-31', 7, { 4001: 900, 4045: 300 })])
  data.currency = 'CNY'
  const out = mapStatements(data, { fieldMapping })
  assert.equal(out.market, 'CN')
  assert.equal(out.rows.find((r) => r.fiscal_period === 'FY2025' && r.metric_code === 'NET_INCOME').value, 300)
})
