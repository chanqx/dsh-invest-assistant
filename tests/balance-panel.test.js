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
  main += '\n;globalThis.__T={compBase,compRoot,balanceCards,render,setRich:(v)=>{S.rich=v},setN:(v)=>{N=v},setData:(v)=>{S.data=v},drawComp,compTree:()=>document.querySelector("#compTree").innerHTML,dash:()=>document.querySelector("#dashboard").innerHTML,setComp:(v)=>{S.comp=v}};'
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

test('the 资产表 panel renders 资产 / 负债 cards in the same row as 股东回报', () => {
  const T = clientScope()
  const rich = richProfile()
  T.setRich(rich)
  T.setData(rich.profile)
  T.setN({ periods: PERIODS, returns: [], cash: [], segments: [], compositions: rich.compositions, p: rich.profile, cd: rich.profile.cashDebt, sr: {} })
  T.render()
  const dash = T.dash()
  assert.ok(dash.includes('class="panel-row"'), '股东回报 / 资产表 must share a row container')
  assert.ok(dash.indexOf('股东回报') < dash.indexOf('资产表'), '股东回报 comes first in the row')
  const names = [...dash.matchAll(/<span class="name">([^<]+)<\/span>/g)].map((m) => m[1])
  assert.ok(names.includes('资产'))
  assert.ok(names.includes('负债'))
  assert.ok(dash.includes('资产负债表'), 'each card opens the whole balance sheet')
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
