/**
 * Trading-strategy facade (L2 application): parameter assembly.
 *
 * Every entry point (tool, Web route, CLI) funnels through `assembleRunArgs`, so
 * the ticker/window/capital/params contract is validated in exactly one place
 * before the backtest service sees it.
 * @module lib/application/strategy/params
 */
import { normalizeGrain } from '../../domain/strategy/periods.js'
import { getStrategy } from '../../domain/strategy/registry.js'

/** Accept a JSON string (tool/CLI) or an already-parsed object (Web route). */
export function parseParams(value, strategyId = 'turtle') {
  if (value == null || value === '') return {}
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return {}
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (err) {
      throw new Error(`params must be valid JSON: ${String(err?.message ?? err)}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('params must be a JSON object')
    return parsed
  }
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('params must be a JSON object')
  // Fail fast on a mistyped knobs object rather than silently accepting defaults.
  getStrategy(strategyId).normalizeParams(value)
  return value
}

/**
 * Assemble and validate backtest arguments.
 * @param {any} input tool / CLI / HTTP payload
 */
export function assembleRunArgs(input = {}) {
  const ticker = String(input.ticker ?? '').trim()
  if (!ticker) throw new Error('ticker is required')
  const start = String(input.start ?? '').trim()
  const end = String(input.end ?? '').trim()
  if (!start || !end) throw new Error('start and end are required (YYYY-MM-DD)')
  const strategy = String(input.strategy ?? 'turtle').trim().toLowerCase()
  const params = parseParams(input.params, strategy)
  const capital = input.capital == null || input.capital === '' ? undefined : Number(input.capital)
  if (capital != null && !(capital > 0)) throw new Error('capital must be a positive number')
  const limit = input.limit == null || input.limit === '' ? undefined : Number(input.limit)
  if (limit != null && !(limit > 0)) throw new Error('limit must be a positive number')
  // Reporting granularity only affects the per-period table, never the stored
  // run, so it is validated here and never enters the params hash.
  const period = normalizeGrain(input.period ?? input.grain ?? 'quarter')
  return {
    ticker,
    strategy,
    start,
    end,
    capital,
    params,
    period,
    limit: limit == null ? undefined : Math.round(limit),
    force: input.force === true || input.force === 'true',
    runId: input.runId ? String(input.runId).trim() : undefined
  }
}

/**
 * Assemble a query: one run by `runId`, otherwise the latest runs for a ticker.
 * @param {any} input
 */
export function assembleQueryArgs(input = {}) {
  const runId = input.runId ? String(input.runId).trim() : undefined
  const ticker = input.ticker ? String(input.ticker).trim() : undefined
  if (!runId && !ticker) throw new Error('ticker or runId is required')
  const rawLimit = input.limit == null || input.limit === '' ? 20 : Number(input.limit)
  if (!(rawLimit > 0)) throw new Error('limit must be a positive number')
  return { ticker, runId, limit: Math.max(1, Math.min(Math.round(rawLimit), 200)) }
}
