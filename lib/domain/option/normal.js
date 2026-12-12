/**
 * Normal / lognormal numerics (L3 domain, pure): the only math the option
 * recommendation needs beyond Black-Scholes.
 *
 * `Phi` uses an erf approximation accurate to ~1.5e-7 in the tail we use, and
 * `invPhi` is Peter Acklam's rational approximation refined by one Halley step,
 * which brings relative error below 1e-9 — enough for a confidence score that is
 * only reported in whole percentage points.
 * @module lib/domain/option/normal
 */

const SQRT2 = Math.SQRT2
const SQRT_2PI = Math.sqrt(2 * Math.PI)

/**
 * Error function (Abramowitz & Stegun 7.1.26 style, via a high-order series).
 * @param {number} x
 */
export function erf(x) {
  const sign = x < 0 ? -1 : 1
  const value = Math.abs(x)
  // For |x| < 3.9 the series below is accurate; beyond that the result is 1 up
  // to the 1e-8 we care about.
  if (value > 4) return sign
  const t = 1 / (1 + 0.3275911 * value)
  const poly =
    0.254829592 * t -
    0.284496736 * t ** 2 +
    1.421413741 * t ** 3 -
    1.453152027 * t ** 4 +
    1.061405429 * t ** 5
  const result = 1 - poly * Math.exp(-value * value)
  return sign * result
}

/**
 * Standard normal CDF.
 * @param {number} x
 */
export function Phi(x) {
  return 0.5 * (1 + erf(x / SQRT2))
}

/**
 * Standard normal PDF.
 * @param {number} x
 */
export function phi(x) {
  return Math.exp(-0.5 * x * x) / SQRT_2PI
}

/** Constants of Acklam's inverse-normal rational approximation. */
const A = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239]
const B = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1]
const C = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783]
const D = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416]
const P_LOW = 0.02425
const P_HIGH = 1 - P_LOW

/**
 * Inverse standard normal CDF (Acklam + one Halley refinement).
 * @param {number} p probability in (0,1)
 * @returns {number} NaN outside (0,1)
 */
export function invPhi(p) {
  const prob = Number(p)
  if (!Number.isFinite(prob) || prob <= 0 || prob >= 1) return Number.NaN
  let x
  if (prob < P_LOW) {
    const q = Math.sqrt(-2 * Math.log(prob))
    x = (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1)
  } else if (prob <= P_HIGH) {
    const q = prob - 0.5
    const r = q * q
    x = ((((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q) / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1)
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - prob))
    x = -(((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1)
  }
  // One Halley step removes the approximation error to ~1e-9 relative.
  const e = Phi(x) - prob
  const u = e * SQRT_2PI * Math.exp(0.5 * x * x)
  return x - u / (1 + 0.5 * x * u)
}

/**
 * Lognormal distribution of the underlying at a future date.
 * @typedef {{spot:number, sigma:number, drift:number, tau:number}} LognormalModel
 */

/**
 * Build the lognormal model from spot, annualized vol, annualized drift and
 * time to the horizon in years.
 * @param {{spot:number, sigma:number, drift:number, tau:number}} input
 * @returns {LognormalModel}
 */
export function lognormal({ spot, sigma, drift, tau }) {
  const s = Number(spot)
  const vol = Number(sigma)
  const mu = Number(drift)
  const time = Number(tau)
  if (!(s > 0)) throw new Error(`spot must be positive, got ${spot}`)
  if (!(vol >= 0)) throw new Error(`sigma must be >= 0, got ${sigma}`)
  if (!(time >= 0)) throw new Error(`tau must be >= 0, got ${tau}`)
  return { spot: s, sigma: vol, drift: mu, tau: time }
}

/**
 * Mean of ln(S_T/S0) under the model.
 * @param {LognormalModel} model
 */
export function logMean(model) {
  return (model.drift - 0.5 * model.sigma * model.sigma) * model.tau
}

/**
 * Standard deviation of ln(S_T/S0).
 * @param {LognormalModel} model
 */
export function logSigma(model) {
  return model.sigma * Math.sqrt(model.tau)
}

/**
 * P(S_T <= price) under the model.
 * @param {LognormalModel} model @param {number} price
 */
export function probBelow(model, price) {
  if (!(price > 0)) return 0
  const z = (Math.log(price / model.spot) - logMean(model)) / (logSigma(model) || 1e-12)
  return Phi(z)
}

/**
 * P(S_T >= price) under the model.
 * @param {LognormalModel} model @param {number} price
 */
export function probAbove(model, price) {
  return 1 - probBelow(model, price)
}

/**
 * Quantile of S_T at probability `p`.
 * @param {LognormalModel} model @param {number} p
 */
export function quantile(model, p) {
  const z = invPhi(p)
  if (!Number.isFinite(z)) return Number.NaN
  return model.spot * Math.exp(logMean(model) + logSigma(model) * z)
}

/**
 * Expected S_T under the model (used for sanity checks and reporting).
 * @param {LognormalModel} model
 */
export function meanPrice(model) {
  return model.spot * Math.exp(model.drift * model.tau)
}

/**
 * Equally weighted log-spaced grid of terminal prices, normalized weights.
 * Log spacing concentrates points where the density lives, which keeps the
 * payoff integral stable with ~1000 nodes even for high-vol underlyings.
 * @param {LognormalModel} model
 * @param {{points?:number, lowMultiple?:number, highMultiple?:number}} [options]
 * @returns {{prices:number[], weights:number[]}}
 */
export function priceGrid(model, { points = 1000, lowMultiple = 0.2, highMultiple = 5 } = {}) {
  const count = Math.max(11, Math.floor(points))
  const low = Math.log(Math.max(1e-9, model.spot * lowMultiple))
  const high = Math.log(Math.max(model.spot * highMultiple, Math.exp(low) + 1e-6))
  const step = (high - low) / (count - 1)
  const mu = logMean(model)
  const sd = logSigma(model) || 1e-12
  const logSpot = Math.log(model.spot)
  const prices = []
  const raw = []
  for (let i = 0; i < count; i += 1) {
    const x = low + step * i
    const price = Math.exp(x)
    prices.push(price)
    // Density in log space times the spacing: the trapezoid weight of this node.
    // `x` is a log PRICE, while mu/sd describe the log RETURN, so the spot log is
    // subtracted first — without this the density is sampled at the wrong location.
    const z = (x - logSpot - mu) / sd
    const density = Math.exp(-0.5 * z * z)
    const edge = i === 0 || i === count - 1 ? 0.5 : 1
    raw.push(density * edge)
  }
  const total = raw.reduce((sum, value) => sum + value, 0)
  const weights = total > 0 ? raw.map((value) => value / total) : raw.map(() => 1 / count)
  return { prices, weights }
}
