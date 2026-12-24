import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { fetchStatements } from '../lib/infra/eastmoney/statements.js'
import { mapStatements } from '../lib/domain/statement/mapper.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'em-statements-'))
}

/** Run fn with a stubbed global fetch, restoring the real one afterwards. */
function withFetch(impl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original
    })
}

/** Serve one payload per reportName, hit through the `reportName` query param. */
function reportServer(byReport) {
  return async (url) => {
    const reportName = new URL(String(url)).searchParams.get('reportName')
    const rows = byReport[reportName] ?? []
    const body = JSON.stringify({ result: { data: rows, pages: 1, count: rows.length } })
    return { ok: true, status: 200, statusText: 'OK', text: async () => body }
  }
}

/** One HK income row set: a year-end report with two mapped lines. */
const HK_INCOME_ROWS = [
  {
    SECUCODE: '00700.HK',
    SECURITY_NAME_ABBR: '腾讯控股',
    REPORT_DATE: '2025-12-31 00:00:00',
    DATE_TYPE_CODE: '001',
    CURRENCY: '人民币',
    STD_ITEM_CODE: '004001999',
    STD_ITEM_NAME: '营运收入',
    AMOUNT: 751766000000
  },
  {
    SECUCODE: '00700.HK',
    SECURITY_NAME_ABBR: '腾讯控股',
    REPORT_DATE: '2025-12-31 00:00:00',
    DATE_TYPE_CODE: '001',
    CURRENCY: '人民币',
    STD_ITEM_CODE: '004001001',
    STD_ITEM_NAME: '营业额',
    AMOUNT: 743689000000
  },
  {
    SECUCODE: '00700.HK',
    SECURITY_NAME_ABBR: '腾讯控股',
    REPORT_DATE: '2025-12-31 00:00:00',
    DATE_TYPE_CODE: '001',
    CURRENCY: '人民币',
    STD_ITEM_CODE: '004012999',
    STD_ITEM_NAME: '除税后溢利',
    AMOUNT: 229801000000
  }
]

test('eastmoney HK: pivots long rows into the mapper document shape', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const server = reportServer({ RPT_HKF10_FN_INCOME: HK_INCOME_ROWS })
  await withFetch(server, async () => {
    const { data } = await fetchStatements({ ticker: '00700', periods: 8, config })
    assert.equal(data.market, 'HK')
    assert.equal(data.currency, 'CNY', 'Chinese currency name resolves to an ISO code')
    assert.equal(data.name, '腾讯控股')
    const report = data.statements.income.reports[0]
    assert.equal(report.periodEnd, '2025-12-31')
    assert.equal(report.ftype, 7, 'DATE_TYPE_CODE 001 is an annual report')
    assert.equal(report.period, '2025/FY')
    const byField = new Map(report.items.map((i) => [i.fieldId, i.value]))
    // Amounts are scaled to millions and the primary revenue line wins over the alias.
    assert.equal(byField.get(5001), 751766)
    assert.equal(byField.get(5045), 229801)
  })
  fs.rmSync(home, { recursive: true, force: true })
})

test('eastmoney US: splits single-quarter and year-to-date rows sharing one date', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const base = {
    SECUCODE: 'BABA',
    SECURITY_NAME_ABBR: '阿里巴巴',
    REPORT_DATE: '2026-09-30 00:00:00',
    ORIG_FISCAL_YEAR: '2027-03-31',
    CURRENCY: '人民币',
    STD_ITEM_CODE: '004001999',
    STD_ITEM_NAME: '营业收入'
  }
  const rows = [
    { ...base, DATE_TYPE_CODE: '008', REPORT: '2027/Q2', AMOUNT: 271519000000 },
    { ...base, DATE_TYPE_CODE: '002', REPORT: '2027/Q6', AMOUNT: 540472000000 }
  ]
  await withFetch(reportServer({ RPT_USF10_FN_INCOME: rows }), async () => {
    const { data } = await fetchStatements({ ticker: 'BABA', periods: 8, config })
    const reports = data.statements.income.reports
    assert.equal(reports.length, 2)
    const single = reports.find((r) => r.period === '2027/Q2')
    const cumulative = reports.find((r) => r.period === '2027/Q6')
    assert.equal(single.ftype, 2)
    assert.equal(cumulative.ftype, 5)
    assert.equal(single.items[0].value, 271519)
    assert.equal(cumulative.items[0].value, 540472)
  })
  fs.rmSync(home, { recursive: true, force: true })
})

test('eastmoney CN: reads the wide A-share table and falls back to 营业收入', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const rows = [
    {
      SECUCODE: '000001.SZ',
      SECURITY_NAME_ABBR: '平安银行',
      REPORT_DATE: '2026-09-30 00:00:00',
      REPORT_TYPE: '三季报',
      CURRENCY: 'CNY',
      // A bank has no 营业总收入: only the plain 营业收入 line exists.
      OPERATE_INCOME: 118000000000,
      OPERATE_TAX_ADD: 18194000000,
      CREDIT_IMPAIRMENT_INCOME: -9000000,
      ASSET_IMPAIRMENT_INCOME: -3809000000,
      INVEST_INCOME: -943000000,
      NETPROFIT: 45000000000
    }
  ]
  await withFetch(reportServer({ RPT_F10_FINANCE_GINCOME: rows }), async () => {
    const { data } = await fetchStatements({ ticker: '000001', periods: 8, config })
    const report = data.statements.income.reports[0]
    assert.equal(report.periodEnd, '2026-09-30')
    assert.equal(report.ftype, 6, '三季报 is the nine-month accumulation')
    assert.equal(report.currency, 'CNY')
    const byField = new Map(report.items.map((i) => [i.fieldId, i.value]))
    assert.equal(byField.get(3001), 118000, 'the 营业收入 alias fills revenue')
    assert.equal(byField.get(3043), 45000)
    assert.equal(byField.get(3012), 18194, '税金及附加')
    assert.equal(byField.get(3021), -9, '信用减值损失 keeps its reported sign')
    assert.equal(byField.get(3022), -3809, '资产减值损失 keeps its reported sign')
    assert.equal(byField.get(3024), -943, '投资收益 keeps its reported sign')

    const mapped = mapStatements(data, { fieldMapping: config.fieldMapping, market: 'CN', source: 'EASTMONEY' })
    const metric = (code) => mapped.rows.find((r) => r.metric_code === code)?.value
    assert.equal(metric('TAXES_AND_SURCHARGES'), 18194)
    assert.equal(metric('CREDIT_IMPAIRMENT_LOSS'), -9)
    assert.equal(metric('ASSET_IMPAIRMENT_LOSS'), -3809)
    assert.equal(metric('OI_INVESTMENT_GAIN'), -943)
  })
  fs.rmSync(home, { recursive: true, force: true })
})

test('eastmoney CN: maps legacy impairment field and only falls back when the new field is absent', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const rows = [
    {
      SECUCODE: '600519.SH',
      REPORT_DATE: '2015-12-31 00:00:00',
      REPORT_TYPE: '年报',
      CURRENCY: 'CNY',
      OPERATE_INCOME: 1000000000,
      ASSET_IMPAIRMENT_LOSS: -20000000
    }
  ]
  await withFetch(reportServer({ RPT_F10_FINANCE_GINCOME: rows }), async () => {
    const { data } = await fetchStatements({ ticker: '600519', periods: 8, config })
    const report = data.statements.income.reports[0]
    const byField = new Map(report.items.map((i) => [i.fieldId, i.value]))
    assert.equal(byField.get(3022), -20, 'the legacy negative loss field is stored as-is')
  })
  fs.rmSync(home, { recursive: true, force: true })
})

test('CN income: futu field ids for taxes, impairment and investment gain map to the same metrics', () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const data = {
    ticker: '600938',
    market: 'CN',
    currency: 'CNY',
    statements: {
      income: {
        fields: [],
        reports: [
          {
            period: '2025/FY',
            periodEnd: '2025-12-31',
            ftype: 7,
            currency: 'CNY',
            items: [
              { fieldId: 3012, value: 18194 },
              { fieldId: 3021, value: -9 },
              { fieldId: 3022, value: -3809 },
              { fieldId: 3024, value: -943 }
            ]
          }
        ]
      },
      balance: { fields: [], reports: [] },
      cashflow: { fields: [], reports: [] }
    }
  }
  const mapped = mapStatements(data, { fieldMapping: config.fieldMapping, market: 'CN', source: 'FUTU_API' })
  const metric = (code) => mapped.rows.find((r) => r.metric_code === code && r.period_type === 'FY')?.value
  assert.equal(metric('TAXES_AND_SURCHARGES'), 18194)
  assert.equal(metric('CREDIT_IMPAIRMENT_LOSS'), -9)
  assert.equal(metric('ASSET_IMPAIRMENT_LOSS'), -3809)
  assert.equal(metric('OI_INVESTMENT_GAIN'), -943)
  fs.rmSync(home, { recursive: true, force: true })
})

test('eastmoney CN: a bank balance sheet falls back to the B-variant report', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const server = async (url) => {
    const reportName = new URL(String(url)).searchParams.get('reportName')
    // The generic reportName returns nothing for a bank; the B variant does.
    const rows =
      reportName === 'RPT_F10_FINANCE_BBALANCE'
        ? [{ SECUCODE: '000001.SZ', REPORT_DATE: '2026-09-30 00:00:00', REPORT_TYPE: '三季报', CURRENCY: 'CNY', TOTAL_ASSETS: 6000000000000 }]
        : []
    const body = JSON.stringify({
      result: rows.length ? { data: rows, pages: 1, count: rows.length } : null,
      message: rows.length ? undefined : '返回数据为空'
    })
    return { ok: true, status: 200, statusText: 'OK', text: async () => body }
  }
  await withFetch(server, async () => {
    const { data } = await fetchStatements({ ticker: '000001', periods: 8, config })
    assert.equal(data.sourceReports.balance, 'RPT_F10_FINANCE_BBALANCE')
    assert.equal(data.statements.balance.reports[0].items[0].value, 6000000)
  })
  fs.rmSync(home, { recursive: true, force: true })
})

test('eastmoney: reports every failure when no report returns rows', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  await withFetch(reportServer({}), async () => {
    await assert.rejects(
      () => fetchStatements({ ticker: '00700', periods: 8, config }),
      /eastmoney statements: no data for 00700\.HK \(no rows from any configured report\)/
    )
  })
  fs.rmSync(home, { recursive: true, force: true })
})

test('eastmoney data reaches the mapper tagged with its own source', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  await withFetch(reportServer({ RPT_HKF10_FN_INCOME: HK_INCOME_ROWS }), async () => {
    const { data } = await fetchStatements({ ticker: '00700', periods: 8, config })
    const mapped = mapStatements(data, { fieldMapping: config.fieldMapping, market: 'HK', source: 'EASTMONEY' })
    const revenue = mapped.rows.find((r) => r.metric_code === 'REVENUE' && r.period_type === 'FY')
    assert.equal(revenue.value, 751766)
    assert.equal(revenue.source, 'EASTMONEY')
  })
  fs.rmSync(home, { recursive: true, force: true })
})
