/**
 * Livermore rule-set tests: pivotal-point geometry, the confirmation gates, the
 * 10% rejection rule, probe-then-pyramid sizing and the structural exit.
 * Pure functions: no OpenD, no store, no filesystem.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLivermore, LIVERMORE_DEFAULTS, normalizeLivermoreParams } from '../lib/domain/strategy/livermore.js'
import { getStrategy, listStrategies } from '../lib/domain/strategy/registry.js'
import { simulate } from '../lib/domain/strategy/simulator.js'

/** Short windows so a handful of bars already produce a pivotal point. */
const TIGHT = {
  trendPeriod: 3,
  trendSlopeBars: 1,
  swingLookback: 5,
  consolidationLookback: 5,
  consolidationMinBars: 1,
  atrPeriod: 3,
  reversalLookback: 5,
  exitBreakLookback: 3,
  breakoutAtrMultiple: 0,
  closeUpperFraction: 0.5,
  volumeConfirm: false,
  confirmBars: 1,
  requireConsolidation: false,
  maxLossPct: 0
}

/** Eight bars rising 0.2 a day: a tight uptrend with a 101.9 prior high. */
function ramp(count = 8) {
  const bars = []
  for (let i = 0; i < count; i += 1) {
    const close = 100 + i * 0.2
    bars.push({
      date: `2024-01-${String(i + 2).padStart(2, '0')}`,
      open: close - 0.1,
      high: close + 0.5,
      low: close - 0.5,
      close,
      volume: 1000
    })
  }
  return bars
}

/** Bar that travels through the 101.9 prior high and closes near its high. */
const BREAKOUT = { date: '2024-01-10', open: 102.6, high: 103.2, low: 102.4, close: 103, volume: 1500 }

/** Ordinary follow-through bar so a queued entry can fill at the next open. */
const FILL = { date: '2024-01-11', open: 103.1, high: 104, low: 102.9, close: 103.8, volume: 1000 }

/** Close under the 100.9 exit pivotal point frozen at the signal bar. */
const BREAKDOWN = { date: '2024-01-12', open: 103.5, high: 103.6, low: 99.9, close: 100, volume: 1500 }

/** Tail bar letting the queued exit fill. */
const TAIL = { date: '2024-01-13', open: 100, high: 100.5, low: 99.5, close: 100.2, volume: 900 }

const COSTS = { commissionBps: 3, minCommission: 0, slippageBps: 2, stampDutyBps: { CN: 5, HK: 0, US: 0 } }

test('livermore defaults normalize and reject out-of-range knobs', () => {
  const params = normalizeLivermoreParams({})
  assert.equal(params.entries, 'continuation')
  assert.equal(params.stopAtrMultiple, 2)
  assert.equal(params.maxLossPct, 10)
  assert.throws(() => normalizeLivermoreParams({ atrPeriod: 'fast' }), /atrPeriod must be a number/)
  assert.throws(() => normalizeLivermoreParams({ entries: 'spring' }), /entries must be one of/)
  assert.throws(() => normalizeLivermoreParams({ swingLookback: 2 }), /swingLookback must be >= 5/)
  assert.throws(() => normalizeLivermoreParams({ maxPositionPct: 200 }), /maxPositionPct must be <= 100/)
  assert.throws(
    () => normalizeLivermoreParams({ consolidationLookback: 10, consolidationMinBars: 20 }),
    /consolidationMinBars must be <= consolidationLookback/
  )
})

test('livermore is registered next to the other rule sets with its own specs', () => {
  assert.deepEqual(
    listStrategies()
      .map((entry) => entry.id)
      .sort(),
    ['high52', 'livermore', 'meanrev', 'trend', 'turtle', 'vcp', 'vsa']
  )
  const livermore = getStrategy('livermore')
  assert.equal(livermore.name, '利弗莫尔关键点')
  assert.equal(livermore.paramSpecs.length, Object.keys(LIVERMORE_DEFAULTS).length)
  assert.ok(livermore.paramSpecs.some((spec) => spec.key === 'probeFraction'))
  assert.ok(livermore.paramSpecs.some((spec) => spec.key === 'maxLossPct'))
})

test('livermore defaults match the config contract', () => {
  assert.deepEqual(Object.keys(LIVERMORE_DEFAULTS).sort(), Object.keys(normalizeLivermoreParams({})).sort())
  assert.equal(LIVERMORE_DEFAULTS.probeFraction, 0.5)
  assert.equal(LIVERMORE_DEFAULTS.addScale, 0.6)
  assert.equal(LIVERMORE_DEFAULTS.stopMode, 'last_entry')
})

test('a close through the prior high inside an uptrend is a continuation pivotal point', () => {
  const bars = [...ramp(), BREAKOUT]
  const strategy = createLivermore(TIGHT)
  const series = strategy.prepare(bars)
  assert.equal(series.warmup, 7)
  assert.equal(strategy.entrySignal(7, bars, series), null, 'the breakout bar itself is the penultimate one')
  const signal = strategy.entrySignal(8, bars, series)
  assert.ok(signal, 'a close above the 101.9 prior high must signal')
  assert.equal(signal.mode, 'continuation')
  assert.equal(Number(signal.level.toFixed(4)), 101.9)
})

test('a weak close or thin volume does not confirm a breakout', () => {
  const weakClose = { ...BREAKOUT, high: 103.9, low: 102.4, close: 102.9 }
  const bars = [...ramp(), weakClose]
  const strategy = createLivermore({ ...TIGHT, closeUpperFraction: 0.75 })
  assert.equal(strategy.entrySignal(8, bars, strategy.prepare(bars)), null)

  const quiet = { ...BREAKOUT, volume: 1100 }
  const quietBars = [...ramp(), quiet]
  const strict = createLivermore({ ...TIGHT, volumeConfirm: true, volumeMultiple: 1.5 })
  assert.equal(strict.entrySignal(8, quietBars, strict.prepare(quietBars)), null)
})

test('confirmBars needs the level held for the extra closes before accepting', () => {
  const bars = [...ramp(), BREAKOUT, FILL]
  const strategy = createLivermore({ ...TIGHT, confirmBars: 2 })
  const series = strategy.prepare(bars)
  assert.equal(strategy.entrySignal(8, bars, series), null, 'the first pass only arms the level')
  const signal = strategy.entrySignal(9, bars, series)
  assert.ok(signal, 'the second close holding the level confirms')
  assert.equal(signal.mode, 'continuation')
})

test('the 10% rule rejects a trade whose stop alone is too wide instead of widening it', () => {
  const bars = [...ramp(), BREAKOUT]
  const strategy = createLivermore({ ...TIGHT, maxLossPct: 1 })
  assert.equal(strategy.entrySignal(8, bars, strategy.prepare(bars)), null, '2N is over 1% of 103, so no trade')

  const wide = createLivermore({ ...TIGHT, maxLossPct: 0 })
  assert.ok(wide.entrySignal(8, bars, wide.prepare(bars)), 'maxLossPct 0 disables the rejection')
})

test('a reversal pivotal point needs a downtrend and the last rally high', () => {
  // A long slide that flattens out, so the 20-day average stays above the turn
  // while the last five highs sit just under it. Indices must clear the 32-bar
  // warmup (trendPeriod + trendSlopeBars + confirmBars + 1).
  const falling = []
  for (let i = 0; i < 36; i += 1) {
    const close = i <= 29 ? 110 - i * 0.5 : 95 + (i - 29) * 0.1
    falling.push({
      date: `2024-02-${String(i + 2).padStart(2, '0')}`,
      open: close + 0.1,
      high: close + 0.4,
      low: close - 0.4,
      close,
      volume: 1000
    })
  }
  const turn = { date: '2024-03-10', open: 95.6, high: 96.4, low: 95.5, close: 96.2, volume: 1600 }
  const bars = [...falling, turn]
  const wide = { ...TIGHT, trendPeriod: 20, trendSlopeBars: 10, entries: 'reversal' }
  const reversal = createLivermore(wide)
  const series = reversal.prepare(bars)
  assert.ok(series.warmup <= 36, 'the turn bar must be tradeable')
  assert.ok(series.trend[36] > bars[36].close, 'the average must still hang over a reversal entry')
  const signal = reversal.entrySignal(36, bars, series)
  assert.ok(signal, 'a close above the last rally high inside a downtrend signals a reversal')
  assert.equal(signal.mode, 'reversal')

  const continuationOnly = createLivermore({ ...TIGHT, trendPeriod: 20, trendSlopeBars: 10, entries: 'continuation' })
  assert.equal(continuationOnly.entrySignal(36, bars, continuationOnly.prepare(bars)), null)
})

test('requireConsolidation demands a tight enough box under the breakout', () => {
  const bars = [...ramp(), BREAKOUT]
  const strategy = createLivermore({ ...TIGHT, requireConsolidation: true, consolidationMaxAtrMultiple: 0.5 })
  assert.equal(strategy.entrySignal(8, bars, strategy.prepare(bars)), null, 'the 1.0-wide box is over 0.2N')

  const loose = createLivermore({ ...TIGHT, requireConsolidation: true, consolidationMaxAtrMultiple: 3 })
  assert.ok(loose.entrySignal(8, bars, loose.prepare(bars)))
})

test('probe sizing fills half a full unit first and shrinks every add-on', () => {
  const bars = [...ramp(), BREAKOUT]
  const strategy = createLivermore(TIGHT)
  const series = strategy.prepare(bars)
  strategy.entrySignal(8, bars, series)
  const atrValue = series.atr[8]
  const price = 103
  const equity = 1000000
  // risk budget 1% of equity over a 2N stop: 10000 / (2 * ~1.0) = ~5000 shares.
  const fullSize = Math.floor((equity * 0.01) / (2 * atrValue))
  assert.equal(strategy.sizeUnit({ equity, price, atrValue, cash: equity, lotSize: 1 }), Math.floor(fullSize * 0.5))
  strategy.stopLevel(price, atrValue)
  assert.equal(strategy.sizeUnit({ equity, price, atrValue, cash: equity, lotSize: 1 }), Math.floor(fullSize * 0.6))
  strategy.stopLevel(price, atrValue)
  assert.equal(strategy.sizeUnit({ equity, price, atrValue, cash: equity, lotSize: 1 }), Math.floor(fullSize * 0.36))
})

test('the stop sits 2N under the last fill and the add level 1N above it', () => {
  const strategy = createLivermore(TIGHT)
  const atrValue = 1.5
  assert.equal(strategy.addLevel(100, atrValue), 101.5)
  assert.equal(strategy.stopLevel(100, atrValue), 97)
  assert.equal(strategy.stopLevel(101.5, atrValue), 98.5, 'last_entry ratchets the stop up with the fill')
})

test('first_entry anchoring keeps the stop at the probe price', () => {
  const strategy = createLivermore({ ...TIGHT, stopMode: 'first_entry' })
  assert.equal(strategy.stopLevel(100, 1.5), 97)
  assert.equal(strategy.stopLevel(101.5, 1.5), 97)
})

test('a backtest enters on the breakout, pyramids once and cuts at the 2N stop', () => {
  const bars = [...ramp(), BREAKOUT, FILL, BREAKDOWN, TAIL]
  const result = simulate({
    bars,
    strategy: createLivermore({ ...TIGHT, addOnAtrMultiple: 0.3 }),
    capital: 1000000,
    costs: COSTS,
    lotSize: 1,
    market: 'US'
  })
  const entries = result.fills.filter((fill) => fill.side === 'buy').map((fill) => fill.reason)
  assert.deepEqual(entries, ['continuation', 'add'], `expected a probe then one add-on, got ${JSON.stringify(entries)}`)
  assert.equal(result.roundTrips.length, 1)
  assert.equal(result.roundTrips[0].units, 2, 'both units are closed together')
  assert.equal(result.roundTrips[0].reason, 'stop', 'the fast 2N stop fires before the key point break')
})

test('a shrinking exit key point ends the trade on the close under it', () => {
  const strategy = createLivermore(TIGHT)
  const bars = [...ramp(), BREAKOUT]
  const series = strategy.prepare(bars)
  strategy.entrySignal(8, bars, series)
  strategy.stopLevel(103, series.atr[8])
  assert.equal(strategy.exitSignal(8, bars, series), false, 'the signal bar still holds the key point')
  const broken = [...bars, BREAKDOWN]
  const brokenSeries = strategy.prepare(broken)
  assert.equal(strategy.exitSignal(9, broken, brokenSeries), true, 'a close under 100.9 is structural failure')
})

test('trailing and time stops stay off until configured', () => {
  const strategy = createLivermore(TIGHT)
  const bars = [...ramp(), BREAKOUT]
  const series = strategy.prepare(bars)
  strategy.entrySignal(8, bars, series)
  strategy.stopLevel(103, series.atr[8])
  const extended = [...bars, { ...FILL, close: 103.8 }, { ...FILL, date: '2024-01-12', open: 103.6, high: 103.7, low: 102.6, close: 103 }]
  const extendedSeries = strategy.prepare(extended)
  // The simulator calls exitSignal on every bar while holding, so the high-water
  // mark has to be fed bar 9 before bar 10 can be judged.
  assert.equal(strategy.exitSignal(9, extended, extendedSeries), false)
  assert.equal(strategy.exitSignal(10, extended, extendedSeries), false, 'trailing is off by default')

  const trailing = createLivermore({ ...TIGHT, trailingAtrMultiple: 0.5 })
  const trailingSeries = trailing.prepare(extended)
  trailing.entrySignal(8, extended, trailingSeries)
  trailing.stopLevel(103, trailingSeries.atr[8])
  assert.equal(trailing.exitSignal(9, extended, trailingSeries), false)
  assert.equal(trailing.exitSignal(10, extended, trailingSeries), true, 'a close 0.5N under the high trails out')
})
