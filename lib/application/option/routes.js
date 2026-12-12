/**
 * Option recommendation facade (L2 application): routing payloads.
 *
 * Plain-object handlers shared by the `invest_option_*` tools, the HTTP routes and
 * the CLI. They validate the request shape, call the domain service and return a
 * stable JSON envelope; Markdown rendering stays in
 * `lib/interaction/view/optionMarkdown.js`.
 * @module lib/application/option/routes
 */
import {
  buildRecommendation,
  queryRecommendations,
  queryStrategies
} from '../../domain/option/recommend.js'
import { buildChain, queryChain } from '../../domain/option/chain.js'

/**
 * Shape one scored recommendation for transport.
 *
 * The internal record carries a full payoff grid and per-leg greeks; a list of
 * five recommendations times a thousand grid points is not something a tool result
 * should return. The card keeps what a reader needs to judge and act on the trade.
 * @param {any} record
 */
export function recommendationCard(record) {
  return {
    family: record.family,
    families: record.families ?? [record.family],
    template: record.template,
    name: record.name,
    note: record.note,
    legs: (record.legs ?? []).map((leg) => ({
      optionCode: leg.optionCode,
      type: leg.type,
      strike: leg.strike,
      side: leg.side,
      quantity: leg.quantity,
      price: leg.price,
      expiry: leg.expiry
    })),
    multiplier: record.multiplier,
    netCostPerShare: record.netCostPerShare,
    netCostTotal: record.netCostTotal,
    riskPerContract: record.riskPerContract,
    maxProfit: record.maxProfit,
    maxLoss: record.maxLoss,
    breakEvens: record.breakEvens,
    unboundedProfit: record.unboundedProfit,
    p: record.p,
    q: record.q,
    b: record.b,
    fStar: record.fStar,
    fraction: record.fraction,
    contracts: record.contracts,
    budget: record.budget,
    capitalUsed: record.capitalUsed,
    capitalUsedPct: record.capitalUsedPct,
    expectedReturn: record.expectedReturn,
    meanWin: record.meanWin,
    meanLoss: record.meanLoss,
    netDelta: record.netDelta,
    liquidity: record.liquidity
  }
}

/** Rejection rows, trimmed to what explains why a candidate was dropped. */
function rejectionCard(record) {
  return {
    family: record.family,
    template: record.template,
    name: record.name,
    reason: record.reason,
    fStar: record.fStar,
    expectedReturn: record.expectedReturn
  }
}

/**
 * Full run → transport document.
 * @param {any} run @param {{detail?:boolean}} [options]
 */
export function recommendationPayload(run, { detail = true } = {}) {
  return {
    ok: true,
    runId: run.runId,
    cached: run.cached === true,
    ticker: run.ticker,
    market: run.market,
    strategy: run.strategy,
    families: run.families,
    strategySkipped: run.strategySkipped,
    status: run.status,
    targetDate: run.targetDate,
    targetPrice: run.targetPrice,
    confidence: run.confidence,
    expiry: run.expiry,
    spot: run.spot,
    sigma: run.sigma,
    sigmaSource: run.sigmaSource,
    atmIv: run.atmIv,
    hv: run.hv,
    ivHvRatio: run.ivHvRatio,
    direction: run.direction,
    drift: run.drift,
    driftPct: run.driftPct,
    driftCapped: run.driftCapped,
    probReachTarget: run.probReachTarget,
    capital: run.capital,
    tau: run.tau,
    trend: run.trend,
    distribution: run.distribution,
    pool: run.pool,
    history: run.history,
    engineVersion: run.engineVersion,
    createdAt: run.createdAt,
    warnings: run.warnings ?? [],
    recommendations: (run.recommendations ?? []).map(recommendationCard),
    candidates: detail ? (run.candidates ?? []).map(recommendationCard) : undefined,
    rejected: (run.rejected ?? []).map(rejectionCard)
  }
}

/**
 * Build a recommendation run (or reuse the stored one).
 * @param {any} config @param {any} args
 * @param {{chain?:any, bars?:any[]}} [deps]
 */
export async function runRecommendation(config, args, deps = {}) {
  const run = await buildRecommendation(
    {
      ticker: args?.ticker,
      targetDate: args?.date ?? args?.targetDate,
      targetPrice: args?.price ?? args?.targetPrice,
      confidence: args?.confidence,
      capital: args?.capital,
      strategy: args?.strategy,
      expiry: args?.expiry,
      force: args?.force === true
    },
    config,
    deps
  )
  return recommendationPayload(run)
}

/** Strategy catalog. @param {any} config */
export function strategyCatalogPayload(config) {
  const strategies = queryStrategies(config)
  return { ok: true, count: strategies.length, strategies }
}

/**
 * Chain query or capture.
 * @param {any} config @param {any} args
 */
export async function chainPayload(config, args = {}) {
  const wantBuild = args?.build === true || args?.force === true
  const view = wantBuild
    ? await buildChain(config, args.ticker, {
        expiry: args.expiry ?? null,
        targetDate: args.date ?? args.targetDate ?? null,
        force: args.force === true
      })
    : queryChain(config, args.ticker, {
        expiry: args.expiry ?? null,
        targetDate: args.date ?? args.targetDate ?? null,
        maxAgeDays: 365
      })
  return {
    ok: view.found !== false,
    found: view.found !== false,
    built: view.built === true,
    ticker: view.ticker,
    market: view.market,
    tradeDate: view.tradeDate,
    stale: view.stale === true,
    expiries: view.expiries ?? [],
    expiry: view.expiry ?? null,
    contractCount: (view.contracts ?? []).length,
    quoteCount: (view.quotes ?? []).length,
    historyDates: view.historyDates ?? [],
    contracts: args?.contracts === true ? view.contracts : undefined,
    quotes: args?.quotes === true ? view.quotes : undefined,
    warnings: view.warnings ?? [],
    message: view.message
  }
}

/** Stored runs: one run by id, or a list per ticker. @param {any} config @param {any} args */
export function runsPayload(config, args = {}) {
  const result = queryRecommendations(config, {
    runId: args?.runId ?? null,
    ticker: args?.ticker ?? null,
    limit: args?.limit ?? 20
  })
  if (args?.runId) {
    return result.found
      ? { ...recommendationPayload(result.run, { detail: true }), cached: false }
      : { ok: false, error: result.message }
  }
  return {
    ok: true,
    count: result.runs?.length ?? 0,
    runs: result.runs ?? [],
    message: result.found ? undefined : '本地没有保存过的期权推荐记录'
  }
}
