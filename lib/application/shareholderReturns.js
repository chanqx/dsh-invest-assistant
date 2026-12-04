/**
 * L2 shareholder-return build: composes the two halves behind one button.
 *
 * Both halves default to East Money's datacenter (L3 shareholderReturn, source
 * EASTMONEY), which returns real quarterly dividends AND quarterly buy-backs;
 * setting `sources.shareholderReturns.provider` to futu switches them to OpenD's
 * corporate-action announcements. Filing-text keyword extraction (L3
 * keywordMetrics, source KEYWORD) is kept as the FALLBACK for buy-backs: it only
 * runs when the corporate-actions source produced no buy-back rows at all for
 * the ticker.
 *
 * Each half is built and skipped independently: having stored buybacks must not
 * short-circuit the dividend build (and vice versa), and a failing buy-back
 * fetch must never take the dividend rows down with it.
 *
 * The window is expressed in QUARTERS (the panel's 季度数) only.
 * @module lib/application/shareholderReturns
 */
import { createStore, closeStore } from '../infra/db/store.js'
import { normalizeTicker } from '../infra/base/util.js'
import { returnsFromStore } from '../infra/db/derivePersist.js'
import { build as buildDividends, forceBuild as forceBuildDividends } from '../domain/shareholderReturn/service.js'
import {
  build as buildKeywordMetrics,
  forceBuild as forceBuildKeywordMetrics
} from '../domain/keywordMetrics/service.js'

/** Dividend rows come from the corporate-actions domain service. */
const DIVIDEND_CODE = 'DIVIDENDS_PAID'
/** Buyback rows come from corporate actions first, filing keywords as fallback. */
const BUYBACK_CODE = 'SHARE_BUYBACK'
/** Default metric set built by the shareholder-return button, in panel order. */
export const SHARE_RETURN_CODES = [DIVIDEND_CODE, BUYBACK_CODE]

/** Normalize the requested metric codes to the two supported halves. */
function wantedCodes(options) {
  const requested = Array.isArray(options.codes) && options.codes.length > 0 ? options.codes : SHARE_RETURN_CODES
  const list = SHARE_RETURN_CODES.filter((code) => requested.includes(code))
  return list.length > 0 ? list : SHARE_RETURN_CODES
}

/** User-facing label for the provider that answered the corporate-actions fetch. */
function labelOf(provider) {
  return provider === 'futu' ? '富途企业行动' : '东方财富'
}

/** Provider id -> `source` stamp the rows of that provider carry in fin.db. */
function sourceOf(provider) {
  if (provider === 'futu') return 'FUTU_API'
  if (provider === 'eastmoney') return 'EASTMONEY'
  return null
}

/**
 * How many rows for one metric code are already stored. Without `source` this
 * counts every provider, which is what "is this half already built" asks; with
 * a source it counts only the rows the answering provider is responsible for,
 * so stale rows of a previous provider are never reported as this run's output.
 */
function storedCount(store, ticker, code, source) {
  const rows = store.listMetricValues(ticker, { metricCodes: [code] })
  return source ? rows.filter((row) => row.source === source).length : rows.length
}

/** Merge both halves into the per-period shape the views consume. */
function mergedRows(store, ticker, quarters) {
  const rows = returnsFromStore(store, ticker)
  return Number.isFinite(quarters) && quarters > 0 ? rows.slice(0, quarters) : rows
}

/**
 * Requested window in QUARTERS. This is the only unit the panel speaks, so no
 * year count is accepted (or passed down) any more.
 * @param {{quarters?:number}} options
 */
function windowOf(options) {
  return { quarters: Math.max(1, Number(options.quarters) || 32) }
}

/**
 * Query stored shareholder returns (dividends + buybacks), never fetches.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{store?:any, quarters?:number}} [options]
 */
export function queryShareReturns(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const ownStore = !options.store
  const store = options.store ?? createStore(config)
  try {
    const { quarters } = windowOf(options)
    const rows = mergedRows(store, ticker, quarters)
    return {
      ticker,
      market,
      rows,
      stored: rows.length > 0,
      periodCount: rows.length,
      quarters,
      codes: SHARE_RETURN_CODES,
      // Stored rows carry their own source (FUTU_API / EASTMONEY / KEYWORD).
      sources: { dividends: 'FUTU_API|EASTMONEY', buybacks: 'FUTU_API|EASTMONEY|KEYWORD' }
    }
  } finally {
    if (ownStore) closeStore(store)
  }
}

/**
 * Build shareholder returns, one half at a time.
 *
 * A half is skipped when it already has stored rows and `force` is false. The
 * corporate-actions build produces dividends and buy-backs in one fetch; the
 * keyword fallback is only entered when that left the buy-back half empty.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{force?:boolean, quarters?:number, codes?:string[], download?:boolean, store?:any, fetcher?:Function}} [options]
 */
export async function shareReturns(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const force = options.force === true
  const { quarters } = windowOf(options)
  const codes = wantedCodes(options)
  const ownStore = !options.store
  const store = options.store ?? createStore(config)
  const warnings = []
  const skippedHalves = {}
  // Provider actually used by the corporate-actions dispatcher (futu | eastmoney).
  let provider = null
  try {
    // Corporate actions fill whichever halves are missing, in a single fetch.
    try {
      const out = await (force ? forceBuildDividends : buildDividends)(config, ticker, {
        quarters,
        codes,
        store,
        fetcher: options.fetcher
      })
      provider = out.provider ?? null
      if (Array.isArray(out.warnings)) warnings.push(...out.warnings)
      for (const [half, part] of Object.entries(out.parts ?? {})) {
        if (part?.skipped === true) skippedHalves[half] = true
      }
    } catch (err) {
      warnings.push(String(err?.message ?? err))
    }

    // Buy-back fallback: only when corporate actions stored nothing for it.
    let usedKeywordFallback = false
    if (codes.includes(BUYBACK_CODE) && storedCount(store, ticker, BUYBACK_CODE) === 0) {
      const arg = { codes: [BUYBACK_CODE], download: options.download, store }
      try {
        await (force ? forceBuildKeywordMetrics : buildKeywordMetrics)(config, ticker, arg)
        usedKeywordFallback = storedCount(store, ticker, BUYBACK_CODE) > 0
      } catch (err) {
        warnings.push(String(err?.message ?? err))
      }
    }

    const parts = {}
    // Rows are counted twice: `count` asks "does this half have data at all"
    // (build / skip decisions keep working), `mine` asks "did the provider that
    // just answered produce any of it". A half the provider cannot fill (Futu
    // has no dividend announcements for a non-paying company) must not be
    // reported as the provider's output just because older rows of the other
    // source are still in the store.
    const ownSource = sourceOf(provider)
    if (codes.includes(DIVIDEND_CODE)) {
      const count = storedCount(store, ticker, DIVIDEND_CODE)
      const mine = storedCount(store, ticker, DIVIDEND_CODE, ownSource)
      const skipped = skippedHalves.dividends === true && count > 0
      parts.dividends = {
        code: DIVIDEND_CODE,
        success: count > 0,
        skipped,
        rows: count,
        message: skipped
          ? ticker + '：本地已有 ' + count + ' 条股息数据，跳过构建'
          : !provider
            ? count > 0
              ? ticker + '：本次采集失败，本地保留 ' + count + ' 条股息数据'
              : ticker + '：未获得股息数据'
            : mine > 0
              ? ticker + '：' + mine + ' 个股息指标值（' + labelOf(provider) + '）'
              : count > 0
                ? ticker + '：' + labelOf(provider) + '未返回股息记录（本地保留 ' + count + ' 条其他来源的股息数据）'
                : ticker + '：' + labelOf(provider) + '未返回股息记录'
      }
    }
    if (codes.includes(BUYBACK_CODE)) {
      const count = storedCount(store, ticker, BUYBACK_CODE)
      // The keyword fallback stamps its rows KEYWORD, not FUTU_API/EASTMONEY.
      const buybackSource = usedKeywordFallback ? 'KEYWORD' : ownSource
      const mine = storedCount(store, ticker, BUYBACK_CODE, buybackSource)
      const skipped = skippedHalves.buybacks === true && count > 0
      const label = usedKeywordFallback ? '财报关键字兜底' : labelOf(provider)
      parts.buybacks = {
        code: BUYBACK_CODE,
        success: count > 0,
        skipped,
        rows: count,
        message: skipped
          ? ticker + '：本地已有 ' + count + ' 条回购数据，跳过构建'
          : !provider
            ? count > 0
              ? ticker + '：本次采集失败，本地保留 ' + count + ' 条回购数据'
              : ticker + '：未获得回购数据'
            : mine > 0
              ? ticker + '：' + mine + ' 个回购指标值（' + label + '）'
              : count > 0
                ? ticker + '：' + label + '未返回回购记录（本地保留 ' + count + ' 条其他来源的回购数据）'
                : ticker + '：' + label + '未返回回购记录'
      }
    }

    const list = Object.values(parts)
    const rows = mergedRows(store, ticker, quarters)
    return {
      ticker,
      market,
      success: list.some((part) => part.success === true),
      skipped: list.length > 0 && list.every((part) => part.skipped === true),
      quarters,
      codes,
      parts,
      rows,
      periodCount: rows.length,
      message: list
        .map((part) => part.message)
        .filter(Boolean)
        .join('；'),
      warnings
    }
  } finally {
    if (ownStore) await closeStore(store)
  }
}

/** Build wrapper, mirroring the other application entry points. */
export function buildShareReturns(config, inputTicker, options = {}) {
  return shareReturns(config, inputTicker, options)
}

/** Force rebuild of both halves. */
export function forceBuildShareReturns(config, inputTicker, options = {}) {
  return shareReturns(config, inputTicker, { ...options, force: true })
}
