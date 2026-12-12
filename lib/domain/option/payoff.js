/**
 * Option pricing and portfolio valuation (L3 domain, pure).
 *
 * Two things live here and nothing else: a Black-Scholes price for one leg, and
 * the valuation of a multi-leg portfolio on a terminal-price grid. Kelly scoring
 * is a separate module so the two can be tested independently.
 *
 * Valuation convention (see design 3.2): a recommendation is marked at
 * `targetDate`, NOT at expiry, so each leg is priced with the time left between
 * `targetDate` and expiry. With less than a day left the leg falls back to its
 * intrinsic value, which keeps BS stable as tau approaches zero.
 * @module lib/domain/option/payoff
 */

const DAY_MS = 86400000
const YEAR_DAYS = 365
/** Below this many days the remaining time value is noise: use intrinsic only. */
const MIN_TAU_DAYS = 1

/**
 * Error function (Abramowitz & Stegun 7.1.26, |error| < 1.5e-7).
 * @param {number} x
 */
function erf(x) {
  const sign = x < 0 ? -1 : 1
  const value = Math.abs(x)
  const t = 1 / (1 + 0.3275911 * value)
  const poly =
    0.254829592 * t -
    0.284496736 * t ** 2 +
    1.421413741 * t ** 3 -
    1.453152027 * t ** 4 +
    1.061405429 * t ** 5
  return sign * (1 - poly * Math.exp(-value * value))
}

/**
 * Standard normal CDF: CDF(x) = 0.5 * (1 + erf(x / sqrt(2))).
 * Keeping this local keeps the pricing module dependency-free.
 * @param {number} x
 */
function normCdf(x) {
  return 0.5 * (1 + erf(Number(x) / Math.SQRT2))
}

/** @param {number} x */
function normPdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI)
}

/**
 * Intrinsic value of one option.
 * @param {number} spot @param {number} strike @param {'CALL'|'PUT'} type
 */
export function intrinsic(spot, strike, type) {
  const s = Number(spot)
  const k = Number(strike)
  // Zero spot is a legitimate terminal price (worthless underlying), not missing data.
  if (!(s >= 0) || !(k > 0)) return 0
  return String(type).toUpperCase() === 'PUT' ? Math.max(0, k - s) : Math.max(0, s - k)
}

/**
 * Black-Scholes price of one European option, per share (multiply by the contract
 * multiplier for a contract price).
 * @param {{spot:number, strike:number, tau:number, sigma:number, rate:number,
 *          type:'CALL'|'PUT'|string}} leg
 */
export function blackScholes({ spot, strike, tau, sigma, rate = 0, type }) {
  const s = Number(spot)
  const k = Number(strike)
  const time = Number(tau)
  const vol = Number(sigma)
  const r = Number(rate) || 0
  const kind = String(type).toUpperCase() === 'PUT' ? 'PUT' : 'CALL'
  if (!(s > 0) || !(k > 0)) return 0
  if (!(time > 0) || !(vol > 0)) return intrinsic(s, k, kind)
  const sqrtT = Math.sqrt(time)
  const d1 = (Math.log(s / k) + (r + (vol * vol) / 2) * time) / (vol * sqrtT)
  const d2 = d1 - vol * sqrtT
  if (kind === 'PUT') return k * Math.exp(-r * time) * normCdf(-d2) - s * normCdf(-d1)
  return s * normCdf(d1) - k * Math.exp(-r * time) * normCdf(d2)
}

/**
 * Greek values for one leg, reported next to the recommendation (not used in
 * scoring — the grid valuation already carries the full payoff shape).
 * @param {{spot:number, strike:number, tau:number, sigma:number, rate:number, type:string}} leg
 */
export function greeks(leg) {
  const s = Number(leg.spot)
  const k = Number(leg.strike)
  const time = Number(leg.tau)
  const vol = Number(leg.sigma)
  const r = Number(leg.rate) || 0
  const isPut = String(leg.type).toUpperCase() === 'PUT'
  if (!(s > 0) || !(k > 0) || !(time > 0) || !(vol > 0)) return { delta: 0, gamma: 0, vega: 0, theta: 0, rho: 0 }
  const sqrtT = Math.sqrt(time)
  const d1 = (Math.log(s / k) + (r + (vol * vol) / 2) * time) / (vol * sqrtT)
  const d2 = d1 - vol * sqrtT
  const disc = Math.exp(-r * time)
  const delta = isPut ? normCdf(d1) - 1 : normCdf(d1)
  const gamma = normPdf(d1) / (s * vol * sqrtT)
  const vega = (s * normPdf(d1) * sqrtT) / 100
  const thetaCall = (-(s * normPdf(d1) * vol) / (2 * sqrtT) - r * k * disc * normCdf(d2)) / YEAR_DAYS
  const thetaPut = (-(s * normPdf(d1) * vol) / (2 * sqrtT) + r * k * disc * normCdf(-d2)) / YEAR_DAYS
  const rho = isPut
    ? (-k * time * disc * normCdf(-d2)) / 100
    : (k * time * disc * normCdf(d2)) / 100
  return { delta, gamma, vega, theta: isPut ? thetaPut : thetaCall, rho }
}

/**
 * Days between two ISO dates, or between a date and "today" when `to` is absent.
 * @param {string} from @param {string} [to]
 */
export function daysBetween(from, to) {
  const start = Date.parse(`${String(from).slice(0, 10)}T00:00:00Z`)
  const end = to ? Date.parse(`${String(to).slice(0, 10)}T00:00:00Z`) : Date.now()
  if (!Number.isFinite(start) || !Number.isFinite(end)) return Number.NaN
  return (end - start) / DAY_MS
}

/**
 * Years between two dates (365-day convention, matching the backtest config).
 * @param {string} from @param {string} to
 */
export function yearsBetween(from, to) {
  const days = daysBetween(from, to)
  return Number.isFinite(days) ? days / YEAR_DAYS : Number.NaN
}

/**
 * @typedef {Object} Leg
 * @property {string} optionCode
 * @property {'CALL'|'PUT'} type
 * @property {number} strike
 * @property {1|-1} side +1 long, -1 short
 * @property {number} quantity contracts per unit of the combination
 * @property {number} price premium per share at entry (mid)
 * @property {number} [sigma] leg implied vol, defaults to the context sigma
 * @property {string} [expiry]
 */

/**
 * Multiplier (shares per contract) of a leg. Futu reports lot size per contract;
 * US equity options are 100 but the snapshot is authoritative.
 * @param {any} contract
 */
export function multiplierOf(contract) {
  const lot = Number(contract?.lotSize)
  return Number.isFinite(lot) && lot > 0 ? lot : 100
}

/**
 * Value one portfolio on a terminal-price grid, as of `targetDate`.
 *
 * @param {Object} input
 * @param {Leg[]} input.legs
 * @param {number[]} input.prices terminal underlying prices
 * @param {number} input.netCost entry cash flow per combination, per share signed
 *        (a debit is positive, a credit negative)
 * @param {string} input.targetDate the marking date (YYYY-MM-DD)
 * @param {number} [input.rate]
 * @param {number} [input.defaultSigma] vol used when a leg has none
 * @param {number} [input.multiplier]
 * @returns {{values:number[], pnl:number[]}}
 */
export function valueLegsOnGrid({ legs, prices, netCost, targetDate, rate = 0, defaultSigma = 0.3, multiplier = 100 }) {
  const mult = Number(multiplier) > 0 ? Number(multiplier) : 100
  const years = legs.map((leg) => {
    const expiry = leg.expiry ? String(leg.expiry).slice(0, 10) : null
    const tau = expiry ? yearsBetween(targetDate, expiry) : 0
    return Number.isFinite(tau) && tau > 0 ? tau : 0
  })
  const values = []
  const pnl = []
  for (const price of prices) {
    let total = 0
    legs.forEach((leg, index) => {
      const sigma = Number(leg.sigma) > 0 ? Number(leg.sigma) : Number(defaultSigma)
      const tau = years[index] <= MIN_TAU_DAYS / YEAR_DAYS ? 0 : years[index]
      const unit =
        tau > 0
          ? blackScholes({ spot: price, strike: leg.strike, tau, sigma, rate, type: leg.type })
          : intrinsic(price, leg.strike, leg.type)
      total += Number(leg.side) * Number(leg.quantity ?? 1) * unit
    })
    const value = total * mult
    values.push(value)
    // PnL of one combination: exit value minus what was paid (netCost per share).
    pnl.push(value - Number(netCost) * mult)
  }
  return { values, pnl }
}

/**
 * Net entry cash flow per share of one combination: longs pay, shorts receive.
 * @param {Leg[]} legs
 */
export function netCostPerShare(legs) {
  return legs.reduce((sum, leg) => sum + Number(leg.side) * Number(leg.quantity ?? 1) * Number(leg.price ?? 0), 0)
}

/**
 * Maximum profit / loss and the break-even prices of a combination.
 *
 * Both bounds are taken over the full price range [0, 4*spot] rather than from a
 * closed-form per template: a four-leg iron condor has enough piecewise structure
 * that the numeric scan is shorter to read and identical in result. Between
 * break-evens the payoff is linear, so scanning the strike set plus the range ends
 * is exact.
 *
 * @param {Object} input
 * @param {Leg[]} input.legs
 * @param {number} input.netCost per-share net debit (negative = credit)
 * @param {number} input.spot
 * @param {number} [input.multiplier]
 * @param {number} [input.maxMultiple] upper price bound as a multiple of spot
 * @returns {{maxProfit:number, maxLoss:number, breakEvens:number[],
 *            unboundedProfit:boolean, unboundedLoss:boolean}}
 */
export function payoffBounds({ legs, netCost, spot, multiplier = 100, maxMultiple = 4 }) {
  const mult = Number(multiplier) > 0 ? Number(multiplier) : 100
  const s = Number(spot)
  const strikes = [...new Set(legs.map((leg) => Number(leg.strike)).filter((k) => k > 0))].sort((a, b) => a - b)
  const upper = Math.max(s * maxMultiple, strikes.length ? strikes[strikes.length - 1] * 1.5 : s * maxMultiple)
  // The payoff is piecewise linear, so its extremes sit on the breakpoints: the
  // strikes, 0 (worthless underlying) and a price far above every strike.
  const nodes = [0, ...strikes, upper]
  const points = []
  for (let i = 0; i < nodes.length; i += 1) {
    points.push(nodes[i])
    if (i + 1 < nodes.length) points.push((nodes[i] + nodes[i + 1]) / 2)
  }
  const payoffAt = (price) => {
    let total = 0
    for (const leg of legs) {
      total += Number(leg.side) * Number(leg.quantity ?? 1) * intrinsic(price, leg.strike, leg.type)
    }
    return total * mult - Number(netCost) * mult
  }
  const samples = points.map((price) => ({ price, pnl: payoffAt(price) }))
  const maxProfit = Math.max(...samples.map((item) => item.pnl))
  const maxLoss = Math.min(...samples.map((item) => item.pnl))

  // Beyond the highest strike every leg is either deep ITM (linear) or worthless,
  // so the slope at the right edge tells whether profit or loss is unbounded.
  const farProbe = upper * 2
  const farPnl = payoffAt(farProbe)
  const slopeRight = (farPnl - payoffAt(upper)) / (farProbe - upper)
  const unboundedProfit = slopeRight > 1e-9
  const unboundedLoss = slopeRight < -1e-9

  const breakEvens = []
  for (let i = 1; i < samples.length; i += 1) {
    const left = samples[i - 1]
    const right = samples[i]
    if (left.pnl === 0) {
      if (!breakEvens.includes(left.price)) breakEvens.push(left.price)
      continue
    }
    if (left.pnl * right.pnl < 0) {
      const ratio = Math.abs(left.pnl) / (Math.abs(left.pnl) + Math.abs(right.pnl))
      breakEvens.push(left.price + (right.price - left.price) * ratio)
    }
  }
  return {
    maxProfit: unboundedProfit ? Number.POSITIVE_INFINITY : maxProfit,
    maxLoss: unboundedLoss ? Number.NEGATIVE_INFINITY : maxLoss,
    breakEvens: breakEvens.filter((price) => price > 0).sort((a, b) => a - b),
    unboundedProfit,
    unboundedLoss
  }
}
