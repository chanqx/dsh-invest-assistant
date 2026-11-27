import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { renderInteractivePage } from '../lib/view/interactiveHtml.js'
import { loadConfig } from '../lib/core/config.js'
import { buildRichProfile } from '../lib/services/profileData.js'
import { deriveMissingFirstQuarter } from '../lib/segment/segmentDerive.js'
import { extractSegmentTxt } from '../lib/segment/segmentTxt.js'

function clientScope() {
  const html = renderInteractivePage(null, 't')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  let main = scripts[scripts.length - 1]
  main += '\n;globalThis.__T={pkey,ascBy,yoyCap,cappedYoy,yoyAxis,compRoot,segmentTree,reorderedTree,' +
    'setRich:(v)=>{S.rich=v},setN:(v)=>{N=v},setComp:(v)=>{S.comp=v}};'
  const noop = () => {}
  const el = () => ({ style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, addEventListener: noop, innerHTML: '', textContent: '', value: '', querySelector: () => null, dataset: {} })
  const document = { querySelector: () => el(), querySelectorAll: () => [], addEventListener: noop }
  const ctx = { document, window: { addEventListener: noop }, location: { protocol: 'http:', origin: 'http://x' }, fetch: noop, console, setTimeout }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  new vm.Script(main).runInContext(ctx)
  return ctx.__T
}

test('deriveMissingFirstQuarter recovers Q1 as FY - Q2 - Q3 - Q4', () => {
  const values = [
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 100, source: 'SEGMENT_PARSE' },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q2', value: 30, source: 'SEGMENT_PARSE' },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q3', value: 20, source: 'SEGMENT_PARSE' },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q4', value: 30, source: 'SEGMENT_PARSE' },
  ]
  assert.equal(deriveMissingFirstQuarter(values), 1)
  const q1 = values.find((r) => r.fiscal_period === '2024Q1')
  assert.equal(q1.value, 20)
  assert.equal(q1.source, 'DERIVED')
  assert.equal(q1.confidence, 60)
})

test('deriveMissingFirstQuarter never overwrites a reported Q1', () => {
  const values = [
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 100 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q1', value: 99 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q2', value: 30 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q3', value: 20 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q4', value: 30 },
  ]
  assert.equal(deriveMissingFirstQuarter(values), 0)
  assert.equal(values.find((r) => r.fiscal_period === '2024Q1').value, 99)
})

test('deriveMissingFirstQuarter skips incomplete quarter sets', () => {
  const values = [
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 100 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q2', value: 30 },
  ]
  assert.equal(deriveMissingFirstQuarter(values), 0)
})

test('segmentTxt reads both the quarter table and the full-year table', () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const recs = extractSegmentTxt(config.paths.reports + '/00700')
  const q2 = recs.find((r) => r.period === '2024Q2')
  const fy = recs.find((r) => r.period === 'FY2024')
  assert.ok(q2 && fy, 'quarter and full-year blocks must both be present')
  assert.equal(q2.revenue.VAS, 78822)
  assert.equal(fy.revenue.VAS, 319168)
  assert.equal(fy.fy, true)
})

test('YoY axis caps outliers so one quarter cannot flatten the chart', () => {
  const T = clientScope()
  const yoys = [12, -5, 21, 2129.5, 18, 30, -8, 15, 40, 22, -12, 9, 17, 25, 11, -3]
  const cap = T.yoyCap(yoys)
  assert.ok(cap >= 100 && cap < 2129.5)
  assert.equal(T.cappedYoy(2129.5, cap), cap)
  assert.equal(T.cappedYoy(12, cap), 12)
  const axis = T.yoyAxis(yoys)
  assert.equal(axis.min, -cap)
  assert.equal(axis.max, cap)
})

test('income composition places each margin after its anchor', async () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const rich = await buildRichProfile(config, '00700', { quarters: 16, years: 8 })
  const codes = rich.compositions.income.map((n) => n.code)
  for (const [margin, anchor] of [['GROSS_MARGIN', 'GROSS_PROFIT'], ['OPERATING_MARGIN', 'OPERATING_INCOME'], ['NET_MARGIN', 'NET_INCOME']]) {
    const mi = codes.indexOf(margin)
    assert.ok(mi > 0, margin + ' missing')
    assert.equal(codes[mi - 1], anchor, margin + ' must directly follow ' + anchor)
  }
})

test('segment composition defaults to a flat multi-metric layout', async () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const rich = await buildRichProfile(config, '00700', { quarters: 16, years: 8 })
  const T = clientScope()
  T.setRich(rich)
  T.setN({ periods: rich.periods, returns: rich.returns, segments: rich.segmentCards, cash: rich.cashMetrics })
  T.setComp({ code: 'section:segment', collapsed: new Set(), metric: null })
  const flat = T.segmentTree()
  assert.equal(flat.flat, true)
  assert.ok(flat.tree.length >= rich.segmentComposition.segments.length)
  assert.ok(flat.tree.every((n) => n.name.includes(' · ')))
  // Per-metric drill-down is still available.
  T.setComp({ code: 'section:segment', collapsed: new Set(), metric: 'GROSS_PROFIT' })
  const single = T.segmentTree()
  assert.equal(single.flat, false)
  assert.equal(single.activeMetric, 'GROSS_PROFIT')
})

test('section controls expose quarter ranges and force builds', () => {
  const html = renderInteractivePage(null, 't')
  for (const token of ['1个季度', '4个季度', '8个季度', '16个季度', '强制构建', 'force=1']) {
    assert.ok(html.includes(token), token + ' missing from the page')
  }
})