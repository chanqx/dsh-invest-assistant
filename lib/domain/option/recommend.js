/**
 * L3 option recommendation domain service.
 *
 * The one place that turns a user view ("AAPL at 220 by 2026-12-31, 80% confident")
 * plus the option chain into ranked, sized trade suggestions. The pipeline is:
 *
 *   chain + quotes  ->  contract pool  ->  candidates (strategy families)
 *                   ->  payoff grid   ->  Kelly score   ->  ranked top N
 *
 * Every step is a pure function from another module except the first, so the
 * interesting logic is testable without OpenD and the network boundary stays in
 * one line.
 *
 * Persistence is content-addressed: a run is identified by the hash of its inputs
 * and the hash of the market data it consumed, so re-running the same question
 * against the same quotes returns the stored answer instead of recomputing.
 * @module lib/domain/option/recommend
 */
import { createHash } from 'node:crypto'
import { loadKline } from '../../infra/futu/kline.js'
import { optionSettings } from '../../infra/futu/option.js'
import { listOptionRuns, pruneOptionRuns, readOptionRun, writeOptionRun } from '../../infra/option/store.js'
import { normalizeTicker } from '../../infra/base/util.js'
import { buildDistribution, directionOf, validateCalibration } from './probability.js'
import { daysBetween, greeks, netCostPerShare, payoffBounds, valueLegsOnGrid, yearsBetween } from './payoff.js'
import { evaluate } from './kelly.js'
import { invPhi, priceGrid } from './normal.js'
import { atmIv, buildPool, screenPool } from './strikes.js'
import {
  candidateCodes,
  candidateLegs,
  candidateLiquidity,
  candidateMultiplier,
  listStrategies,
  OPTION_STRATEGY_IDS,
  runStrategies
} from './strategies.js'
import { ensureChain, readQuoteHistory, realizedVol, summarizeQuoteHistory } from './chain.js'

/** Bumped when the scoring rules change, so stored runs are not reused blindly. */
export const ENGINE_VERSION = 1

/** Target-dated horizon in years; 365-day convention, matching `payoff.js`. */
function tauYears(targetDate) {
  const days = daysBetween(new Date().toISOString().slice(0, 10), targetDate)
  return Number.isFinite(days) && days > 0 ? days / 365 : 0
}

/** @param {string} text */
function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** Stable JSON for hashing: key order must not change the digest. @param {any} value */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/**
 * Fingerprint of the market data a run consumed: the quotes of every contract the
 * candidates reference. Two runs with the same inputs but different quotes are
 * different answers and must not share a cache entry.
 * @param {any[]} quotes @param {string} expiry
 */
function dataFingerprint(quotes, expiry) {
  const rows = (Array.isArray(quotes) ? quotes : [])
    .map((quote) => [
      quote.optionCode,
      quote.bid ?? null,
      quote.ask ?? null,
      quote.midPrice ?? null,
      quote.volume ?? null,
      quote.openInterest ?? null,
      quote.impliedVolatility ?? null
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  return sha256(canonicalJson({ expiry, rows }))
}

/**
 * Effective volatility for the distribution: a blend of implied and realized.
 *
 * Implied is what the market charges for the horizon, realized is what the stock
 * has actually been doing. The blend damps a single stale or thin IV quote without
 * ignoring the market's own forecast — `kelly.ivBlendWeight` decides the mix, and
 * `kelly.volSource` can force either one.
 *
 * @param {{atmIv:number|null, hv:number|null, weight?:number, source?:string}} input
 * @returns {{sigma:number|null, source:string, warnings:string[]}}
 */
export function blendSigma({ atmIv: implied, hv, weight = 0.7, source = 'iv' }) {
  const iv = Number(implied)
  const realized = Number(hv)
  const hasIv = Number.isFinite(iv) && iv > 0
  const hasHv = Number.isFinite(realized) && realized > 0
  const warnings = []
  if (source === 'hv') {
    if (hasHv) return { sigma: realized, source: 'hv', warnings }
    if (hasIv) return { sigma: iv, source: 'iv', warnings: ['配置要求使用 HV，但标的没有足够的日线数据，已退回 IV'] }
    return { sigma: null, source: 'none', warnings: ['IV 与 HV 均不可用'] }
  }
  if (hasIv && hasHv) {
    const w = Math.min(1, Math.max(0, Number(weight)))
    return { sigma: w * iv + (1 - w) * realized, source: 'iv_hv_blend', warnings }
  }
  if (hasIv) return { sigma: iv, source: 'iv', warnings: ['标的日线不足，波动率只用 IV'] }
  if (hasHv) return { sigma: realized, source: 'hv', warnings: ['期权链没有可用 IV，波动率退回 HV'] }
  return { sigma: null, source: 'none', warnings: ['IV 与 HV 均不可用'] }
}

/**
 * Direction of the recent volume/price trend, used when the user gives no view.
 * @param {{direction?:string}|null} trend
 * @returns {'bull'|'bear'|null}
 */
function trendDirection(trend) {
  const value = trend?.direction
  return value === 'bull' || value === 'bear' ? value : null
}

/**
 * Recent price trend of the underlying, from the same bars that give volatility.
 * @param {any[]} bars ascending daily bars
 * @param {number} lookback
 */
export function priceTrend(bars, lookback = 5) {
  const rows = (Array.isArray(bars) ? bars : [])
    .map((bar) => Number(bar?.close ?? bar?.close_price ?? bar?.closePrice))
    .filter((value) => Number.isFinite(value) && value > 0)
  if (rows.length < 2) return { direction: null, changePct: null, lookback: 0 }
  const window = rows.slice(-Math.max(2, lookback + 1))
  const first = window[0]
  const last = window[window.length - 1]
  const changePct = ((last - first) / first) * 100
  // A trend has to clear a small threshold, otherwise noise becomes a direction.
  const direction = changePct > 1 ? 'bull' : changePct < -1 ? 'bear' : null
  return { direction, changePct, lookback: window.length - 1 }
}

/**
 * Score one candidate end to end.
 * @param {import('./strategies.js').Candidate} item
 * @param {Object} context
 * @param {LognormalModel} context.model
 * @param {{prices:number[], weights:number[]}} context.grid
 * @param {string} context.targetDate
 * @param {number} context.capital
 * @param {number} context.rate
 * @param {number} context.defaultSigma
 * @param {any} context.settings `config.option`
 * @param {number} context.spot
 * @returns {Object} a recommendation record (score + legs + risk), or a rejection
 */
export function scoreCandidate(item, context) {
  const legs = candidateLegs(item)
  const multiplier = candidateMultiplier(item)
  const netCost = netCostPerShare(legs)
  const targetDate = context.targetDate
  const valuation = valueLegsOnGrid({
    legs,
    prices: context.grid.prices,
    netCost,
    targetDate,
    rate: context.rate,
    defaultSigma: context.defaultSigma,
    multiplier
  })
  const bounds = payoffBounds({ legs, netCost, spot: context.spot, multiplier })
  // Kelly measures the bet against the capital genuinely at risk: the premium paid
  // for a debit structure, the margin behind a credit one.
  const maxLoss = Number.isFinite(bounds.maxLoss) ? Math.abs(bounds.maxLoss) : null
  const riskPerContract = netCost > 0 ? netCost * multiplier : maxLoss
  if (!(riskPerContract > 0)) {
    return { ...item, rejected: true, reason: '无法确定该组合的最大风险，已跳过' }
  }
  const kellyConfig = context.settings?.kelly ?? {}
  const scored = evaluate({
    pnl: valuation.pnl,
    weights: context.grid.weights,
    riskPerContract,
    capital: context.capital,
    limits: {
      fraction: Number(kellyConfig.fraction ?? 0.25),
      maxFraction: Number(kellyConfig.maxFraction ?? 0.35),
      minContracts: Number(kellyConfig.minContracts ?? 1)
    }
  })
  // Spot greeks are measured at TODAY, not at `targetDate`: `tau` from the
  // valuation date to expiry is zero by the time the trade is marked, which
  // yields all-zero greeks. `context.asOf` defaults to the run's observation date.
  const asOf = context.asOf ?? new Date().toISOString().slice(0, 10)
  const legGreeks = legs.map((leg) => {
    const tau = yearsBetween(asOf, leg.expiry ?? asOf) || 0
    const values = greeks({
      spot: context.spot,
      strike: leg.strike,
      tau,
      sigma: leg.sigma ?? context.defaultSigma,
      rate: context.rate,
      type: leg.type
    })
    return { optionCode: leg.optionCode, ...values }
  })
  return {
    ...item,
    rejected: false,
    legs: legs.map((leg, index) => ({
      ...leg,
      multiplier,
      // Position delta of the leg: side * quantity * contract delta.
      positionDelta: legGreeks[index].delta * Number(leg.side) * Number(leg.quantity) * multiplier
    })),
    multiplier,
    netCostPerShare: netCost,
    netCostTotal: netCost * multiplier,
    riskPerContract,
    maxProfit: bounds.maxProfit,
    maxLoss: bounds.maxLoss,
    breakEvens: bounds.breakEvens,
    unboundedProfit: bounds.unboundedProfit,
    unboundedLoss: bounds.unboundedLoss,
    greeks: legGreeks,
    // Net position delta in shares: each leg signed by side and sized by quantity,
    // then scaled by the contract multiplier — a short leg must subtract.
    netDelta: legs.reduce(
      (sum, leg, index) =>
        sum + legGreeks[index].delta * Number(leg.side) * Number(leg.quantity) * multiplier,
      0
    ),
    ...scored,
    liquidity: candidateLiquidity(item),
    codes: candidateCodes(item)
  }
}

/**
 * Apply the risk gates a recommendation must pass before it is shown.
 * @param {Object} record scored candidate
 * @param {{maxLossPct:number, allowNakedShort:boolean, minExpectedReturn:number,
 *          capital:number}} rules
 */
export function applyGuards(record, rules) {
  if (record.rejected) return record
  if (!record.unboundedLoss && !(Number(record.maxLoss) < 0)) {
    return { ...record, rejected: true, reason: '该组合没有可定义的最大亏损，无法用凯利公式定仓' }
  }
  // Bounded risk is a hard rule, not a preference: an unbounded short can lose
  // more than the account and no fraction of Kelly makes that acceptable.
  if (record.unboundedLoss && !rules.allowNakedShort) {
    return { ...record, rejected: true, reason: '裸空头组合风险无界，配置禁止（recommend.allowNakedShort=false）' }
  }
  if (Number.isFinite(record.maxLoss) && rules.maxLossPct > 0) {
    const lossPct = (Math.abs(record.maxLoss) / rules.capital) * 100
    if (lossPct > rules.maxLossPct) {
      return {
        ...record,
        rejected: true,
        reason: `单张最大亏损 ${Math.abs(record.maxLoss).toFixed(0)} 超过账户的 ${rules.maxLossPct}%（${lossPct.toFixed(1)}%）`
      }
    }
  }
  if (record.fStar <= 0) {
    return { ...record, rejected: true, reason: `凯利分数 ${record.fStar.toFixed(4)} ≤ 0，该组合没有正期望` }
  }
  if (record.expectedReturn < rules.minExpectedReturn) {
    return {
      ...record,
      rejected: true,
      reason: `期望收益率 ${(record.expectedReturn * 100).toFixed(1)}% 低于门槛 ${(rules.minExpectedReturn * 100).toFixed(0)}%`
    }
  }
  if (record.contracts < 1) {
    return {
      ...record,
      rejected: true,
      reason: `按凯利比例需要的资金 ${record.budget.toFixed(0)} 不足以覆盖 1 张的 ${record.riskPerContract.toFixed(0)} 风险`
    }
  }
  return record
}

/**
 * Rank recommended records: Kelly fraction first, expected return as the tiebreak.
 * @param {Object[]} records
 * @param {number} topN
 */
export function rankRecommendations(records, topN = 5) {
  const ranked = [...records].sort((a, b) => {
    if (b.fStar !== a.fStar) return b.fStar - a.fStar
    if (b.expectedReturn !== a.expectedReturn) return b.expectedReturn - a.expectedReturn
    return String(a.template).localeCompare(String(b.template))
  })
  return { recommendations: ranked.slice(0, Math.max(1, topN)), candidates: ranked.slice(Math.max(1, topN)) }
}

/**
 * Validate and normalize the request. Everything questionable is rejected here,
 * before any network call, so a bad input costs nothing.
 * @param {Object} input
 * @param {any} config
 */
export function normalizeRequest(input, config) {
  const settings = optionSettings(config)
  const option = config?.option ?? {}
  const kellyConfig = option.kelly ?? {}
  const recommendConfig = option.recommend ?? {}
  const { ticker: bare, market } = normalizeTicker(input?.ticker)
  if (!bare) throw new Error('缺少有效的 ticker')
  const strategyId = String(input?.strategy ?? 'input').trim().toLowerCase()
  if (strategyId !== 'all' && !OPTION_STRATEGY_IDS.includes(strategyId)) {
    throw new Error(`未知的期权推荐策略：${strategyId}（可选 ${OPTION_STRATEGY_IDS.join(' / ')} / all）`)
  }
  const targetPrice = input?.targetPrice === undefined || input?.targetPrice === null ? null : Number(input.targetPrice)
  const confidence = input?.confidence === undefined || input?.confidence === null ? null : Number(input.confidence)
  if (targetPrice !== null && !(targetPrice > 0)) throw new Error(`targetPrice 必须为正数，收到 ${input.targetPrice}`)
  if (confidence !== null && !(confidence >= 0 && confidence <= 100)) {
    throw new Error(`confidence 必须在 0–100 之间，收到 ${input.confidence}`)
  }
  // The `input` family is defined by the user's view; without one there is nothing
  // to recommend against, so say that instead of returning an empty table.
  if (strategyId === 'input') {
    if (targetPrice === null || confidence === null) {
      throw new Error('策略 input 需要同时提供 targetPrice 与 confidence（或改用 classic / all）')
    }
  }
  const capital = Number(input?.capital ?? recommendConfig.defaultCapital ?? 100000)
  if (!(capital > 0)) throw new Error(`capital 必须为正数，收到 ${input?.capital}`)
  const targetDate = input?.targetDate ? String(input.targetDate).slice(0, 10) : null
  if (targetDate && !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    throw new Error(`targetDate 必须是 YYYY-MM-DD，收到 ${input.targetDate}`)
  }
  return {
    ticker: bare,
    market,
    strategy: strategyId,
    targetDate,
    targetPrice,
    confidence,
    capital,
    expiry: input?.expiry ? String(input.expiry).slice(0, 10) : null,
    force: input?.force === true,
    settings,
    kelly: {
      fraction: Number(kellyConfig.fraction ?? 0.25),
      maxFraction: Number(kellyConfig.maxFraction ?? 0.35),
      gridPoints: Math.max(11, Number(kellyConfig.gridPoints ?? 1000)),
      volSource: String(kellyConfig.volSource ?? 'iv'),
      ivBlendWeight: Number(kellyConfig.ivBlendWeight ?? 0.7),
      driftCapAnnualPct: Number(kellyConfig.driftCapAnnualPct ?? 150),
      minExpectedReturn: Number(kellyConfig.minExpectedReturn ?? 0.05),
      topN: Math.max(1, Number(kellyConfig.topN ?? 5)),
      minContracts: Math.max(1, Number(kellyConfig.minContracts ?? 1))
    },
    recommend: {
      maxLossPct: Number(recommendConfig.maxLossPct ?? 5),
      allowNakedShort: recommendConfig.allowNakedShort === true,
      keepRuns: Math.max(0, Number(recommendConfig.keepRuns ?? 50)),
      trendLookbackDays: Math.max(2, Number(recommendConfig.trendLookbackDays ?? 5))
    },
    rate: Number(config?.strategy?.backtest?.riskFreeRatePct ?? 2) / 100
  }
}

/**
 * Build (or reuse) a recommendation run.
 *
 * @param {Object} input
 * @param {string} input.ticker
 * @param {string} [input.targetDate]
 * @param {number} [input.targetPrice]
 * @param {number} [input.confidence]
 * @param {number} [input.capital]
 * @param {string} [input.strategy]
 * @param {string} [input.expiry]
 * @param {boolean} [input.force]
 * @param {any} config
 * @param {{chain?:any, bars?:any[]}} [deps] injection points for tests
 */
export async function buildRecommendation(input, config, deps = {}) {
  const request = normalizeRequest(input, config)
  const warnings = []
  const { settings, kelly, recommend } = request

  // 1. Market data: chain, quotes, and the underlying's own daily bars.
  const chain = deps.chain ?? (await ensureChain(config, request.ticker, {
    force: request.force,
    expiry: request.expiry,
    targetDate: request.targetDate
  }))
  if (!chain.found) throw new Error(chain.message ?? '期权链数据不可用')
  if (!chain.expiry) throw new Error(`未能在 ${request.ticker} 的到期日列表里选定一个到期日`)
  if (!chain.quotes.length) {
    throw new Error(`到期日 ${chain.expiry} 没有合约量价快照，请重新采集（invest_option_chain force=true）`)
  }

  const expiry = chain.expiry
  const bars = deps.bars ?? (await loadBars(config, request.ticker, request.targetDate, expiry, warnings))
  const realized = realizedVol(bars, { window: 20 })
  const spot = realized.spot
  if (!(spot > 0)) throw new Error(`无法获得 ${request.ticker} 的标的现价（日线数据为空）`)

  // 2. Volatility for the distribution.
  const implied = atmIv(
    buildPool(chain.contracts, chain.quotes),
    spot
  )
  const blend = blendSigma({ atmIv: implied, hv: realized.hv, weight: kelly.ivBlendWeight, source: kelly.volSource })
  warnings.push(...blend.warnings)
  if (!(blend.sigma > 0)) throw new Error('波动率不可用：期权链没有 IV，且标的日线不足以计算 HV')
  const sigma = blend.sigma
  const ivHvRatio = implied && realized.hv ? implied / realized.hv : null

  // 3. Target date: defaults to the expiry, which is the horizon the chain prices.
  const targetDate = request.targetDate ?? expiry
  const tau = tauYears(targetDate)
  if (!(tau > 0)) throw new Error(`targetDate ${targetDate} 必须晚于今天`)

  // 4. The user's view → distribution.
  let distribution = null
  let direction = null
  if (request.targetPrice !== null && request.confidence !== null) {
    const check = validateCalibration({ spot, targetPrice: request.targetPrice, confidence: request.confidence, sigma, tau })
    if (check.ok) {
      distribution = buildDistribution({
        spot,
        targetPrice: request.targetPrice,
        confidence: request.confidence,
        sigma,
        tau,
        driftCapAnnualPct: kelly.driftCapAnnualPct
      })
      warnings.push(...distribution.warnings)
      direction = distribution.direction
    } else if (request.strategy === 'input') {
      throw new Error(check.reason)
    } else {
      warnings.push(`${check.reason}；本次按无方向观点运行`)
    }
  }
  // Without a usable view the distribution is the market's own: zero drift, market vol.
  const model = distribution?.model ?? { spot, sigma, drift: 0, tau }

  // 5. Contract pool.
  const rawPool = buildPool(chain.contracts, chain.quotes, { defaultSigma: sigma })
  const screened = screenPool(rawPool, {
    deltaMin: settings.deltaMin,
    deltaMax: settings.deltaMax,
    minVolume: settings.minVolume,
    minOpenInterest: settings.minOpenInterest,
    maxSpreadPct: settings.maxSpreadPct
  })
  if (!screened.accepted.length) {
    throw new Error(
      `到期日 ${expiry} 没有通过流动性筛选的合约（共 ${screened.stats.total} 个，全部被过滤），请放宽 chain.minVolume / minOpenInterest / maxSpreadPct`
    )
  }
  const history = readQuoteHistory(config, request.ticker, expiry, { days: settings.quoteDays })
  const historyStats = summarizeQuoteHistory(history)
  const trend = priceTrend(bars, recommend.trendLookbackDays)

  // 6. Candidates from the requested families.
  const strategyContext = {
    spot,
    pool: screened.accepted,
    targetDate,
    targetPrice: request.targetPrice,
    confidence: request.confidence,
    sigma,
    hv: realized.hv,
    ivHvRatio,
    direction,
    trendDirection: trendDirection(trend),
    settings: config?.option ?? {}
  }
  const built = runStrategies(request.strategy, strategyContext)
  if (!built.candidates.length) {
    throw new Error(
      `策略 ${request.strategy} 在当前合约池里没有生成任何候选（${built.skipped.map((item) => `${item.family}: ${item.reason}`).join('；')}）`
    )
  }

  // 7. Score, guard, rank.
  const grid = priceGrid(model, { points: kelly.gridPoints })
  const scoringContext = {
    model,
    grid,
    targetDate,
    capital: request.capital,
    rate: request.rate,
    defaultSigma: sigma,
    settings: config?.option ?? {},
    spot,
    // Greeks are quoted as of the observation date, not the valuation date.
    asOf: chain.tradeDate ?? new Date().toISOString().slice(0, 10)
  }
  const scored = built.candidates.map((item) => scoreCandidate(item, scoringContext))
  const guarded = scored.map((record) =>
    applyGuards(record, {
      maxLossPct: recommend.maxLossPct,
      allowNakedShort: recommend.allowNakedShort,
      minExpectedReturn: kelly.minExpectedReturn,
      capital: request.capital
    })
  )
  const passed = guarded.filter((record) => !record.rejected)
  const { recommendations, candidates } = rankRecommendations(passed, kelly.topN)

  // 8. Content-addressed identity.
  const quoteFingerprint = dataFingerprint(chain.quotes, expiry)
  const paramsHash = sha256(
    canonicalJson({
      ticker: request.ticker,
      strategy: request.strategy,
      targetDate,
      targetPrice: request.targetPrice,
      confidence: request.confidence,
      capital: request.capital,
      expiry,
      kelly,
      recommend,
      engineVersion: ENGINE_VERSION
    })
  )
  const runId = `opt_${paramsHash.slice(0, 16)}`
  if (!request.force) {
    const existing = readOptionRun(config, runId)
    if (existing && existing.dataHash === quoteFingerprint && Number(existing.engineVersion) === ENGINE_VERSION) {
      return { ...existing, cached: true, historyDates: chain.historyDates ?? [] }
    }
  }

  const run = {
    runId,
    ticker: request.ticker,
    market: request.market,
    strategy: request.strategy,
    families: built.families,
    strategySkipped: built.skipped,
    targetDate,
    targetPrice: request.targetPrice,
    confidence: request.confidence,
    expiry,
    spot,
    sigma,
    sigmaSource: blend.source,
    atmIv: implied,
    hv: realized.hv,
    ivHvRatio,
    direction,
    drift: model.drift ?? 0,
    driftPct: (model.drift ?? 0) * 100,
    driftCapped: distribution?.capped === true,
    probReachTarget: distribution?.probReachTarget ?? null,
    capital: request.capital,
    rate: request.rate,
    tau,
    trend,
    distribution: distribution
      ? {
          quantiles: [0.05, 0.25, 0.5, 0.75, 0.95].map((p) => ({
            p,
            price: spot * Math.exp((model.drift - 0.5 * sigma * sigma) * tau + sigma * Math.sqrt(tau) * invPhi(p))
          })),
          probAboveTarget: distribution.probAboveTarget,
          probReachTarget: distribution.probReachTarget
        }
      : null,
    pool: {
      total: screened.stats.total,
      accepted: screened.stats.accepted,
      rejected: screened.stats.rejected,
      rejectionReasons: screened.rejected.slice(0, 20)
    },
    history: { dates: history.dates, contracts: Object.keys(historyStats).length },
    paramsHash,
    dataHash: quoteFingerprint,
    engineVersion: ENGINE_VERSION,
    status: recommendations.length ? 'ok' : 'empty',
    createdAt: new Date().toISOString(),
    warnings: [...new Set(warnings)],
    recommendations,
    candidates,
    rejected: guarded.filter((record) => record.rejected)
  }
  writeOptionRun(config, run)
  pruneOptionRuns(config, request.ticker, recommend.keepRuns)
  return { ...run, cached: false, historyDates: chain.historyDates ?? [] }
}

/**
 * Daily bars for the underlying, wide enough to cover both the volatility window
 * and the target date.
 * @param {any} config @param {string} ticker @param {string|null} targetDate
 * @param {string} expiry @param {string[]} warnings
 */
async function loadBars(config, ticker, targetDate, expiry, warnings) {
  const end = new Date().toISOString().slice(0, 10)
  const startDate = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10)
  try {
    const result = await loadKline({ ticker, start: startDate, end, config, force: false })
    warnings.push(...(result.warnings ?? []))
    return result.bars ?? []
  } catch (error) {
    warnings.push(`标的历史日线不可用（${error?.message ?? error}），HV 与趋势判断将缺失`)
    return []
  }
}

/**
 * Force a recompute: same as `buildRecommendation` with `force: true`, so the
 * stored run is replaced instead of reused. This is the third lifecycle role the
 * architecture test requires of a data-bearing domain.
 * @param {Object} input @param {any} config @param {{chain?:any, bars?:any[]}} [deps]
 */
export async function forceBuildRecommendation(input, config, deps = {}) {
  return buildRecommendation({ ...input, force: true }, config, deps)
}

/**
 * Read one stored run, or list the runs of a ticker.
 * @param {any} config
 * @param {{runId?:string, ticker?:string, limit?:number}} [options]
 */
export function queryRecommendations(config, { runId = null, ticker = null, limit = 20 } = {}) {
  if (runId) {
    const run = readOptionRun(config, runId)
    return run ? { found: true, run } : { found: false, message: `未找到推荐运行 ${runId}` }
  }
  const runs = listOptionRuns(config, { ticker: ticker ? normalizeTicker(ticker).ticker : null, limit })
  return {
    found: runs.length > 0,
    runs: runs.map((run) => ({
      runId: run.runId,
      ticker: run.ticker,
      strategy: run.strategy,
      targetDate: run.targetDate,
      targetPrice: run.targetPrice,
      confidence: run.confidence,
      expiry: run.expiry,
      status: run.status,
      createdAt: run.createdAt,
      recommendationCount: Array.isArray(run.recommendations) ? run.recommendations.length : 0
    }))
  }
}

/** Strategy catalog for the facade. @param {any} config */
export function queryStrategies(config) {
  return listStrategies(config?.option ?? {})
}

