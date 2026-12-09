/**
 * Engine tests for the trend, mean-reversion and volatility-targeting rules.
 * Pure functions: no OpenD, no store, no filesystem.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMeanrev, MEANREV_DEFAULTS, normalizeMeanrevParams } from '../lib/domain/strategy/meanrev.js'
import { getStrategy, hashParams, listStrategies, validateParams } from '../lib/domain/strategy/registry.js'
import { fillCost, simulate } from '../lib/domain/strategy/simulator.js'
import { createTrend, normalizeTrendParams, TREND_DEFAULTS } from '../lib/domain/strategy/trend.js'
import { createTurtle } from '../lib/domain/strategy/turtle.js'
import { annualizedVolPct, volTargetShares } from '../lib/domain/strategy/volatility.js'

const COSTS = { commissionBps: 3, minCommission: 0, slippageBps: 2, stampDutyBps: { CN: 5, HK: 0, US: 0 } }

/** Bars from a close series; open equals the previous close, ±1 intraday range. */
function barsFromCloses(closes) {
  return closes.map((close, i) => ({
    date: `2024-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`,
    open: i === 0 ? close : closes[i - 1],
    high: Math.max(close, i === 0 ? close : closes[i - 1]) + 1,
    low: Math.min(close, i === 0 ? close : closes[i - 1]) - 1,
    close,
    volume: 1000
  }))
}

test('trend defaults normalize and reject a fast average that is not below the slow one', () => {
  const params = normalizeTrendParams({})
  assert.equal(params.mode, 'dual_ma')
  assert.equal(params.fastPeriod, 50)
  assert.equal(params.slowPeriod, 200)
  assert.equal(params.trailingAtrMultiple, 0)
  assert.throws(() => normalizeTrendParams({ fastPeriod: 200, slowPeriod: 50 }), /must be < slowPeriod/)
  assert.throws(() => normalizeTrendParams({ mode: 'magic' }), /mode/)
  assert.throws(() => normalizeTrendParams({ fastPeriod: 1 }), /fastPeriod/)
})

test('dual-MA trend enters while the fast average leads and exits on the cross back', () => {
  const closes = [100, 101, 102, 103, 104, 105, 106, 90, 80, 70, 60]
  const bars = barsFromCloses(closes)
  const strategy = createTrend({ mode: 'dual_ma', fastPeriod: 2, slowPeriod: 4, tsmomPeriod: 4, atrPeriod: 2 })
  const series = strategy.prepare(bars)

  assert.equal(series.warmup, 5)
  assert.equal(strategy.entrySignal(4, bars, series), null, 'below the warmup there is no signal')
  const entry = strategy.entrySignal(5, bars, series)
  assert.equal(entry?.mode, 'dual_ma')
  assert.equal(entry.level, 105)
  assert.equal(strategy.exitSignal(5, bars, series), false)
  assert.equal(strategy.exitSignal(8, bars, series), true, 'fast crosses back under slow')
})

test('TSMOM sign rule compares against the close tsmomPeriod bars back', () => {
  const bars = barsFromCloses([100, 99, 98, 97, 96, 95, 92, 91, 90])
  const strategy = createTrend({ mode: 'tsmom', fastPeriod: 2, slowPeriod: 4, tsmomPeriod: 4, atrPeriod: 2 })
  const series = strategy.prepare(bars)
  // close[5]=95 vs close[1]=99 → still down; close[6]=92 vs close[2]=98 → down.
  assert.equal(strategy.entrySignal(5, bars, series), null)
  assert.equal(strategy.exitSignal(5, bars, series), true, 'lookback return is negative')
})

test('mean-reversion defaults normalize and validate their bounds', () => {
  const params = normalizeMeanrevParams({})
  assert.equal(params.mode, 'either')
  assert.equal(params.bandPeriod, 20)
  assert.equal(params.rsiPeriod, 2)
  assert.equal(params.rsiEntry, 10)
  assert.equal(params.requireUptrend, true)
  assert.throws(() => normalizeMeanrevParams({ mode: 'magic' }), /mode/)
  assert.throws(() => normalizeMeanrevParams({ rsiEntry: 60 }), /rsiEntry/)
  assert.throws(() => normalizeMeanrevParams({ exitMode: 'magic' }), /exitMode/)
  assert.equal(normalizeMeanrevParams({ requireUptrend: 'true' }).requireUptrend, true)
})

test('a close under the lower Bollinger band is a long entry, the middle band an exit', () => {
  const closes = [100, 102, 104, 106, 108, 110, 95, 106]
  const bars = barsFromCloses(closes)
  const strategy = createMeanrev({
    mode: 'bollinger',
    bandPeriod: 5,
    bandMultiple: 1,
    maxHoldBars: 0,
    requireUptrend: false,
    trendPeriod: 2,
    atrPeriod: 2
  })
  const series = strategy.prepare(bars)

  assert.equal(series.warmup, 6)
  assert.equal(strategy.entrySignal(5, bars, series), null, 'still inside the band')
  assert.equal(strategy.entrySignal(6, bars, series)?.mode, 'bollinger', 'close 95 breaks the lower band')
  assert.equal(strategy.exitSignal(6, bars, series), false, 'close is still below the middle band')
  assert.equal(strategy.exitSignal(7, bars, series), true, 'close 106 is back above the middle band')
})

test('the trend filter blocks a dip that happens below the long average', () => {
  const closes = [100, 102, 104, 106, 108, 104, 95, 94]
  const bars = barsFromCloses(closes)
  const guarded = createMeanrev({
    mode: 'bollinger',
    bandPeriod: 4,
    bandMultiple: 1,
    trendPeriod: 4,
    requireUptrend: true,
    maxHoldBars: 0,
    atrPeriod: 2
  })
  const unguarded = createMeanrev({
    mode: 'bollinger',
    bandPeriod: 4,
    bandMultiple: 1,
    trendPeriod: 4,
    requireUptrend: false,
    maxHoldBars: 0,
    atrPeriod: 2
  })
  assert.equal(guarded.entrySignal(6, bars, guarded.prepare(bars)), null, 'dip in a downtrend is refused')
  assert.equal(unguarded.entrySignal(6, bars, unguarded.prepare(bars))?.mode, 'bollinger')
})

test('the RSI-2 panic rule needs an oversold oscillator and can exit on time', () => {
  const closes = [100, 101, 102, 101, 99, 96, 95, 94]
  const bars = barsFromCloses(closes)
  const strategy = createMeanrev({
    mode: 'rsi2',
    bandPeriod: 2,
    rsiPeriod: 2,
    rsiEntry: 10,
    trendPeriod: 2,
    requireUptrend: false,
    maxHoldBars: 2,
    atrPeriod: 2
  })
  const series = strategy.prepare(bars)
  const entry = strategy.entrySignal(5, bars, series)
  assert.equal(entry?.mode, 'rsi2')
  assert.equal(strategy.exitSignal(5, bars, series), false, 'held bar 1 of 2')
  assert.equal(strategy.exitSignal(6, bars, series), false, 'held bar 2 of 2')
  assert.equal(strategy.exitSignal(7, bars, series), true, 'time stop after maxHoldBars')
})

test('volatility targeting annualizes ATR over price and caps the notional', () => {
  assert.equal(annualizedVolPct(2, 100).toFixed(6), '31.749016')
  assert.equal(annualizedVolPct(0, 100), null)
  assert.equal(annualizedVolPct(2, 0), null)

  const shares = volTargetShares({
    equity: 1000000,
    price: 100,
    atrValue: 2,
    targetVolPct: 15,
    maxPositionPct: 100,
    cash: 1000000,
    lotSize: 1
  })
  assert.equal(shares, 4724, '15% target over a 31.75% realized vol → 47.25% of equity')

  const capped = volTargetShares({
    equity: 1000000,
    price: 100,
    atrValue: 0.5,
    targetVolPct: 50,
    maxPositionPct: 100,
    cash: 1000000,
    lotSize: 1
  })
  assert.equal(capped, 10000, 'a quiet name cannot be levered past the notional cap')

  assert.equal(
    volTargetShares({ equity: 100000, price: 100, atrValue: 2, targetVolPct: 15, maxPositionPct: 25, cash: 100000, lotSize: 100 }),
    200,
    'lot size floors the result'
  )
})

test('turtle switches between ATR risk sizing and volatility targeting', () => {
  const input = { equity: 1000000, price: 100, atrValue: 2, cash: 1000000, lotSize: 1 }
  const riskSized = createTurtle({ riskPerUnitPct: 1, stopAtrMultiple: 2 })
  assert.equal(riskSized.sizeUnit(input), 2500, '1% of equity over a 2N stop')

  const volSized = createTurtle({ volTargetPct: 15, maxPositionPct: 100 })
  assert.equal(volSized.sizeUnit(input), 4724)

  const off = createTurtle({ volTargetPct: 0 })
  assert.equal(off.sizeUnit(input), 2500, 'volTargetPct 0 keeps the classic sizing')
})

test('a trend backtest fills at the next open and books one round trip', () => {
  const bars = barsFromCloses([100, 101, 102, 103, 104, 105, 106, 104, 100, 95])
  const strategy = createTrend({ mode: 'dual_ma', fastPeriod: 2, slowPeriod: 4, tsmomPeriod: 4, atrPeriod: 2 })
  const result = simulate({ bars, strategy, capital: 100000, costs: COSTS, lotSize: 1, market: 'US' })

  const buys = result.fills.filter((fill) => fill.side === 'buy')
  const sells = result.fills.filter((fill) => fill.side === 'sell')
  assert.equal(buys.length, 1)
  assert.equal(sells.length, 1)
  assert.equal(buys[0].date, bars[6].date, 'signal on bar 5 fills at the open of bar 6')
  assert.equal(buys[0].price, 105.021, 'fill = open 105 × (1 + 2bp slippage)')
  assert.equal(result.roundTrips.length, 1)
  assert.equal(result.roundTrips[0].shares, buys[0].shares)
  assert.ok(result.roundTrips[0].pnl < 0, 'the cross back out is a loss in this fixture')
  assert.equal(fillCost('sell', 100, 10, COSTS, 'HK'), 0.3, 'HK sells carry no stamp duty here')
})

test('trend and meanrev register with their own parameter specs', () => {
  const ids = listStrategies()
    .map((entry) => entry.id)
    .sort()
  assert.deepEqual(ids, ['high52', 'livermore', 'meanrev', 'trend', 'turtle', 'vcp', 'vsa'])

  const trend = getStrategy('trend')
  assert.equal(trend.defaults, TREND_DEFAULTS)
  assert.ok(trend.paramSpecs.length >= 10)
  assert.ok(trend.paramSpecs.some((spec) => spec.key === 'mode' && spec.options.includes('tsmom')))

  const meanrev = getStrategy('meanrev')
  assert.equal(meanrev.defaults, MEANREV_DEFAULTS)
  assert.ok(meanrev.paramSpecs.some((spec) => spec.key === 'bandMultiple'))
  assert.ok(meanrev.paramSpecs.some((spec) => spec.key === 'requireUptrend' && spec.type === 'bool'))

  assert.equal(validateParams('trend', { mode: 'tsmom' }).mode, 'tsmom')
  assert.throws(() => validateParams('meanrev', { bandMultiple: 0 }), /bandMultiple/)
  assert.notEqual(hashParams(validateParams('trend', {})), hashParams(validateParams('trend', { mode: 'both' })))
})
