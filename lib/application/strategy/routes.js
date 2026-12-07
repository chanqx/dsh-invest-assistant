/**
 * Trading-strategy facade (L2 application): routing payloads.
 *
 * Plain-object handlers shared by the tool, the HTTP routes and the CLI. They
 * assemble arguments, call the backtest service and shape a stable JSON envelope;
 * Markdown rendering stays in `lib/interaction/view/`.
 * @module lib/application/strategy/routes
 */
import { build, forceBuild, query } from '../../domain/strategy/backtest.js'
import { computePeriodMetrics, normalizeGrain } from '../../domain/strategy/periods.js'
import { getStrategy, listStrategies } from '../../domain/strategy/registry.js'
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
 * Per-period breakdown for one stored/returned run.
 * @param {any} run
 * @param {string} grain
 * @param {any} config
 */
export function periodPayload(run, grain, config) {
  const backtest = config?.strategy?.backtest ?? {}
  return computePeriodMetrics({
    equity: run?.equity ?? [],
    roundTrips: run?.trades?.roundTrips ?? [],
    capital: run?.capital,
    grain,
    riskFreeRatePct: backtest.riskFreeRatePct ?? 0,
    tradingDaysPerYear: backtest.tradingDaysPerYear ?? 252
  })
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
    period: args.period,
    periods: periodPayload(result.run, args.period, config),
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

/**
 * Re-slice a stored run by a different reporting granularity, so switching the
 * table between quarter / half / year never recomputes the simulation.
 * @param {any} config
 * @param {{ticker?: string, runId?: string, period?: string}} input
 */
export async function reportPeriods(config, input = {}) {
  const grain = normalizeGrain(input.period ?? 'quarter')
  const args = assembleQueryArgs({ ticker: input.ticker, runId: input.runId, limit: 1 })
  const latest = await query({ ticker: args.ticker, runId: args.runId, limit: 1, config })
  const head = latest.runs[0]
  if (!head) throw new Error('no stored backtest run to report; run a backtest first')
  // The list query hydrates summaries (no equity curve); the slicer needs the
  // full curve, so re-read that one run by id.
  const detail = args.runId ? head : (await query({ runId: head.runId, config })).runs[0]
  const run = detail ?? head
  return {
    ok: true,
    runId: run.runId,
    ticker: run.ticker,
    strategy: run.strategy,
    period: grain,
    periods: periodPayload(run, grain, config)
  }
}
