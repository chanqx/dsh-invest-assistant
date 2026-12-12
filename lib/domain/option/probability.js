/**
 * Confidence-score calibration (L3 domain, pure): turn "I think AAPL is 220 by
 * 2026-12-31, and I am 80% sure" into a lognormal distribution of the terminal
 * price.
 *
 * The score is a QUANTILE, not a volatility multiplier: `confidence = 80` means
 * P(S_T >= targetPrice) = 0.80 for an upside view (and P(S_T <= targetPrice) =
 * 0.80 for a downside view). The market supplies the shape (annualized sigma), the
 * user supplies where the median sits — that gap is the whole alpha of a
 * recommendation.
 * @module lib/domain/option/probability
 */
import { invPhi, lognormal, probAbove } from './normal.js'

/** Scores at or below this carry no usable directional information. */
export const MIN_CONFIDENCE = 50

/**
 * @typedef {Object} CalibrationInput
 * @property {number} spot current underlying price
 * @property {number} targetPrice the user's expected price on the target date
 * @property {number} confidence 0-100 score
 * @property {number} sigma annualized volatility (fraction, e.g. 0.35)
 * @property {number} tau years from today to the target date
 * @property {number} driftCapAnnualPct absolute annual drift cap in percent
 */

/**
 * Validate the calibration inputs and report why they cannot be used.
 * @param {CalibrationInput} input
 * @returns {{ok:boolean, reason:string|null}}
 */
export function validateCalibration(input) {
  const { spot, targetPrice, confidence, sigma, tau } = input
  if (!(Number(spot) > 0)) return { ok: false, reason: '缺少有效的标的现价（spot）' }
  if (!(Number(targetPrice) > 0)) return { ok: false, reason: '目标价必须为正数' }
  if (!Number.isFinite(Number(sigma)) || Number(sigma) <= 0) return { ok: false, reason: '波动率不可用（IV 与 HV 均缺失）' }
  if (!(Number(tau) > 0)) return { ok: false, reason: '预测日必须晚于今天' }
  const score = Number(confidence)
  if (!Number.isFinite(score) || score <= 0 || score >= 100) return { ok: false, reason: '信心指数必须在 0–100 之间（不含端点）' }
  if (score < MIN_CONFIDENCE) {
    return { ok: false, reason: `信心指数 ${score} 低于 ${MIN_CONFIDENCE}，不具备方向性观点（可改用 classic 策略族）` }
  }
  return { ok: true, reason: null }
}

/**
 * Direction implied by comparing the target price with the current spot.
 * @param {number} spot @param {number} targetPrice
 * @returns {'bull'|'bear'|'flat'}
 */
export function directionOf(spot, targetPrice) {
  const s = Number(spot)
  const t = Number(targetPrice)
  if (!(s > 0) || !(t > 0)) return 'flat'
  if (t > s * 1.0001) return 'bull'
  if (t < s * 0.9999) return 'bear'
  return 'flat'
}

/**
 * Solve the annualized drift that makes the target price sit exactly at the
 * user's confidence quantile. Returns the capped drift plus the warnings raised
 * while solving, so a clipped drift is never silently passed through.
 *
 *   ln(P/S0) = (mu - sigma^2/2) * tau + sigma * sqrt(tau) * z
 *
 * `z` is the quantile of `P` in the log distribution, so the view decides its
 * sign: an upside view wants `P(S_T >= P) = score`, which puts `P` at the
 * `1 - score` quantile (`z = invPhi(1 - score)`, negative for a high score); a
 * downside view wants `P(S_T <= P) = score`, which is `z = invPhi(score)`.
 *
 * @param {CalibrationInput} input
 * @returns {{drift:number, driftPct:number, rawDrift:number, rawDriftPct:number,
 *            capped:boolean, direction:'bull'|'bear'|'flat', z:number, warnings:string[]}}
 */
export function calibrateDrift(input) {
  const { spot, targetPrice, confidence, sigma, tau, driftCapAnnualPct } = input
  const score = Number(confidence) / 100
  const direction = directionOf(spot, targetPrice)
  const vol = Number(sigma)
  const time = Number(tau)
  // A flat view carries no direction; fall back to the upside convention so the
  // distribution stays well defined (P(S_T >= target) = score).
  const z = direction === 'bear' ? invPhi(score) : invPhi(1 - score)
  if (!Number.isFinite(z)) throw new Error(`cannot invert confidence ${confidence}`)
  const logRatio = Math.log(Number(targetPrice) / Number(spot))
  const rawDrift = (logRatio + (vol * vol * time) / 2 - vol * Math.sqrt(time) * z) / time
  const cap = Math.abs(Number(driftCapAnnualPct ?? 0)) / 100
  const warnings = []
  let drift = rawDrift
  let capped = false
  if (cap > 0 && Math.abs(rawDrift) > cap) {
    drift = Math.sign(rawDrift) * cap
    capped = true
    warnings.push(
      `信心分 ${confidence} 与目标价 ${targetPrice} 隐含的年化漂移 ${(rawDrift * 100).toFixed(0)}% 超过上限 ${(cap * 100).toFixed(0)}%，已按上限截断`
    )
  }
  return {
    drift,
    driftPct: drift * 100,
    rawDrift,
    rawDriftPct: rawDrift * 100,
    capped,
    direction,
    z,
    warnings
  }
}

/**
 * Full calibration: validated inputs, the drift, and the resulting model with the
 * probability the target is reached (which equals the score unless the drift was
 * capped).
 * @param {CalibrationInput} input
 */
export function buildDistribution(input) {
  const check = validateCalibration(input)
  if (!check.ok) throw new Error(check.reason)
  const calibrated = calibrateDrift(input)
  const model = lognormal({
    spot: Number(input.spot),
    sigma: Number(input.sigma),
    drift: calibrated.drift,
    tau: Number(input.tau)
  })
  const probAboveTarget = probAbove(model, Number(input.targetPrice))
  return {
    model,
    direction: calibrated.direction,
    z: calibrated.z,
    score: Number(input.confidence) / 100,
    targetPrice: Number(input.targetPrice),
    drift: calibrated.drift,
    driftPct: calibrated.driftPct,
    rawDrift: calibrated.rawDrift,
    rawDriftPct: calibrated.rawDriftPct,
    capped: calibrated.capped,
    probAboveTarget,
    // For a bearish view the score is the probability of being BELOW the target.
    probReachTarget: calibrated.direction === 'bear' ? 1 - probAboveTarget : probAboveTarget,
    warnings: calibrated.warnings
  }
}
