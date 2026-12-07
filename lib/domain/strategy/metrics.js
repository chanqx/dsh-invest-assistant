/**
 * Trading-strategy engine (L3 domain): performance analytics.
 *
 * Turns the simulator's equity curve and round trips into the metrics the tool
 * reports. Every formula here is explainable and unit-tested; percentages are
 * returned as percentage numbers (12.5 means +12.5%).
 * @module lib/domain/strategy/metrics
 */

/** @param {number} value @param {number} digits */
function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** @param {number[]} values */
function mean(values) {
  if (!values.length) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/** Population standard deviation. @param {number[]} values */
function stdDev(values) {
  if (values.length < 2) return 0
  const average = mean(values)
  const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / values.length
  return Math.sqrt(variance)
}

/** @param {Array<{equity:number}>} equity */
function dailyReturns(equity) {
  const returns = []
  for (let i = 1; i < equity.length; i += 1) {
    const previous = equity[i - 1].equity
    if (previous > 0) returns.push(equity[i].equity / previous - 1)
  }
  return returns
}

/** @param {Array<{equity:number}>} equity */
function maxDrawdownPct(equity) {
  let peak = equity.length ? equity[0].equity : 0
  let worst = 0
  for (const point of equity) {
    if (point.equity > peak) peak = point.equity
    if (peak > 0) worst = Math.max(worst, (peak - point.equity) / peak)
  }
  return worst * 100
}

/**
 * Compute the backtest metrics.
 * @param {{
 *   equity: Array<{equity:number, exposure?:number, close?:number}>,
 *   roundTrips: Array<{pnl:number, returnPct:number, days:number}>,
 *   fills?: Array<any>,
 *   capital: number,
 *   riskFreeRatePct?: number,
 *   tradingDaysPerYear?: number
 * }} input
 */
export function computeMetrics({
  equity = [],
  roundTrips = [],
  capital,
  riskFreeRatePct = 0,
  tradingDaysPerYear = 252
} = {}) {
  const initial = Number(capital)
  if (!equity.length || !(initial > 0)) {
    return {
      totalReturnPct: 0,
      cagrPct: 0,
      annualVolPct: 0,
      sharpe: 0,
      maxDrawdownPct: 0,
      calmar: 0,
      winRatePct: 0,
      profitFactor: 0,
      avgWinPct: 0,
      avgLossPct: 0,
      avgTradeDays: 0,
      tradeCount: 0,
      exposurePct: 0,
      benchmarkReturnPct: null,
      alphaPct: null,
      tradingDays: 0,
      finalEquity: initial,
      warnings: ['no equity curve to summarize']
    }
  }

  const finalEquity = equity.at(-1).equity
  const totalReturnPct = (finalEquity / initial - 1) * 100
  const years = equity.length / tradingDaysPerYear
  const cagrPct = years > 0 && finalEquity > 0 ? ((finalEquity / initial) ** (1 / years) - 1) * 100 : 0
  const returns = dailyReturns(equity)
  const annualVolPct = stdDev(returns) * Math.sqrt(tradingDaysPerYear) * 100
  const annualReturn = mean(returns) * tradingDaysPerYear * 100
  const sharpe = annualVolPct > 0 ? (annualReturn - Number(riskFreeRatePct)) / annualVolPct : 0
  const drawdownPct = maxDrawdownPct(equity)
  const calmar = drawdownPct > 0 ? cagrPct / drawdownPct : 0

  const wins = roundTrips.filter((trip) => trip.pnl > 0)
  const losses = roundTrips.filter((trip) => trip.pnl <= 0)
  const grossProfit = wins.reduce((sum, trip) => sum + trip.pnl, 0)
  const grossLoss = Math.abs(losses.reduce((sum, trip) => sum + trip.pnl, 0))
  const winRatePct = roundTrips.length ? (wins.length / roundTrips.length) * 100 : 0
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0
  const avgWinPct = wins.length ? mean(wins.map((trip) => trip.returnPct)) : 0
  const avgLossPct = losses.length ? mean(losses.map((trip) => trip.returnPct)) : 0
  const avgTradeDays = roundTrips.length ? mean(roundTrips.map((trip) => trip.days)) : 0
  const exposurePct = (equity.filter((point) => point.exposure > 0).length / equity.length) * 100

  const firstClose = equity.find((point) => Number.isFinite(point.close))?.close
  const lastClose = [...equity].reverse().find((point) => Number.isFinite(point.close))?.close
  const benchmarkReturnPct = firstClose > 0 && lastClose > 0 ? (lastClose / firstClose - 1) * 100 : null

  return {
    totalReturnPct: round(totalReturnPct, 4),
    cagrPct: round(cagrPct, 4),
    annualVolPct: round(annualVolPct, 4),
    sharpe: round(sharpe, 4),
    maxDrawdownPct: round(drawdownPct, 4),
    calmar: round(calmar, 4),
    winRatePct: round(winRatePct, 4),
    profitFactor: round(profitFactor, 4),
    avgWinPct: round(avgWinPct, 4),
    avgLossPct: round(avgLossPct, 4),
    avgTradeDays: round(avgTradeDays, 1),
    tradeCount: roundTrips.length,
    exposurePct: round(exposurePct, 2),
    benchmarkReturnPct: round(benchmarkReturnPct, 4),
    alphaPct: benchmarkReturnPct == null ? null : round(totalReturnPct - benchmarkReturnPct, 4),
    tradingDays: equity.length,
    finalEquity: round(finalEquity, 2),
    warnings: []
  }
}
