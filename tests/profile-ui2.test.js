import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'
import { loadConfig } from '../lib/core/config.js'
import { buildRichProfile } from '../lib/application/profileData.js'
import { deriveMissingFirstQuarter } from '../lib/domain/segment/segmentDerive.js'
import { extractSegmentTxt } from '../lib/domain/segment/segmentTxt.js'

/** Period order helper (same rule as the page's pkey). */
function pkeyOf(period) {
  const fy = /^FY(\d{4})$/.exec(period)
  if (fy) return Number(fy[1]) * 10 + 5
  const q = /(\d{4})Q([1-4])/.exec(period)
  return q ? Number(q[1]) * 10 + Number(q[2]) : -1e12
}

function clientScope() {
  const html = renderInteractivePage(null, 't')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  let main = scripts[scripts.length - 1]
  main += '\n;globalThis.__T={pkey,ascBy,descBy,yoyCap,cappedYoy,yoyAxis,compRoot,segmentTree,reorderedTree,' +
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

test('composition tables read newest -> oldest, trends stay oldest -> newest', async () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const rich = await buildRichProfile(config, '00700', { quarters: 8, years: 8 })
  // Trend series keep the chart order (oldest first).
  assert.equal(rich.periods[rich.periods.length - 1], '2026Q3')
  assert.ok(rich.periods.every((p, i) => i === 0 || pkeyOf(rich.periods[i - 1]) < pkeyOf(p)), 'trend periods ascend')
  // Composition periods are the same set, reversed.
  assert.deepEqual(rich.compositionPeriods, [...rich.periods].reverse())
  assert.equal(rich.compositionPeriods[0], '2026Q3')
  const rev = rich.compositions.income.find((n) => n.code === 'REVENUE')
  assert.equal(rev.cells.length, rich.compositionPeriods.length)
  const T = clientScope()
  T.setRich(rich)
  T.setN({ periods: rich.periods, returns: rich.returns, segments: rich.segmentCards, cash: rich.cashMetrics })
  T.setComp({ code: 'section:income', collapsed: new Set(), metric: null })
  const root = T.compRoot()
  assert.equal(root.periods[0], '2026Q3', '构成 header must start with the newest quarter')
  assert.ok(T.pkey(root.periods[0]) > T.pkey(root.periods[1]))
  T.setComp({ code: 'section:segment', collapsed: new Set(), metric: null })
  const seg = T.segmentTree()
  assert.ok(T.pkey(seg.periods[0]) > T.pkey(seg.periods[1]), 'segment 构成 is also newest first')
})

test('composition ratios carry a percentage-point YoY', async () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const rich = await buildRichProfile(config, '00700', { quarters: 8, years: 8 })
  const income = rich.compositions.income
  for (const code of ['GROSS_MARGIN', 'OPERATING_MARGIN', 'NET_MARGIN']) {
    const node = income.find((n) => n.code === code)
    assert.ok(node, code + ' missing from the income composition')
    assert.equal(node.unit, 'percent')
    const withBase = node.cells.filter((c) => c.value != null)
    assert.ok(withBase.length > 0, code + ' has no values')
    // At least one quarter must know its year-ago margin, hence a pp move.
    assert.ok(node.cells.some((c) => c.yoyPp != null), code + ' must expose a pp YoY')
    for (const c of node.cells) if (c.yoyPp != null) assert.ok(Math.abs(c.yoyPp) < 100, code + ' pp move looks wrong')
  }
  // Amounts keep a relative YoY instead.
  const rev = income.find((n) => n.code === 'REVENUE')
  assert.ok(rev.cells.some((c) => c.yoy != null))
  assert.ok(rev.cells.every((c) => c.yoyPp == null))
})

test('a parent metric with no direct value is the sum of its children', async () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const rich = await buildRichProfile(config, '600519', { quarters: 4, years: 8 })
  const income = rich.compositions.income
  const opex = income.find((n) => n.code === 'OPERATING_EXPENSES')
  assert.ok(opex && opex.children.length >= 2, '营业费用 must keep its children')
  for (const c of opex.cells) {
    if (c.value == null) continue
    // 600519 reports 营业费用 only through its breakdown in some quarters.
    const parts = opex.children.map((k) => k.cells[opex.cells.indexOf(c)].value).filter((v) => v != null)
    assert.ok(parts.length > 0)
    assert.ok(Math.abs(parts.reduce((a, b) => a + b, 0) - c.value) < 0.01, '营业费用 must equal the sum of its children')
  }
  // NET_INCOME keeps the reported total (a direct value), not the 归母 child sum.
  const ni = income.find((n) => n.code === 'NET_INCOME')
  const np = ni.children.find((k) => k.code === 'NET_INCOME_PARENT')
  if (ni.cells[0].value != null && np.cells[0].value != null) assert.notEqual(ni.cells[0].value, np.cells[0].value)
  // The tree stays finite: every descendant appears once.
  const codes = income.map((n) => n.code)
  assert.equal(new Set(codes).size, codes.length)
})

test('segment composition derives 毛利率 / EBITA利润率 with a pp YoY', async () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const qq = await buildRichProfile(config, '00700', { quarters: 8, years: 8 })
  const seg = qq.segmentComposition
  assert.ok(seg.marginCodes.includes('GROSS_MARGIN'), '00700 has 毛利 -> 毛利率')
  assert.equal(seg.metricLabels.GROSS_MARGIN, '毛利率')
  const row = seg.segments.find((s) => s.metrics.some((m) => m.code === 'GROSS_MARGIN'))
  const gm = row.metrics.find((m) => m.code === 'GROSS_MARGIN')
  assert.equal(gm.unit, 'percent')
  // margin = 毛利 / 收入 for the same period
  const gp = row.metrics.find((m) => m.code === 'GROSS_PROFIT')
  const rev = row.metrics.find((m) => m.code === 'REVENUE')
  for (let i = 0; i < seg.periods.length; i++) {
    if (gm.values[i] == null) continue
    assert.ok(Math.abs(gm.values[i] - (gp.values[i] / rev.values[i]) * 100) < 0.01, 'margin must equal 毛利/收入')
  }
  assert.ok(gm.yoys.some((y) => y != null), '毛利率 must carry a pp YoY')
  // BABA reports 调整后EBITA per segment -> EBITA利润率.
  const baba = await buildRichProfile(config, 'BABA', { quarters: 8, years: 8 })
  assert.ok(baba.segmentComposition.marginCodes.includes('EBITA_MARGIN'))
  assert.equal(baba.segmentComposition.metricLabels.EBITA_MARGIN, 'EBITA利润率')
  // The flat view keeps the derived rows and flags them as 派生.
  const T = clientScope()
  T.setRich(baba)
  T.setN({ periods: baba.periods, returns: baba.returns, segments: baba.segmentCards, cash: baba.cashMetrics })
  T.setComp({ code: 'section:segment', collapsed: new Set(), metric: null })
  const flat = T.segmentTree()
  const margRow = flat.tree.find((n) => n.name.includes('EBITA利润率'))
  assert.ok(margRow, 'EBITA利润率 row missing from the flat 构成')
  assert.equal(margRow.unit, 'percent')
  assert.equal(margRow.derived, true)
  // YoY needs a year-ago quarter in range; BABA's segment filings are sparse, so
  // only assert the series exists and stays aligned with the period columns.
  assert.equal(margRow.cells.length, flat.periods.length)
  assert.ok(margRow.cells.every((c) => c.yoyPp == null || typeof c.yoyPp === 'number'))
})

test('section controls expose quarter ranges and force builds', () => {
  const html = renderInteractivePage(null, 't')
  for (const token of ['1个季度', '4个季度', '8个季度', '16个季度', '强制构建', 'force=1']) {
    assert.ok(html.includes(token), token + ' missing from the page')
  }
})