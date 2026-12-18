import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { loadConfig } from '../lib/infra/base/config.js'
import { createStore } from '../lib/infra/db/store.js'
import { returnsFromStore } from '../lib/infra/db/derivePersist.js'
import { buildRichProfile } from '../lib/application/profileData.js'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'
import { tempHome } from './helpers/workspace.js'

/** Seed one dividend (USD) + one buy-back (TWD) in the same quarter. */
function seedReturns(config) {
  const store = createStore(config)
  store.upsertCompany({ ticker: 'TSM', market: 'US', currency: 'TWD', fy_end_month: 12 })
  store.upsertMetricValue('TSM', {
    fiscal_period: '2025Q2',
    period_type: 'SINGLE_Q',
    metric_code: 'DIVIDENDS_PAID',
    value: 300,
    currency: 'USD',
    unit: 'million',
    source: 'EASTMONEY'
  })
  store.upsertMetricValue('TSM', {
    fiscal_period: '2025Q2',
    period_type: 'SINGLE_Q',
    metric_code: 'SHARE_BUYBACK',
    value: 9000,
    currency: 'TWD',
    unit: 'million',
    source: 'EASTMONEY'
  })
  return store
}

test('returnsFromStore carries each half\'s own currency', () => {
  const home = tempHome('returns-currency-')
  const config = loadConfig({ home })
  const store = seedReturns(config)
  try {
    const rows = returnsFromStore(store, 'TSM')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].dividend, 300)
    assert.equal(rows[0].dividendCurrency, 'USD')
    assert.equal(rows[0].buyback, 9000)
    assert.equal(rows[0].buybackCurrency, 'TWD')
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('returnsFromStore prefers the higher-priority source for each half', () => {
  const home = tempHome('returns-source-priority-')
  const config = loadConfig({ home })
  const store = createStore(config)
  store.upsertCompany({ ticker: 'PD', market: 'US', currency: 'USD', fy_end_month: 12 })
  // Write KEYWORD first, then EASTMONEY: whichever order they are stored,
  // EASTMONEY must win (FUTU_API > EASTMONEY > DERIVED > KEYWORD > ...).
  store.upsertMetricValue('PD', {
    fiscal_period: '2025Q3', period_type: 'SINGLE_Q', metric_code: 'SHARE_BUYBACK',
    value: 111, currency: 'USD', unit: 'million', source: 'KEYWORD'
  })
  store.upsertMetricValue('PD', {
    fiscal_period: '2025Q3', period_type: 'SINGLE_Q', metric_code: 'DIVIDENDS_PAID',
    value: 11, currency: 'USD', unit: 'million', source: 'KEYWORD'
  })
  store.upsertMetricValue('PD', {
    fiscal_period: '2025Q3', period_type: 'SINGLE_Q', metric_code: 'SHARE_BUYBACK',
    value: 999, currency: 'USD', unit: 'million', source: 'EASTMONEY'
  })
  store.upsertMetricValue('PD', {
    fiscal_period: '2025Q3', period_type: 'SINGLE_Q', metric_code: 'DIVIDENDS_PAID',
    value: 99, currency: 'USD', unit: 'million', source: 'EASTMONEY'
  })
  try {
    const rows = returnsFromStore(store, 'PD')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].buyback, 999, 'EASTMONEY buyback beats KEYWORD even though KEYWORD was stored first')
    assert.equal(rows[0].dividend, 99, 'EASTMONEY dividend beats KEYWORD')
  } finally {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('buildRichProfile returns each series with its own currency stamped', async () => {
  const home = tempHome('returns-currency-rich-')
  const config = loadConfig({ home })
  // Seed returns + a REVENUE anchor all in recent quarters so they fall inside
  // buildRichProfile's default window (which ends at the latest statement quarter).
  const store = createStore(config)
  store.upsertCompany({ ticker: 'TSM', market: 'US', currency: 'TWD', fy_end_month: 12 })
  for (const p of ['2026Q2', '2026Q1']) {
    store.upsertMetricValue('TSM', {
      fiscal_period: p, period_type: 'SINGLE_Q', metric_code: 'DIVIDENDS_PAID',
      value: 300, currency: 'USD', unit: 'million', source: 'EASTMONEY'
    })
    store.upsertMetricValue('TSM', {
      fiscal_period: p, period_type: 'SINGLE_Q', metric_code: 'SHARE_BUYBACK',
      value: 9000, currency: 'TWD', unit: 'million', source: 'EASTMONEY'
    })
  }
  store.upsertMetricValue('TSM', {
    fiscal_period: '2026Q2', period_type: 'SINGLE_Q', metric_code: 'REVENUE',
    value: 10000, currency: 'TWD', unit: 'million', source: 'FUTU_API'
  })
  store.close()
  try {
    const rich = await buildRichProfile(config, 'TSM', { quarters: 8 })
    assert.equal(rich.ok, true)
    const dividend = rich.returns.find((s) => s.code === 'dividend')
    const buyback = rich.returns.find((s) => s.code === 'buyback')
    assert.equal(dividend.currency, 'USD')
    assert.equal(dividend.series[0].currency, 'USD')
    assert.equal(dividend.series[0].value, 300)
    assert.equal(buyback.currency, 'TWD')
    assert.equal(buyback.series[0].currency, 'TWD')
    assert.equal(buyback.series[0].value, 9000)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

/** Run the page script in a VM and expose conversion helpers + state. */
function clientScope() {
  const html = renderInteractivePage(null, 't')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  let main = scripts[scripts.length - 1]
  main += '\n;globalThis.__T={applyReturnFx,fxRate,defCur,moneyUnit,returnsTree,compMetricRow,' +
    'setData:(v)=>{S.data=v},setN:(v)=>{N=v},getN:()=>N,setFx:(v)=>{S.fx=v},setComp:(v)=>{S.comp=v},getComp:()=>S.comp};'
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
  const fxCalls = []
  const ctx = {
    document,
    window: { addEventListener: noop },
    location: { protocol: 'http:', origin: 'http://x' },
    fetch: async (u) => {
      fxCalls.push(u)
      const m = /from=([^&]+)&to=([^&]+)/.exec(u)
      const rate = m && m[1] === 'USD' && m[2] === 'TWD' ? 32 : 1
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ ok: true, from: m[1], to: m[2], rate, source: 'test' })
      }
    },
    console,
    setTimeout
  }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  new vm.Script(main).runInContext(ctx)
  return { T: ctx.__T, fxCalls }
}

test('client converts each return series independently to the default currency', async () => {
  const { T, fxCalls } = clientScope()
  T.setData({ identity: { currency: 'TWD', ticker: 'TSM' } })
  const dividendSeries = [
    { period: '2025Q2', value: 300, yoy: null, currency: 'USD' },
    { period: '2025Q1', value: 300, yoy: null, currency: 'USD' }
  ]
  const buybackSeries = [{ period: '2025Q2', value: 9000, yoy: null, currency: 'TWD' }]
  const returns = [
    { code: 'dividend', name: '股息', unit: 'million', currency: 'USD', series: dividendSeries },
    { code: 'buyback', name: '回购', unit: 'million', currency: 'TWD', series: buybackSeries }
  ]
  T.setN({ returns, periods: [], cash: [], segments: [] })

  await T.applyReturnFx()

  const n = T.getN()
  const div = n.returns.find((s) => s.code === 'dividend')
  const buy = n.returns.find((s) => s.code === 'buyback')
  assert.equal(div.series[0].value, 9600, '300 USD -> 9600 TWD at rate 32')
  assert.equal(div.series[0].rawValue, 300, 'original value preserved')
  assert.equal(div.series[0].converted, true)
  assert.equal(div.converted, true)
  assert.equal(div.displayCurrency, 'TWD')
  assert.equal(div.srcCurrency, 'USD')
  assert.equal(buy.series[0].value, 9000, 'TWD buy-back unchanged')
  assert.equal(buy.series[0].converted, false)
  assert.equal(buy.converted, false, 'same-currency series left unconverted')
  assert.equal(fxCalls.length, 1, 'only the USD/TWD pair is fetched')
  assert.ok(fxCalls[0].includes('from=USD') && fxCalls[0].includes('to=TWD'))
})

test('composition row shows the converted value with its original currency note', async () => {
  const { T } = clientScope()
  T.setData({ identity: { currency: 'TWD', ticker: 'TSM' } })
  const series = [
    { code: 'dividend', name: '股息', unit: 'million', currency: 'USD', converted: true,
      displayCurrency: 'TWD', srcCurrency: 'USD', fxRate: 32, fxSource: 'test',
      series: [{ period: '2025Q2', value: 9600, rawValue: 300, converted: true, srcCurrency: 'USD' }] }
  ]
  T.setN({ returns: series, periods: [], cash: [], segments: [] })
  T.setComp({ code: 'dividend', collapsed: new Set() })
  const tree = T.returnsTree()
  assert.equal(tree.basis.includes('USD→TWD'), true)
  const html = T.compMetricRow(tree.tree[0], 12, null)
  assert.ok(html.includes('9600') || html.includes('9,600'), 'converted value present')
  assert.ok(html.includes('USD→TWD'), 'currency-conversion tag present')
  assert.ok(html.includes('原 USD'), 'original currency note present')
})
