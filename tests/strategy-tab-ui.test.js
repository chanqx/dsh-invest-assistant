/**
 * Strategy-tab UI tests: the tab shell, the registry-driven parameter grid and
 * the typed collection of the form values (including nested keys such as
 * `system2.enabled`). The page script runs in a `vm` sandbox with a tiny DOM stub
 * so the real markup is parsed instead of asserting on strings.
 */
import assert from 'node:assert/strict'
import vm from 'node:vm'
import test from 'node:test'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'
import { listStrategies } from '../lib/strategy/engine/registry.js'

/** Parse `<input|select ...>` tags of the parameter grid into stub elements. */
function parseGrid(html) {
  const out = []
  for (const match of html.matchAll(/<(input|select)([^>]*)>/g)) {
    const attrs = match[2]
    const attr = (name) => (attrs.match(new RegExp(`${name}="([^"]*)"`)) || [])[1]
    const key = attr('data-key')
    if (!key) continue
    const type = attr('data-type')
    out.push({
      dataset: { key, type },
      value: type === 'bool' ? '' : attr('value') ?? '',
      checked: / checked/.test(attrs),
      min: attr('min'),
      max: attr('max')
    })
  }
  return out
}

/** Run the page script against a DOM stub and expose the strategy helpers. */
function strategyScope() {
  const html = renderInteractivePage(null, 't')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const main = `${scripts[scripts.length - 1]}
;globalThis.__T={ST,stSelect,stRenderParams,stCollectParams,stRenderMenu,stShowTab,stPath,stSetPath,stPeriodTable,stMetricCards};`

  const noop = () => {}
  const elements = new Map()
  let gridElements = []
  const makeElement = (id) => ({
    id,
    style: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => id === 'tab-finance' },
    dataset: {},
    checked: false,
    value: '',
    textContent: '',
    addEventListener: noop,
    removeEventListener: noop,
    setAttribute: noop,
    appendChild: noop,
    _html: '',
    get innerHTML() {
      return this._html
    },
    set innerHTML(text) {
      this._html = text
      if (id === 'stParams') gridElements = parseGrid(text)
    }
  })
  const elementFor = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id))
    return elements.get(id)
  }

  const document = {
    querySelector: (selector) => (selector.startsWith('#') ? elementFor(selector.slice(1)) : null),
    getElementById: (id) => elementFor(id),
    querySelectorAll: (selector) => {
      if (selector === '#stParams [data-key]') return gridElements
      if (selector === '#mainTabs .tab') {
        return [
          { dataset: { tab: 'finance' }, classList: { toggle: noop }, clicked: false },
          { dataset: { tab: 'strategy' }, classList: { toggle: noop } }
        ]
      }
      return []
    },
    addEventListener: noop
  }
  const ctx = {
    document,
    window: { addEventListener: noop },
    location: { protocol: 'http:', origin: 'http://x' },
    fetch: noop,
    console,
    setTimeout,
    JSON,
    Number,
    String,
    Math,
    Date,
    RegExp,
    Array,
    Object
  }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  new vm.Script(main).runInContext(ctx)
  // `gridElements` is the live array the page's own querySelectorAll returns, so
  // editing it represents the user typing into the rendered inputs.
  return { T: ctx.__T, elements, grid: () => gridElements }
}

test('the page is a two-tab shell with 财务数据 as the default tab', () => {
  const html = renderInteractivePage(null, 't')
  assert.match(html, /id="mainTabs"/)
  assert.match(html, /data-tab="finance"[^>]*>财务数据/)
  assert.match(html, /data-tab="strategy"[^>]*>交易策略/)
  assert.match(html, /<div class="page" id="tab-finance">/)
  assert.match(html, /<div class="page" id="tab-strategy" hidden>/)
  // 财务数据 is the tab marked active in the static markup.
  assert.match(html, /class="tab active" data-tab="finance"/)
})

test('the tab shell carries every control the strategy view needs', () => {
  const html = renderInteractivePage(null, 't')
  for (const id of ['strategyMenu', 'stTicker', 'stStart', 'stEnd', 'stCapital', 'stPeriod', 'stParams', 'stRunBtn', 'stForceBtn', 'stResetBtn', 'stStatus', 'stResult']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`)
  }
  // The granularity selector offers exactly the three reporting periods.
  assert.match(html, /<select id="stPeriod">/)
  assert.match(html, /value="quarter" selected/)
  assert.match(html, /value="half"/)
  assert.match(html, /value="year"/)
})

test('the parameter grid is rendered from the engine registry, not hard-coded', () => {
  const { T, elements } = strategyScope()
  const turtle = listStrategies().find((s) => s.id === 'turtle')
  T.ST.list = [turtle]
  T.stSelect('turtle')
  const grid = elements.get('stParams').innerHTML
  assert.equal(parseGrid(grid).length, turtle.paramSpecs.length)
  // A number knob carries its bounds, so the input can validate itself.
  const entry = turtle.paramSpecs.find((spec) => spec.key === 'entryPeriod')
  assert.ok(grid.includes(`data-key="${entry.key}"`))
  assert.ok(grid.includes(`min="${entry.min}"`))
  // Booleans render as checkboxes and enums as selects.
  assert.ok(grid.includes('type="checkbox"'))
  assert.match(grid, /<select[^>]*data-key="entryTrigger"/)
})

test('collecting the form keeps types and restores nested keys', () => {
  const { T, grid } = strategyScope()
  const turtle = listStrategies().find((s) => s.id === 'turtle')
  T.ST.list = [turtle]
  T.stSelect('turtle')

  // Simulate the user's edits on the rendered inputs (same element objects).
  const byKey = new Map(grid().map((el) => [el.dataset.key, el]))
  byKey.get('entryPeriod').value = '55'
  byKey.get('riskPerUnitPct').value = '0.5'
  byKey.get('volumeConfirm').checked = false
  byKey.get('entryTrigger').value = 'touch'

  const params = T.stCollectParams()
  assert.equal(params.entryPeriod, 55)
  assert.equal(params.riskPerUnitPct, 0.5)
  assert.equal(params.volumeConfirm, false)
  assert.equal(params.entryTrigger, 'touch')

  // Nested specs arrive as nested objects, which is what the registry expects.
  const nested = turtle.paramSpecs.find((spec) => spec.key.includes('.'))
  if (nested) {
    const [outer, inner] = nested.key.split('.')
    assert.ok(params[outer] && inner in params[outer], `nested key ${nested.key} lost`)
  }
})

test('a non-numeric input is reported instead of silently becoming NaN', () => {
  const { T, grid } = strategyScope()
  const turtle = listStrategies().find((s) => s.id === 'turtle')
  T.ST.list = [turtle]
  T.stSelect('turtle')
  const numeric = grid().find((el) => el.dataset.type === 'number' || el.dataset.type === 'int')
  numeric.value = 'abc'
  assert.throws(() => T.stCollectParams(), /需要数字/)
})

test('the period table renders a row per period plus a totals row', () => {
  const { T } = strategyScope()
  const html = T.stPeriodTable({
    grain: 'quarter',
    periods: [
      { period: '2024Q1', startDate: '2024-01-02', endDate: '2024-03-28', returnPct: 12.5, maxDrawdownPct: 4.1, exposurePct: 61.2, sharpe: 1.4, tradeCount: 3, winRatePct: 66.7, endEquity: 112500 },
      { period: '2024Q2', startDate: '2024-04-01', endDate: '2024-06-28', returnPct: -3.2, maxDrawdownPct: 6.8, exposurePct: 40, sharpe: -0.3, tradeCount: 2, winRatePct: 50, endEquity: 108900 }
    ],
    totals: { returnPct: 8.9, tradeCount: 5, periodCount: 2 }
  })
  assert.match(html, /2024Q1/)
  assert.match(html, /2024Q2/)
  assert.match(html, /\+12\.50%/)
  assert.match(html, /-3\.20%/)
  assert.match(html, /class="num up"/)
  assert.match(html, /class="num down"/)
  assert.match(html, /合计/)
  assert.match(html, /季度 2 段/)
})

test('metric cards cover the requested return, drawdown, exposure and Sharpe figures', () => {
  const { T } = strategyScope()
  const html = T.stMetricCards({ totalReturnPct: 10, maxDrawdownPct: 5, exposurePct: 30, sharpe: 1.2, tradeCount: 4 })
  for (const label of ['总收益', '最大回撤', '风险暴露', '夏普', '交易笔数']) {
    assert.ok(html.includes(label), `missing card ${label}`)
  }
  assert.match(html, /\+10\.00%/)
})
