/**
 * Option domain tests: the numerics, the Kelly sizing, the payoff geometry and the
 * strategy families that feed a recommendation. Offline, no OpenD, no SQLite.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  blackScholes,
  daysBetween,
  greeks,
  intrinsic,
  netCostPerShare,
  payoffBounds,
  valueLegsOnGrid,
  yearsBetween
} from '../lib/domain/option/payoff.js'
import { evaluate, fractionalKelly, kellyFraction, scorePayoff, sizePosition } from '../lib/domain/option/kelly.js'
import { Phi, invPhi, lognormal, meanPrice, probAbove, probBelow, quantile } from '../lib/domain/option/normal.js'
import {
  buildDistribution,
  calibrateDrift,
  directionOf,
  validateCalibration
} from '../lib/domain/option/probability.js'
import { atmIv, buildPool, nearestCommonStrike, screenPool } from '../lib/domain/option/strikes.js'
import { listStrategies, OPTION_STRATEGY_IDS, runStrategies } from '../lib/domain/option/strategies.js'

// ---------------------------------------------------------------- normal / lognormal

test('normal: Phi and invPhi are inverse to each other', () => {
  for (const p of [0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99]) {
    assert.ok(Math.abs(Phi(invPhi(p)) - p) < 1e-6, `Phi(invPhi(${p})) must round-trip`)
  }
})

test('normal: lognormal quantiles put the target at the calibrated probability', () => {
  const model = lognormal({ spot: 100, sigma: 0.3, drift: 0.1, tau: 0.25 })
  const price = quantile(model, 0.7)
  assert.ok(Math.abs(probBelow(model, price) - 0.7) < 1e-6)
  assert.ok(Math.abs(probAbove(model, price) - 0.3) < 1e-6)
})

test('normal: zero drift keeps the mean at spot', () => {
  const model = lognormal({ spot: 100, sigma: 0.25, drift: 0, tau: 0.5 })
  assert.ok(Math.abs(meanPrice(model) - 100) < 1e-6)
})

test('normal: higher sigma widens the distribution symmetrically', () => {
  const low = lognormal({ spot: 100, sigma: 0.15, drift: 0, tau: 0.25 })
  const high = lognormal({ spot: 100, sigma: 0.4, drift: 0, tau: 0.25 })
  assert.ok(quantile(high, 0.95) > quantile(low, 0.95))
  assert.ok(quantile(high, 0.05) < quantile(low, 0.05))
})

// ---------------------------------------------------------------- time handling

test('time: daysBetween counts calendar days across a year', () => {
  assert.equal(daysBetween('2026-01-01', '2027-01-01'), 365)
  assert.ok(Math.abs(yearsBetween('2026-01-01', '2027-01-01') - 1) < 1e-9)
})

test('time: a same-day span yields zero', () => {
  assert.equal(daysBetween('2026-06-01', '2026-06-01'), 0)
})

// ---------------------------------------------------------------- Black-Scholes

test('blackScholes: put-call parity holds', () => {
  const args = { spot: 100, strike: 100, tau: 0.5, sigma: 0.25, rate: 0.03 }
  const call = blackScholes({ ...args, type: 'CALL' })
  const put = blackScholes({ ...args, type: 'PUT' })
  const forward = args.spot - args.strike * Math.exp(-args.rate * args.tau)
  assert.ok(Math.abs(call - put - forward) < 1e-9, `C-P=${call - put}, forward=${forward}`)
})

test('blackScholes: a deep ITM call approaches intrinsic value', () => {
  const call = blackScholes({ spot: 200, strike: 100, tau: 0.05, sigma: 0.2, rate: 0.01, type: 'CALL' })
  assert.ok(call > 99 && call < 101, `got ${call}`)
})

test('blackScholes: zero time falls back to intrinsic, not NaN', () => {
  assert.equal(blackScholes({ spot: 120, strike: 100, tau: 0, sigma: 0.3, rate: 0, type: 'CALL' }), 20)
})

test('intrinsic: puts and calls read the other side of the strike', () => {
  assert.equal(intrinsic(120, 100, 'CALL'), 20)
  assert.equal(intrinsic(120, 100, 'PUT'), 0)
  assert.equal(intrinsic(80, 100, 'PUT'), 20)
})

test('greeks: call delta in (0,1), put delta in (-1,0), and they differ by one', () => {
  const base = { spot: 100, strike: 100, tau: 0.25, sigma: 0.3, rate: 0.02 }
  const call = greeks({ ...base, type: 'CALL' })
  const put = greeks({ ...base, type: 'PUT' })
  assert.ok(call.delta > 0 && call.delta < 1)
  assert.ok(put.delta < 0 && put.delta > -1)
  assert.ok(Math.abs(call.delta - put.delta - 1) < 1e-9)
  assert.ok(call.gamma > 0 && put.gamma > 0)
})

// ---------------------------------------------------------------- payoff

/** One leg in the shape the valuation helpers expect. */
function leg({ type = 'CALL', strike, side = 1, price = 1, quantity = 1, expiry = '2027-01-15' }) {
  return { optionCode: `${type[0]}${strike}`, type, strike, side, quantity, price, expiry, sigma: 0.3 }
}

/** @param {any[]} legs @param {number} netCost @param {number} spot */
function bounds(legs, netCost, spot) {
  return payoffBounds({ legs, netCost, spot, multiplier: 100 })
}

test('payoff: a long call loses exactly its premium when it expires worthless', () => {
  const legs = [leg({ strike: 110, price: 2 })]
  const { pnl } = valueLegsOnGrid({
    legs,
    prices: [90, 100, 109],
    netCost: 2,
    targetDate: '2027-01-15',
    multiplier: 100
  })
  // Intrinsic is zero below the strike, so the whole debit is lost: 2 * 100.
  for (const value of pnl) assert.ok(Math.abs(value + 200) < 1e-6, `expected -200, got ${value}`)
})

test('payoff: a long call gains intrinsic minus premium beyond the strike', () => {
  const legs = [leg({ strike: 100, price: 2 })]
  const { pnl } = valueLegsOnGrid({
    legs,
    prices: [120],
    netCost: 2,
    targetDate: '2027-01-15',
    multiplier: 100
  })
  // (120 - 100 - 2) * 100 = 1800
  assert.ok(Math.abs(pnl[0] - 1800) < 1e-6, `got ${pnl[0]}`)
})

test('payoff: netCostPerShare sums signed premiums into a debit', () => {
  const legs = [leg({ strike: 100, price: 5 }), leg({ strike: 110, side: -1, price: 2 })]
  assert.equal(netCostPerShare(legs), 3)
})

test('payoff: a credit structure has a negative net cost', () => {
  const legs = [leg({ type: 'PUT', strike: 100, side: -1, price: 5 }), leg({ type: 'PUT', strike: 95, price: 2 })]
  assert.equal(netCostPerShare(legs), -3)
})

test('payoff: a bull call spread is bounded on both sides', () => {
  const legs = [leg({ strike: 100, price: 5 }), leg({ strike: 110, side: -1, price: 2 })]
  const result = bounds(legs, 3, 100)
  assert.equal(result.unboundedProfit, false)
  assert.equal(result.unboundedLoss, false)
  // Debit 3/share => max loss -300; width 10 - debit 3 => max profit 700.
  assert.ok(Math.abs(result.maxLoss + 300) < 1e-6, `maxLoss=${result.maxLoss}`)
  assert.ok(Math.abs(result.maxProfit - 700) < 1e-6, `maxProfit=${result.maxProfit}`)
})

test('payoff: a long call has unbounded profit and reports it as such', () => {
  const legs = [leg({ strike: 100, price: 5 })]
  const result = bounds(legs, 5, 100)
  assert.equal(result.unboundedProfit, true)
  assert.equal(result.maxProfit, Number.POSITIVE_INFINITY)
  assert.ok(Math.abs(result.maxLoss + 500) < 1e-6)
})

test('payoff: a naked short call has unbounded loss', () => {
  const legs = [leg({ strike: 100, side: -1, price: 5 })]
  const result = bounds(legs, -5, 100)
  assert.equal(result.unboundedLoss, true)
  assert.equal(result.maxLoss, Number.NEGATIVE_INFINITY)
})

test('payoff: break-evens are the prices where the combination is flat', () => {
  const legs = [leg({ strike: 100, price: 5 }), leg({ strike: 110, side: -1, price: 2 })]
  const result = bounds(legs, 3, 100)
  // One break-even at 100 + debit = 103.
  assert.equal(result.breakEvens.length, 1)
  assert.ok(Math.abs(result.breakEvens[0] - 103) < 1e-6)
})

// ---------------------------------------------------------------- Kelly

test('kelly: a positive edge gives a positive fraction, a negative edge none', () => {
  assert.ok(kellyFraction(0.6, 1.2) > 0)
  // p=0.4 with 1.2:1 odds is a losing bet, so f* goes negative rather than to zero.
  assert.ok(kellyFraction(0.4, 1.2) < 0)
  assert.equal(kellyFraction(0.5, 1), 0)
})

test('kelly: zero payout odds is never a bet, however likely the win', () => {
  // b = 0 is a degenerate bet; the module signals "no" with a negative fraction,
  // which fractionalKelly then clamps to zero.
  assert.ok(kellyFraction(0.9, 0) < 0)
  assert.equal(fractionalKelly(kellyFraction(0.9, 0), { fraction: 0.25, maxFraction: 0.35 }), 0)
})

test('kelly: fractional Kelly scales down and respects the cap', () => {
  const full = kellyFraction(0.7, 2)
  const quarter = fractionalKelly(full, { fraction: 0.25, maxFraction: 1 })
  assert.ok(Math.abs(quarter - full * 0.25) < 1e-9)
  assert.equal(fractionalKelly(full, { fraction: 1, maxFraction: 0.2 }), 0.2)
})

test('kelly: scorePayoff splits wins from losses by payoff sign', () => {
  const score = scorePayoff({ pnl: [200, 200, -100, -100, -100], weights: [0.2, 0.2, 0.2, 0.2, 0.2], riskUnit: 100 })
  assert.ok(Math.abs(score.p - 0.4) < 1e-9)
  assert.ok(Math.abs(score.b - 2) < 1e-9)
  assert.ok(score.profitable)
})

test('kelly: an always-losing payoff is not profitable and has no win probability', () => {
  const score = scorePayoff({ pnl: [-100, -100], weights: [0.5, 0.5], riskUnit: 100 })
  assert.equal(score.p, 0)
  assert.equal(score.profitable, false)
})

test('kelly: sizing rounds down and refuses an unaffordable position', () => {
  const one = sizePosition({ capital: 10000, fraction: 0.2, riskPerContract: 500 })
  assert.equal(one.contracts, 4)
  assert.equal(one.affordable, true)
  const none = sizePosition({ capital: 1000, fraction: 0.2, riskPerContract: 5000 })
  assert.equal(none.contracts, 0)
  assert.equal(none.affordable, false)
})

test('kelly: evaluate carries p/q/b through to a sized position', () => {
  const result = evaluate({
    pnl: [500, 500, -300, -300, -300],
    weights: [0.2, 0.2, 0.2, 0.2, 0.2],
    riskPerContract: 300,
    capital: 100000,
    limits: { fraction: 0.5, maxFraction: 1 }
  })
  assert.ok(result.fStar > 0)
  assert.ok(result.contracts >= 1)
  assert.equal(result.affordable, true)
  assert.ok(result.capitalUsed <= 100000)
})

// ---------------------------------------------------------------- calibration

test('probability: directionOf reads target against spot', () => {
  assert.equal(directionOf(100, 110), 'bull')
  assert.equal(directionOf(100, 90), 'bear')
  assert.equal(directionOf(100, 100), 'flat')
})

test('probability: a higher confidence score implies a stronger drift', () => {
  const base = { spot: 100, targetPrice: 110, sigma: 0.3, tau: 0.25 }
  const low = calibrateDrift({ ...base, confidence: 60 })
  const high = calibrateDrift({ ...base, confidence: 90 })
  assert.ok(high.drift > low.drift)
})

test('probability: drift is capped and the cap is reported, never silent', () => {
  const result = calibrateDrift({
    spot: 100,
    targetPrice: 1000,
    confidence: 99,
    sigma: 0.3,
    tau: 0.25,
    driftCapAnnualPct: 150
  })
  assert.equal(result.capped, true)
  assert.ok(Math.abs(result.driftPct) <= 150 + 1e-9)
  assert.ok(result.warnings.length > 0)
})

test('probability: validateCalibration accepts a sane view', () => {
  const ok = validateCalibration({ spot: 100, targetPrice: 110, confidence: 80, sigma: 0.3, tau: 0.25 })
  assert.equal(ok.ok, true)
  assert.equal(ok.reason, null)
})

test('probability: confidence below the floor is rejected with a usable reason', () => {
  const result = validateCalibration({ spot: 100, targetPrice: 110, confidence: 40, sigma: 0.3, tau: 0.25 })
  assert.equal(result.ok, false)
  assert.match(result.reason, /信心指数/)
})

test('probability: out-of-range confidence and negative prices are rejected', () => {
  assert.equal(validateCalibration({ spot: 100, targetPrice: 110, confidence: 140, sigma: 0.3, tau: 0.25 }).ok, false)
  assert.equal(validateCalibration({ spot: 100, targetPrice: -5, confidence: 80, sigma: 0.3, tau: 0.25 }).ok, false)
  assert.equal(validateCalibration({ spot: 100, targetPrice: 110, confidence: 80, sigma: 0, tau: 0.25 }).ok, false)
})

test('probability: the built distribution puts the target at the stated confidence', () => {
  const built = buildDistribution({ spot: 100, targetPrice: 110, confidence: 80, sigma: 0.3, tau: 0.25 })
  assert.equal(built.direction, 'bull')
  // Unless the drift was capped, P(reach) must equal the score.
  assert.ok(Math.abs(built.probReachTarget - 0.8) < 1e-6, `got ${built.probReachTarget}`)
})

test('probability: a bear view measures the score below the target', () => {
  const built = buildDistribution({ spot: 100, targetPrice: 85, confidence: 80, sigma: 0.3, tau: 0.25 })
  assert.equal(built.direction, 'bear')
  assert.ok(Math.abs(built.probReachTarget - 0.8) < 1e-6, `got ${built.probReachTarget}`)
})

// ---------------------------------------------------------------- strikes / pool

test('strikes: screenPool drops wide spreads and dead contracts', () => {
  const contracts = [
    { optionCode: 'A', strikePrice: 100, optionType: 'CALL' },
    { optionCode: 'B', strikePrice: 105, optionType: 'CALL' },
    { optionCode: 'C', strikePrice: 110, optionType: 'CALL' }
  ]
  const quotes = [
    { optionCode: 'A', bid: 5, ask: 5.1, midPrice: 5.05, volume: 500, openInterest: 1000 },
    { optionCode: 'B', bid: 1, ask: 3, midPrice: 2, volume: 900, openInterest: 1000 },
    { optionCode: 'C', bid: 1, ask: 1.05, midPrice: 1.02, volume: 0, openInterest: 0 }
  ]
  const pool = buildPool(contracts, quotes, {})
  const result = screenPool(pool, { minVolume: 1, minOpenInterest: 1, maxSpreadPct: 20 })
  assert.deepEqual(
    result.accepted.map((row) => row.optionCode),
    ['A']
  )
  assert.equal(result.rejected.length, 2)
})

test('strikes: atmIv averages the strikes nearest spot, not the first rows', () => {
  // Both sides quoted at every strike, which is what a real chain looks like: the
  // two nearest-the-money legs are the call and put at the 100 strike.
  const strikes = [
    { strike: 80, sigma: 55 },
    { strike: 100, sigma: 30 },
    { strike: 130, sigma: 70 }
  ]
  const contracts = []
  const quotes = []
  for (const { strike, sigma } of strikes) {
    for (const type of ['CALL', 'PUT']) {
      const code = `${type}-${strike}`
      contracts.push({ optionCode: code, strikePrice: strike, optionType: type })
      quotes.push({
        optionCode: code,
        midPrice: 5,
        impliedVolatility: sigma,
        bid: 4.9,
        ask: 5.1,
        volume: 10,
        openInterest: 10
      })
    }
  }
  const pool = buildPool(contracts, quotes, { defaultSigma: 0.3 })
  assert.ok(Math.abs(atmIv(pool, 100, 2) - 0.3) < 1e-9, `got ${atmIv(pool, 100, 2)}`)
})

// ---------------------------------------------------------------- strategy registry

test('strategy registry: the brief\'s families are all registered', () => {
  const ids = listStrategies().map((strategy) => strategy.id)
  for (const expected of ['input', 'vertical', 'straddle', 'strangle', 'iron_condor', 'butterfly']) {
    assert.ok(ids.includes(expected), `missing family ${expected}`)
  }
  // classic and all are selectors over those families, not families themselves.
  assert.ok(OPTION_STRATEGY_IDS.includes('classic'))
})

test('strategy registry: input is the only family requiring a user view', () => {
  const requiresInput = listStrategies()
    .filter((strategy) => strategy.requiresInput)
    .map((strategy) => strategy.id)
  assert.deepEqual(requiresInput, ['input'])
})

test('strategy registry: every row has an id, a name and a description', () => {
  for (const strategy of listStrategies()) {
    assert.ok(strategy.id)
    assert.ok(strategy.name)
    assert.ok(strategy.description)
  }
})

test('strategies: an unknown family id is a caller error and throws', () => {
  assert.throws(() => runStrategies('does-not-exist', {}), /strategy|unknown|不支持/i)
})

// ---------------------------------------------------------------- straddle strike pairing

/**
 * A chain whose put ladder is sparser than the call ladder, which is what a real
 * thin expiry looks like (PDD 2026-12-31 quoted puts at 79–87 but calls at 87–100).
 */
function lopsidedChain() {
  const contracts = []
  const quotes = []
  const add = (type, strike, price) => {
    const code = `${type}-${strike}`
    contracts.push({ optionCode: code, strikePrice: strike, optionType: type })
    quotes.push({
      optionCode: code,
      midPrice: price,
      bid: price * 0.95,
      ask: price * 1.05,
      volume: 500,
      openInterest: 5000,
      impliedVolatility: 35,
      delta: type === 'CALL' ? 0.5 : -0.5,
      daysToExpiry: 18
    })
  }
  for (const strike of [85, 86, 87]) add('PUT', strike, 2)
  for (const strike of [87, 90, 91, 93]) add('CALL', strike, 3)
  return buildPool(contracts, quotes, { defaultSigma: 0.35 })
}

test('strategies: a straddle sits on one strike that both ladders quote', () => {
  const pool = lopsidedChain()
  // 91.52 is nearest the 91 call, but the put ladder has no 91. The only shared
  // strike is 87, so that is where the straddle has to sit.
  const { candidates } = runStrategies('straddle', { pool, spot: 91.52, settings: {} })
  assert.equal(candidates.length, 1, 'expected exactly one straddle')
  const [straddle] = candidates
  assert.deepEqual(
    [...new Set(straddle.legs.map((row) => row.leg.strike))],
    [87],
    `straddle legs must share a strike, got ${straddle.legs
      .map((row) => `${row.side > 0 ? '+' : '-'}${row.leg.type}${row.leg.strike}`)
      .join(' ')}`
  )
  assert.deepEqual(
    straddle.legs.map((row) => row.leg.type).sort(),
    ['CALL', 'PUT'],
    'a straddle needs one call and one put'
  )
})

test('strategies: no shared strike means no straddle, not a mislabelled strangle', () => {
  // Disjoint ladders: a call at 100 and a put at 90 share no strike at all.
  const contracts = [
    { optionCode: 'CALL-100', strikePrice: 100, optionType: 'CALL' },
    { optionCode: 'PUT-90', strikePrice: 90, optionType: 'PUT' }
  ]
  const quotes = [
    { optionCode: 'CALL-100', midPrice: 3, bid: 2.9, ask: 3.1, volume: 100, openInterest: 100 },
    { optionCode: 'PUT-90', midPrice: 2, bid: 1.9, ask: 2.1, volume: 100, openInterest: 100 }
  ]
  const pool = buildPool(contracts, quotes, { defaultSigma: 0.3 })
  const { candidates, skipped } = runStrategies('straddle', { pool, spot: 95, settings: {} })
  assert.equal(candidates.length, 0)
  assert.equal(skipped.length, 1)
})

test('strikes: nearestCommonStrike returns the closest strike quoted on both sides', () => {
  const pool = lopsidedChain()
  assert.equal(nearestCommonStrike(pool, 91.52), 87)
  assert.equal(nearestCommonStrike(pool, 85), 87, 'only 87 is shared, so it wins from any price')
  assert.equal(nearestCommonStrike(pool, 200), 87)
  assert.equal(nearestCommonStrike([], 100), null)
})
