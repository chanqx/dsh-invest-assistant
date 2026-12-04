/**
 * Trading-strategy experiment (RANK 2): orchestration for one backtest.
 *
 * Flow: validate the window → load (or refresh) daily K-line from the futu
 * infra → validate strategy parameters → run the simulator + metrics → persist
 * the run in `fin_backtest_run`. Runs are content-addressed: the same ticker,
 * window, capital, params and bar data reuse the stored run unless `force` is
 * set. This layer never fetches quotes directly; it only calls `infra/kline.js`
 * and the engine.
 * @module lib/strategy/experiment/backtest
 */
import { createHash } from 'node:crypto'
import { loadConfig } from '../../infra/base/config.js'
import { normalizeTicker } from '../../infra/base/util.js'
import { closeStore, createStore } from '../../infra/db/store.js'
import { canonicalJson, ENGINE_VERSION, getStrategy, validateParams } from '../engine/registry.js'
import { computeMetrics } from '../engine/metrics.js'
import { simulate, SIMULATOR_VERSION } from '../engine/simulator.js'
import { assertWindow, loadKline } from '../infra/kline.js'

const DEFAULT_STRATEGY = 'turtle'

/** @param {number} value @param {number} fallback */
function positive(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/**
 * Resolve the resolved plugin config; facade callers pass `loadConfig(...)`.
 * @param {any} config
 */
function strategyConfig(config) {
  if (config?.strategy?.backtest) return config
  return { ...(config ?? {}), ...loadConfig({ raw: config?.raw ?? {} }) }
}

/** @param {string} text */
function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** @param {Array<any>} bars */
function dataFingerprint(bars) {
  return sha256(canonicalJson(bars.map((bar) => [bar.date, bar.open, bar.high, bar.low, bar.close, bar.volume ?? 0])))
}

/** @param {any} row @param {boolean} detail */
export function hydrateRun(row, detail = true) {
  const parse = (text, fallback) => {
    if (!text) return fallback
    try {
      return JSON.parse(text)
    } catch {
      return fallback
    }
  }
  const trades = detail ? parse(row.trades_json, { fills: [], roundTrips: [] }) : null
  return {
    runId: row.run_id,
    ticker: row.ticker,
    market: row.market,
    strategy: row.strategy,
    ktype: row.ktype,
    autype: row.autype,
    startDate: row.start_date,
    endDate: row.end_date,
    capital: Number(row.capital),
    params: parse(row.params_json, {}),
    paramsHash: row.params_hash,
    dataHash: row.data_hash,
    engineVersion: Number(row.engine_version),
    simulatorVersion: SIMULATOR_VERSION,
    status: row.status,
    metrics: parse(row.metrics_json, null),
    equity: detail ? parse(row.equity_json, []) : null,
    trades,
    tradeCount: trades ? trades.roundTrips?.length ?? 0 : undefined,
    warnings: parse(row.warnings_json, []),
    createdAt: row.created_at
  }
}

/**
 * Run (or reuse) one backtest.
 * @param {{
 *   ticker: string,
 *   strategy?: string,
 *   start: string,
 *   end: string,
 *   capital?: number,
 *   params?: any,
 *   force?: boolean,
 *   config: any,
 *   store?: any
 * }} options
 */
export async function build({
  ticker,
  strategy = DEFAULT_STRATEGY,
  start,
  end,
  capital,
  params,
  force = false,
  config,
  store
}) {
  const resolved = strategyConfig(config)
  const backtest = resolved.strategy.backtest
  const settings = resolved.strategy.kline ?? {}
  const { ticker: bare, market } = normalizeTicker(ticker)
  const strategyId = String(strategy ?? DEFAULT_STRATEGY).trim().toLowerCase()
  getStrategy(strategyId)
  assertWindow(start, end, backtest.maxWindowYears)
  const normalizedParams = validateParams(strategyId, params)
  const initialCapital = positive(capital, positive(backtest.defaultCapital, 1000000))
  const ktype = settings.ktype ?? 'K_DAY'
  const autype = settings.autype ?? 'QFQ'
  const lotSize = Number(backtest.lotSize?.[market] ?? 1)
  const costs = {
    commissionBps: backtest.commissionBps,
    minCommission: backtest.minCommission,
    slippageBps: backtest.slippageBps,
    stampDutyBps: backtest.stampDutyBps
  }

  const paramsHash = sha256(
    canonicalJson({
      strategy: strategyId,
      params: normalizedParams,
      capital: initialCapital,
      start,
      end,
      ktype,
      autype,
      market,
      lotSize,
      costs,
      engineVersion: ENGINE_VERSION,
      simulatorVersion: SIMULATOR_VERSION
    })
  )
  const runId = `bt_${paramsHash.slice(0, 16)}`

  const owned = !store
  const db = store ?? createStore(resolved)
  try {
    const kline = await loadKline({ ticker: bare, start, end, config: resolved, force: false })
    const bars = kline.bars
    const dataHash = dataFingerprint(bars)
    const strategyImpl = getStrategy(strategyId).create(normalizedParams)
    const warmup = strategyImpl.prepare(bars).warmup
    if (bars.length < warmup + 2) {
      throw new Error(
        `not enough bars for ${bare} ${start}..${end}: ${bars.length} bars, need at least ${warmup + 2} for the warm-up`
      )
    }

    if (!force) {
      const existing = db.getBacktestRun(runId)
      if (
        existing &&
        existing.params_hash === paramsHash &&
        existing.data_hash === dataHash &&
        Number(existing.engine_version) === ENGINE_VERSION &&
        existing.status === 'ok'
      ) {
        return { run: hydrateRun(existing, true), cached: true, bars: bars.length, klineCache: kline.cache }
      }
    }

    const simulation = simulate({
      bars,
      strategy: strategyImpl,
      capital: initialCapital,
      costs,
      lotSize,
      market,
      fillModel: backtest.fillModel ?? 'next_open'
    })
    const metrics = computeMetrics({
      equity: simulation.equity,
      roundTrips: simulation.roundTrips,
      capital: initialCapital,
      riskFreeRatePct: backtest.riskFreeRatePct ?? 0,
      tradingDaysPerYear: backtest.tradingDaysPerYear ?? 252
    })
    const warnings = [...new Set([...(kline.warnings ?? []), ...simulation.warnings, ...metrics.warnings])]
    const run = {
      runId,
      ticker: bare,
      market,
      strategy: strategyId,
      ktype: kline.ktype ?? ktype,
      autype: kline.autype ?? autype,
      startDate: bars[0].date,
      endDate: bars.at(-1).date,
      capital: initialCapital,
      params: normalizedParams,
      paramsHash,
      dataHash,
      engineVersion: ENGINE_VERSION,
      simulatorVersion: SIMULATOR_VERSION,
      status: 'ok',
      metrics,
      equity: simulation.equity,
      trades: { fills: simulation.fills, roundTrips: simulation.roundTrips },
      warnings,
      bars: bars.length
    }
    db.upsertBacktestRun({
      ...run,
      paramsJson: canonicalJson(normalizedParams),
      metricsJson: JSON.stringify(metrics),
      equityJson: JSON.stringify(simulation.equity),
      tradesJson: JSON.stringify(run.trades),
      warningsJson: JSON.stringify(warnings)
    })
    return { run, cached: false, bars: bars.length, klineCache: kline.cache }
  } finally {
    if (owned) await closeStore(db)
  }
}

/**
 * Query stored runs: one by `runId`, or the latest for `ticker`.
 * @param {{ticker?: string, runId?: string, limit?: number, config: any, store?: any}} options
 */
export async function query({ ticker, runId, limit = 20, config, store } = {}) {
  const resolved = strategyConfig(config)
  const owned = !store
  const db = store ?? createStore(resolved)
  try {
    if (runId) {
      const row = db.getBacktestRun(String(runId))
      if (!row) throw new Error(`backtest run not found: ${runId}`)
      return { runs: [hydrateRun(row, true)], count: 1 }
    }
    const filter = { limit }
    if (ticker) filter.ticker = normalizeTicker(ticker).ticker
    const rows = db.listBacktestRuns(filter)
    return { runs: rows.map((row) => hydrateRun(row, false)), count: rows.length }
  } finally {
    if (owned) await closeStore(db)
  }
}

/**
 * Force a recompute. With `runId`, the stored run's ticker, window, capital and
 * params are reused; without it, every argument must be supplied again.
 * @param {any} options
 */
export async function forceBuild(options = {}) {
  const resolved = strategyConfig(options.config)
  let input = options
  if (options.runId) {
    const stored = await query({ runId: options.runId, config: resolved, store: options.store })
    const run = stored.runs[0]
    input = {
      ticker: run.ticker,
      strategy: run.strategy,
      start: run.startDate,
      end: run.endDate,
      capital: run.capital,
      params: run.params,
      config: resolved,
      store: options.store
    }
  }
  return build({ ...input, config: resolved, force: true })
}
