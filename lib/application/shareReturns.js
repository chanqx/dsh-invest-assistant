/**
 * L2 shareholder-return build: composes TWO domain services behind one button.
 *
 * The two halves of shareholder return have different sources of truth:
 *   - dividends  -> L3 shareholderReturn (Futu OpenD corporate actions, source FUTU_API)
 *   - buybacks   -> L3 keywordMetrics (filing text extraction, source KEYWORD),
 *                   because the Futu buy-back endpoint returns no records.
 *
 * Each half is built and skipped independently: having stored buybacks must not
 * short-circuit the dividend build (and vice versa).
 * @module lib/application/shareReturns
 */
import { createStore, closeStore } from '../infra/db/store.js'
import { normalizeTicker } from '../infra/base/util.js'
import { returnsFromStore } from '../infra/db/derivePersist.js'
import { build as buildDividends, forceBuild as forceBuildDividends } from '../domain/shareholderReturn/service.js'
import { build as buildKeywordMetrics, forceBuild as forceBuildKeywordMetrics } from '../domain/keywordMetrics/service.js'

/** Dividend rows come from the corporate-actions domain service. */
const DIVIDEND_CODE = 'DIVIDENDS_PAID'
/** Buyback rows come from filing-text keyword extraction. */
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
function mergedRows(store, ticker, years) {
  const rows = returnsFromStore(store, ticker)
  return Number.isFinite(years) && years > 0 ? rows.slice(0, years) : rows
}

/**
 * Query stored shareholder returns (dividends + buybacks), never fetches.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{store?:any, years?:number}} [options]
 */
export function queryShareReturns(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const ownStore = !options.store
  const store = options.store ?? createStore(config)
  try {
    const rows = mergedRows(store, ticker, options.years)
    return {
      ticker,
      market,
      rows,
      stored: rows.length > 0,
      periodCount: rows.length,
      codes: SHARE_RETURN_CODES,
      sources: { dividends: 'FUTU_API', buybacks: 'KEYWORD' },
    }
  } finally {
    if (ownStore) closeStore(store)
  }
}

/**
 * Build shareholder returns, one half at a time.
 *
 * A half is skipped when it already has stored rows and `force` is false; when
 * it must run, the force variant of that domain build is used so a rebuild of
 * dividends never disturbs stored buybacks and vice versa.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{force?:boolean, years?:number, codes?:string[], download?:boolean, store?:any, fetcher?:Function}} [options]
 */
export async function shareReturns(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const force = options.force === true
  const years = Math.max(1, Number(options.years) || 8)
  const codes = wantedCodes(options)
  const ownStore = !options.store
  const store = options.store ?? createStore(config)
  const warnings = []
  const parts = {}
  try {
    if (codes.includes(DIVIDEND_CODE)) {
      const before = storedCount(store, ticker, DIVIDEND_CODE)
      if (!force && before > 0) {
        parts.dividends = { code: DIVIDEND_CODE, success: true, skipped: true, rows: 0, message: ticker + '：本地已有 ' + before + ' 条股息数据，跳过构建' }
      } else {
        try {
          const out = await (force ? forceBuildDividends : buildDividends)(config, ticker, { years, store, fetcher: options.fetcher })
          parts.dividends = { code: DIVIDEND_CODE, success: out.success !== false, skipped: out.skipped === true, rows: out.rows?.length ?? 0, message: out.message ?? '' }
          if (Array.isArray(out.warnings)) warnings.push(...out.warnings)
        } catch (err) {
          parts.dividends = { code: DIVIDEND_CODE, success: false, skipped: false, rows: 0, message: ticker + ' 股息构建失败: ' + String(err?.message ?? err) }
        }
      }
    }
    if (codes.includes(BUYBACK_CODE)) {
      const before = storedCount(store, ticker, BUYBACK_CODE)
      if (!force && before > 0) {
        parts.buybacks = { code: BUYBACK_CODE, success: true, skipped: true, rows: 0, message: ticker + '：本地已有 ' + before + ' 条回购数据，跳过构建' }
      } else {
        const arg = { codes: [BUYBACK_CODE], download: options.download, store }
        try {
          const out = await (force ? forceBuildKeywordMetrics : buildKeywordMetrics)(config, ticker, arg)
          parts.buybacks = { code: BUYBACK_CODE, success: out.success !== false, skipped: out.skipped === true, rows: out.rows?.length ?? 0, message: out.message ?? '' }
          if (Array.isArray(out.warnings)) warnings.push(...out.warnings)
        } catch (err) {
          parts.buybacks = { code: BUYBACK_CODE, success: false, skipped: false, rows: 0, message: ticker + ' 回购构建失败: ' + String(err?.message ?? err) }
        }
      }
    }

    const list = Object.values(parts)
    const success = list.some((part) => part.success === true)
    const skipped = list.length > 0 && list.every((part) => part.skipped === true)
    const rows = mergedRows(store, ticker, years)
    return {
      ticker,
      market,
      success,
      skipped,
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
