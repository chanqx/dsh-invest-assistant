/**
 * Engine tests for the VCP (volatility contraction pattern) rule set.
 * Pure functions: no OpenD, no store, no filesystem.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildPivots, contractionsAt, createVcp, normalizeVcpParams, VCP_DEFAULTS } from '../lib/domain/strategy/vcp.js'
import { getStrategy, listStrategies, validateParams } from '../lib/domain/strategy/registry.js'
import { simulate } from '../lib/domain/strategy/simulator.js'

const COSTS = { commissionBps: 3, minCommission: 0, slippageBps: 2, stampDutyBps: { CN: 5, HK: 0, US: 0 } }

/** Bars from a close series; open equals the previous close, ±1 intraday range. */
function barsFromCloses(closes, volume = 1000) {
  return closes.map((close, i) => ({
    date: '2024-' + String(1 + Math.floor(i / 28)).padStart(2, '0') + '-' + String(1 + (i % 28)).padStart(2, '0'),
    open: i === 0 ? close : closes[i - 1],
    high: Math.max(close, i === 0 ? close : closes[i - 1]) + 1,
    low: Math.min(close, i === 0 ? close : closes[i - 1]) - 1,
    close,
    volume: Array.isArray(volume) ? volume[i] : volume
  }))
}

/** Linear ramp from `from` to `to` in `steps` closes, endpoint excluded. */
function ramp(from, to, steps) {
  const out = []
  for (let i = 1; i <= steps; i += 1) out.push(Number((from + ((to - from) * i) / steps).toFixed(2)))
  return out
}

const SMALL = {
  trendPeriod: 5,
  midPeriod: 3,
  trendSlopeBars: 2,
  maxFromHighPct: 25,
  baseLookback: 40,
  reversalPct: 3,
  minContractions: 2,
  maxContractions: 4,
  contractionRatio: 0.8,
  maxBaseDepthPct: 35,
  dryUpPeriod: 3,
  volumePeriod: 5,
  dryUpRatio: 0.8,
  breakoutVolumeMultiple: 1.5,
  exitMaPeriod: 5,
  atrPeriod: 3
}

/**
 * A textbook base: rally to 200, a 15% pullback to 170, a rally to 198, a
 * 6.6% pullback to 185 (shallower, so the pattern holds), then a breakout.
 * @param {{secondDepth?:number}} [options]
 */
function vcpCloses(options = {}) {
  const secondLow = options.secondDepth ? 198 * (1 - options.secondDepth / 100) : 185
  const closes = [...ramp(100, 160, 60), ...ramp(160, 200, 10)]
  closes.push(...ramp(200, 170, 6)) // first contraction: 15% deep
  closes.push(...ramp(170, 198, 6)) // rally that does not clear the old high
  closes.push(...ramp(198, secondLow, 4)) // second contraction
  closes.push(...ramp(secondLow, 202, 3)) // recovery confirms the low, then clears 198
  return closes
}

/** Volume that dries up into the base and expands on the breakout. */
function vcpVolumes(length, breakout = 3000) {
  const volumes = new Array(length).fill(1000)
  for (let i = length - 5; i <= length - 3; i += 1) volumes[i] = 1200
  for (let i = length - 3; i < length - 1; i += 1) volumes[i] = 400
  volumes[length - 1] = breakout
  return volumes
}

test('vcp defaults normalize and reject out-of-range knobs', () => {
  const params = normalizeVcpParams({})
  assert.equal(params.trendPeriod, 200)
  assert.equal(params.minContractions, 2)
  assert.equal(params.contractionRatio, 0.8)
  assert.equal(params.atrMethod, 'wilder')
  assert.throws(() => normalizeVcpParams({ minContractions: 0 }), /minContractions must be >= 1/)
  assert.throws(() => normalizeVcpParams({ contractionRatio: 1.5 }), /contractionRatio must be <= 1/)
  assert.throws(() => normalizeVcpParams({ atrMethod: 'ema' }), /atrMethod must be one of/)
  assert.throws(() => normalizeVcpParams({ maxPositionPct: 200 }), /maxPositionPct must be <= 100/)
})

test('vcp is registered with its own parameter specs', () => {
  assert.deepEqual(
    listStrategies()
      .map((entry) => entry.id)
      .sort(),
    ['high52', 'livermore', 'meanrev', 'trend', 'turtle', 'vcp', 'vsa']
  )
  const vcp = getStrategy('vcp')
  assert.equal(vcp.name, 'VCP 波动收缩')
  assert.deepEqual(Object.keys(VCP_DEFAULTS).sort(), Object.keys(validateParams('vcp', {})).sort())
  assert.equal(vcp.paramSpecs.length, Object.keys(VCP_DEFAULTS).length)
  assert.ok(vcp.paramSpecs.some((spec) => spec.key === 'minContractions'))
  assert.ok(vcp.paramSpecs.some((spec) => spec.key === 'contractionRatio'))
})

test('a swing pivot is only visible once price actually reversed', () => {
  const closes = [100, 110, 120, 130, 129, 125, 121, 118, 122, 126, 130, 134]
  const pivots = buildPivots(barsFromCloses(closes), 3)
  const high = pivots.find((pivot) => pivot.type === 'high')
  assert.ok(high, 'the 130 top is confirmed by the fall to 118')
  assert.equal(high.price, 130)
  assert.ok(high.confirmedAt > high.index, 'confirmation bar comes after the pivot bar')
  assert.equal(Number(barsFromCloses(closes)[high.confirmedAt].close) <= 130 * 0.97, true)
  // Nothing is visible before its confirmation bar.
  assert.equal(contractionsAt(pivots, high.confirmedAt - 1, normalizeVcpParams(SMALL)).length, 0)
})

test('contractions pair each high with the following low and keep the newest ones', () => {
  const pivots = [
    { type: 'high', index: 5, price: 200, confirmedAt: 8 },
    { type: 'low', index: 8, price: 170, confirmedAt: 12 },
    { type: 'high', index: 12, price: 198, confirmedAt: 16 },
    { type: 'low', index: 16, price: 185, confirmedAt: 19 }
  ]
  const contractions = contractionsAt(pivots, 30, normalizeVcpParams(SMALL))
  assert.equal(contractions.length, 2)
  assert.equal(contractions[0].depthPct.toFixed(2), '15.00')
  assert.equal(contractions[1].depthPct.toFixed(2), '6.57')
  assert.equal(contractions[1].high, 198)
  assert.equal(contractions[1].low, 185)
})

test('a tightening base breaking out on volume is the entry', () => {
  const closes = vcpCloses()
  const bars = barsFromCloses(closes, vcpVolumes(closes.length))
  const strategy = createVcp(SMALL)
  const series = strategy.prepare(bars)
  const index = closes.length - 1
  assert.ok(index >= series.warmup, 'the base has enough history to evaluate')

  const contractions = contractionsAt(series.pivots, index, strategy.params)
  assert.equal(contractions.length, 2)
  assert.ok(contractions[1].depthPct <= contractions[0].depthPct * SMALL.contractionRatio)

  const signal = strategy.entrySignal(index, bars, series)
  assert.ok(signal, 'breakout above the last contraction high')
  assert.equal(signal.mode, 'vcp')
  assert.equal(strategy.entrySignal(index - 1, bars, series), null, 'the bar before the breakout does not fire')
})

test('a base whose contractions deepen is not a VCP', () => {
  const closes = vcpCloses({ secondDepth: 18 })
  const bars = barsFromCloses(closes, vcpVolumes(closes.length))
  const strategy = createVcp(SMALL)
  const series = strategy.prepare(bars)
  const index = closes.length - 1
  const contractions = contractionsAt(series.pivots, index, strategy.params)
  assert.equal(contractions.length, 2)
  assert.ok(contractions[1].depthPct > contractions[0].depthPct * SMALL.contractionRatio)
  assert.equal(strategy.entrySignal(index, bars, series), null, 'deepening pullbacks mean supply is not absorbed')
})

test('a breakout without volume expansion is skipped', () => {
  const closes = vcpCloses()
  const flat = new Array(closes.length).fill(1000)
  const bars = barsFromCloses(closes, flat)
  const strategy = createVcp(SMALL)
  const series = strategy.prepare(bars)
  assert.equal(strategy.entrySignal(closes.length - 1, bars, series), null)
})

test('the exit fires on the trend average or the final contraction low', () => {
  const closes = vcpCloses()
  const bars = barsFromCloses(closes, vcpVolumes(closes.length))
  const strategy = createVcp({ ...SMALL, exitMaPeriod: 2, atrPeriod: 3 })
  const series = strategy.prepare(bars)
  const entryIndex = closes.length - 1
  assert.ok(strategy.entrySignal(entryIndex, bars, series))

  const calm = barsFromCloses([...closes, 200.5], vcpVolumes(closes.length + 1))
  assert.equal(strategy.exitSignal(entryIndex, calm, series), false, 'still above the average and the base low')

  // Close under the last contraction low (185) invalidates the pattern.
  const broken = barsFromCloses([...closes, 180], vcpVolumes(closes.length + 1))
  const brokenSeries = strategy.prepare(broken)
  assert.equal(strategy.exitSignal(broken.length - 1, broken, brokenSeries), true)
})

test('vcp runs through the simulator without pyramiding', () => {
  const closes = [...vcpCloses(), 200.5, 202, 205, 210, 215, 220]
  const bars = barsFromCloses(closes, vcpVolumes(closes.length))
  const strategy = createVcp(SMALL)
  const result = simulate({ bars, strategy, capital: 100000, costs: COSTS })
  assert.equal(Array.isArray(result.fills), true)
  assert.equal(result.fills.filter((fill) => fill.side === 'buy').length <= 1, true, 'maxUnits is 1')
  assert.equal(strategy.addLevel(), Infinity)
})
