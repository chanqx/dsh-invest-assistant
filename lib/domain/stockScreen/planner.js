/**
 * Natural-language → stock-screen DSL planner (L3), deterministic phase 1.
 *
 * Uses the cached factor catalog to recognize market, well-known filter phrases
 * and ranking intents. Any ambiguous phrase is recorded as an `unresolved`
 * note and surfaced to the caller instead of guessing. A later phase can swap
 * in an LLM planner behind the same `{ plan, notes }` contract.
 *
 * IMPORTANT (futu get_stock_screen contract): every numeric bound is a RAW
 * value in the field's base unit — market cap in 元, price in 元/share,
 * percentages as a fraction (5% → 0.05). OpenD applies the display multiplier.
 * So "市值大于100亿" must become `lower: 10000000000`, never `lower: 100`
 * plus a unit hint. Magnitude suffixes (万亿/亿/万/千/billion/...) are expanded
 * here; unknown magnitudes are surfaced as unresolved instead of guessed.
 * @module lib/domain/stockScreen/planner
 */
import { normalizeMarkets } from './buildRequest.js'

const MARKET_WORDS = {
  HK: ['港股', '香港', 'hk', 'hkex'], US: ['美股', '美国', 'us', 'usa', 'nasdaq', 'nyse'],
  CN: ['a股', '沪深', 'a-share', 'ashare', 'cn', 'china'], SG: ['新加坡', 'sg']
}
// `property` fields take raw values in base units; `percent: true` means a
// written "20%" / "20" is converted to the fraction 0.20 for the SDK.
const FAMOUS_FILTERS = [
  { words: ['市值', 'market cap'], type: 'simple', property: 'simple.MARKET_CAP', skipForSort: true },
  { words: ['成交额', 'turnover'], type: 'cumulative', property: 'cumulative.AVG_TURNOVER' },
  { words: ['换手率', 'turnover rate'], type: 'cumulative', property: 'cumulative.TURNOVER_RATIO', percent: true },
  { words: ['市盈率', 'pe ttm', 'pe'], type: 'simple', property: 'simple.PE_TTM' },
  { words: ['市净率', 'pb ttm', 'pb'], type: 'simple', property: 'simple.PB' },
  { words: ['涨幅', '涨跌幅'], type: 'simple', property: 'simple.PRICE_CHANGE_RATE', percent: true },
  { words: ['股息率', 'dividend yield'], type: 'simple', property: 'simple.DIVIDEND_RATIO', percent: true },
  { words: ['价格', '股价', 'price'], type: 'simple', property: 'simple.PRICE' },
  { words: ['成交量', 'volume'], type: 'cumulative', property: 'cumulative.AVG_VOLUME' }
]

const MAGNITUDES = [
  [/^万亿$/, 1e12], [/^(兆|trillion|t)$/i, 1e12],
  [/^亿$/, 1e8], [/^(billion|bn|b)$/i, 1e9],
  [/^万$/, 1e4], [/^(million|mn|m)$/i, 1e6],
  [/^千$/, 1e3], [/^(thousand|k)$/i, 1e3],
  [/^百$/, 1e2]
]

function includes(text, word) {
  const needle = word.toLowerCase()
  const hay = text.toLowerCase()
  // Token-boundary matching is only for short ASCII abbreviations (pe/pb/t/b)
  // to avoid substring false positives. Chinese words are always substrings —
  // splitting on non-word chars keeps whole Chinese runs in one token, so a
  // token check would wrongly miss 2-char words like 市值 inside 港股市值.
  if (/^[a-z0-9.\- ]+$/.test(needle) && needle.length <= 3) {
    return hay.split(/[^a-z0-9.\-]+/).includes(needle)
  }
  return hay.includes(needle)
}

/** Expand a magnitude suffix (亿/万/B/...) into a raw multiplier. */
function magnitudeOf(suffix) {
  if (!suffix) return 1
  for (const [re, factor] of MAGNITUDES) if (re.test(suffix)) return factor
  return null
}

/**
 * Find the numeric bound(s) associated with a keyword.
 * Looks first in the text right after the keyword ("市值大于100亿"), then in
 * the text right before it ("100亿市值以上"). Supports a single value and a
 * simple "N到M" / "N~M" range.
 * @returns {{lower:number, upper:number|null, raw:string}|null}
 */
function findThreshold(text, keyword) {
  const lower = text.toLowerCase()
  const idx = lower.indexOf(keyword.toLowerCase())
  if (idx < 0) return null
  const after = text.slice(idx + keyword.length, idx + keyword.length + 40)
  const before = text.slice(Math.max(0, idx - 40), idx)
  const pattern = /(-?\d[\d,]*(?:\.\d+)?)\s*(万亿|亿|万|千|百|trillion|billion|thousand|million|bn|mn|[tkbm])?/gi
  const windows = [after, before]
  for (const window of windows) {
    pattern.lastIndex = 0
    const first = pattern.exec(window)
    if (!first) continue
    const factor = magnitudeOf(first[2])
    if (factor == null) return { unresolved: `无法识别数量单位 "${first[2]}"（请用 亿/万/千 或 billion/million）` }
    const value = Number(first[1].replace(/,/g, '')) * factor
    // "N到M" / "N~M" / "N-M" range — only when the upper bound follows the
    // first value directly (avoid picking up an unrelated later number).
    const rest = window.slice(first.index + first[0].length)
    const rangeMatch = rest.match(/^\s*(?:到|至|~|-|—)\s*(-?\d[\d,]*(?:\.\d+)?)\s*(万亿|亿|万|千|百|trillion|billion|thousand|million|bn|mn|[tkbm])?/i)
    let upper = null
    if (rangeMatch) {
      const upperFactor = magnitudeOf(rangeMatch[2] || first[2])
      if (upperFactor == null) return { unresolved: `无法识别数量单位 "${rangeMatch[2]}"` }
      upper = Number(rangeMatch[1].replace(/,/g, '')) * upperFactor
    }
    return { lower: value, upper, raw: first[0].trim() }
  }
  return null
}

/**
 * Plan a screen query from a natural-language description.
 * @param {any} catalog
 * @param {string} text
 * @param {{defaultMarket?:string|string[]}} defaults
 * @returns {{plan:any, notes:string[], unresolved:string[]}}
 */
export function planScreen(catalog, text, defaults = {}) {
  const raw = String(text ?? '')
  const notes = []
  const unresolved = []
  const plan = { market: null, filters: [], retrieve: [], sort: null }
  const markets = []
  for (const [name, words] of Object.entries(MARKET_WORDS)) {
    if (words.some(w => includes(raw, w))) markets.push(name)
  }
  plan.market = markets.length ? markets : (defaults.defaultMarket ?? 'HK')

  for (const spec of FAMOUS_FILTERS) {
    if (!spec.words.some(w => includes(raw, w))) continue
    // "市值最大/最小的N只" is a ranking intent, not a market-cap bound. The
    // sort detector below handles it; a threshold search would otherwise pick
    // up the "N" (count) and create a bogus ≥N 元 filter.
    if (spec.skipForSort && /(?:市值|market\s*cap).*(?:最大|最高|最小|最低|降序|升序|从高到低|从低到高)/i.test(raw)) continue
    const found = findThreshold(raw, spec.words[0])
    if (!found) {
      unresolved.push(`提到"${spec.words[0]}"但未识别阈值，请用"≥N / >N / 大于N / 超过N / 小于N"表述`)
      continue
    }
    if (found.unresolved) {
      unresolved.push(`${spec.words[0]}: ${found.unresolved}`)
      continue
    }
    const below = /小于|低于|少于|不超过|below|under|less than/i.test(raw)
    // Percent fields expect a fraction; a bare "20" for 换手率/涨幅 means 20%.
    const toSdk = n => n == null ? null : (spec.percent && n > 1 ? n / 100 : n)
    const upperCandidate = found.upper != null ? found.upper : (below ? found.lower : null)
    const lowerCandidate = found.upper != null ? found.lower : (below ? null : found.lower)
    plan.filters.push({
      type: spec.type || 'simple',
      property: spec.property,
      lower: toSdk(lowerCandidate),
      upper: toSdk(upperCandidate),
      lowerIncluded: lowerCandidate != null,
      upperIncluded: upperCandidate != null
    })
    notes.push(
      `识别筛选: ${spec.words[0]} ${found.upper != null ? `${found.raw} 区间` : `${below ? '<=' : '>='} ${found.raw}`}` +
      ` → SDK ${spec.property.split('.')[1]} ${plan.filters.at(-1).lower ?? ''}${plan.filters.at(-1).upper != null ? `~${plan.filters.at(-1).upper}` : ''}`
    )
  }

  if (/市值.*(最大|最高|降序|从高到低)|(?:top|highest).*cap/i.test(raw)) {
    plan.sort = { field: 'simple.MARKET_CAP', direction: 'DESC' }
    notes.push('识别排序: 市值降序')
  } else if (/市值.*(最小|最低|升序|从低到高)/i.test(raw)) {
    plan.sort = { field: 'simple.MARKET_CAP', direction: 'ASC' }
    notes.push('识别排序: 市值升序')
  } else if (/涨幅.*(最大|最高|降序)|(?:top|highest).*gain/i.test(raw)) {
    plan.sort = { field: 'simple.PRICE_CHANGE_RATE', direction: 'DESC' }
    notes.push('识别排序: 涨幅降序')
  } else if (/价格.*(最高|降序)|(?:top|highest).*price/i.test(raw)) {
    plan.sort = { field: 'simple.PRICE', direction: 'DESC' }
    notes.push('识别排序: 价格降序')
  }

  if (!plan.filters.length && !plan.sort) {
    unresolved.push('未识别任何筛选条件；请用自然语言描述指标和阈值，或显式给出 filters')
  }
  return { plan, notes, unresolved }
}
