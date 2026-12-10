import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { fetchShareholderReturns } from '../lib/infra/shareholderReturns.js'
import { planStatement, fetchShareholderReturns as fetchEastMoney } from '../lib/infra/eastmoney/shareholderReturns.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sr-source-'))
}

/** Answer each report with a canned row set, keyed by reportName. */
function stubFetch(byReport) {
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    const name = new URL(String(url)).searchParams.get('reportName')
    const rows = byReport[name] ?? []
    const body = JSON.stringify({ result: { data: rows, pages: 1, count: rows.length } })
    return { ok: true, status: 200, statusText: 'OK', text: async () => body }
  }
  return () => {
    globalThis.fetch = original
  }
}

test('shareholder returns: A-share plans are reduced to per-share text', () => {
  assert.equal(planStatement('10派256.00元(含税)'), '每10股派256.00元')
  // A qualified plan ("10特殊派…") must survive; dropping it loses the payout.
  assert.equal(planStatement('10特殊派191.06元(含税)'), '每10股派191.06元')
  assert.equal(planStatement('每股派0.35元(含税)'), '每股派0.35元')
  assert.equal(planStatement('不分配不转增'), null)
})

test('shareholder returns: East Money answers by default, with no futu dependency', () => {
  const home = tempHome()
  const config = loadConfig({ home })
  assert.equal(config.sources.shareholderReturns.provider, 'eastmoney', 'the free datacenter answers first')
  assert.equal(config.sources.shareholderReturns.fallback, false, 'and OpenD is never probed behind it')
  fs.rmSync(home, { recursive: true, force: true })
})

test('shareholder returns: unknown provider names fail loudly', async () => {
  await assert.rejects(
    () =>
      fetchShareholderReturns({
        ticker: '00700',
        config: { sources: { shareholderReturns: { provider: 'bloomberg' } } }
      }),
    /unknown shareholder-returns provider: bloomberg/
  )
})

test('shareholder returns: an opted-in futu degrades to East Money with a reason', async () => {
  const home = tempHome()
  const config = loadConfig({ home, raw: { sources: { shareholderReturns: { provider: 'futu', fallback: true } } } })
  const restore = stubFetch({
    RPT_HKF10_FN_CASHFLOW_PC: [
      {
        SECUCODE: '00700.HK',
        REPORT_DATE: '2026-06-30 00:00:00',
        DATE_TYPE_CODE: '002',
        REPORT: '2026/Q6',
        CURRENCY: '人民币',
        STD_ITEM_CODE: '007004',
        AMOUNT: -43257000000
      }
    ]
  })
  try {
    const res = await fetchShareholderReturns({ ticker: '00700', config, quarters: 8 })
    assert.equal(res.provider, 'eastmoney')
    assert.ok(res.warnings.length, 'the fallback is recorded, not silent')
    assert.match(res.warnings.join(' '), /fell back to eastmoney after futu:/)
    assert.equal(res.data.totals[0].dividend, 43257, 'outflow is reported as an amount')
  } finally {
    restore()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('shareholder returns: fallback:false keeps an opted-in futu failure', async () => {
  const home = tempHome()
  const config = loadConfig({ home, raw: { sources: { shareholderReturns: { provider: 'futu', fallback: false } } } })
  await assert.rejects(() => fetchShareholderReturns({ ticker: '00700', config }), /no shareholder-returns provider succeeded/)
  fs.rmSync(home, { recursive: true, force: true })
})

test('shareholder returns: A-share plans without cash are skipped', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const restore = stubFetch({
    RPT_SHAREBONUS_DET: [
      {
        SECURITY_CODE: '600519',
        IMPL_PLAN_PROFILE: '10派256.00元(含税)',
        ASSIGN_PROGRESS: '实施分配',
        EX_DIVIDEND_DATE: '2026-06-20 00:00:00',
        TOTAL_SHARES: 1256197800
      },
      {
        SECURITY_CODE: '600519',
        IMPL_PLAN_PROFILE: '现金分红比例不低于当年净利润75%',
        ASSIGN_PROGRESS: '预披露',
        EX_DIVIDEND_DATE: null,
        TOTAL_SHARES: 1256197800
      }
    ]
  })
  try {
    const res = await fetchEastMoney({ ticker: '600519', config, quarters: 8 })
    assert.equal(res.dividends.length, 1, 'only executed plans carry cash')
    assert.equal(res.dividends[0].statement, '每10股派256.00元')
    assert.equal(res.currency, 'CNY')
  } finally {
    restore()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
