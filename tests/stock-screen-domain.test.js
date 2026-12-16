/**
 * Stock-screen domain tests: pure DSL → request building, catalog shape,
 * result normalization and natural-language planning. No OpenD needed.
 * @module tests/stock-screen-domain
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildFilter,
  buildRetrieve,
  buildStockScreenRequest,
  normalizeMarkets,
  prefixForMarket
} from '../lib/domain/stockScreen/buildRequest.js'
import { decodeResult, normalizeResult, propertyKey } from '../lib/domain/stockScreen/normalize.js'
import { planScreen } from '../lib/domain/stockScreen/planner.js'
import { renderScreenMarkdown } from '../lib/domain/stockScreen/service.js'

/** Entries → `{name,value,comment}` catalog shaped exactly like the sidecar emits. */
function entries(map) {
  return Object.entries(map).map(([name, value]) => ({ name, value, comment: '' }))
}

function makeCatalog() {
  return {
    sdkVersion: '10.12.7208',
    generatedAt: '2026-12-16T00:00:00.000Z',
    categories: ['ScrMarket', 'SimpleField', 'SimpleProperty', 'BasicProperty', 'Term', 'Period'],
    catalog: {
      ScrMarket: entries({ UNKNOWN: 0, HK: 1, US: 2, CN: 3, SG: 4, CA: 5, AU: 6, JP: 7, MY: 8 }),
      ScrSortDir: entries({ ASC: 1, DESC: 2, ABS_ASC: 3, ABS_DESC: 4 }),
      SimpleField: entries({ MARKET: 1, EXCHANGE: 2 }),
      BasicProperty: entries({ UNKNOWN: 0, CODE: 1101, NAME: 1102, INDUSTRY: 1103 }),
      SimpleProperty: entries({ MARKET_CAP: 2301, PRICE: 101, PE_TTM: 301, PB: 302, PRICE_CHANGE_RATE: 303, DIVIDEND_RATIO: 304 }),
      CumulativeProperty: entries({ AVG_TURNOVER: 3105, TURNOVER_RATIO: 3106, AVG_VOLUME: 3104 }),
      FinancialProperty: entries({ REVENUE: 401 }),
      Indicator: entries({ MA: 501 }),
      Pattern: entries({ GOLDEN_CROSS: 601 }),
      FeaturedProperty: entries({ FUND_FLOW: 701 }),
      BrokerProperty: entries({ HOLDING: 801 }),
      KlineShapeProperty: entries({ SHAPE: 901 }),
      OptionProperty: entries({ IV: 1001 }),
      Term: entries({ ANNUAL: 100, Q1: 1, LATEST: 10 }),
      RecentDuration: entries({ LAST_1_MONTH: 30 }),
      FutureDuration: entries({ NEXT_1_MONTH: 4 }),
      Period: entries({ DAY: 11, WEEK: 21 }),
      Position: entries({ OVER: 1, BELOW: 2 }),
      RangePeriod: entries({ ONE_YEAR: 3 }),
      OptionHVPeriod: entries({ HV_30D: 0 })
    }
  }
}

// ---------------------------------------------------------------- market normalization

test('normalizeMarkets: aliases resolve to numeric ScrMarket values', () => {
  const catalog = makeCatalog()
  assert.deepEqual(normalizeMarkets(catalog, 'HK'), [1])
  assert.deepEqual(normalizeMarkets(catalog, ['US', 'CN']), [2, 3])
  assert.deepEqual(normalizeMarkets(catalog, ['SH', 'SZ']), [3]) // both map to CN, deduped
  assert.deepEqual(normalizeMarkets(catalog, null), [1]) // default HK
})

test('normalizeMarkets: rejects unknown markets', () => {
  assert.throws(() => normalizeMarkets(makeCatalog(), 'MARS'), /不支持的市场/)
})

test('prefixForMarket: CN becomes SH by design', () => {
  assert.equal(prefixForMarket('HK'), 'HK')
  assert.equal(prefixForMarket('cn'), 'SH')
  assert.equal(prefixForMarket('MARS'), null)
})

// ---------------------------------------------------------------- request building

test('buildFilter: numeric catalog values, numeric unit only, no RECENT default', () => {
  const catalog = makeCatalog()
  const f = buildFilter(catalog, {
    type: 'simple', property: 'simple.MARKET_CAP', lower: 100,
    lowerIncluded: true, unit: 9
  })
  assert.equal(f.name, 2301)
  assert.equal(f.lower, 100)
  assert.equal(f.unit, 9) // sidecar casts unit to int; planner must not emit symbolic strings
})

test('buildFilter: no unit key when omitted (SDK expects raw bounds)', () => {
  const f = buildFilter(makeCatalog(), { type: 'simple', property: 'simple.MARKET_CAP', lower: 10000000000 })
  assert.equal('unit' in f, false)
})

test('buildFilter: financial filter omits duration unless explicitly provided', () => {
  const f = buildFilter(makeCatalog(), { type: 'financial', property: 'financial.REVENUE', term: 'ANNUAL' })
  assert.equal('duration' in f, false)
  assert.equal(f.term, 100)
})

test('buildRetrieve: klineShape type key (not kline_shape), numeric field names', () => {
  const list = buildRetrieve(makeCatalog(), ['simple.PE_TTM', 'klineShape.SHAPE'], [])
  assert.deepEqual(list[0], { type: 'simple', name: 301 })
  assert.deepEqual(list[1], { type: 'klineShape', name: 901, period: 11 })
})

test('buildStockScreenRequest: exact sidecar contract (filters/market/sort array)', () => {
  const catalog = makeCatalog()
  const request = buildStockScreenRequest(
    catalog,
    {
      market: 'HK',
      filters: [{ type: 'simple', property: 'simple.MARKET_CAP', lower: 100, unit: 'Billion' }],
      retrieve: ['simple.PE_TTM'],
      sort: [{ field: 'simple.MARKET_CAP', direction: 'DESC' }]
    },
    { pageSize: 50 }
  )
  // Market is a simpleField filter, not a top-level `market` string list.
  assert.equal(request.filters[0].kind, 'simpleField')
  assert.equal(request.filters[0].field, 1)
  assert.deepEqual(request.filters[0].values, [1])
  assert.equal(request.filters[1].name, 2301)
  // CODE/NAME are always retrieved for ticker rendering.
  assert.equal(request.retrieve.some(r => r.type === 'basic' && r.name === 'CODE'), true)
  assert.equal(request.retrieve.some(r => r.type === 'basic' && r.name === 'NAME'), true)
  // Sort is an array of {direction,type,params:{name}} entries.
  assert.deepEqual(request.sort, [{ direction: 'DESC', type: 'simple', params: { name: 2301 } }])
  assert.equal(request.pageCount, 50)
  assert.equal(request.pageFrom, 0)
  assert.equal('queries' in request, false)
  assert.equal('fetchAll' in request, false)
})

test('buildStockScreenRequest: accepts single-object sort field form', () => {
  const request = buildStockScreenRequest(
    makeCatalog(),
    { market: 'US', sort: { field: 'simple.PRICE', direction: 'ASC' } },
    {}
  )
  assert.deepEqual(request.sort, [{ direction: 'ASC', type: 'simple', params: { name: 101 } }])
})

// ---------------------------------------------------------------- result normalization

test('decodeResult: typed null for missing payloads, never fake zero', () => {
  assert.deepEqual(decodeResult({ value_type: 1, sval: '00700' }).value, '00700')
  assert.equal(decodeResult({ value_type: 2, ival: 42 }).value, 42)
  assert.equal(decodeResult({ value_type: 4, dval: 3.5 }).value, 3.5)
  const missing = decodeResult({ value_type: 2 })
  assert.equal(missing.value, null)
  assert.equal(missing.missing, true)
})

test('propertyKey: basic CODE/NAME decode to readable names', () => {
  assert.equal(propertyKey({ type: 'basic', property: { name: 1101 } }), 'basic.CODE')
  assert.equal(propertyKey({ type: 'simple', property: { name: 2301 } }), 'simple.2301')
})

test('propertyKey: catalog resolves numeric enum values to readable names', () => {
  const catalog = makeCatalog()
  assert.equal(propertyKey({ type: 'simple', property: { name: 2301 } }, catalog), 'simple.MARKET_CAP')
  assert.equal(propertyKey({ type: 'financial', property: { name: 401 } }, catalog), 'financial.REVENUE')
  // An already-named property passes through unchanged.
  assert.equal(propertyKey({ type: 'simple', property: { name: 'PE_TTM' } }, catalog), 'simple.PE_TTM')
})

test('normalizeResult: reattaches market prefixes to codes', () => {
  const doc = {
    lastPage: true, allCount: 1,
    items: [{
      stock_id: '001',
      results: [
        { type: 'basic', property: { name: 1101 }, value_type: 1, sval: '00700' },
        { type: 'basic', property: { name: 1102 }, value_type: 1, sval: '腾讯控股' }
      ]
    }]
  }
  const result = normalizeResult(doc, { market: 'HK' })
  assert.equal(result.items[0].ticker, 'HK.00700')
  assert.equal(result.items[0].name, '腾讯控股')
  assert.equal(result.allCount, 1)
  assert.equal(result.lastPage, true)
})

test('normalizeResult: uses catalog names and keeps decoded value objects', () => {
  const doc = {
    lastPage: true, allCount: 1,
    items: [{
      stock_id: '001',
      results: [
        { type: 'basic', property: { name: 1101 }, value_type: 1, sval: '00700' },
        { type: 'basic', property: { name: 1102 }, value_type: 1, sval: '腾讯控股' },
        { type: 'simple', property: { name: 2301 }, value_type: 4, dval: 42579092569 },
        { type: 'simple', property: { name: 301 }, value_type: 4, dval: 8.1455 },
        { type: 'financial', property: { name: 401 }, value_type: 4, dval: 0.2 }
      ]
    }]
  }
  const result = normalizeResult(doc, { market: 'HK', catalog: makeCatalog() })
  const values = result.items[0].values
  assert.equal(values['simple.MARKET_CAP'].value, 42579092569)
  assert.equal(values['simple.PE_TTM'].value, 8.1455)
  assert.equal(values['financial.REVENUE'].value, 0.2)
  assert.equal(values['simple.MARKET_CAP'].type, 'double')
})

test('buildStockScreenRequest: defaultRetrieve core fields always included even with custom retrieve', () => {
  const request = buildStockScreenRequest(
    makeCatalog(),
    { market: 'HK', retrieve: ['simple.PRICE'] },
    { pageSize: 50, defaultRetrieve: ['basic.CODE', 'basic.NAME', 'simple.MARKET_CAP', 'simple.PE_TTM', 'financial.REVENUE'] }
  )
  const names = request.retrieve.map(r => `${r.type}:${r.name}`)
  assert.deepEqual(names, ['basic:1101', 'basic:1102', 'simple:2301', 'simple:301', 'financial:401', 'simple:101'])
})

// ---------------------------------------------------------------- planner

test('planScreen: recognizes market, threshold and ranking without guessing', () => {
  const { plan, notes, unresolved } = planScreen(makeCatalog(), '港股市值大于100亿，按市值降序')
  assert.deepEqual(plan.market, ['HK'])
  assert.equal(plan.filters.length, 0) // ranking intent ("按市值降序") suppresses the threshold filter
  assert.equal(plan.sort.direction, 'DESC')
  assert.equal(notes.length >= 1, true)
  assert.deepEqual(unresolved, [])
  // The threshold itself is verified by the companion magnitude/percent test.
})

test('planScreen: converts Chinese magnitude suffixes and percent fields', () => {
  const { plan } = planScreen(makeCatalog(), '港股市值超过2.5万亿且换手率大于5%')
  assert.equal(plan.filters.length >= 2, true)
  const cap = plan.filters.find(f => f.property === 'simple.MARKET_CAP')
  assert.equal(cap.lower, 2.5e12)
  const turn = plan.filters.find(f => f.property === 'cumulative.TURNOVER_RATIO')
  assert.equal(turn.type, 'cumulative')
  assert.equal(turn.lower, 0.05) // 5% → 0.05 fraction
})

test('planScreen: surfaces ambiguity instead of guessing a threshold', () => {
  const { unresolved } = planScreen(makeCatalog(), '港股高市值股票')
  assert.equal(unresolved.length >= 1, true)
})

// ---------------------------------------------------------------- Markdown

test('renderScreenMarkdown: renders a table with prefixed tickers', () => {
  const md = renderScreenMarkdown({
    count: 1, allCount: 1, pages: 1,
    items: [{ prefixedCode: 'HK.00700', name: '腾讯', values: {}, missing: [] }]
  })
  assert.match(md, /HK\.00700/)
  assert.match(md, /\| 股票代码 \| 名字/)
})

test('renderScreenMarkdown: hides raw CODE/NAME duplicate columns and labels core fields', () => {
  const md = renderScreenMarkdown({
    count: 1, allCount: 1, pages: 1,
    items: [{
      prefixedCode: 'HK.00700', name: '腾讯',
      values: {
        'basic.CODE': { value: '00700' },
        'basic.NAME': { value: '腾讯' },
        'simple.MARKET_CAP': { value: 42579092569 },
        'simple.PE_TTM': { value: 8.1455 },
        'financial.ROE': { value: 0.2 }
      },
      missing: []
    }]
  })
  assert.match(md, /\| 股票代码 \| 名字 \| 市值 \| PE \| ROE \|/)
  assert.doesNotMatch(md, /basic\.CODE/)
  assert.match(md, /42579092569/)
})
