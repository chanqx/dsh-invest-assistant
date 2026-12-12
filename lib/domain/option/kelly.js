/**
 * Kelly scoring for one option combination (L3 domain, pure).
 *
 * A recommendation is scored the way any bet is: from the distribution of its
 * terminal PnL, not from a view about the underlying. The two inputs Kelly needs
 * are read straight off the price grid built in `normal.js`:
 *
 *   p = Σ_{R_i > 0} w_i                       probability of finishing in profit
 *   b = mean(R_i | R_i > 0) / riskUnit        profit per unit of capital at risk
 *
 * `riskUnit` is the capital genuinely committed — the net debit for a debit
 * structure, the maximum loss for a credit structure — so a short premium trade
 * is measured against its margin rather than against the cash it received.
 * @module lib/domain/option/kelly
 */

/** Probability at or below which a candidate has no claim to capital. */
const MIN_WIN_PROBABILITY = 1e-9

/**
 * Kelly fraction of capital for a bet with win probability `p` and net odds `b`.
 *
 * `f* = (p(b+1) - 1) / b`, algebraically `p - (1-p)/b`. A non-positive result
 * means the bet has no edge and the caller should skip it rather than clamp it to
 * zero silently.
 *
 * @param {number} p win probability in [0,1]
 * @param {number} b net odds, profit per unit risked when winning
 * @returns {number} raw Kelly fraction (may be negative)
 */
export function kellyFraction(p, b) {
  const prob = Number(p)
  const odds = Number(b)
  if (!Number.isFinite(prob) || !Number.isFinite(odds)) return 0
  if (prob <= 0) return -1
  if (prob >= 1) return 1
  if (!(odds > 0)) return -1
  return (prob * (odds + 1) - 1) / odds
}

/**
 * Scale a raw Kelly fraction to the fraction actually suggested.
 *
 * Full Kelly assumes `p` and `b` are true; here they come from a model, so the
 * sizing is deliberately conservative: a quarter Kelly capped at a third of
 * capital. Both come from config (`kelly.fraction` / `kelly.maxFraction`).
 *
 * @param {number} fStar raw Kelly fraction
 * @param {{fraction?:number, maxFraction?:number}} [limits]
 * @returns {number} suggested fraction in [0, maxFraction]
 */
export function fractionalKelly(fStar, { fraction = 0.25, maxFraction = 0.35 } = {}) {
  const scaled = Number(fStar) * Number(fraction)
  if (!Number.isFinite(scaled) || scaled <= 0) return 0
  const cap = Number(maxFraction)
  return Number.isFinite(cap) && cap > 0 ? Math.min(scaled, cap) : scaled
}

/**
 * Probability-weighted score of a payoff, over the grid built by `priceGrid`.
 *
 * `pnl` and `weights` must be the same length and correspond node by node.
 * `riskUnit` is expressed in the SAME currency unit as `pnl` — `valueLegsOnGrid`
 * returns per-contract figures, so this is the risk of one contract, not of one
 * share. Mixing the two units silently inflates Kelly by the multiplier.
 *
 * @param {Object} input
 * @param {number[]} input.pnl PnL of one combination at each grid price
 * @param {number[]} input.weights probability of each grid price (sums to 1)
 * @param {number} input.riskUnit capital at risk for one combination (> 0)
 * @returns {{p:number, q:number, b:number, expectedReturn:number,
 *            meanWin:number, meanLoss:number, profitable:boolean}}
 */
export function scorePayoff({ pnl, weights, riskUnit }) {
  const unit = Number(riskUnit)
  const count = Math.min(pnl?.length ?? 0, weights?.length ?? 0)
  if (!(unit > 0) || count === 0) {
    return { p: 0, q: 1, b: 0, expectedReturn: 0, meanWin: 0, meanLoss: 0, profitable: false }
  }
  let p = 0
  let weightWin = 0
  let weightLoss = 0
  let weightedTotal = 0
  for (let i = 0; i < count; i += 1) {
    const w = Number(weights[i])
    const value = Number(pnl[i])
    if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(value)) continue
    weightedTotal += w * value
    if (value > 0) {
      p += w
      weightWin += w * value
    } else if (value < 0) {
      weightLoss += w * -value
    }
  }
  const q = 1 - p
  const meanWin = p > MIN_WIN_PROBABILITY ? weightWin / p : 0
  const meanLoss = q > MIN_WIN_PROBABILITY ? weightLoss / q : 0
  return {
    p,
    q,
    // Profit per unit risked, conditional on winning. Not "odds minus one": the
    // whole riskUnit is lost on the losing side, which is the bet Kelly models.
    b: meanWin / unit,
    expectedReturn: weightedTotal / unit,
    meanWin,
    meanLoss,
    profitable: weightedTotal > 0
  }
}

/**
 * Contracts to trade for a suggested fraction of capital.
 *
 * Sizing rounds DOWN and never below `minContracts`: the point of the exercise is
 * a position that fits the account, so an oversized "1 contract minimum" is
 * reported as unaffordable instead of quietly exceeding the risk budget.
 *
 * @param {Object} input
 * @param {number} input.capital account capital
 * @param {number} input.fraction suggested fraction of capital
 * @param {number} input.riskPerContract capital at risk for one contract (> 0)
 * @param {number} [input.minContracts]
 * @returns {{contracts:number, budget:number, capitalUsed:number, capitalUsedPct:number,
 *            affordable:boolean}}
 */
export function sizePosition({ capital, fraction, riskPerContract, minContracts = 1 }) {
  const budget = Number(capital) * Number(fraction)
  const risk = Number(riskPerContract)
  const floor = Math.max(1, Math.floor(Number(minContracts) || 1))
  if (!(budget > 0) || !(risk > 0) || !Number.isFinite(budget)) {
    return { contracts: 0, budget: Math.max(0, budget), capitalUsed: 0, capitalUsedPct: 0, affordable: false }
  }
  const raw = Math.floor(budget / risk)
  if (raw < floor) {
    return { contracts: 0, budget, capitalUsed: 0, capitalUsedPct: 0, affordable: false }
  }
  const capitalUsed = raw * risk
  return {
    contracts: raw,
    budget,
    capitalUsed,
    capitalUsedPct: Number(capital) > 0 ? (capitalUsed / Number(capital)) * 100 : 0,
    affordable: true
  }
}

/**
 * Full Kelly verdict for one candidate.
 *
 * Everything is per contract: `pnl` comes from `valueLegsOnGrid` (already
 * multiplied by the contract multiplier) and `riskPerContract` is the maximum
 * loss of one contract, so `contracts` below counts real tradable lots.
 *
 * @param {Object} input
 * @param {number[]} input.pnl PnL of one contract across the grid
 * @param {number[]} input.weights grid probabilities
 * @param {number} input.riskPerContract capital at risk for one contract (> 0)
 * @param {number} input.capital account capital
 * @param {{fraction?:number, maxFraction?:number, minContracts?:number}} [limits]
 * @returns {Object} scoring fields merged with the sizing decision
 */
export function evaluate({ pnl, weights, riskPerContract, capital, limits = {} }) {
  const risk = Number(riskPerContract)
  const score = scorePayoff({ pnl, weights, riskUnit: risk })
  const fStar = kellyFraction(score.p, score.b)
  const fraction = fractionalKelly(fStar, limits)
  const sizing = sizePosition({
    capital,
    fraction,
    riskPerContract: risk,
    minContracts: limits.minContracts ?? 1
  })
  return { ...score, riskPerContract: risk, fStar, fraction, ...sizing }
}
