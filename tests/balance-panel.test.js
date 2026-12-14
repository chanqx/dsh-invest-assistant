/**
 * 资产表 panel contract: two cards (资产 / 负债) that both drill into the WHOLE
 * balance sheet, and the panel sits in the same row as 股东回报.
 * @module tests/balance-panel
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'

function clientScope() {
  const html = renderInteractivePage(null, 't')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  let main = scripts[scripts.length - 1]
  main += '\n;globalThis.__T={compBase,compRoot,balanceCards,normalize,render,setRich:(v)=>{S.rich=v},setN:(v)=>{N=v},setData:(v)=>{S.data=v},drawComp,compTree:()=>document.querySelector("#compTree").innerHTML,dash:()=>document.querySelector("#dashboard").innerHTML,setComp:(v)=>{S.comp=v}};'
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

const PERIODS = ['2026Q2', '2026Q1']
const plain = (v) => JSON.parse(JSON.stringify(v))

/** Minimal balance-sheet composition tree, shaped like profileData's payload. */
function balanceTree() {
  const node = (code, name, values, children = []) => ({
    code,
    name,
    unit: 'million',
    derived: false,
    cells: PERIODS.map((_, i) => ({
      value: values[i],
      ratio: code === 'TOTAL_ASSETS' ? null : 12.5,
      yoy: 4.2,
      yoyPp: null
    })),
    children
  })
  return [
    node('TOTAL_ASSETS', '资产总计', [1000, 900], [
      node('TOTAL_CURRENT_ASSETS', '流动资产合计', [400, 380]),
      node('TOTAL_NONCURRENT_ASSETS', '非流动资产合计', [600, 520])
    ]),
    node('TOTAL_LIABILITIES', '负债总计', [600, 550], [
      node('TOTAL_CURRENT_LIABILITIES', '流动负债合计', [300, 280])
    ]),
    node('TOTAL_EQUITY', '股东权益合计', [400, 350])
  ]
}

function richProfile() {
  return {
    compositions: { income: [], balance: balanceTree(), cashflow: [], cashflowAnnual: [] },
    compositionPeriods: PERIODS,
    annualCompositionPeriods: [],
    incomeCompositionPeriods: PERIODS,
    returns: [],
    cashMetrics: [],
    segmentCards: [],
    profile: {
      identity: { ticker: 'T', market: 'HK', currency: 'CNY' },
      revenueProfit: { latestPeriod: '2026Q2', basis: '最近季度', keyMetrics: [], trend: { periods: PERIODS, metrics: [] } },
      cashDebt: { latestPeriod: '2026Q2', keyMetrics: [], trend: { periods: PERIODS, metrics: [] } },
      shareholderReturns: { trend: [] }
    }
  }
}

/** Cash cards that make the 自由现金流 / 现金流 panels render their bodies. */
function cashMetrics() {
  const one = (code, name, values) => ({
    code,
    name,
    unit: 'million',
    series: PERIODS.map((p, i) => ({ period: p, value: values[i], yoy: null }))
  })
  return [
    one('OPERATING_CF', '经营净额', [300, 280]),
    one('INVESTING_CF', '投资净额', [-120, -100]),
    one('FINANCING_CF', '融资净额', [-60, -50]),
    one('FREE_CASH_FLOW', '自由现金流', [180, 180]),
    one('CAPEX', '资本开支', [120, 100])
  ]
}

test('the 资产表 panel renders 资产 / 负债 cards in the same row as 现金流', () => {
  const T = clientScope()
  const rich = richProfile()
  rich.cashMetrics = cashMetrics()
  T.setRich(rich)
  T.setData(rich.profile)
  T.setN(T.normalize())
  T.render()
  const dash = T.dash()
  const rows = dash.split('<div class="panel-row')
  assert.equal(rows.length, 3, 'two panel rows: 股东回报 / 自由现金流, then 资产表 / 现金流')
  const first = rows[1]
  const second = rows[2]
  assert.ok(first.indexOf('股东回报') < first.indexOf('自由现金流'), 'row 1 is 股东回报 | 自由现金流')
  assert.ok(!first.includes('资产表'), '资产表 leaves the 股东回报 row')
  assert.ok(second.indexOf('资产表') < second.indexOf('<h3>现金流<span'), 'row 2 is 资产表 | 现金流')
  const names2 = [...second.matchAll(/<span class="name">([^<]+)<\/span>/g)].map((m) => m[1])
  assert.ok(names2.includes('资产') && names2.includes('负债'))
  assert.equal((second.match(/🧩 构成/g) || []).length, 5, '资产表 cards use the plain 构成 label too')
  // 两个板块共用默认卡片样式，只有列数不同：资产表 2 列、现金流 3 列。
  assert.equal((second.match(/class="cards cols-2"/g) || []).length, 1, '资产表 uses the two-column grid')
  assert.equal((second.match(/class="cards cols-3"/g) || []).length, 1, '现金流 uses the three-column grid')
  assert.ok(second.startsWith(' panels-2-3"'), 'the row splits panel widths 2:3, not 5:5')
})

test('both 资产表 cards open the whole balance sheet, not a single subtree', () => {
  const T = clientScope()
  const rich = richProfile()
  T.setRich(rich)
  T.setData(rich.profile)
  T.setN({ periods: PERIODS, returns: [], cash: [], segments: [], compositions: rich.compositions, p: rich.profile, cd: rich.profile.cashDebt, sr: {} })
  assert.equal(T.compBase('section:balance'), 'balance')
  T.setComp({ code: 'section:balance', name: '资产表', collapsed: new Set(), metric: null })
  T.drawComp()
  const table = T.compTree()
  const roots = [...table.matchAll(/class="metric-link"[^>]*>([^<]+)</g)].map((m) => m[1])
  assert.deepEqual(plain(roots.slice(0, 6)), [
    '资产总计',
    '流动资产合计',
    '非流动资产合计',
    '负债总计',
    '流动负债合计',
    '股东权益合计'
  ])
  assert.ok(table.includes('c-ratio'), 'balance rows keep their share of total assets')
})

test('资产表 without local rows still renders its guidance instead of a blank panel', () => {
  const T = clientScope()
  const empty = { compositions: { income: [], balance: [], cashflow: [], cashflowAnnual: [] }, compositionPeriods: [], returns: [], cashMetrics: [], segmentCards: [], profile: { identity: { ticker: 'T' }, revenueProfit: { trend: {} }, cashDebt: { trend: {} }, shareholderReturns: { trend: [] } } }
  T.setRich(empty)
  T.setData(empty.profile)
  T.setN({ periods: [], returns: [], cash: [], segments: [], compositions: empty.compositions, p: empty.profile, cd: {}, sr: {} })
  T.render()
  const dash = T.dash()
  assert.ok(dash.includes('资产表'))
  assert.ok(dash.includes('暂无资产负债表数据'))
  assert.equal(dash.includes('资产负债表'), true)
})

test('card buttons keep their labels on every panel (map must not pass the index)', () => {
  const T = clientScope()
  const series = (code, name, unit, values) => ({
    code,
    label: name,
    unit,
    series: PERIODS.map((p, i) => ({ period: p, value: values[i], yoy: 1.5 }))
  })
  const rich = richProfile()
  rich.returns = [{ code: 'buyback', name: '回购', unit: 'million', series: PERIODS.map((p, i) => ({ period: p, value: [10, 8][i], yoy: null })) }]
  rich.cashMetrics = cashMetrics()
  rich.profile.revenueProfit.trend.metrics = [
    series('REVENUE', '营业收入', 'million', [500, 460]),
    series('GROSS_MARGIN', '毛利率', 'percent', [42, 41])
  ]
  T.setRich(rich)
  T.setData(rich.profile)
  T.setN(T.normalize())
  T.render()
  const dash = T.dash()
  assert.ok(!dash.includes('[object Object]'), 'card buttons must never stringify an array as their label')
  // 所有卡片统一用「🧩 构成」，资产表也不例外。
  // income 2 + 股东回报 1 + 自由现金流 2 + 资产表 2 + 现金流 3
  assert.equal((dash.match(/🧩 构成/g) || []).length, 10, 'every card uses the same 构成 label')
  assert.equal((dash.match(/🧩 资产负债表/g) || []).length, 0, '资产表 no longer has a dedicated button label')
})