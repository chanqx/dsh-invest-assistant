/**
 * Trading-strategy facade (RANK 1): routing payloads.
 *
 * Plain-object handlers shared by the tool, the HTTP routes and the CLI. They
 * assemble arguments, call the experiment layer and shape a stable JSON envelope;
 * Markdown rendering stays in `lib/interaction/view/`.
 * @module lib/strategy/facade/routes
 */
import { build, forceBuild, query } from '../experiment/backtest.js'
import { getStrategy, listStrategies } from '../engine/registry.js'
import { assembleQueryArgs, assembleRunArgs } from './params.js'

/** @param {any} run @param {boolean} detail */
export function runSummary(run, detail = true) {
  return {
    runId: run.runId,
    ticker: run.ticker,
    market: run.market,
    strategy: run.strategy,
    ktype: run.ktype,
    autype: run.autype,
    startDate: run.startDate,
    endDate: run.endDate,
    capital: run.capital,
    params: run.params,
    paramsHash: run.paramsHash,
    engineVersion: run.engineVersion,
    status: run.status,
    metrics: run.metrics,
    tradeCount: Array.isArray(run.trades?.roundTrips) ? run.trades.roundTrips.length : run.tradeCount ?? 0,
    trades: detail && run.trades ? run.trades : undefined,
    warnings: run.warnings ?? [],
    createdAt: run.createdAt
  }
}

/** Strategy catalog for tools, CLI and the HTTP list route. */
export function listStrategiesPayload() {
  return { ok: true, count: listStrategies().length, strategies: listStrategies() }
}

/** @param {string} strategyId */
export function strategyDetailPayload(strategyId) {
  const strategy = getStrategy(strategyId)
  return {
    ok: true,
    strategy: {
      id: strategy.id,
      name: strategy.name,
      description: strategy.description,
      defaults: strategy.defaults,
      paramSpecs: strategy.paramSpecs
    }
  }
}

/**
 * Run or reuse a backtest.
 * @param {any} config
 * @param {any} input
 */
export async function runStrategy(config, input = {}) {
  const args = assembleRunArgs(input)
  const result =
    args.force && args.runId
      ? await forceBuild({ runId: args.runId, config })
      : await build({
          ticker: args.ticker,
          strategy: args.strategy,
          start: args.start,
          end: args.end,
          capital: args.capital,
          params: args.params,
          force: args.force,
          config
        })
  return {
    ok: true,
    cached: result.cached === true,
    klineCache: result.klineCache,
    bars: result.bars,
    run: runSummary(result.run, true)
  }
}

/**
 * Query stored runs (one by runId, otherwise the latest for a ticker).
 * @param {any} config
 * @param {any} input
 */
export async function queryStrategies(config, input = {}) {
  const args = assembleQueryArgs(input)
  const result = await query({ ticker: args.ticker, runId: args.runId, limit: args.limit, config })
  return {
    ok: true,
    count: result.count,
    runs: result.runs.map((run) => runSummary(run, Boolean(run.trades)))
  }
}
