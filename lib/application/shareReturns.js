/**
 * L2 shareholder-return build: composes the two halves behind one button.
 *
 * Both halves default to the Futu OpenD corporate-actions source (L3
 * shareholderReturn, source FUTU_API), which returns real quarterly dividends
 * AND quarterly buy-backs. Filing-text keyword extraction (L3 keywordMetrics,
 * source KEYWORD) is kept as the FALLBACK for buy-backs: it only runs when the
 * corporate-actions source produced no buy-back rows at all for the ticker.
 *
 * Each half is built and skipped independently: having stored buybacks must not
 * short-circuit the dividend build (and vice versa), and a failing buy-back
 * fetch must never take the dividend rows down with it.
 *
 * The window is expressed in QUARTERS (the panel's 季度数), not years.
 * @module lib/application/shareReturns
 */
import { createStore, closeStore } from '../infra/db/store.js'
import { normalizeTicker } from '../infra/base/util.js'
import { returnsFromStore } from '../infra/db/derivePersist.js'
import { build as buildDividends, forceBuild as forceBuildDividends } from '../domain/shareholderReturn/service.js'
import { build as buildKeywordMetrics, forceBuild as forceBuildKeywordMetrics } from '../domain/keywordMetrics/service.js'

/** Dividend rows come from the corporate-actions domain service. */
const DIVIDEND_CODE = 'DIVIDENDS_PAID'
/** Buyback rows come from corporate actions first, filing keywords as fallback. */
const BUYBACK_CODE = 'SHARE_BUYBACK'
/** Default metric set built by the shareholder-return button, in panel order. */
export const SHARE_RETURN_CODES = [DIVIDEND_CODE, BUYBACK_CODE]

/** Normalize the requested metric codes to the two supported halves. */
function wantedCodes(options) {
  const requested = Array.isArray(options.codes) && options.codes.length > 0
    ? options.codes
    : SHARE_RETURN_CODES
  const list = SHARE_RETURN_CODES.filter((code) => requested.includes(code))
  return list.length > 0 ? list : SHARE_RETURN_CODES
}

/** How many rows for one metric code are already stored, from any source. */
function storedCount(store, ticker, code) {
  return store.listMetricValues(ticker, { metricCodes: [code] }).length
}

/** Merge both halves into the per-period shape the views consume. */
function mergedRows(store, ticker, quarters) {
  const rows = returnsFromStore(store, ticker)
  return Number.isFinite(quarters) && quarters > 0 ? rows.slice(0, quarters) : rows
}

/** Requested window: quarters wins, years is only a backwards-compatible alias. */
function windowOf(options) {
  const quarters = Math.max(1, Number(options.quarters) || Math.max(1, Number(options.years) * 4 || 32))
  const years = Number(options.years) > 0 ? Math.max(1, Number(options.years)) : Math.max(1, Math.ceil(quarters / 4))
  return { quarters, years }
}

/**
 * Query stored shareholder returns (dividends + buybacks), never fetches.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{store?:any, quarters?:number, years?:number}} [options]
 */
export function queryShareReturns(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const ownStore = !options.store
  const store = options.store ?? createStore(config)
  try {
    const { quarters, years } = windowOf(options)
    const rows = mergedRows(store, ticker, quarters)
    return {
      ticker,
      market,
      rows,
      stored: rows.length > 0,
      periodCount: rows.length,
      quarters,
      years,
      codes: SHARE_RETURN_CODES,
      sources: { dividends: 'FUTU_API', buybacks: 'FUTU_API' },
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
 * @param {{force?:boolean, quarters?:number, years?:number, codes?:string[], download?:boolean, store?:any, fetcher?:Function}} [options]
 */
export async function shareReturns(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const force = options.force === true
  const { quarters, years } = windowOf(options)
  const codes = wantedCodes(options)
  const ownStore = !options.store
  const store = options.store ?? createStore(config)
  const warnings = []
  const skippedHalves = {}
  try {
    // Corporate actions fill whichever halves are missing, in a single fetch.
    try {
      const out = await (force ? forceBuildDividends : buildDividends)(config, ticker, {
        quarters,
        years,
        codes,
        store,
        fetcher: options.fetcher,
      })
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
    if (codes.includes(DIVIDEND_CODE)) {
      const count = storedCount(store, ticker, DIVIDEND_CODE)
      const skipped = skippedHalves.dividends === true && count > 0
      parts.dividends = {
        code: DIVIDEND_CODE,
        success: count > 0,
        skipped,
        rows: count,
        message: skipped
          ? ticker + '：本地已有 ' + count + ' 条股息数据，跳过构建'
          : (count > 0
            ? ticker + '：' + count + ' 个股息指标值（富途企业行动）'
            : ticker + '：未获得股息数据'),
      }
    }
    if (codes.includes(BUYBACK_CODE)) {
      const count = storedCount(store, ticker, BUYBACK_CODE)
      const skipped = skippedHalves.buybacks === true && count > 0
      const source = usedKeywordFallback ? '财报关键字兜底' : '富途企业行动'
      parts.buybacks = {
        code: BUYBACK_CODE,
        success: count > 0,
        skipped,
        rows: count,
        message: skipped
          ? ticker + '：本地已有 ' + count + ' 条回购数据，跳过构建'
          : (count > 0
            ? ticker + '：' + count + ' 个回购指标值（' + source + '）'
            : ticker + '：未获得回购数据'),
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
      years,
      codes,
      parts,
      rows,
      periodCount: rows.length,
      message: list.map((part) => part.message).filter(Boolean).join('；'),
      warnings,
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
