/**
 * Trading-strategy engine (L3 domain): per-period breakdown of one backtest.
 *
 * The whole-run metrics answer "how did the strategy do"; this module slices the
 * same equity curve and round trips into reporting periods so a quarter that
 * carried the year (or a year that gave it back) is visible. Slicing happens on
 * dates only, so it works for any calendar window the backtest returned.
 *
 * Conventions:
 * - a period's return is measured against the previous period's closing equity
 *   (the first period uses the initial capital), so period returns chain back to
 *   the total return;
 * - the drawdown of a period only looks at that period's own equity, which is
 *   what makes it different from the whole-run maximum drawdown;
 * - `tradeCount` counts round trips OPENED in the period, so the trades sum to
 *   the total trade count even when a position is still open at the end.
 * @module lib/domain/strategy/periods
 */

/** Reporting granularities understood by the facade and the page. */
export const PERIOD_GRAINS = ['quarter', 'half', 'year']

/** Aliases accepted from a URL / tool call. */
const GRAIN_ALIASES = {
  q: 'quarter',
  quarter: 'quarter',
  quarterly: 'quarter',
  h: 'half',
  half: 'half',
  h1: 'half',
  halfyear: 'half',
  y: 'year',
  year: 'year',
  annual: 'year',
  fy: 'year'
}

/**
 * Normalize a granularity name; throws on an unknown one so a typo cannot
 * silently fall back to a different table.
 * @param {string} [grain]
 */
export function normalizeGrain(grain = 'quarter') {
  const key = String(grain ?? 'quarter').trim().toLowerCase()
  const resolved = GRAIN_ALIASES[key]
  if (!resolved) throw new Error(`unknown period grain: ${grain} (expected ${PERIOD_GRAINS.join(' / ')})`)
  return resolved
}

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

/** Parse the `YYYY-MM-DD` date a bar/equity point carries. @param {string} date */
function yearOf(date) {
  const year = Number(String(date ?? '').slice(0, 4))
  return Number.isFinite(year) ? year : null
}

/** @param {string} date */
function monthOf(date) {
  const month = Number(String(date ?? '').slice(5, 7))
  return Number.isFinite(month) ? month : 0
}

/**
 * Period label for one date, in the labels the page already sorts (`2024Q1`).
 * @param {string} date YYYY-MM-DD
 * @param {string} grain quarter / half / year
 */
export function periodKeyOf(date, grain = 'quarter') {
  const year = yearOf(date)
  if (year == null) return 'unknown'
  if (grain === 'year') return `FY${year}`
  if (grain === 'half') return `${year}H${monthOf(date) <= 6 ? 1 : 2}`
  return `${year}Q${Math.min(3, Math.floor((monthOf(date) - 1) / 3)) + 1}`
}

/** Ordering rank of a period label, so the output is chronological. */
function periodOrder(period) {
  const text = String(period)
  // `FY2024` carries the year at offset 2; `2024Q1` / `2024H1` at offset 0.
  // Getting this wrong silently collapses every year to rank 0 and the table
  // comes back as 2024H1, 2025H1, 2024H2, 2025H2.
  const year = text.startsWith('FY') ? Number(text.slice(2, 6)) : Number(text.slice(0, 4))
  if (!Number.isFinite(year)) return 0
  if (text.startsWith('FY')) return year * 10 + 9
  const half = text.match(/H([12])$/)
  if (half) return year * 10 + Number(half[1])
  const quarter = text.match(/Q([1-4])$/)
  if (quarter) return year * 10 + Number(quarter[1])
  return year * 10
}

/** Group equity points by period, preserving bar order inside each group. */
function groupEquity(equity, grain) {
  const groups = new Map()
  for (const point of equity) {
    const key = periodKeyOf(point.date, grain)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(point)
  }
  return [...groups.entries()]
    .map(([period, points]) => ({ period, points }))
    .sort((a, b) => periodOrder(a.period) - periodOrder(b.period))
}

/** True when `date` sits inside [from, to] (string compare on ISO dates). */
function within(date, from, to) {
  const text = String(date ?? '')
  return text >= from && text <= to
}

/**
 * Slice one backtest into reporting periods.
 * @param {{
 *   equity?: Array<{date:string, equity:number, exposure?:number}>,
 *   roundTrips?: Array<{entryDate:string, pnl:number, returnPct:number, days:number}>,
 *   capital: number,
 *   grain?: string,
 *   riskFreeRatePct?: number,
 *   tradingDaysPerYear?: number
 * }} input
 */
export function computePeriodMetrics({
  equity = [],
  roundTrips = [],
  capital,
  grain = 'quarter',
  riskFreeRatePct = 0,
  tradingDaysPerYear = 252
} = {}) {
  const resolvedGrain = normalizeGrain(grain)
  const initial = Number(capital)
  if (!equity.length || !(initial > 0)) {
    return { grain: resolvedGrain, periods: [], totals: { returnPct: 0, tradeCount: 0 }, warnings: ['no equity curve to group'] }
  }

  let baseEquity = initial
  const periods = []
  for (const group of groupEquity(equity, resolvedGrain)) {
    const points = group.points
    const startDate = points[0].date
    const endDate = points.at(-1).date
    const closing = Number(points.at(-1).equity)

    // Drawdown inside the period only: the running peak restarts each period.
    let peak = Number(points[0].equity)
    let worst = 0
    for (const point of points) {
      if (point.equity > peak) peak = point.equity
      if (peak > 0) worst = Math.max(worst, (peak - point.equity) / peak)
    }

    const returns = []
    for (let i = 1; i < points.length; i += 1) {
      const previous = Number(points[i - 1].equity)
      if (previous > 0) returns.push(points[i].equity / previous - 1)
    }
    const annualVolPct = stdDev(returns) * Math.sqrt(tradingDaysPerYear) * 100
    const annualReturnPct = mean(returns) * tradingDaysPerYear * 100
    const sharpe = annualVolPct > 0 ? (annualReturnPct - Number(riskFreeRatePct)) / annualVolPct : 0

    const trips = roundTrips.filter((trip) => within(trip.entryDate, startDate, endDate))
    const wins = trips.filter((trip) => Number(trip.pnl) > 0)
    const exposurePct = (points.filter((point) => Number(point.exposure) > 0).length / points.length) * 100

    periods.push({
      period: group.period,
      startDate,
      endDate,
      tradingDays: points.length,
      returnPct: round((closing / baseEquity - 1) * 100, 4),
      maxDrawdownPct: round(worst * 100, 4),
      exposurePct: round(exposurePct, 2),
      sharpe: round(sharpe, 4),
      annualVolPct: round(annualVolPct, 4),
      tradeCount: trips.length,
      winRatePct: trips.length ? round((wins.length / trips.length) * 100, 4) : 0,
      pnl: round(trips.reduce((sum, trip) => sum + Number(trip.pnl || 0), 0), 2),
      endEquity: round(closing, 2)
    })
    baseEquity = closing
  }

  return {
    grain: resolvedGrain,
    periods,
    totals: {
      returnPct: round((Number(equity.at(-1).equity) / initial - 1) * 100, 4),
      tradeCount: roundTrips.length,
      periodCount: periods.length
    },
    warnings: []
  }
}
