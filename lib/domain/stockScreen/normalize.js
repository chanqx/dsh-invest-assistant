/**
 * Stock-screen result normalization (L3): decode SDK value types into typed
 * values, rebound property keys, and re-attach market prefixes to stock codes.
 * Pure functions — no I/O.
 * @module lib/domain/stockScreen/normalize
 */

/** Market → futu data-source prefix. */
export const MARKET_PREFIX = { HK: 'HK', US: 'US', CN: 'SH', SH: 'SH', SZ: 'SZ', SG: 'SG' }

/** Numeric enum codes for basic properties. */
const BASIC_NAMES = { 1101: 'CODE', 1102: 'NAME', 1103: 'INDUSTRY' }

/** DSL type → catalog enum class name. */
const TYPE_CLASS = {
  basic: 'BasicProperty', simple: 'SimpleProperty', cumulative: 'CumulativeProperty',
  financial: 'FinancialProperty', indicator: 'Indicator', featured: 'FeaturedProperty',
  broker: 'BrokerProperty', option: 'OptionProperty', klineShape: 'KlineShapeProperty'
}

/** Human-friendly column labels for the commonly returned fields. */
export const FIELD_LABELS = {
  'basic.CODE': '股票代码',
  'basic.NAME': '名字',
  'basic.INDUSTRY': '行业',
  'simple.PRICE': '价格',
  'simple.MARKET_CAP': '市值',
  'simple.PE_TTM': 'PE',
  'simple.PB': '市净率',
  'financial.ROE': 'ROE',
  'cumulative.TURNOVER_RATIO': '换手率'
}

/** Display label for a normalized property key. */
export function fieldLabel(key) {
  return FIELD_LABELS[key] ?? String(key ?? '')
}

/** Look up an enum entry by numeric value or name in the factor catalog. */
function catalogEnum(catalog, type, rawName) {
  const className = TYPE_CLASS[type]
  const map = catalog?.catalog ?? catalog?.classes ?? {}
  const raw = map[className]
  const list = Array.isArray(raw?.enums) ? raw.enums : Array.isArray(raw) ? raw : []
  if (!list.length) return null
  return list.find(e => String(e.value) === String(rawName))
    ?? list.find(e => String(e.name).toUpperCase() === String(rawName).toUpperCase())
    ?? null
}

/** Direction used in market detection when the caller did not specify one. */
function inferMarket(code) {
  if (/^\d{5}$/.test(code)) return 'HK'
  if (/^\d{6}$/.test(code)) return 'CN'
  if (/^[A-Z][A-Z0-9.\-]{0,9}$/.test(code)) return 'US'
  return null
}

/**
 * Translate one SDK result row into `{ type, value, raw, enumName }`.
 * A declared but absent payload is `value:null` with `missing:true` — never a fake 0.
 */
export function decodeResult(result) {
  const raw = result && typeof result === 'object' ? result : {}
  const valueType = Number(raw.value_type || 0)
  let value = null
  let missing = false
  let type = 'unknown'
  if (valueType === 1) {
    type = 'string'
    if (Object.prototype.hasOwnProperty.call(raw, 'sval')) value = raw.sval
    else missing = true
  } else if (valueType === 2) {
    type = 'int64'
    if (Object.prototype.hasOwnProperty.call(raw, 'ival')) value = raw.ival
    else missing = true
  } else if (valueType === 3) {
    type = 'int64[]'
    if (Array.isArray(raw.aval)) value = raw.aval
    else missing = true
  } else if (valueType === 4) {
    type = 'double'
    if (Object.prototype.hasOwnProperty.call(raw, 'dval')) value = raw.dval
    else missing = true
  } else {
    missing = true
  }
  const out = { type, value, raw: { value_type: valueType } }
  for (const key of ['sval', 'ival', 'aval', 'dval', 'end_time', 'enum_type_name']) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) out.raw[key] = raw[key]
  }
  if (raw.enum_type_name) out.enumType = raw.enum_type_name
  if (raw.enum_name != null) out.enumName = raw.enum_name
  if (missing) out.missing = true
  return out
}

/**
 * Property key from `{type, property:{name}}`, e.g. `simple.PRICE`, `basic.CODE`.
 * Known basic codes map to readable names; unknown codes keep the numeric form.
 */
export function propertyKey(result, catalog) {
  const type = String(result?.type ?? '')
  const rawName = result?.property?.name
  let name = rawName
  if (type === 'basic' && BASIC_NAMES[rawName]) name = BASIC_NAMES[rawName]
  else if (catalog) {
    const hit = catalogEnum(catalog, type, rawName)
    if (hit?.name) name = hit.name
  }
  return type && name != null ? `${type}.${name}` : null
}

/**
 * Normalize a sidecar result document.
 *
 * @param {any} doc sidecar document: `{ lastPage, allCount, items:[{stock_id,results}] }`
 * @param {{market?:string|string[], prefixMarket?:string, warnings?:string[], catalog?:any}} [options]
 */
export function normalizeResult(doc, options = {}) {
  const warnings = Array.isArray(options.warnings) ? [...options.warnings] : []
  const declared = options.market || options.prefixMarket || null
  const markets = Array.isArray(declared) ? declared : declared ? [declared] : []
  const items = []
  const rawItems = Array.isArray(doc?.items) ? doc.items : []

  for (const row of rawItems) {
    const stockId = row?.stock_id != null ? String(row.stock_id) : null
    const values = {}
    const missing = []
    const flat = {}
    for (const result of Array.isArray(row?.results) ? row.results : []) {
      const key = propertyKey(result, options.catalog)
      if (!key) continue
      const decoded = decodeResult(result)
      values[key] = decoded
      flat[key] = decoded.value
      if (decoded.missing) missing.push(key)
    }
    const code = flat['basic.CODE'] != null ? String(flat['basic.CODE']) : null
    let market = markets[0] || null
    if (!market && code) market = inferMarket(code)
    let prefixed = null
    if (code && market && MARKET_PREFIX[market.toUpperCase()]) {
      prefixed = `${MARKET_PREFIX[market.toUpperCase()]}.${code}`
    } else if (code && !market) {
      warnings.push(`未指定市场，无法确定 ${code} 的行情前缀`)
    }
    items.push({
      stockId,
      code,
      ticker: prefixed || code,
      market: market ? String(market).toUpperCase() : null,
      prefixedCode: prefixed,
      name: flat['basic.NAME'] != null ? String(flat['basic.NAME']) : null,
      values,
      missing
    })
  }
  return {
    lastPage: Boolean(doc?.lastPage),
    allCount: Number(doc?.allCount || 0),
    count: items.length,
    items,
    warnings
  }
}

/**
 * Inject the default retrieve fields when no `retrieve` was supplied. The sidecar
 * returns only `stock_id` otherwise, so CODE/NAME must be forced in.
 * @param {any} request DSL request (mutated copy)
 * @param {string[]} defaultRetrieve
 */
export function ensureRetrieve(request, defaultRetrieve) {
  const next = { ...(request || {}) }
  const list = Array.isArray(next.retrieve) ? [...next.retrieve] : []
  if (list.length === 0 && Array.isArray(defaultRetrieve) && defaultRetrieve.length) {
    next.retrieve = [...defaultRetrieve]
    next.retrieveInjected = true
  }
  return next
}
