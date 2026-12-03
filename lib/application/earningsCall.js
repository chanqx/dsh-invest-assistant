/**
 * L2 earnings-call orchestration.
 *
 * One entry point per business capability the interaction layer asks for:
 * `queryEarningsCall` (read only), `buildEarningsCall` (fill the gaps) and
 * `forceBuildEarningsCall` (re-fetch an explicit window). It owns the "query
 * first, then build only what is missing" decision and delegates fetching to the
 * L3 domain service. Rendering stays in the L1 view layer.
 * @module lib/application/earningsCall
 */
import { build, forceBuild, query } from '../domain/earningsCall/service.js'

/**
 * Read the stored transcripts for a ticker.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{period?:string}} [options]
 */
export function queryEarningsCall(config, inputTicker, options = {}) {
  return query(config, inputTicker, options)
}

/**
 * Build the missing transcripts for a ticker (query first, fill only the gaps).
 * @param {any} config
 * @param {string} inputTicker
 * @param {any} [options]
 */
export async function buildEarningsCall(config, inputTicker, options = {}) {
  return build(config, inputTicker, options)
}

/**
 * Re-fetch an explicit period window.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{startPeriod?:string, endPeriod?:string} & any} options
 */
export async function forceBuildEarningsCall(config, inputTicker, options = {}) {
  return forceBuild(config, inputTicker, options)
}
