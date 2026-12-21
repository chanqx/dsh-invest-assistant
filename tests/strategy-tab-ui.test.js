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
import { listStrategies } from '../lib/domain/strategy/registry.js'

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
;globalThis.__T={ST,stSelect,stRenderParams,stCollectParams,stRenderMenu,stShowTab,stPath,stSetPath,stPeriodTable,stMetricCards,stShowMode,stExplainPanels,stExplainStrategyTable};`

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

test('the page opens on the company-list tab, followed by 财务数据', () => {
  const html = renderInteractivePage(null, 't')
  assert.match(html, /id="mainTabs"/)
  assert.match(html, /data-tab="companies"[^>]*>公司列表/)
  assert.match(html, /data-tab="finance"[^>]*>财务数据/)
  assert.match(html, /data-tab="strategy"[^>]*>交易策略/)
  assert.ok(html.indexOf('data-tab="companies"') < html.indexOf('data-tab="finance"'))
  assert.match(html, /<div class="page" id="tab-companies">/)
  assert.match(html, /<div class="page" id="tab-finance" hidden>/)
  assert.match(html, /<div class="page" id="tab-strategy" hidden>/)
  // 公司列表 is the tab marked active in the static markup.
  assert.match(html, /class="tab active" data-tab="companies"/)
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

test('the strategy panel switches between 回测 and 动作偏差分析 without a second form', () => {
  const { T, elements } = strategyScope()
  T.stShowMode('explain')
  assert.equal(T.ST.mode, 'explain')
  assert.equal(elements.get('stExplainFields').hidden, false)
  assert.equal(elements.get('stPeriodField').hidden, true)
  // 诊断只看单个观察日：起止日期换成 #stDate。
  assert.equal(elements.get('stStartField').hidden, true)
  assert.equal(elements.get('stEndField').hidden, true)
  assert.equal(elements.get('stDateField').hidden, false)
  assert.equal(elements.get('stRunBtn').hidden, true)
  assert.equal(elements.get('stForceBtn').hidden, true)
  assert.equal(elements.get('stExplainBtn').hidden, false)
  assert.equal(elements.get('stPanelTitle').textContent, '诊断参数')
  // 切回回测模式时表单原样回来（同一块参数区，不复制第二个表单）。
  T.stShowMode('backtest')
  assert.equal(elements.get('stExplainFields').hidden, true)
  assert.equal(elements.get('stPeriodField').hidden, false)
  assert.equal(elements.get('stStartField').hidden, false)
  assert.equal(elements.get('stEndField').hidden, false)
  assert.equal(elements.get('stDateField').hidden, true)
  assert.equal(elements.get('stRunBtn').hidden, false)
  assert.equal(elements.get('stExplainBtn').hidden, true)
})

test('the explain view renders the four comparison stages', () => {
  const { T } = strategyScope()
  const payload = {
    ticker: 'AAPL',
    action: { id: 'buy', label: '买入建仓' },
    strategy: { id: 'turtle', name: '海龟交易法' },
    window: { start: '2022-06-28', end: '2024-06-28', refDate: '2024-06-28', lookbackYears: 2, barCount: 500 },
    verdict: {
      satisfied: false,
      summary: '在 2024-06-28，海龟交易法 不满足「买入建仓」：2/3 个条件通过。',
      passed: 2,
      total: 3
    },
    strategies: [
      {
        id: 'turtle',
        name: '海龟交易法',
        target: true,
        satisfied: false,
        passed: 2,
        total: 3,
        holding: false,
        indicators: [{ label: '收盘价', value: '100.19', note: '2024-06-28' }],
        conditions: [
          { label: '通道突破', required: '收盘 > 101.50', actual: '收盘 100.19', satisfied: false, gap: 1.32, params: ['入场周期'] },
          { label: '量能确认', required: '量比 ≥ 1.0', actual: '量比 1.24', satisfied: true, gap: null, params: ['量能倍数'] }
        ],
        reasons: ['「通道突破」未满足：要求 收盘 > 101.5027，实际 收盘 100.1871（差距 1.3156）'],
        suggestions: [{ param: 'entryPeriod', label: '入场周期', current: 20, suggested: 15, why: '缩短回看窗口', condition: '通道突破', path: 'config/strategy/strategy.json → strategies.turtle.params.entryPeriod' }],
        notes: []
      },
      {
        id: 'vsa',
        name: 'VSA 量价分析',
        target: false,
        satisfied: true,
        passed: 10,
        total: 10,
        holding: true,
        indicators: [{ label: '收盘价', value: '100.19' }],
        conditions: [{ label: '处在上行趋势', required: '收盘 > 均线', actual: '收盘 100.19 / 均线 99.10', satisfied: true, gap: null, params: [] }],
        reasons: [],
        suggestions: [],
        notes: []
      }
    ],
    reasons: ['「通道突破」未满足：要求 收盘 > 101.5027，实际 收盘 100.1871（差距 1.3156）'],
    suggestions: [{ param: 'entryPeriod', label: '入场周期', current: 20, suggested: 15, why: '缩短回看窗口', condition: '通道突破', path: 'config/strategy/strategy.json → strategies.turtle.params.entryPeriod' }],
    notes: ['未通过的条件都受当日行情限制'],
    warnings: []
  }
  const html = T.stExplainPanels(payload)
  assert.match(html, /一、策略横向对照/)
  assert.match(html, /二、关键指标与阈值对照/)
  assert.match(html, /未执行该动作的原因/)
  assert.match(html, /若要实现该动作，需要修改的配置/)
  // 结论条按结果染色：未满足是 bad。
  assert.match(html, /explain-verdict bad/)
  // 横向对照与条件表都用 hit/miss 行底色，便于扫读。
  assert.match(html, /<tr class="miss">/)
  assert.match(html, /<tr class="hit">/)
  // 每个策略各自展开一段「指标快照 + 阈值表」。
  assert.match(html, /海龟交易法/)
  assert.match(html, /VSA 量价分析/)
  assert.match(html, /2\/3/)
  assert.match(html, /入场周期/)
  assert.match(html, /entryPeriod/)
  // 参考日回到结论文案里，用户能确认诊断的是哪一根。
  assert.match(html, /2024-06-28/)
})

test('a satisfied explain keeps the tables and drops the suggestion block', () => {
  const { T } = strategyScope()
  const html = T.stExplainPanels({
    ticker: 'AAPL',
    action: { id: 'buy', label: '买入建仓' },
    strategy: { id: 'turtle', name: '海龟交易法' },
    window: { start: '2022-06-28', end: '2024-06-28', refDate: '2024-06-28', lookbackYears: 2, barCount: 500 },
    verdict: { satisfied: true, summary: '在 2024-06-28，海龟交易法 已满足「买入建仓」的全部条件。', passed: 3, total: 3 },
    strategies: [
      { id: 'turtle', name: '海龟交易法', target: true, satisfied: true, passed: 3, total: 3, holding: false, indicators: [], conditions: [], reasons: [], suggestions: [], notes: [] }
    ],
    reasons: [],
    suggestions: [],
    notes: [],
    warnings: []
  })
  assert.match(html, /explain-verdict ok/)
  assert.match(html, /一、策略横向对照/)
  assert.doesNotMatch(html, /若要实现该动作，需要修改的配置/)
})
