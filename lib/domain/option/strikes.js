/**
 * Contract pool shaping (L3 domain, pure): everything that turns the raw chain
 * plus quotes into the small set of tradable legs the strategy templates pick
 * from.
 *
 * The templates in `strategies.js` never touch a quote row directly — they ask
 * for "the call nearest delta 0.30" or "the strike whose quoted IV is highest
 * near the money". Keeping that vocabulary here means each template stays a
 * short recipe and the liquidity rules exist in exactly one place.
 * @module lib/domain/option/strikes
 */

/** A leg the templates can use, already screened for tradability. */
/**
 * @typedef {Object} PoolLeg
 * @property {string} optionCode
 * @property {'CALL'|'PUT'} type
 * @property {number} strike
 * @property {string|null} expiry
 * @property {number} price mid price per share — the price every payoff uses
 * @property {number} sigma implied vol as a fraction (0.35, not 35)
 * @property {number|null} delta absolute delta
 * @property {number} volume
 * @property {number} openInterest
 * @property {number} bid
 * @property {number} ask
 * @property {number} spreadPct bid-ask spread as a percentage of mid
 * @property {number} lotSize
 * @property {number|null} daysToExpiry
 */

const DEFAULT_LOT = 100

/** @param {any} value */
function num(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Implied vol comes back from OpenD in percent (35.2 means 35.2%). Everything
 * downstream works in fractions, so convert once, here.
 * @param {any} value @returns {number|null}
 */
export function ivToFraction(value) {
  const raw = num(value)
  if (raw === null || raw <= 0) return null
  return raw > 2 ? raw / 100 : raw
}

/**
 * Join contracts with their quotes into pool entries.
 *
 * Contracts without a usable price are dropped: they cannot be traded and their
 * Kelly score would be fiction. `suspension` is respected because a halted
 * contract still quotes.
 *
 * @param {any[]} contracts normalized contracts from `infra/futu/option.js`
 * @param {any[]} quotes normalized quotes, joined on `optionCode`
 * @param {{defaultSigma?:number}} [options]
 * @returns {PoolLeg[]}
 */
export function buildPool(contracts, quotes, { defaultSigma = null } = {}) {
  const byCode = new Map()
  for (const quote of Array.isArray(quotes) ? quotes : []) {
    const code = quote?.optionCode
    if (code) byCode.set(String(code), quote)
  }
  const pool = []
  for (const contract of Array.isArray(contracts) ? contracts : []) {
    const code = contract?.optionCode ? String(contract.optionCode) : null
    if (!code) continue
    const quote = byCode.get(code)
    if (!quote) continue
    const type = String(contract.optionType ?? quote.optionType ?? '').toUpperCase()
    if (type !== 'CALL' && type !== 'PUT') continue
    const strike = num(contract.strikePrice) ?? num(quote.strikePrice)
    if (!(strike > 0)) continue
    const mid = num(quote.midPrice) ?? num(quote.lastPrice)
    if (!(mid > 0)) continue
    const bid = num(quote.bid) ?? 0
    const ask = num(quote.ask) ?? 0
    const sigma = ivToFraction(quote.impliedVolatility) ?? defaultSigma
    const lotSize = num(contract.lotSize)
    const rawDelta = num(quote.delta)
    pool.push({
      optionCode: code,
      type,
      strike,
      expiry: contract.expiry ? String(contract.expiry).slice(0, 10) : null,
      price: mid,
      sigma,
      delta: rawDelta === null ? null : Math.abs(rawDelta),
      volume: num(quote.volume) ?? 0,
      openInterest: num(quote.openInterest) ?? 0,
      bid,
      ask,
      spreadPct: mid > 0 && bid > 0 && ask > 0 ? ((ask - bid) / mid) * 100 : null,
      lotSize: lotSize !== null && lotSize > 0 ? lotSize : DEFAULT_LOT,
      daysToExpiry: num(quote.daysToExpiry)
    })
  }
  return pool
}

/**
 * Apply the liquidity and moneyness screens from `chain.*`.
 *
 * Each rejection is counted by reason rather than dropped silently — the report
 * shows why the pool is the size it is, which is the difference between "no
 * candidate" and "your filters excluded everything".
 *
 * @param {PoolLeg[]} pool
 * @param {{deltaMin?:number, deltaMax?:number, minVolume?:number,
 *          minOpenInterest?:number, maxSpreadPct?:number, maxLegs?:number}} [settings]
 * @returns {{accepted:PoolLeg[], rejected:{optionCode:string, reason:string}[], stats:Object}}
 */
export function screenPool(pool, settings = {}) {
  const deltaMin = num(settings.deltaMin) ?? 0.05
  const deltaMax = num(settings.deltaMax) ?? 0.95
  const minVolume = num(settings.minVolume) ?? 0
  const minOpenInterest = num(settings.minOpenInterest) ?? 0
  const maxSpreadPct = num(settings.maxSpreadPct)
  const accepted = []
  const rejected = []
  for (const leg of pool) {
    const reject = (reason) => rejected.push({ optionCode: leg.optionCode, reason })
    if (leg.delta !== null && (leg.delta < deltaMin || leg.delta > deltaMax)) {
      reject(`delta ${leg.delta.toFixed(3)} 超出 ${deltaMin}–${deltaMax}`)
      continue
    }
    if (leg.volume < minVolume) {
      reject(`成交量 ${leg.volume} < ${minVolume}`)
      continue
    }
    if (leg.openInterest < minOpenInterest) {
      reject(`持仓量 ${leg.openInterest} < ${minOpenInterest}`)
      continue
    }
    if (maxSpreadPct !== null && leg.spreadPct !== null && leg.spreadPct > maxSpreadPct) {
      reject(`买卖价差 ${leg.spreadPct.toFixed(1)}% > ${maxSpreadPct}%`)
      continue
    }
    accepted.push(leg)
  }
  return {
    accepted,
    rejected,
    stats: { total: pool.length, accepted: accepted.length, rejected: rejected.length }
  }
}

/** @param {PoolLeg[]} pool @param {'CALL'|'PUT'} type */
export function byType(pool, type) {
  const wanted = String(type).toUpperCase()
  return pool.filter((leg) => leg.type === wanted)
}

/** Sorted unique strikes of a pool (or of one side of it). @param {PoolLeg[]} pool */
export function strikeLadder(pool) {
  return [...new Set(pool.map((leg) => leg.strike))].sort((a, b) => a - b)
}

/**
 * The leg of `type` whose delta sits closest to `targetDelta`.
 *
 * Delta is the only moneyness measure that stays comparable across vol regimes,
 * which is why the templates are written in delta rather than in strike offsets.
 * Legs without a delta are skipped unless nothing else is available, in which
 * case distance to the target price is used as a fallback.
 *
 * @param {PoolLeg[]} pool @param {'CALL'|'PUT'} type @param {number} targetDelta
 * @param {{allowFallback?:boolean}} [options]
 * @returns {PoolLeg|null}
 */
export function nearestDelta(pool, type, targetDelta, { allowFallback = true } = {}) {
  const side = byType(pool, type)
  const target = num(targetDelta)
  if (!side.length || target === null) return null
  const withDelta = side.filter((leg) => leg.delta !== null)
  const candidates = withDelta.length ? withDelta : allowFallback ? side : []
  if (!candidates.length) return null
  let best = candidates[0]
  let bestGap = Number.POSITIVE_INFINITY
  for (const leg of candidates) {
    // Without a delta, prefer the more expensive leg: it is the closer to the money.
    const value = leg.delta !== null ? leg.delta : leg.price / Math.max(1e-9, leg.strike)
    const gap = Math.abs(value - target)
    if (gap < bestGap) {
      best = leg
      bestGap = gap
    }
  }
  return best
}

/**
 * The leg of `type` whose strike is closest to `price`.
 * @param {PoolLeg[]} pool @param {'CALL'|'PUT'} type @param {number} price
 */
export function nearestStrike(pool, type, price) {
  const side = byType(pool, type)
  const target = num(price)
  if (!side.length || target === null) return null
  let best = side[0]
  let bestGap = Math.abs(best.strike - target)
  for (const leg of side) {
    const gap = Math.abs(leg.strike - target)
    if (gap < bestGap) {
      best = leg
      bestGap = gap
    }
  }
  return best
}

/**
 * The strike present on **both** the call and the put ladder that is closest to
 * `price`.
 *
 * A straddle has to sit on a single strike. Picking the nearest call and then the
 * nearest put *to that call's strike* looks equivalent but is not: when the put
 * ladder is sparse (PDD has puts at 87 but not at 91) the two legs land on
 * different strikes and the position silently becomes a strangle with a wider
 * shape than the candidate name advertises. Returns `null` when the two sides
 * share no strike at all, so the template drops out instead of mislabelling.
 *
 * @param {PoolLeg[]} pool @param {number} price
 * @returns {number|null}
 */
export function nearestCommonStrike(pool, price) {
  const target = num(price)
  if (target === null) return null
  const callStrikes = new Set(byType(pool, 'CALL').map((leg) => leg.strike))
  const shared = [...new Set(byType(pool, 'PUT').map((leg) => leg.strike))].filter((strike) =>
    callStrikes.has(strike)
  )
  if (!shared.length) return null
  let best = shared[0]
  for (const strike of shared) {
    if (Math.abs(strike - target) < Math.abs(best - target)) best = strike
  }
  return best
}

/**
 * First strike of `type` at or above `from`, or `null` when the ladder runs out.
 * Used for the short leg of a spread, where "at least as far as X" is the rule.
 * @param {PoolLeg[]} pool @param {'CALL'|'PUT'} type @param {number} from
 */
export function strikeAtOrAbove(pool, type, from) {
  const side = byType(pool, type).filter((leg) => leg.strike >= Number(from))
  if (!side.length) return null
  return side.reduce((best, leg) => (leg.strike < best.strike ? leg : best), side[0])
}

/**
 * First strike of `type` at or below `from`.
 * @param {PoolLeg[]} pool @param {'CALL'|'PUT'} type @param {number} from
 */
export function strikeAtOrBelow(pool, type, from) {
  const side = byType(pool, type).filter((leg) => leg.strike <= Number(from))
  if (!side.length) return null
  return side.reduce((best, leg) => (leg.strike > best.strike ? leg : best), side[0])
}

/**
 * The strike `steps` rungs away from `strike` on the given side of the ladder.
 *
 * Spread templates are specified in "number of strikes wide" because that is how
 * they are actually traded; on a $1 ladder two rungs is a $2 spread, on a $5
 * ladder it is $10, and both are one recipe.
 *
 * @param {PoolLeg[]} pool
 * @param {'CALL'|'PUT'} type
 * @param {number} strike anchor strike
 * @param {number} steps positive rungs away
 * @param {'up'|'down'} direction
 * @returns {PoolLeg|null}
 */
export function strikeOffset(pool, type, strike, steps, direction) {
  const ladder = strikeLadder(byType(pool, type))
  const index = ladder.indexOf(Number(strike))
  if (index < 0) return null
  const wanted = direction === 'down' ? index - Math.abs(steps) : index + Math.abs(steps)
  if (wanted < 0 || wanted >= ladder.length) return null
  const target = ladder[wanted]
  return byType(pool, type).find((leg) => leg.strike === target) ?? null
}

/**
 * Median implied vol of the legs closest to the money — the market's estimate of
 * future volatility, used as the objective `σ` for the distribution.
 *
 * Nearest-the-money is judged by delta (0.5) and falls back to strike distance
 * from spot. Returns `null` when the chain carries no usable IV, which the caller
 * must treat as "fall back to historical vol" rather than as zero vol.
 *
 * @param {PoolLeg[]} pool @param {number} spot @param {number} [sample]
 * @returns {number|null}
 */
export function atmIv(pool, spot, sample = 4) {
  const s = num(spot)
  if (!(s > 0)) return null
  const usable = (Array.isArray(pool) ? pool : []).filter((leg) => num(leg.sigma) > 0)
  if (!usable.length) return null
  const ranked = [...usable].sort((a, b) => {
    const deltaGap = Math.abs((a.delta ?? 0.5) - 0.5) - Math.abs((b.delta ?? 0.5) - 0.5)
    if (Math.abs(deltaGap) > 1e-12) return deltaGap
    return Math.abs(a.strike - s) - Math.abs(b.strike - s)
  })
  const picked = ranked.slice(0, Math.max(1, Math.floor(sample))).map((leg) => leg.sigma)
  picked.sort((a, b) => a - b)
  const middle = Math.floor(picked.length / 2)
  return picked.length % 2 === 1 ? picked[middle] : (picked[middle - 1] + picked[middle]) / 2
}

/**
 * Turn a pool leg into a portfolio leg.
 * @param {PoolLeg} leg @param {1|-1} side @param {number} [quantity]
 */
export function toPortfolioLeg(leg, side, quantity = 1) {
  return {
    optionCode: leg.optionCode,
    type: leg.type,
    strike: leg.strike,
    side,
    quantity,
    price: leg.price,
    sigma: leg.sigma ?? undefined,
    expiry: leg.expiry ?? undefined
  }
}

/**
 * Contract multiplier for a combination: the largest lot among its legs. Every
 * leg of one structure must settle in the same unit, and a mixed set is a data
 * problem rather than a design choice.
 * @param {PoolLeg[]} legs
 */
export function multiplierOfLegs(legs) {
  let result = DEFAULT_LOT
  for (const leg of Array.isArray(legs) ? legs : []) {
    const lot = num(leg?.lotSize)
    if (lot !== null && lot > 0) result = Math.max(result, lot)
  }
  return result
}
