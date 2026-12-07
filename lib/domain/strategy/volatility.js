/**
 * Trading-strategy engine (L3 domain): volatility-targeting position sizing.
 *
 * Volatility targeting makes the *risk* of a position constant instead of its
 * cash value: the exposure is scaled by `targetVol / realizedVol`, so a calm
 * name is held larger and a wild one smaller. Realized volatility is estimated
 * from ATR — `(ATR / price) * sqrt(252)` — because the rule set already gets an
 * ATR per bar from the simulator, so no extra series or signature change is
 * needed to put the switch on an existing strategy.
 *
 * Pure functions: no configuration, no clock.
 * @module lib/domain/strategy/volatility
 */

/** Convention for annualizing a daily volatility. */
export const ANNUAL_TRADING_DAYS = 252

/**
 * Annualized volatility in percent, estimated from ATR over the current price.
 * @param {number} atrValue
 * @param {number} price
 * @returns {number|null} `null` when the inputs cannot produce a ratio
 */
export function annualizedVolPct(atrValue, price) {
  const atr = Number(atrValue)
  const last = Number(price)
  if (!(atr > 0) || !(last > 0)) return null
  return (atr / last) * Math.sqrt(ANNUAL_TRADING_DAYS) * 100
}

/**
 * Shares implied by a volatility target, before cash and lot rounding.
 * The leverage cap (`maxPositionPct`) is applied to the *notional*, so a very
 * quiet name cannot be levered past the cap by a tiny realized volatility.
 * @param {{
 *   equity: number,
 *   price: number,
 *   atrValue: number,
 *   targetVolPct: number,
 *   maxPositionPct: number,
 *   cash: number,
 *   lotSize?: number
 * }} input
 * @returns {number} whole shares, 0 when the target is unreachable
 */
export function volTargetShares({ equity, price, atrValue, targetVolPct, maxPositionPct, cash, lotSize = 1 }) {
  const realized = annualizedVolPct(atrValue, price)
  const target = Number(targetVolPct)
  const last = Number(price)
  if (realized == null || !(target > 0) || !(last > 0) || !(equity > 0)) return 0
  const leverage = target / realized
  const notionalCap = (equity * Math.max(0, Number(maxPositionPct) || 0)) / 100
  const notional = Math.min(equity * leverage, notionalCap)
  const byCash = Number(cash) > 0 ? Math.floor(Number(cash) / last) : 0
  const shares = Math.min(Math.floor(notional / last), byCash)
  const lot = Math.max(1, Math.round(Number(lotSize) || 1))
  return Math.max(0, Math.floor(shares / lot) * lot)
}
