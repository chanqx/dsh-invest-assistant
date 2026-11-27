import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../lib/core/config.js'
import { fcfAnalysis } from '../lib/application/fcfAnalysis.js'

const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })

test('fcfAnalysis: HK 00700 2026Q3 reproduces three-activity articulation', async () => {
  const out = await fcfAnalysis(config, '00700', { period: '2026Q3' })
  assert.equal(out.ok, true)
  assert.equal(out.market, 'HK')
  const cf = out.data.cashFlows, prior = out.data.priorCashFlows
  assert.equal(cf.OPERATING_CF, 2652)
  assert.equal(prior.OPERATING_CF, 85312)
  assert.equal(cf.FINANCING_CF, 70379)
  assert.equal(Math.round(cf.OPERATING_CF - prior.OPERATING_CF), -82660)
  assert.match(out.report, /经营现金流 OCF/)
  assert.match(out.report, /预付款项（非流动）/)
  assert.match(out.report, /来源 \| 长期借款/)
})

test('fcfAnalysis: operating bridge reconciles to OCF change', async () => {
  const out = await fcfAnalysis(config, '00700', { period: '2026Q3' })
  const b = out.data.operatingBridge
  const change = (b.netIncome - b.priorNetIncome) + (b.workingCapital - b.priorWorkingCapital) +
    (b.noncurrentPrepay - b.priorNoncurrentPrepay) + (b.residual - b.priorResidual)
  assert.ok(Math.abs(change - (out.data.cashFlows.OPERATING_CF - out.data.priorCashFlows.OPERATING_CF)) < 1)
})

test('fcfAnalysis: US BABA adapts to fiscal-year periods', async () => {
  const out = await fcfAnalysis(config, 'BABA', { periodType: 'SINGLE_Q' })
  assert.equal(out.ok, true)
  assert.equal(out.market, 'US')
  assert.ok(out.report.includes('FCF 变化组成分析'))
})

test('fcfAnalysis: CN 600519 adapts to A-share market', async () => {
  const out = await fcfAnalysis(config, '600519', { periodType: 'SINGLE_Q' })
  assert.equal(out.market, 'CN')
  assert.ok(out.ok === true || out.error.includes('无本地数据'))
})

test('fcfAnalysis: ticker prefix normalization', async () => {
  const out = await fcfAnalysis(config, 'HK.00700', { period: '2026Q3' })
  assert.equal(out.ok, true)
  assert.equal(out.ticker, '00700')
})

test('fcfAnalysis: missing ticker fails gracefully', async () => {
  const out = await fcfAnalysis(config, 'ZZZZ', {})
  assert.equal(out.ok, false)
  assert.match(out.error, /失败|无本地数据/)
})
