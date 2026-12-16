import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'
import { loadConfig } from '../lib/infra/base/config.js'
import { buildRichProfile } from '../lib/application/profileData.js'
import { tempHome, requireDataHome } from './helpers/workspace.js'

function clientScope() {
  const html = renderInteractivePage(null, 't')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  let main = scripts[scripts.length - 1]
  main +=
    '\n;globalThis.__T={pkey,ascBy,ppTag,compBase,returnsTree,segmentTree,setRich:(v)=>{S.rich=v},setN:(v)=>{N=v},setComp:(v)=>{S.comp=v}};'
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
  const document = {
    querySelector: () => el(),
    getElementById: () => el(),
    querySelectorAll: () => [],
    addEventListener: noop
  }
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

test('trend x-axis is chronological oldest -> newest', () => {
  const T = clientScope()
  const sorted = ['2026Q2', '2025Q4', '2026Q1', '2024Q3'].sort((a, b) => T.pkey(a) - T.pkey(b))
  assert.deepEqual(sorted, ['2024Q3', '2025Q4', '2026Q1', '2026Q2'])
  // FY sorts after the quarters of the same year.
  assert.ok(T.pkey('FY2025') > T.pkey('2025Q4'))
})

test('ratio metrics use percentage-point YoY (never 0%)', () => {
  const T = clientScope()
  const tag = T.ppTag(-0.65)
  // Ratio metrics move in percentage points, rendered as `pt` (not `%`).
  assert.match(tag, /0\.65pt/)
  assert.match(tag, /down/)
  assert.equal(T.ppTag(null), '<span class="yoy none">同比 —</span>')
})

test('composition group routing keeps statement scopes separate', () => {
  const T = clientScope()
  assert.equal(T.compBase('section:income'), 'income')
  assert.equal(T.compBase('section:segment'), 'segment')
  assert.equal(T.compBase('section:returns'), 'returns')
  assert.equal(T.compBase('section:cashflow'), 'cashflow')
  assert.equal(T.compBase('OPERATING_CF'), 'cashflow')
  assert.equal(T.compBase('TOTAL_ASSETS'), 'cashflow')
  assert.equal(T.compBase('REVENUE'), 'income')
})

test('composition trees respect statement scoping', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const rich = await buildRichProfile(config, '00700', { quarters: 16 })
  assert.ok(rich.ok, 'profile must build')
  const incomeCodes = rich.compositions.income.map((n) => n.code)
  const balanceCodes = rich.compositions.balance.map((n) => n.code)
  const cashCodes = rich.compositions.cashflow.map((n) => n.code)
  assert.ok(incomeCodes.includes('REVENUE'))
  assert.ok(incomeCodes.includes('GROSS_MARGIN'))
  assert.ok(incomeCodes.includes('OPERATING_MARGIN'))
  // Income composition holds no balance-sheet / cash-flow items.
  assert.ok(!incomeCodes.includes('TOTAL_ASSETS'))
  assert.ok(!incomeCodes.includes('OPERATING_CF'))
  // Cash-flow compositions keep only the three activity net amounts and capex;
  // balance-sheet rows (资产 / 负债 / 股东权益) are excluded.
  assert.ok(cashCodes.includes('OPERATING_CF'))
  assert.ok(!cashCodes.includes('TOTAL_ASSETS'))
  assert.ok(!cashCodes.includes('TOTAL_LIABILITIES'))
  assert.ok(!cashCodes.includes('TOTAL_EQUITY'))
  assert.ok(balanceCodes.length > 0)
})

test('segment cards expose top-level segments only', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const rich = await buildRichProfile(config, 'BABA', { quarters: 16 })
  assert.ok(rich.ok)
  const codes = rich.segmentCards.map((c) => c.segmentCode)
  assert.deepEqual(codes.sort(), ['AI_LAB', 'CLOUD_INTELLIGENCE', 'INTERNATIONAL_DIGITAL_COMMERCE', 'TAOBAO_TMALL'])
  // The hierarchy is still available for the composition modal.
  const levels = new Set(rich.segmentComposition.segments.map((s) => s.level))
  assert.ok(levels.has(1) && levels.has(2) && levels.has(3))
})

/** Minimal DOM stub so render() can be exercised without a browser. */
function clientPage() {
  const html = renderInteractivePage(null, 't')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  let main = scripts[scripts.length - 1]
  main +=
    '\n;globalThis.__T={setData:(v)=>{S.data=v},setEmpty:(v)=>{S.empty=v},setRich:(v)=>{S.rich=v},setN:(v)=>{N=v},normalize,render,dash:()=>$("#dashboard").innerHTML};'
  const noop = () => {}
  const els = {}
  const el = (id) =>
    (els[id] = els[id] || {
      style: {},
      classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
      addEventListener: noop,
      innerHTML: '',
      textContent: '',
      value: '',
      querySelector: () => null,
      dataset: {}
    })
  const document = {
    querySelector: (s) => el(s),
    getElementById: (id) => el(id),
    querySelectorAll: () => [],
    addEventListener: noop
  }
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

test('a ticker without local data still renders all panels with build buttons', async () => {
  // A fresh workspace has no ingested rows; an unknown ticker is therefore empty.
  const config = loadConfig({ home: tempHome() })
  const rich = await buildRichProfile(config, '03690', { quarters: 16, emptyOnMissing: true })
  assert.equal(rich.ok, true)
  assert.equal(rich.empty, true)
  assert.deepEqual(rich.periods, [])
  assert.deepEqual(rich.compositions, { income: [], balance: [], cashflow: [], cashflowAnnual: [] })
  const T = clientPage()
  T.setRich(rich)
  T.setData(rich.profile)
  T.setN(T.normalize())
  T.render()
  const dash = T.dash()
  for (const title of ['收入和利润', '业务分部', '股东回报', '自由现金流', '资产表', '现金流']) {
    assert.ok(dash.includes(title), title + ' panel must render')
  }
  for (const id of [
    'incomeBuildBtn',
    'incomeForceBtn',
    'segBuildBtn',
    'segForceBtn',
    'retBuildBtn',
    'retForceBtn',
    'cashBuildBtn',
    'cashForceBtn'
  ]) {
    assert.ok(dash.includes('id="' + id + '"'), id + ' must render on an empty dossier')
  }
})

test('shareholder-return series are quarterly and oldest -> newest', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const rich = await buildRichProfile(config, '00700', { quarters: 16 })
  const buyback = rich.returns.find((r) => r.code === 'buyback')
  assert.ok(buyback)
  const periods = buyback.series.map((s) => s.period)
  // Corporate actions are resolved one accumulated value per quarter, so the
  // series is quarterly (a legacy FY row keeps its own label).
  assert.ok(periods.every((p) => /^\d{4}Q[1-4]$/.test(p) || /^FY\d{4}$/.test(p)))
  assert.deepEqual(periods, [...periods].sort())
  assert.ok(periods.length <= 16)
})
