/**
 * 自由现金流 panel contract: two card rows, and each row's 构成 drills into
 * its own indicators rather than the whole cash-flow statement tree.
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
    '\n;globalThis.__T={compRoot,cashRows,cashFocusedTree,' +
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
    OPERATING_CF: '经营现金流净额',
    INVESTING_CF: '投资现金流净额',
    FINANCING_CF: '融资现金流净额',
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

test('the 自由现金流 panel renders two card rows in the requested order', () => {
  const T = clientScope()
  const html = T.cashRows(cash())
  assert.ok(html.includes('class="cash-rows"'), 'the two rows need a stacking container')
  const rowSplit = html.split('<div class="cards">').slice(1)
  assert.equal(rowSplit.length, 2)
  const names = (chunk) => [...chunk.matchAll(/<span class="name">([^<]+)<\/span>/g)].map((m) => m[1])
  assert.deepEqual(plain(names(rowSplit[0])), ['经营现金流净额', '投资现金流净额', '融资现金流净额'])
  assert.deepEqual(plain(names(rowSplit[1])), ['自由现金流', '资本开支'])
  assert.ok(html.includes('派生：经营现金流净额 − 资本开支'))
})

test('row 1 构成 shows the trees of the three activities', () => {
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

test('row 2 构成 shows FCF backed by operating cash flow and capex', () => {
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
