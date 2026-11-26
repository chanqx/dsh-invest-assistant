/**
 * Orchestration layer (design: service/orchestrator).
 * Owns every decision to fetch/refresh data. Query and view services never call
 * build() themselves; they ask this module for the data they need, which keeps
 * acquisition, storage, retrieval and view separated (review principle 1).
 * @module lib/processing/orchestrator
 */
import { Store } from '../store/db.js'
import { build, ensureBackfill } from './ingest.js'

/** Minimum periods before a ticker is considered usable from the local store. */
function threshold(config) {
  return config?.query?.autoBackfillThreshold ?? 4
}

/**
 * Ensure the ticker has at least the configured number of periods locally.
 * @returns {Promise<{backfilled:boolean, periodCount:number, warnings:string[]}>}
 */
export async function ensureData(config, ticker, store) {
  return ensureBackfill(config, ticker, store)
}

/**
 * Ensure specific metric/period combinations exist, building once when any are missing.
 * @param {{config:any, ticker:string, store:Store, codes:string[], periods:string[], periodsToFetch?:number}} options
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
  const result = await build(config, ticker, {
    store,
    periods: Math.max(Number(options.periodsToFetch) || 8, config.query?.maxPeriods ?? 16),
  })
  return { built: !!result.success, missing: missing.length, result }
}

/**
 * Ensure segment data exists, extracting and persisting it when the store is empty.
 * @returns {Promise<{built:boolean, result?:any}>}
 */
export async function ensureSegmentData(config, ticker, store, options = {}) {
  const segments = store.listSegments(ticker)
  const values = store.listSegmentValues(ticker)
  if (!options.force && segments.length && values.length) return { built: false }
  const result = await build(config, ticker, { store, withSegments: true })
  return { built: !!result.success, result }
}

/**
 * Full refresh used by explicit "build" requests (tool / API / CLI).
 * @returns {Promise<any>} build result
 */
export async function refreshAll(config, ticker, options = {}) {
  return build(config, ticker, {
    periods: Math.max(Number(options.periods) || 16, config.query?.maxPeriods ?? 16),
    withSegments: options.withSegments !== false,
    withKeyword: options.withKeyword === true,
    // force=true bypasses every local cache / short-circuit so the request
    // re-fetches upstream data even when fin.db already holds rows.
    force: options.force === true,
    store: options.store,
  })
}
