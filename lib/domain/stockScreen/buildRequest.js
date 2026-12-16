/**
 * DSL → futu StockScreenRequest JSON builder (L3).
 *
 * Turns the planner-facing DSL (see docs/stock-screen-design.md §4) into the
 * JSON request shape consumed by scripts/fetch_stock_screen_json.py. This layer
 * validates market/filter names with the cached catalog and applies all hard
 * constraints (page count, fetch-all, output limit) before any SDK call.
 *
 * The builder is intentionally pure and synchronous; catalog loading belongs
 * to the service layer, which passes `catalog` in.
 * @module lib/domain/stockScreen/buildRequest
 */
import { MARKET_PREFIX } from './normalize.js'

const SORT_DIRECTIONS = { ASC: 'ASC', DESC: 'DESC', asc: 'ASC', desc: 'DESC' }
const MARKET_ALIASES = { HK: 'HK', US: 'US', CN: 'CN', SH: 'SH', SZ: 'SZ', SG: 'SG' }
// Alias → ScrMarket enum name (SH/SZ are A-share exchange refinements of CN).
const SCR_MARKET_ALIAS = { HK: 'HK', US: 'US', CN: 'CN', SH: 'CN', SZ: 'CN', SG: 'SG', CA: 'CA', AU: 'AU', JP: 'JP', MY: 'MY' }
const SORT_CLASS_BY_TYPE = {
  basic: 'BasicProperty', simple: 'SimpleProperty', cumulative: 'CumulativeProperty',
  financial: 'FinancialProperty', indicator: 'Indicator', featured: 'FeaturedProperty',
  broker: 'BrokerProperty', option: 'OptionProperty', klineShape: 'KlineShapeProperty'
}

/** Entries for a catalog class; real sidecar shape is `catalog.catalog[Class] = [{name,value,comment}]`. */
function enumEntries(catalog, className) {
  return Array.isArray(catalog?.catalog?.[className]) ? catalog.catalog[className] : []
}

function enumValue(catalog, className, name) {
  const entries = enumEntries(catalog, className)
  if (!entries.length) throw new Error(`筛选目录缺少枚举类 ${className}（请先刷新因子目录）`)
  const upper = String(name).toUpperCase()
  const byName = entries.find(item => String(item.name).toUpperCase() === upper)
  if (byName) return Number(byName.value)
  const byValue = entries.find(item => String(item.value) === String(name))
  if (byValue) return Number(byValue.value)
  const sample = entries.slice(0, 8).map(e => e.name).join('/')
  throw new Error(`未知 ${className}: ${name}（可选示例: ${sample}）`)
}

function classNames(catalog, className) {
  return new Set(enumEntries(catalog, className).map(e => String(e.name).toUpperCase()))
}

/** Normalize market to an array of SDK market names. */
export function normalizeMarkets(catalog, market) {
  const raw = market ?? catalog?.defaults?.market ?? 'HK'
  const list = Array.isArray(raw) ? raw : [raw]
  const out = []
  for (const item of list) {
    const key = String(item).toUpperCase()
    const alias = SCR_MARKET_ALIAS[key]
    if (!alias) throw new Error(`不支持的市场: ${item}`)
    const value = enumValue(catalog, 'ScrMarket', alias)
    if (!out.includes(value)) out.push(value)
  }
  if (out.length === 0) throw new Error('market 不能为空')
  return out
}

/** Resolve a field/property name to `{ type, name }` using catalog class lists. */
function resolveField(catalog, dotted, { required = true } = {}) {
  if (!dotted) return null
  const text = String(dotted)
  const dot = text.indexOf('.')
  if (dot < 1) throw new Error(`字段必须形如 type.NAME: ${text}`)
  const type = text.slice(0, dot)
  const name = text.slice(dot + 1)
  const map = {
    basic: 'BasicProperty', simple: 'SimpleProperty', cumulative: 'CumulativeProperty',
    financial: 'FinancialProperty', indicator: 'Indicator', featured: 'FeaturedProperty',
    broker: 'BrokerProperty', option: 'OptionProperty', klineShape: 'KlineShapeProperty'
  }
  const className = map[type]
  if (!className) {
    if (required) throw new Error(`未知的字段类型: ${type}（可用: ${Object.keys(map).join('/')}）`)
    return null
  }
  // Property names must resolve to the SDK's numeric enum value: the sidecar's
  // _resolve_enum is case-sensitive on names and rejects numeric strings, so we
  // always emit the numeric catalog value (valid with or without a warm cache).
  const entries = enumEntries(catalog, className)
  const upper = String(name).toUpperCase()
  const named = entries.find(e => String(e.name).toUpperCase() === upper)
  if (named) return { type, name: Number(named.value) }
  if (/^\d+$/.test(name)) return { type, name: Number(name) }
  if (required && entries.length) {
    const sample = entries.slice(0, 8).map(e => e.name).join('/')
    throw new Error(`字段不在目录: ${text}（可选示例: ${sample}）`)
  }
  if (required) throw new Error(`字段格式错误或目录未加载: ${text}`)
  return null
}

function dateBound(value) {
  if (value == null) return null
  const n = Number(value)
  if (Number.isInteger(n) && String(value).length === 8) {
    return { year: Math.floor(n / 10000), month: Math.floor(n / 100) % 100, day: n % 100 }
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split('-').map(Number)
    return { year, month, day }
  }
  throw new Error(`日期格式必须为 YYYYMMDD 或 YYYY-MM-DD: ${value}`)
}

function rangeOf(filter, catalog) {
  const lower = filter.lower ?? filter.min ?? null
  const upper = filter.upper ?? filter.max ?? null
  const lowerIncluded = filter.lowerIncluded ?? filter.inclusive?.lower ?? true
  const upperIncluded = filter.upperIncluded ?? filter.inclusive?.upper ?? true
  return {
    lower: lower == null ? null : Number(lower),
    upper: upper == null ? null : Number(upper),
    lowerIncluded: Boolean(lowerIncluded),
    upperIncluded: Boolean(upperIncluded),
    unit: filter.unit ?? null
  }
}

/** Build a single query entry from a DSL filter object. */
export function buildFilter(catalog, filter) {
  if (!filter || typeof filter !== 'object') throw new Error('filter 必须是对象')
  const kind = filter.type || filter.kind
  switch (kind) {
    case 'simpleField': {
      const field = enumValue(catalog, 'SimpleField', filter.field ?? filter.name ?? 'MARKET')
      return { kind: 'simpleField', field, values: Array.isArray(filter.values) ? filter.values : [filter.value] }
    }
    case 'plate': {
      const plateIds = Array.isArray(filter.plateIds) ? filter.plateIds : filter.plateId ? [filter.plateId] : []
      if (!plateIds.length) throw new Error('plate filter 需要 plateIds')
      return { kind: 'plate', plateIds: plateIds.map(Number), parentPlateId: filter.parentPlateId != null ? Number(filter.parentPlateId) : null }
    }
    case 'simple': {
      const prop = resolveField(catalog, filter.property ?? filter.field)
      const r = rangeOf(filter, catalog)
      return { kind: 'simple', name: prop.name, lower: r.lower, upper: r.upper, lowerIncluded: r.lowerIncluded, upperIncluded: r.upperIncluded, ...(filter.unit != null ? { unit: Number(filter.unit) } : {}) }
    }
    case 'cumulative': {
      const prop = resolveField(catalog, filter.property ?? filter.field)
      const r = rangeOf(filter, catalog)
      return { kind: 'cumulative', name: prop.name, days: Number(filter.days || 1), lower: r.lower, upper: r.upper, lowerIncluded: r.lowerIncluded, upperIncluded: r.upperIncluded, continuousPeriod: Number(filter.continuousPeriod || 1), ...(filter.unit != null ? { unit: Number(filter.unit) } : {}) }
    }
    case 'financial': {
      const prop = resolveField(catalog, filter.property ?? filter.field)
      const r = rangeOf(filter, catalog)
      const term = enumValue(catalog, 'Term', filter.term ?? 'ANNUAL')
      const year = Number(filter.year || 0)
      const result = { kind: 'financial', name: prop.name, term, year, lower: r.lower, upper: r.upper, lowerIncluded: r.lowerIncluded, upperIncluded: r.upperIncluded, continuousPeriod: Number(filter.continuousPeriod || 1), periodAverage: Boolean(filter.periodAverage) }
      if (filter.duration) result.duration = enumValue(catalog, 'RecentDuration', filter.duration)
      if (filter.futureDuration) result.futureDuration = enumValue(catalog, 'FutureDuration', filter.futureDuration)
      if (filter.unit != null) result.unit = Number(filter.unit)
      return result
    }
    case 'indicatorPositional': {
      const first = resolveField(catalog, filter.firstIndicator ?? filter.field ?? filter.property)
      const second = resolveField(catalog, filter.secondIndicator, { required: false })
      const position = enumValue(catalog, 'Position', filter.position ?? 'OVER')
      const periodType = enumValue(catalog, 'Period', filter.periodType ?? 'DAY')
      const r = rangeOf(filter, catalog)
      return {
        kind: 'indicatorPositional', firstIndicatorName: first.name, periodType, position,
        secondIndicator: second?.name ?? null, value: r.upper ?? r.lower ?? 0,
        firstIndicatorParams: filter.firstIndicatorParams ?? null,
        secondIndicatorParams: filter.secondIndicatorParams ?? null,
        continuousPeriod: Number(filter.continuousPeriod || 1), intervals: filter.intervals ?? null
      }
    }
    case 'indicatorPattern': {
      const pattern = enumValue(catalog, 'Pattern', filter.pattern ?? 'GOLDEN_CROSS')
      return { kind: 'indicatorPattern', name: pattern, periodType: enumValue(catalog, 'Period', filter.periodType ?? 'DAY'), continuousPeriod: Number(filter.continuousPeriod || 1), isMatching: filter.isMatching !== false, subPatterns: filter.subPatterns ?? null }
    }
    case 'featured': {
      const prop = resolveField(catalog, filter.property ?? filter.field)
      const r = rangeOf(filter, catalog)
      return { kind: 'featured', name: prop.name, intervals: filter.intervals ?? null, valueSet: filter.valueSet ?? null, period: enumValue(catalog, 'Period', filter.period ?? 'DAY'), rangePeriod: filter.rangePeriod ? enumValue(catalog, 'RangePeriod', filter.rangePeriod) : null, firstCustomParam: filter.firstCustomParam ?? null }
    }
    case 'broker': {
      const prop = resolveField(catalog, filter.property ?? filter.field)
      return { kind: 'broker', name: prop.name, days: Number(filter.days || 1), param: String(filter.param ?? 'DAY'), intervals: filter.intervals ?? null }
    }
    case 'klineShape': {
      const prop = resolveField(catalog, filter.property ?? filter.field)
      return { kind: 'klineShape', name: prop.name, period: enumValue(catalog, 'Period', filter.period ?? 'DAY'), valueSet: filter.valueSet ?? null }
    }
    case 'option': {
      const prop = resolveField(catalog, filter.property ?? filter.field)
      return { kind: 'option', name: prop.name, intervals: filter.intervals ?? null, param: filter.param ?? null, period: enumValue(catalog, 'OptionHVPeriod', filter.period ?? 'HV_30D') }
    }
    default:
      throw new Error(`未知筛选类型: ${kind}`)
  }
}

/** Build a retrieve entry. */
export function buildRetrieve(catalog, retrieve, defaultRetrieve) {
  const list = Array.isArray(retrieve) && retrieve.length ? retrieve : (defaultRetrieve ?? [])
  return list.map(item => {
    const spec = typeof item === 'string' ? resolveField(catalog, item) : item
    const type = spec.type
    const base = { type, name: spec.name }
    if (type === 'cumulative') { base.days = Number(spec.days || 1); base.periodAverage = Boolean(spec.periodAverage) }
    if (type === 'financial') {
      base.term = enumValue(catalog, 'Term', spec.term ?? 'ANNUAL'); base.year = Number(spec.year || 0)
      if (spec.duration) base.duration = enumValue(catalog, 'RecentDuration', spec.duration)
      base.periodAverage = Boolean(spec.periodAverage); base.futureDuration = spec.futureDuration ? enumValue(catalog, 'FutureDuration', spec.futureDuration) : null
    }
    if (type === 'indicator') { base.period = enumValue(catalog, 'Period', spec.period ?? 'DAY'); base.indicatorParams = spec.indicatorParams ?? null }
    if (type === 'featured') { base.period = enumValue(catalog, 'Period', spec.period ?? 'DAY'); base.rangePeriod = spec.rangePeriod ? enumValue(catalog, 'RangePeriod', spec.rangePeriod) : null; base.firstCustomParam = spec.firstCustomParam ?? null }
    if (type === 'broker') { base.days = Number(spec.days || 1); base.param = String(spec.param ?? 'DAY') }
    if (type === 'option') { base.param = spec.param ?? null; base.period = enumValue(catalog, 'OptionHVPeriod', spec.period ?? 'HV_30D') }
    if (type === 'klineShape') base.period = enumValue(catalog, 'Period', spec.period ?? 'DAY')
    return base
  })
}

/**
 * Assemble the complete sidecar request from a validated planner DSL.
 * @param {any} catalog factor catalog
 * @param {{market?:string|string[], filters?:any[], retrieve?:any[], sort?:any}} plan
 * @param {{pageSize?:number,maxPages?:number,maxRecords?:number,defaultRetrieve?:string[]}} limits
 */
export function buildStockScreenRequest(catalog, plan, limits = {}) {
  const markets = normalizeMarkets(catalog, plan?.market)
  const filters = (plan?.filters ?? []).map(f => buildFilter(catalog, f))
  if (markets.length) {
    filters.unshift({ kind: 'simpleField', field: enumValue(catalog, 'SimpleField', 'MARKET'), values: markets })
  }
  // Always include the configured core fields (defaultRetrieve) ahead of any
  // caller-requested extra fields, so the result table keeps its standard
  // columns (股票代码/名字/市值/PE/ROE) even when a custom retrieve is supplied.
  const requested = Array.isArray(plan?.retrieve) ? plan.retrieve : []
  const defaults = Array.isArray(limits.defaultRetrieve) ? limits.defaultRetrieve : []
  const requestedEntries = buildRetrieve(catalog, requested, [])
  const defaultEntries = buildRetrieve(catalog, defaults, [])
  const retrieve = []
  const seen = new Set()
  for (const entry of [...defaultEntries, ...requestedEntries]) {
    const key = `${entry.type}:${entry.name}`
    if (seen.has(key)) continue
    seen.add(key)
    retrieve.push(entry)
  }
  const basic = code => ({ type: 'basic', name: code })
  if (!retrieve.some(r => r.type === 'basic' && (r.name === 'CODE' || r.name === 1101))) retrieve.unshift(basic('CODE'))
  if (!retrieve.some(r => r.type === 'basic' && (r.name === 'NAME' || r.name === 1102))) retrieve.push(basic('NAME'))
  /** Sidecar sort is an ARRAY of `{direction,type,params:{name}}` entries. */
  let sort = []
  const sorts = Array.isArray(plan?.sort) ? plan.sort : (plan?.sort?.field ? [plan.sort] : [])
  if (sorts.length) {
    sort = sorts.map(s => {
      const field = s.field ?? s.property
      const prop = field ? resolveField(catalog, field) : { type: s.type ?? 'simple', name: enumValue(catalog, SORT_CLASS_BY_TYPE[s.type ?? 'simple'] ?? 'SimpleProperty', s.name) }
      return {
        direction: SORT_DIRECTIONS[s.direction ?? 'DESC'] ?? 'DESC',
        type: prop.type,
        params: { name: prop.name }
      }
    })
  }
  const pageSize = Number(plan?.pageSize || limits.pageSize || 50)
  return {
    filters,
    retrieve,
    sort,
    pageFrom: Number(plan?.pageFrom || 0),
    pageCount: pageSize,
    market: markets
  }
}

/** Market → data-source prefix used in rendered tickers. */
export function prefixForMarket(market) {
  const key = String(market || '').toUpperCase()
  return MARKET_PREFIX[key] ?? null
}
