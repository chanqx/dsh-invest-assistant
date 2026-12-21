import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'
import { loadConfig } from '../lib/infra/base/config.js'
import { buildRichProfile, compositionTree, segmentComposition } from '../lib/application/profileData.js'
import { deriveQuarterFromAnnual } from '../lib/domain/segment/segmentDerive.js'
import { createStore } from '../lib/infra/db/store.js'
import { requireDataHome, tempHome } from './helpers/workspace.js'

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
  main +=
    '\n;globalThis.__T={pkey,ascBy,descBy,yoyCap,cappedYoy,yoyAxis,compRoot,segmentTree,compMetricRow,reorderedTree,' +
    'setRich:(v)=>{S.rich=v},setN:(v)=>{N=v},setComp:(v)=>{S.comp=v}};'
  const noop = () => {}
  const el = () => ({
    style: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: noop,
    innerHTML: '',
    textContent: '',
    value: '',
    querySelector: () => null,
    dataset: {}
  })
  const document = { querySelector: () => el(), querySelectorAll: () => [], addEventListener: noop }
  const ctx = {
    document,
    window: { addEventListener: noop },
    location: { protocol: 'http:', origin: 'http://x' },
    fetch: noop,
    console,
    setTimeout
  }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  new vm.Script(main).runInContext(ctx)
  return ctx.__T
}

test('deriveQuarterFromAnnual recovers a missing Q1 as FY - Q2 - Q3 - Q4', () => {
  const values = [
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 100 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q2', value: 30 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q3', value: 20 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q4', value: 30 }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 12), 1)
  const q1 = values.find((r) => r.fiscal_period === '2024Q1')
  assert.equal(q1.value, 20)
  assert.equal(q1.source, 'DERIVED')
  assert.equal(q1.confidence, 60)
})

test('deriveQuarterFromAnnual never overwrites a reported quarter', () => {
  const values = [
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 100 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q1', value: 20 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q2', value: 30 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q3', value: 20 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q4', value: 30 }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 12), 0)
  assert.equal(values.find((r) => r.fiscal_period === '2024Q1').value, 20)
})

test('deriveQuarterFromAnnual skips incomplete fiscal years', () => {
  const values = [
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 100 },
    { ticker: 'T', segment_code: 'S', metric_code: 'REVENUE', fiscal_period: '2024Q2', value: 30 }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 12), 0)
  assert.equal(values.length, 2)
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

test('income composition places each margin after its anchor', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const rich = await buildRichProfile(config, '00700', { quarters: 16 })
  const codes = rich.compositions.income.map((n) => n.code)
  for (const [margin, anchor] of [
    ['GROSS_MARGIN', 'GROSS_PROFIT'],
    ['OPERATING_MARGIN', 'OPERATING_INCOME'],
    ['NET_MARGIN', 'NET_INCOME']
  ]) {
    const mi = codes.indexOf(margin)
    assert.ok(mi > 0, margin + ' missing')
    assert.equal(codes[mi - 1], anchor, margin + ' must directly follow ' + anchor)
  }
})

/** Every metric row of a segment tree, at any depth. */
function metricRowsOf(groups) {
  const out = []
  const walk = (list) => {
    for (const g of list || []) {
      out.push(...(g.rows || []))
      walk(g.children)
    }
  }
  walk(groups)
  return out
}

test('segment composition renders a multi-layer tree, one group per segment', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const rich = await buildRichProfile(config, '00700', { quarters: 16 })
  const T = clientScope()
  T.setRich(rich)
  T.setN({ periods: rich.periods, returns: rich.returns, segments: rich.segmentCards, cash: rich.cashMetrics })
  T.setComp({ code: 'section:segment', collapsed: new Set(), metric: null })
  const tree = T.segmentTree()
  assert.equal(tree.flat, false)
  // Every rendered group is a segment node holding its own metric rows.
  assert.ok(tree.tree.length > 0)
  assert.ok(tree.tree.every((g) => g.kind === 'group' && g.segment === true))
  assert.ok(
    tree.tree.every((g) => g.name && !g.name.includes(' · ')),
    'group rows carry the segment name only'
  )
  // Metric rows exist for every metric the server reports.
  const rows = metricRowsOf(tree.tree)
  assert.ok(rows.length >= tree.tree.length, 'each segment must expose at least one metric row')
  assert.ok(rows.every((r) => r.code.includes('::') && r.cells.length === tree.periods.length))
  for (const code of tree.metrics)
    assert.ok(
      rows.some((r) => r.code.endsWith('::' + code)),
      code + ' has no row'
    )
  // Nested segments become child groups of their parent, not siblings.
  const nested = rich.segmentComposition.segments.filter((s) => s.parent)
  if (nested.length) {
    const depth = (list, d) => Math.max(d, ...(list || []).map((g) => depth(g.children, d + 1)), d)
    assert.ok(depth(tree.tree, 1) >= 2, 'child segments must nest under their parent')
  }
  // Narrowing to one metric keeps the same hierarchy.
  T.setComp({ code: 'section:segment', collapsed: new Set(), metric: 'GROSS_PROFIT' })
  const single = T.segmentTree()
  assert.equal(single.activeMetric, 'GROSS_PROFIT')
  assert.deepEqual(
    single.tree.map((g) => g.code),
    tree.tree.map((g) => g.code)
  )
  const singleRows = metricRowsOf(single.tree)
  assert.ok(singleRows.length > 0)
  assert.ok(singleRows.every((r) => r.code.endsWith('::GROSS_PROFIT')))
})

test('composition tables read newest -> oldest, trends stay oldest -> newest', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const rich = await buildRichProfile(config, '00700', { quarters: 8 })
  // Trend series keep the chart order (oldest first).
  assert.equal(rich.periods[rich.periods.length - 1], '2026Q3')
  assert.ok(
    rich.periods.every((p, i) => i === 0 || pkeyOf(rich.periods[i - 1]) < pkeyOf(p)),
    'trend periods ascend'
  )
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

test('composition ratios carry a percentage-point YoY', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const rich = await buildRichProfile(config, '00700', { quarters: 8 })
  const income = rich.compositions.income
  for (const code of ['GROSS_MARGIN', 'OPERATING_MARGIN', 'NET_MARGIN']) {
    const node = income.find((n) => n.code === code)
    assert.ok(node, code + ' missing from the income composition')
    assert.equal(node.unit, 'percent')
    const withBase = node.cells.filter((c) => c.value != null)
    assert.ok(withBase.length > 0, code + ' has no values')
    // At least one quarter must know its year-ago margin, hence a pp move.
    assert.ok(
      node.cells.some((c) => c.yoyPp != null),
      code + ' must expose a pp YoY'
    )
    for (const c of node.cells) if (c.yoyPp != null) assert.ok(Math.abs(c.yoyPp) < 100, code + ' pp move looks wrong')
  }
  // Amounts keep a relative YoY instead.
  const rev = income.find((n) => n.code === 'REVENUE')
  assert.ok(rev.cells.some((c) => c.yoy != null))
  assert.ok(rev.cells.every((c) => c.yoyPp == null))
})

test('a parent metric with no direct value is the sum of its children', () => {
  // Synthesised rows keep this test offline: 营业费用 is disclosed only through
  // its breakdown, so the tree must reconstruct the parent from the children.
  const config = loadConfig({ home: tempHome() })
  const row = (code, period, value) => ({
    metric_code: code,
    fiscal_period: period,
    period_type: 'SINGLE_Q',
    value,
    source: 'FUTU_API'
  })
  const rows = [
    row('SELLING_EXPENSE', '2025Q1', 10),
    row('SELLING_EXPENSE', '2025Q2', 20),
    row('GA_EXPENSE', '2025Q1', 20),
    row('GA_EXPENSE', '2025Q2', 40),
    row('RD_EXPENSE', '2025Q1', 30),
    row('RD_EXPENSE', '2025Q2', 60),
    row('REVENUE', '2025Q1', 1000),
    row('REVENUE', '2025Q2', 1200)
  ]
  const index = new Map()
  for (const r of rows) {
    const key = r.metric_code + '|' + r.fiscal_period
    if (!index.has(key)) index.set(key, [])
    index.get(key).push(r)
  }
  const tree = compositionTree(config, index, ['2025Q1', '2025Q2'], 'SINGLE_Q', 'REVENUE', ['income', 'derived'])
  const opex = tree.find((n) => n.code === 'OPERATING_EXPENSES')
  assert.ok(opex && opex.children.length >= 2, '营业费用 must keep its children')
  assert.deepEqual(
    opex.cells.map((c) => c.value),
    [60, 120],
    '营业费用 must equal the sum of its children'
  )
  // The tree stays finite: every top-level code appears once.
  const codes = tree.map((n) => n.code)
  assert.equal(new Set(codes).size, codes.length)
})

test('a reported parent keeps its own value instead of the child sum', () => {
  const config = loadConfig({ home: tempHome() })
  const row = (code, period, value) => ({
    metric_code: code,
    fiscal_period: period,
    period_type: 'SINGLE_Q',
    value,
    source: 'FUTU_API'
  })
  // NET_INCOME is reported directly and the 归母 line differs, so the parent must
  // keep the reported total rather than re-summing the child.
  const rows = [
    row('NET_INCOME', '2025Q1', 100),
    row('NET_INCOME_PARENT', '2025Q1', 80),
    row('REVENUE', '2025Q1', 1000)
  ]
  const index = new Map()
  for (const r of rows) {
    const key = r.metric_code + '|' + r.fiscal_period
    if (!index.has(key)) index.set(key, [])
    index.get(key).push(r)
  }
  const tree = compositionTree(config, index, ['2025Q1'], 'SINGLE_Q', 'REVENUE', ['income', 'derived'])
  const ni = tree.find((n) => n.code === 'NET_INCOME')
  assert.equal(ni.cells[0].value, 100)
  assert.equal(ni.children.find((k) => k.code === 'NET_INCOME_PARENT').cells[0].value, 80)
})

test('segment composition derives 毛利率 / EBITA利润率 with a pp YoY', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const qq = await buildRichProfile(config, '00700', { quarters: 8 })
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
  assert.ok(
    gm.yoys.some((y) => y != null),
    '毛利率 must carry a pp YoY'
  )
  // BABA reports 调整后EBITA per segment -> EBITA利润率.
  const baba = await buildRichProfile(config, 'BABA', { quarters: 8 })
  assert.ok(baba.segmentComposition.marginCodes.includes('EBITA_MARGIN'))
  assert.equal(baba.segmentComposition.metricLabels.EBITA_MARGIN, 'EBITA利润率')
  // The layered view keeps the derived rows and flags them as 派生.
  const T = clientScope()
  T.setRich(baba)
  T.setN({ periods: baba.periods, returns: baba.returns, segments: baba.segmentCards, cash: baba.cashMetrics })
  T.setComp({ code: 'section:segment', collapsed: new Set(), metric: null })
  const tree = T.segmentTree()
  const margRow = metricRowsOf(tree.tree).find((n) => n.name === 'EBITA利润率')
  assert.ok(margRow, 'EBITA利润率 row missing from the layered 构成')
  assert.equal(margRow.unit, 'percent')
  assert.equal(margRow.derived, true)
  // YoY needs a year-ago quarter in range; BABA's segment filings are sparse, so
  // only assert the series exists and stays aligned with the period columns.
  assert.equal(margRow.cells.length, tree.periods.length)
  assert.ok(margRow.cells.every((c) => c.yoyPp == null || typeof c.yoyPp === 'number'))
})

test('half-year segment composition keeps costs and compares H1/H2 with the same half a year earlier', () => {
  const points = [
    // period, revenue, cost, gross profit (all in millions)
    ['2024H1', 90, 70, 20],
    ['2024H2', 80, 70, 10],
    ['2025H1', 100, 60, 40],
    ['2025H2', 120, 90, 30],
    ['2026H1', 110, 80, 30]
  ]
  const rows = []
  for (const [fiscal_period, revenue, cost, gross] of points) {
    rows.push(
      { fiscal_period, segment_code: 'SHIP', metric_code: 'REVENUE', value: revenue },
      { fiscal_period, segment_code: 'SHIP', metric_code: 'COST_OF_REVENUE', value: cost },
      { fiscal_period, segment_code: 'SHIP', metric_code: 'GROSS_PROFIT', value: gross }
    )
  }
  const segments = [{ segment_code: 'SHIP', segment_name: '航运', level: 1, parent_code: null }]
  const comp = segmentComposition(segments, rows, 12)
  assert.deepEqual(comp.periods, ['2026H1', '2025H2', '2025H1', '2024H2', '2024H1'])
  assert.deepEqual(comp.metrics, ['REVENUE', 'COST_OF_REVENUE', 'GROSS_PROFIT', 'GROSS_MARGIN'])
  assert.equal(comp.metricLabels.COST_OF_REVENUE, '成本')
  const metric = (code) => comp.segments[0].metrics.find((m) => m.code === code)
  assert.deepEqual(metric('REVENUE').yoys, [10, 50, 11.1, null, null])
  assert.deepEqual(metric('COST_OF_REVENUE').yoys, [33.3, 28.6, -14.3, null, null])
  assert.deepEqual(metric('GROSS_PROFIT').yoys, [-25, 200, 100, null, null])
  assert.deepEqual(metric('GROSS_MARGIN').values, [27.27, 25, 40, 12.5, 22.22])
  assert.deepEqual(metric('GROSS_MARGIN').yoys, [-12.73, 12.5, 17.78, null, null])

  // The layered modal must show cost as a reported row and render the amount
  // and margin YoY in the same cells as quarterly/HK/US segment tables.
  const T = clientScope()
  T.setRich({ segmentComposition: comp })
  T.setComp({ code: 'section:segment', collapsed: new Set(), metric: null })
  const tree = T.segmentTree()
  const rowsOut = metricRowsOf(tree.tree)
  const cost = rowsOut.find((r) => r.code === 'SHIP::COST_OF_REVENUE')
  const gross = rowsOut.find((r) => r.code === 'SHIP::GROSS_PROFIT')
  const margin = rowsOut.find((r) => r.code === 'SHIP::GROSS_MARGIN')
  assert.equal(cost.name, '成本')
  assert.equal(cost.derived, false)
  assert.equal(gross.derived, false)
  assert.equal(margin.derived, true)
  assert.equal(cost.cells[0].yoy, 33.3)
  assert.equal(gross.cells[0].yoy, -25)
  assert.equal(margin.cells[0].yoyPp, -12.73)
  assert.equal(margin.cells[0].yoy, null)
  assert.match(T.compMetricRow(cost, 12), /class="c-yoy up">33\.3%/)
  assert.match(T.compMetricRow(gross, 12), /class="c-yoy down">-25\.0%/)
  assert.match(T.compMetricRow(margin, 12), /class="c-yoy down">-12\.73pt/)
})

test('segment composition derives 营业利润率 when 收入 and 营业利润 are both reported', () => {
  // Offline: no ingested ticker currently reports a segment-level 营业利润, so the
  // rule is exercised on synthesised rows. The three margins must be independent:
  // each appears only when its own numerator exists next to 收入.
  const rows = [
    { fiscal_period: '2025Q1', segment_code: 'A', metric_code: 'REVENUE', value: 1000 },
    { fiscal_period: '2025Q1', segment_code: 'A', metric_code: 'GROSS_PROFIT', value: 400 },
    { fiscal_period: '2025Q1', segment_code: 'A', metric_code: 'OPERATING_INCOME', value: 150 },
    { fiscal_period: '2025Q1', segment_code: 'A', metric_code: 'ADJUSTED_EBITA', value: 200 },
    { fiscal_period: '2025Q2', segment_code: 'A', metric_code: 'REVENUE', value: 900 },
    { fiscal_period: '2025Q2', segment_code: 'A', metric_code: 'OPERATING_INCOME', value: 90 },
    // B reports 收入 plus 营业利润 but no 毛利: only 营业利润率 may be derived.
    { fiscal_period: '2025Q1', segment_code: 'B', metric_code: 'REVENUE', value: 500 },
    { fiscal_period: '2025Q1', segment_code: 'B', metric_code: 'OPERATING_INCOME', value: 50 }
  ]
  const segments = [
    { segment_code: 'A', segment_name: '分部A', level: 1, parent_code: null },
    { segment_code: 'B', segment_name: '分部B', level: 1, parent_code: null }
  ]
  const comp = segmentComposition(segments, rows, 8)
  assert.deepEqual(comp.marginCodes.sort(), ['EBITA_MARGIN', 'GROSS_MARGIN', 'OPERATING_MARGIN'])
  assert.equal(comp.metricLabels.OPERATING_MARGIN, '营业利润率')
  // Row order: each margin sits directly after the amount it divides.
  const idx = (code) => comp.metrics.indexOf(code)
  assert.equal(idx('GROSS_MARGIN'), idx('GROSS_PROFIT') + 1)
  assert.equal(idx('OPERATING_MARGIN'), idx('OPERATING_INCOME') + 1)
  assert.equal(idx('EBITA_MARGIN'), idx('ADJUSTED_EBITA') + 1)

  const a = comp.segments.find((s) => s.code === 'A')
  const aom = a.metrics.find((m) => m.code === 'OPERATING_MARGIN')
  assert.equal(aom.unit, 'percent')
  // comp.periods is newest -> oldest: 2025Q2 (90/900) then 2025Q1 (150/1000).
  assert.deepEqual(aom.values, [10, 15])
  const b = comp.segments.find((s) => s.code === 'B')
  assert.equal(b.metrics.find((m) => m.code === 'OPERATING_MARGIN').values[1], 10)
  // The column set is global (one table header), but a segment only carries values
  // for the legs it actually reports, so B's 毛利率 stays empty.
  assert.deepEqual(
    b.metrics.find((m) => m.code === 'GROSS_MARGIN').values,
    [null, null],
    'B has no 毛利 -> 毛利率 has no value'
  )
})

test('section controls expose quarter ranges and force builds', () => {
  const html = renderInteractivePage(null, 't')
  // The quarter control is a number input with −/+ steppers, and the force flag
  // is assembled at request time, so assert the control markup rather than text.
  for (const token of [
    'id="rangeQ"',
    'data-step-target="rangeQ"',
    'type="number"',
    '强制构建',
    "'&force='+(force?'1':'0')"
  ]) {
    assert.ok(html.includes(token), token + ' missing from the page')
  }
})

test('profile query never builds shareholder returns (read-only 查询 button)', async () => {
  const home = tempHome('profile-readonly-')
  const config = loadConfig({ home })
  const seed = createStore(config)
  seed.upsertCompany({ ticker: '00700', market: 'HK', currency: 'HKD', fy_end_month: 12 })
  seed.upsertMetricValue('00700', {
    fiscal_period: '2025Q2',
    period_type: 'SINGLE_Q',
    metric_code: 'REVENUE',
    value: 100,
    currency: 'HKD',
    unit: 'million',
    source: 'EASTMONEY'
  })
  // Dividends stored, buy-backs absent: a build() would go to the network here.
  seed.upsertMetricValue('00700', {
    fiscal_period: '2025Q1',
    period_type: 'SINGLE_Q',
    metric_code: 'DIVIDENDS_PAID',
    value: 3,
    currency: 'HKD',
    unit: 'million',
    source: 'EASTMONEY'
  })
  seed.close?.()

  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return { ok: false, status: 500, statusText: 'stub', text: async () => 'stubbed' }
  }
  let rich
  try {
    rich = await buildRichProfile(config, '00700', { quarters: 8, force: false, emptyOnMissing: true })
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(calls, 0, 'a plain query must never reach the network')

  const after = createStore(config)
  const stored = after.listMetricValues('00700', { metricCodes: ['DIVIDENDS_PAID', 'SHARE_BUYBACK'] })
  after.close?.()
  assert.equal(stored.length, 1, 'and must never write rows (no buy-back row appeared)')
  assert.equal(stored[0].metric_code, 'DIVIDENDS_PAID')
  // Provenance still rides along, sourced from the stored rows.
  assert.equal(rich.returns.find((s) => s.code === 'dividend').series.length, 1)
  fs.rmSync(home, { recursive: true, force: true })
})
