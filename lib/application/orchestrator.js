/**
 * L2 application: business orchestrator.
 *
 * One entry point per business capability the interaction layer asks for. It
 * owns every decision to fetch or refresh data and delegates the actual work to
 * the L3 domain services (statement / shareholderReturn / segment / filing /
 * keywordMetrics),
 * so that views and API handlers never call a build path directly.
 * @module lib/application/orchestrator
 */
import { createStore, closeStore } from '../infra/db/store.js'
import { naturalLabel, normalizeTicker, parsePeriod } from '../infra/base/util.js'
import * as statement from '../domain/statement/service.js'
import * as shareholderReturn from '../domain/shareholderReturn/service.js'
import * as segment from '../domain/segment/service.js'
import * as filing from '../domain/filing/service.js'
import * as keywordMetrics from '../domain/keywordMetrics/service.js'
import { runDcfWithLiveFx, fetchFxRate, runDcf } from './dcf.js'

/** Minimum periods before a ticker is considered usable from the local store. */
function threshold(config) {
  return config?.query?.autoBackfillThreshold ?? 4
}

/* ------------------------------------------------------------------ *
 * Statement (three-statement) data
 * ------------------------------------------------------------------ */

/**
 * Statement query: read fin.db only, never fetches.
 */
export function queryStatements(config, inputTicker, options = {}) {
  return statement.query(config, inputTicker, options)
}

/**
 * Statement build: fill only what is missing. An explicit period range keeps
 * the request narrow so a build never re-fetches more history than needed.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{periods?:number, startPeriod?:string, endPeriod?:string, store?:any, force?:boolean, fetcher?:Function, withSegments?:boolean}} [options]
 */
export async function buildStatements(config, inputTicker, options = {}) {
  const { ticker } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const warnings = []
  try {
    const result = await statement.build(config, ticker, {
      periods: options.periods,
      startPeriod: options.startPeriod,
      endPeriod: options.endPeriod,
      force: options.force,
      fetcher: options.fetcher,
      store,
    })
    warnings.push(...(result.warnings ?? []))
    if (!result.success) return { ...result, warnings }
    if (options.withSegments !== false) {
      const seg = await bestEffortSegments(config, ticker, store)
      warnings.push(...seg.warnings)
    }
    return { ...result, warnings }
  } finally {
    if (ownStore) await closeStore(store)
  }
}

/**
 * Statement force build: always re-fetch, and require an explicit period range
 * so the operator states how much history to regenerate.
 */
export async function forceBuildStatements(config, inputTicker, options = {}) {
  const { ticker } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const warnings = []
  try {
    const result = await statement.forceBuild(config, ticker, {
      periods: options.periods,
      startPeriod: options.startPeriod,
      endPeriod: options.endPeriod,
      fetcher: options.fetcher,
      store,
    })
    warnings.push(...(result.warnings ?? []))
    if (result.success && options.withSegments !== false) {
      const seg = await bestEffortSegments(config, ticker, store)
      warnings.push(...seg.warnings)
    }
    return { ...result, warnings }
  } finally {
    if (ownStore) await closeStore(store)
  }
}

/** Legacy alias used by the plugin tool and CLI: build three statements. */
export async function build(config, inputTicker, options = {}) {
  return buildStatements(config, inputTicker, options)
}

/**
 * Ensure the ticker has the configured minimum number of periods locally.
 * @returns {Promise<{backfilled:boolean, periodCount:number, warnings:string[]}>}
 */
export async function ensureData(config, ticker, store) {
  const count = store.countDistinctPeriods(ticker)
  if (count >= threshold(config)) return { backfilled: false, periodCount: count, warnings: [] }
  const result = await buildStatements(config, ticker, { store, withSegments: false })
  return { backfilled: result.success, periodCount: result.periodCount, warnings: result.warnings ?? [], result }
}

/** Legacy alias (older call sites used ensureBackfill). */
export const ensureBackfill = ensureData

/**
 * Ensure specific metric/period combinations exist, building once when any are missing.
 * @param {{config:any, ticker:string, store:any, codes:string[], periods:string[], periodsToFetch?:number}} options
 * @returns {Promise<{built:boolean, missing:number, result?:any}>}
 */
export async function ensureMetricCoverage(options) {
  const { config, ticker, store, codes, periods } = options
  const rows = store.listMetricValues(ticker)
  const present = new Set(rows.map((r) => r.metric_code + '|' + r.fiscal_period))
  const missing = []
  for (const code of codes || []) {
    for (const period of periods || []) {
      if (!present.has(code + '|' + period)) missing.push(code + '|' + period)
    }
  }
  if (!missing.length) return { built: false, missing: 0 }
  const result = await buildStatements(config, ticker, {
    store,
    periods: Math.max(Number(options.periodsToFetch) || 8, config.query?.maxPeriods ?? 16),
  })
  return { built: !!result.success, missing: missing.length, result }
}

/**
 * Full refresh used by explicit "build" requests (tool / API / CLI).
 *
 * A forced refresh always carries an explicit window: the statement domain
 * refuses an unbounded force build, so when the caller only states a period
 * count we translate it into [startPeriod, endPeriod] ending at the newest
 * stored period. That keeps the regenerated slice of history bounded.
 */
export async function refreshAll(config, ticker, options = {}) {
  const periods = Math.max(Number(options.periods) || 16, config.query?.maxPeriods ?? 16)
  const force = options.force === true
  const range = force ? windowFor(config, ticker, { periods, store: options.store, startPeriod: options.startPeriod, endPeriod: options.endPeriod }) : {}
  return buildStatements(config, ticker, {
    periods,
    withSegments: options.withSegments !== false,
    // force=true bypasses every local cache / short-circuit so the request
    // re-fetches upstream data even when fin.db already holds rows.
    force,
    startPeriod: range.startPeriod,
    endPeriod: range.endPeriod,
    store: options.store,
  })
}

/**
 * Translate "the last N periods" into an explicit [startPeriod, endPeriod]
 * window anchored on the newest stored period (or the current quarter).
 * @param {{periods:number, store?:any, startPeriod?:string, endPeriod?:string}} options
 */
function windowFor(config, inputTicker, options) {
  if (options.startPeriod || options.endPeriod) {
    return { startPeriod: options.startPeriod, endPeriod: options.endPeriod }
  }
  const { ticker } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  try {
    const stored = store.listPeriods(ticker).filter((p) => parsePeriod(p))
    const endPeriod = stored.length
      ? stored.sort((a, b) => quarterIndex(a) - quarterIndex(b))[stored.length - 1]
      : naturalLabel(new Date().toISOString()) ?? `${new Date().getUTCFullYear()}Q4`
    const startIdx = quarterIndex(endPeriod) - (Math.max(1, options.periods) - 1)
    return { startPeriod: labelFromIndex(startIdx), endPeriod }
  } finally {
    // Same trick as the sync domain queries: closeStore() already swallows the
    // rejection of MysqlStore.close(), so a sync caller can drop the promise.
    if (ownStore) closeStore(store)
  }
}

/** Absolute quarter ordinal for a period label (fiscal year counts as its Q4). */
function quarterIndex(period) {
  const p = parsePeriod(period)
  if (!p) return Number.NaN
  return p.year * 4 + (p.fy ? 3 : p.quarter - 1)
}

/** Quarter label for an absolute quarter ordinal. */
function labelFromIndex(index) {
  return `${Math.floor(index / 4)}Q${(((index % 4) + 4) % 4) + 1}`
}

/* ------------------------------------------------------------------ *
 * Shareholder returns
 * ------------------------------------------------------------------ */

/** Shareholder-return query: fin.db only. */
export function queryShareholderReturns(config, inputTicker, options = {}) {
  return shareholderReturn.query(config, inputTicker, options)
}

/** Shareholder-return build: reuse stored rows, else fetch corporate actions. */
export async function buildShareholderReturns(config, inputTicker, options = {}) {
  return shareholderReturn.build(config, inputTicker, options)
}

/** Shareholder-return force build: always re-fetch corporate actions. */
export async function forceBuildShareholderReturns(config, inputTicker, options = {}) {
  return shareholderReturn.forceBuild(config, inputTicker, options)
}

/* ------------------------------------------------------------------ *
 * Segments
 * ------------------------------------------------------------------ */

/** Segment query: fin.db only. */
export function querySegments(config, inputTicker, options = {}) {
  return segment.query(config, inputTicker, options)
}

/** Segment build: reuse stored segments, else parse filings (downloading if absent). */
export async function buildSegments(config, inputTicker, options = {}) {
  return segment.build(config, inputTicker, options)
}

/** Segment force build: always re-parse filings. */
export async function forceBuildSegments(config, inputTicker, options = {}) {
  return segment.forceBuild(config, inputTicker, options)
}

/**
 * Ensure segment data exists, extracting and persisting it when the store is empty.
 * @returns {Promise<{built:boolean, result?:any}>}
 */
export async function ensureSegmentData(config, ticker, store, options = {}) {
  const segments = store.listSegments(ticker)
  const values = store.listSegmentValues(ticker)
  if (!options.force && segments.length && values.length) return { built: false }
  const result = await segment.build(config, ticker, { store, force: options.force === true })
  return { built: !!result.success, result }
}

/* ------------------------------------------------------------------ *
 * Key metrics (non-statement figures extracted from filing text)
 * ------------------------------------------------------------------ */

/**
 * Stored key metrics only; never fetches or re-extracts.
 * @param {string[]} codes metric codes first, e.g. ['ICS_CAPEX']
 */
export function queryKeyMetrics(config, codes, inputTicker, options = {}) {
  return keywordMetrics.query(config, inputTicker, withCodes(codes, options))
}

/**
 * Extract key metrics, downloading filings first when none are on disk.
 * @param {string[]} codes metric codes first, e.g. ['DIVIDENDS_PAID', 'SHARE_BUYBACK']
 */
export function buildKeyMetrics(config, codes, inputTicker, options = {}) {
  return keywordMetrics.build(config, inputTicker, withCodes(codes, options))
}

/**
 * Force extraction: replaces the previously stored KEYWORD rows.
 * @param {string[]} codes metric codes first, e.g. ['ICS_CAPEX']
 */
export function forceBuildKeyMetrics(config, codes, inputTicker, options = {}) {
  return keywordMetrics.forceBuild(config, inputTicker, withCodes(codes, options))
}

/** Metric codes are the first business argument; normalise them into options.codes. */
function withCodes(codes, options) {
  const list = (Array.isArray(codes) ? codes : [codes]).filter((c) => typeof c === 'string' && c)
  return list.length > 0 ? { ...options, codes: list } : options
}

/* ------------------------------------------------------------------ *
 * Filings
 * ------------------------------------------------------------------ */

/** Filing lookup on disk only; never downloads. */
export function queryFilings(config, inputTicker, options = {}) {
  return filing.query(config, inputTicker, options)
}

/**
 * Download filings, optionally rebuilding the three statements from the files
 * that landed on disk. Chaining download-then-build is business sequencing, so
 * it belongs here in L2 rather than inside the two domain services.
 * @param {{types?:string|string[], startYear?:number, endYear?:number, source?:string, build?:boolean, periods?:number, startPeriod?:string, endPeriod?:string, withSegments?:boolean, store?:any}} [options]
 */
export async function downloadFilings(config, inputTicker, options = {}) {
  const report = await filing.download(config, inputTicker, options)
  if (!options.build) return report
  const built = await buildStatements(config, inputTicker, {
    periods: options.periods,
    startPeriod: options.startPeriod,
    endPeriod: options.endPeriod,
    withSegments: options.withSegments,
    store: options.store,
  })
  return {
    ...report,
    success: report.success && built.success,
    message: `下载：${report.message}；采集：${built.message}`,
    periodCount: built.periodCount || report.periodCount,
    warnings: [...(report.warnings ?? []), ...(built.warnings ?? [])],
    build: built,
  }
}

/* ------------------------------------------------------------------ *
 * Analysis wrappers (DCF)
 * ------------------------------------------------------------------ */

/** DCF valuation with live FX, wrapping the application-level model. */
export async function dcf(config, inputTicker, options = {}) {
  return runDcfWithLiveFx(config, inputTicker, options)
}

/** DCF with an explicit FX rate (no network). */
export async function dcfWithRate(config, inputTicker, options = {}) {
  return runDcf(config, inputTicker, options)
}

export { fetchFxRate }

/* ------------------------------------------------------------------ *
 * Internals
 * ------------------------------------------------------------------ */

/** Segment extraction that never fails the statement build. */
async function bestEffortSegments(config, ticker, store) {
  const warnings = []
  try {
    const seg = await segment.build(config, ticker, { store, download: false })
    warnings.push(...(seg.warnings ?? []))
    if (!seg.success && seg.message) warnings.push('分部提取跳过：' + seg.message)
  } catch (err) {
    warnings.push('分部提取失败（不阻断主流程）: ' + String(err?.message ?? err))
  }
  return { warnings }
}
