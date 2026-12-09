/**
 * Engine tests for the 52-week-high momentum rule set.
 * Pure functions: no OpenD, no store, no filesystem.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHigh52, HIGH52_DEFAULTS, normalizeHigh52Params } from '../lib/domain/strategy/high52.js'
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

test('high52 defaults normalize and reject out-of-range knobs', () => {
  const params = normalizeHigh52Params({})
  assert.equal(params.lookbackPeriod, 252)
  assert.equal(params.exitMaPeriod, 50)
  assert.equal(params.requireMomentum, false)
  assert.equal(params.trailingAtrMultiple, 0)
  assert.equal(params.volumeConfirm, false)
  assert.throws(() => normalizeHigh52Params({ lookbackPeriod: 2 }), /lookbackPeriod must be >= 3/)
  assert.throws(() => normalizeHigh52Params({ atrMethod: 'ema' }), /atrMethod must be one of/)
  assert.throws(() => normalizeHigh52Params({ maxPositionPct: 200 }), /maxPositionPct must be <= 100/)
  assert.equal(normalizeHigh52Params({ requireMomentum: 'true' }).requireMomentum, true)
})

test('high52 is registered next to the other rule sets with its own specs', () => {
  assert.deepEqual(
    listStrategies()
      .map((entry) => entry.id)
      .sort(),
    ['high52', 'livermore', 'meanrev', 'trend', 'turtle', 'vcp', 'vsa']
  )
  const high52 = getStrategy('high52')
  assert.equal(high52.name, '52 周新高动量')
  assert.deepEqual(Object.keys(HIGH52_DEFAULTS).sort(), Object.keys(validateParams('high52', {})).sort())
  assert.equal(high52.paramSpecs.length, Object.keys(HIGH52_DEFAULTS).length)
  assert.ok(high52.paramSpecs.some((spec) => spec.key === 'lookbackPeriod'))
  assert.ok(high52.paramSpecs.some((spec) => spec.key === 'requireMomentum'))
})

test('a close above the prior N-bar high is the entry, the prior bar is not itself the high', () => {
  const closes = [100, 101, 102, 103, 104, 105, 110, 99, 120]
  const bars = barsFromCloses(closes)
  const strategy = createHigh52({ lookbackPeriod: 4, exitMaPeriod: 2, atrPeriod: 2 })
  const series = strategy.prepare(bars)
  assert.equal(series.warmup, 5)
  assert.equal(strategy.entrySignal(5, bars, series), null, 'close 105 does not clear the 106 prior high')
  // close[6]=110 breaks the prior 4-bar high (106); the bar's own high must not be counted.
  assert.equal(strategy.entrySignal(6, bars, series)?.mode, 'high52')
  assert.equal(strategy.entrySignal(7, bars, series), null, 'a pullback to 99 is not a new high')
  assert.equal(strategy.entrySignal(8, bars, series)?.mode, 'high52', 'close 120 clears the 4-bar high incl. 110')
})

test('requireMomentum demands both a new high and a positive lookback return', () => {
  const closes = [120, 118, 116, 114, 112, 110, 130]
  const bars = barsFromCloses(closes)
  const dual = createHigh52({ lookbackPeriod: 3, exitMaPeriod: 2, requireMomentum: true, tsmomPeriod: 6, atrPeriod: 2 })
  const series = dual.prepare(bars)
  const index = 6
  // close 130 is a new 3-bar high but still below the close 6 bars back (120), so momentum fails.
  assert.equal(dual.entrySignal(index, bars, series), null)
  const plain = createHigh52({ lookbackPeriod: 3, exitMaPeriod: 2, atrPeriod: 2 })
  assert.equal(plain.entrySignal(index, bars, plain.prepare(bars))?.mode, 'high52')
})

test('volumeConfirm refuses a new high made on thin volume', () => {
  const closes = [100, 101, 102, 103, 104, 105, 110]
  const thin = [1000, 1000, 1000, 1000, 1000, 1000, 200]
  const thick = [1000, 1000, 1000, 1000, 1000, 1000, 3000]
  const params = { lookbackPeriod: 4, exitMaPeriod: 2, atrPeriod: 2, volumeConfirm: true, volumePeriod: 3, volumeMultiple: 1.5 }
  assert.equal(createHigh52(params).entrySignal(6, barsFromCloses(closes, thin), createHigh52(params).prepare(barsFromCloses(closes, thin))), null)
  const bars = barsFromCloses(closes, thick)
  const strategy = createHigh52(params)
  assert.equal(strategy.entrySignal(6, bars, strategy.prepare(bars))?.mode, 'high52')
})

test('the exit is a close back under the exit average, and the trailing stop is optional', () => {
  const bars = barsFromCloses([100, 102, 104, 106, 108, 110, 112, 111, 105, 104])
  const strategy = createHigh52({ lookbackPeriod: 4, exitMaPeriod: 3, atrPeriod: 2 })
  const series = strategy.prepare(bars)
  assert.equal(strategy.exitSignal(7, bars, series), false, '111 is still above the 3-bar average of 111')
  assert.equal(strategy.exitSignal(9, bars, series), true, '104 drops under the 3-bar average')

  // A long exit average that never resolves isolates the chandelier leg: with the
  // trailing stop off nothing fires on the pullback, with it on the pullback fires.
  // Both are replayed bar by bar, because the high-water mark only moves forward.
  const drop = barsFromCloses([100, 102, 104, 106, 108, 110, 112, 106])
  const replay = (mult) => {
    const impl = createHigh52({ lookbackPeriod: 4, exitMaPeriod: 200, atrPeriod: 2, trailingAtrMultiple: mult })
    const prepared = impl.prepare(drop)
    return drop.map((_, i) => impl.exitSignal(i, drop, prepared))
  }
  assert.equal(replay(0)[7], false, 'no average and no trailing stop means no exit')
  assert.equal(replay(0.5)[7], true, '106 is more than 0.5N under the 112 high')
})

test('a backtest enters on the new high, fills the next open and books one round trip', () => {
  const closes = [100, 101, 102, 103, 104, 105, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 127, 126, 120, 118]
  const bars = barsFromCloses(closes)
  const strategy = createHigh52({ lookbackPeriod: 5, exitMaPeriod: 3, atrPeriod: 2, stopAtrMultiple: 10, riskPerUnitPct: 25 })
  const result = simulate({ bars, strategy, capital: 100000, costs: COSTS, lotSize: 1, market: 'US' })
  assert.equal(result.roundTrips.length, 1)
  const trip = result.roundTrips[0]
  assert.equal(result.fills[0].side, 'buy')
  assert.equal(result.fills[0].index, 7, 'the signal on bar 6 fills at the open of bar 7')
  assert.equal(result.fills[1].side, 'sell')
  assert.ok(trip.pnl > 0, 'the rally pays')
})

test('high52 defaults match the config contract', () => {
  assert.equal(HIGH52_DEFAULTS.lookbackPeriod, 252)
  assert.equal(HIGH52_DEFAULTS.exitMaPeriod, 50)
  assert.equal(HIGH52_DEFAULTS.stopAtrMultiple, 3)
  assert.equal(HIGH52_DEFAULTS.riskPerUnitPct, 2)
  assert.equal(HIGH52_DEFAULTS.maxPositionPct, 100)
})