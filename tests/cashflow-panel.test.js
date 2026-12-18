/**
 * 现金流面板契约：自由现金流面板只放 FCF / 资本开支两卡；现金流面板放经营 / 投资 / 融资
 * 三卡并排（等宽），每张卡的构成下钻到自己的指标。
 * @module tests/cashflow-panel
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'

function clientScope() {
  const html = renderInteractivePage(null, 't')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  let main = scripts[scripts.length - 1]
  main +=
    '\n;globalThis.__T={compRoot,cashFlowRows,freeCashFlowRows,cashFocusedTree,' +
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
  const document = {
    querySelector: () => el(),
    querySelectorAll: () => [],
    getElementById: () => el(),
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

/** Arrays built inside the vm realm have a different prototype; compare as data. */
const plain = (v) => JSON.parse(JSON.stringify(v))

function series(values) {
  return PERIODS.map((p, i) => ({ period: p, value: values[i], yoy: null }))
}

function cash(overrides = {}) {
  const base = {
    OPERATING_CF: [300, 280],
    INVESTING_CF: [-120, -100],
    FINANCING_CF: [-60, -50],
    FREE_CASH_FLOW: [180, 180],
    CAPEX: [120, 100]
  }
  const names = {
    OPERATING_CF: '经营净额',
    INVESTING_CF: '投资净额',
    FINANCING_CF: '融资净额',
    FREE_CASH_FLOW: '自由现金流',
    CAPEX: '资本开支'
  }
  return Object.keys(base).map((code) => ({
    code,
    name: names[code],
    unit: 'million',
    series: series(overrides[code] || base[code]),
    note: code === 'FREE_CASH_FLOW' ? '派生：经营现金流净额 − 资本开支' : undefined
  }))
}

function richTree() {
  const cell = (code, values) => ({
    code,
    name: code,
    unit: 'million',
    derived: false,
    cells: PERIODS.map((_, i) => ({ value: values[i], ratio: null })),
    children: []
  })
  return [
    {
      code: 'OPERATING_CF',
      name: '经营现金流净额',
      unit: 'million',
      derived: false,
      cells: PERIODS.map(() => ({ value: 300, ratio: null })),
      children: [
        cell('OCF_NET_PROFIT', [200, 190]),
        cell('OCF_NONCASH', [80, 70]),
        cell('OCF_WORKING_CAPITAL', [20, 20])
      ]
    },
    {
      code: 'INVESTING_CF',
      name: '投资现金流净额',
      unit: 'million',
      derived: false,
      cells: PERIODS.map(() => ({ value: -120, ratio: null })),
      children: [cell('CAPEX', [120, 100])]
    },
    {
      code: 'FINANCING_CF',
      name: '融资现金流净额',
      unit: 'million',
      derived: false,
      cells: PERIODS.map(() => ({ value: -60, ratio: null })),
      children: [cell('FIN_DEBT', [-10, -10])]
    }
  ]
}

const names = (chunk) => [...chunk.matchAll(/<span class="name">([^<]+)<\/span>/g)].map((m) => m[1])

test('the 自由现金流 panel renders only FCF and capex', () => {
  const T = clientScope()
  const html = T.freeCashFlowRows(cash())
  assert.deepEqual(plain(names(html)), ['自由现金流', '资本开支'])
  assert.ok(html.includes('派生：经营现金流净额 − 资本开支'))
})

test('the 现金流 panel renders the three activities in one row without build controls', () => {
  const T = clientScope()
  const html = T.cashFlowRows(cash())
  assert.deepEqual(plain(names(html)), ['经营净额', '投资净额', '融资净额'])
  assert.ok(html.includes('class="cards cols-3"'), 'three cards share one equal-width row')
  assert.ok(!/构建|季度数/.test(html), 'the panel is read-only')
})

test('metrics with no value in any period are not rendered as cards', () => {
  const T = clientScope()
  // CAPEX is empty in every period; 自由现金流 still has values on both rows.
  const data = cash({ CAPEX: [null, null] })
  const fcfHtml = T.freeCashFlowRows(data)
  assert.deepEqual(plain(names(fcfHtml)), ['自由现金流'], 'all-empty CAPEX card is omitted')
  const flowHtml = T.cashFlowRows(data)
  assert.deepEqual(plain(names(flowHtml)), ['经营净额', '投资净额', '融资净额'])
  // When both FCF metrics are all-empty, the panel carries no card at all.
  const emptyFcf = T.freeCashFlowRows(cash({ FREE_CASH_FLOW: [null, null], CAPEX: [null, null] }))
  assert.deepEqual(plain(names(emptyFcf)), [], 'no placeholder cards for all-empty metrics')
})

test('活动卡片构成 shows the trees of the three activities, including 融资现金流', () => {
  const T = clientScope()
  T.setRich({ compositions: { cashflow: richTree() }, compositionPeriods: PERIODS })
  T.setN({ periods: [...PERIODS].reverse(), returns: [], segments: [], cash: cash() })
  T.setComp({ code: 'OPERATING_CF', name: '经营现金流净额', collapsed: new Set(), metric: null })
  const root = T.compRoot()
  assert.equal(root.group, 'cashflow')
  assert.equal(root.focus, true)
  assert.deepEqual(plain(root.tree.map((n) => n.code)), ['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF'])
  assert.equal(root.tree[0].children.length, 3, '经营活动的子项必须保留')
})

test('FCF / 资本开支卡片构成 shows FCF backed by operating cash flow and capex', () => {
  const T = clientScope()
  T.setRich({ compositions: { cashflow: richTree() }, compositionPeriods: PERIODS })
  T.setN({ periods: [...PERIODS].reverse(), returns: [], segments: [], cash: cash() })
  for (const code of ['FREE_CASH_FLOW', 'CAPEX']) {
    T.setComp({ code, name: code, collapsed: new Set(), metric: null })
    const root = T.compRoot()
    assert.equal(root.tree.length, 1, code + ' drills into a single root')
    assert.equal(root.tree[0].code, 'FREE_CASH_FLOW')
    assert.deepEqual(plain(root.tree[0].children.map((n) => n.code)), ['OPERATING_CF', 'CAPEX'])
    assert.equal(root.basis.includes('自由现金流 = 经营现金流净额 − 资本开支'), true)
  }
})

test('other panels keep the whole tree and their target row', () => {
  const T = clientScope()
  T.setRich({ compositions: { cashflow: richTree() }, compositionPeriods: PERIODS })
  T.setN({ periods: [...PERIODS].reverse(), returns: [], segments: [], cash: cash() })
  T.setComp({ code: 'section:cashflow', name: '自由现金流', collapsed: new Set(), metric: null })
  const root = T.compRoot()
  assert.equal(root.focus, false)
  assert.equal(root.tree.length, 3)
})

test('FCF cells stay available even when the server tree omits it', () => {
  const T = clientScope()
  T.setN({ periods: [...PERIODS].reverse(), returns: [], segments: [], cash: cash() })
  T.setComp({ code: 'FREE_CASH_FLOW', name: '自由现金流', collapsed: new Set(), metric: null })
  const root = T.compRoot()
  const fcf = root.tree[0]
  assert.equal(fcf.code, 'FREE_CASH_FLOW')
  assert.deepEqual(plain(fcf.cells.map((c) => c.value)), [180, 180])
  assert.deepEqual(plain(fcf.children.map((n) => n.code)), ['OPERATING_CF', 'CAPEX'])
})