import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../lib/core/config.js'
import { companyProfileView as companyProfile } from '../lib/interaction/api/profileView.js'

const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })

test('companyProfile: HK 00700 has all three view.md sections', async () => {
  const out = await companyProfile(config, '00700', { quarters: 6, years: 5 })
  assert.equal(out.ok, true)
  assert.equal(out.market, 'HK')
  assert.match(out.markdown, /## 一、收入和利润/)
  assert.match(out.markdown, /## 二、现金及债务/)
  assert.match(out.markdown, /## 三、股东回报/)
  assert.equal(out.profile.revenueProfit.keyMetrics.length, 6)
  assert.ok(out.profile.cashDebt.keyMetrics.length > 5)
})

test('companyProfile: key metrics carry YoY and trends are chart-ready', async () => {
  const out = await companyProfile(config, '00700', { quarters: 4, years: 3 })
  const rev = out.profile.revenueProfit.keyMetrics.find((m) => m.code === 'REVENUE')
  assert.equal(rev.value, 205030)
  assert.equal(rev.yoy, 7.8)
  const trend = out.profile.revenueProfit.trend
  assert.equal(trend.periods.length, 4)
  const revTrend = trend.metrics.find((m) => m.code === 'REVENUE')
  assert.equal(revTrend.series[0].period, '2026Q3')
  assert.equal(revTrend.series[0].value, 205030)
})

test('companyProfile: FCF analysis and return units are correct', async () => {
  const out = await companyProfile(config, '00700', { quarters: 4, years: 5 })
  const fcf = out.profile.cashDebt.keyMetrics.find((m) => m.code === 'FREE_CASH_FLOW')
  assert.equal(fcf.value, -56853)
  assert.match(out.profile.cashDebt.fcfChange.markdown, /自由现金流三部分|三活动合计/)
  const ret = out.profile.shareholderReturns.keyMetrics
  assert.equal(ret.period, 'FY2025')
  assert.equal(ret.buyback, 78181)
  assert.equal(ret.dividend, 39907)
})

test('companyProfile: US BABA adapts to fiscal year and returns', async () => {
  const out = await companyProfile(config, 'BABA', { quarters: 4 })
  assert.equal(out.ok, true)
  assert.equal(out.market, 'US')
  assert.match(out.markdown, /公司财务档案/)
  assert.equal(out.profile.shareholderReturns.keyMetrics.period, 'FY2026')
})

test('companyProfile: CN 600519 adapts to A-share', async () => {
  const out = await companyProfile(config, '600519', { quarters: 4, fcfAnalysis: false })
  assert.equal(out.ok, true)
  assert.equal(out.market, 'CN')
  assert.match(out.markdown, /## 一、收入和利润/)
})

test('companyProfile: unknown ticker fails gracefully', async () => {
  const out = await companyProfile(config, 'ZZZZ', {})
  assert.equal(out.ok, false)
  assert.match(out.error, /失败|无本地数据/)
})

test('companyProfile: html option generates interactive dossier', async () => {
  const out = await companyProfile(config, '00700', { quarters: 4, years: 3, fcfAnalysis: false, html: true })
  assert.equal(out.ok, true)
  assert.ok(out.html.includes('id="tickerInput"'))
  assert.ok(out.html.includes('id="trendModal"'))
  assert.ok(out.html.includes('trendView'))
  assert.ok(out.html.includes('window.__INVEST_PROFILE__'))
  assert.ok(out.htmlPath && out.htmlPath.endsWith('_profile.html'))
})
