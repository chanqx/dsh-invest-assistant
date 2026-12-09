/**
 * Engine tests: indicators, turtle rules, simulator and metrics. Pure functions,
 * no OpenD, no store, no filesystem.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { atr, priorHigh, priorLow } from '../lib/domain/strategy/indicators.js'
import { computeMetrics } from '../lib/domain/strategy/metrics.js'
import { canonicalJson, getStrategy, hashParams, listStrategies, ENGINE_VERSION } from '../lib/domain/strategy/registry.js'
import { fillCost, simulate } from '../lib/domain/strategy/simulator.js'
import { createTurtle, normalizeTurtleParams, TURTLE_DEFAULTS } from '../lib/domain/strategy/turtle.js'

/** Minimal daily bars for a breakout followed by a channel exit. */
function fixtureBars() {
  return [
    { date: '2024-01-02', open: 100, high: 101, low: 99, close: 100 },
    { date: '2024-01-03', open: 100, high: 102, low: 99, close: 101 },
    { date: '2024-01-04', open: 101, high: 103, low: 100, close: 102 },
    { date: '2024-01-05', open: 102, high: 104, low: 101, close: 103 },
    { date: '2024-01-08', open: 103, high: 108, low: 102, close: 107 },
    { date: '2024-01-09', open: 107.5, high: 108, low: 105, close: 106 },
    { date: '2024-01-10', open: 106, high: 110, low: 105, close: 109 },
    { date: '2024-01-11', open: 109, high: 112, low: 108, close: 111 },
    { date: '2024-01-12', open: 111, high: 113, low: 110, close: 110 },
    { date: '2024-01-15', open: 110, high: 111, low: 104, close: 105 },
    { date: '2024-01-16', open: 105, high: 106, low: 103, close: 104 }
  ]
}

const COSTS = { commissionBps: 3, minCommission: 0, slippageBps: 2, stampDutyBps: { CN: 5, HK: 0, US: 0 } }

test('turtle defaults normalize and reject unsupported settings', () => {
  const params = normalizeTurtleParams({})
  assert.equal(params.entryPeriod, 20)
  assert.equal(params.stopAtrMultiple, 2)
  assert.equal(params.maxUnits, 4)
  assert.throws(() => normalizeTurtleParams({ allowShort: true }), /long-only/)
  assert.throws(() => normalizeTurtleParams({ atrMethod: 'ema' }), /atrMethod/)
  assert.throws(() => normalizeTurtleParams({ entryPeriod: 1 }), /entryPeriod/)
})

test('strategy catalog exposes metadata and stable parameter hashes', () => {
  const strategies = listStrategies()
  const ids = strategies.map((entry) => entry.id).sort()
  assert.deepEqual(ids, ['high52', 'livermore', 'meanrev', 'trend', 'turtle', 'vcp', 'vsa'])
  const turtle = strategies.find((entry) => entry.id === 'turtle')
  assert.ok(turtle.paramSpecs.length >= 10)
  assert.equal(getStrategy('turtle').name, '海龟交易法')
  assert.throws(() => getStrategy('nope'), /unknown strategy/)
  assert.equal(ENGINE_VERSION, 1)
  const a = hashParams({ entryPeriod: 20, exitPeriod: 10 })
  const b = hashParams({ exitPeriod: 10, entryPeriod: 20 })
  assert.equal(a, b)
  assert.notEqual(a, hashParams({ entryPeriod: 21, exitPeriod: 10 }))
  assert.equal(canonicalJson({ b: 1, a: [{ y: 2, x: 1 }] }), '{"a":[{"x":1,"y":2}],"b":1}')
})

test('indicators use prior extremes and Wilder ATR', () => {
  const bars = fixtureBars()
  const highs = bars.map((bar) => bar.high)
  const lows = bars.map((bar) => bar.low)
  const expectedHighs = highs.map((_, i) => (i < 2 ? null : Math.max(highs[i - 1], highs[i - 2])))
  const expectedLows = lows.map((_, i) => (i < 2 ? null : Math.min(lows[i - 1], lows[i - 2])))
  assert.deepEqual(priorHigh(bars, 2), expectedHighs)
  assert.deepEqual(priorLow(bars, 2), expectedLows)
  assert.equal(priorHigh(bars, 2)[0], null)
  assert.equal(priorLow(bars, 2)[1], null)
  const series = atr(bars, 3, 'wilder')
  assert.equal(series[0], null)
  assert.equal(series[1], null)
  assert.equal(series[2], 8 / 3)
  assert.ok(series[4] > series[3])
  assert.ok(series.every((value) => value == null || Number.isFinite(value)))
})

test('turtle entry needs a breakout close beyond the prior high', () => {
  const bars = fixtureBars()
  const strategy = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, volumeConfirm: false })
  const series = strategy.prepare(bars)
  assert.deepEqual(strategy.entrySignal(3, bars, series), null) // close 103 == prior high 103
  assert.deepEqual(strategy.entrySignal(4, bars, series), { level: 104 })
  assert.equal(strategy.exitSignal(9, bars, series), true)
  assert.equal(strategy.exitSignal(8, bars, series), false)
})

test('turtle defaults require a 1.0x volume breakout', () => {
  assert.equal(TURTLE_DEFAULTS.volumeConfirm, true)
  assert.equal(TURTLE_DEFAULTS.volumePeriod, 20)
  assert.equal(TURTLE_DEFAULTS.volumeMultiple, 1)
  const params = normalizeTurtleParams({})
  assert.equal(params.volumeConfirm, true)
  assert.equal(params.volumeMultiple, 1)
  assert.throws(() => normalizeTurtleParams({ volumeMultiple: 0 }), /volumeMultiple/)
  assert.throws(() => normalizeTurtleParams({ volumePeriod: 1 }), /volumePeriod/)
})

test('volume confirmation accepts a breakout on above-average turnover', () => {
  const bars = fixtureBars().map((bar) => ({ ...bar, volume: 1000 }))
  bars[4] = { ...bars[4], volume: 1600 } // breakout bar at 1.6x the 3-day average
  const strategy = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, volumePeriod: 3 })
  const signal = strategy.entrySignal(4, bars, strategy.prepare(bars))
  assert.equal(signal.level, 104)
  assert.ok(signal.volRatio > 1.5)
})

test('volume confirmation rejects a breakout on shrinking turnover', () => {
  const bars = fixtureBars().map((bar) => ({ ...bar, volume: 1000 }))
  const strategy = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, volumePeriod: 3 })
  // Breakout bar trades exactly its baseline volume: 1.0x clears the default bar.
  assert.equal(strategy.entrySignal(4, bars, strategy.prepare(bars)).volRatio, 1)

  // Halving the breakout volume (0.5x) drops it below the 1.0x default and it is skipped.
  const thin = bars.map((bar, i) => (i === 4 ? { ...bar, volume: 500 } : bar))
  assert.equal(strategy.entrySignal(4, thin, strategy.prepare(thin)), null)

  // Missing volume data cannot confirm, so the signal is skipped rather than assumed.
  const noVolume = fixtureBars()
  assert.equal(strategy.entrySignal(4, noVolume, strategy.prepare(noVolume)), null)
})

test('volume baseline excludes the breakout bar itself', () => {
  const bars = fixtureBars().map((bar) => ({ ...bar, volume: 1000 }))
  const strategy = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, volumePeriod: 3 })
  const series = strategy.prepare(bars)
  // The 3-bar baseline for index 4 averages bars 1..3 only, so it stays at 1000
  // even though bar 4 itself trades 1600. Including bar 4 would dilute the ratio.
  bars[4] = { ...bars[4], volume: 1600 }
  assert.equal(strategy.prepare(bars).volumeAvg[4], 1000)
  assert.equal(series.volumeAvg[4], 1000)
  assert.equal(strategy.entrySignal(4, bars, strategy.prepare(bars)).volRatio, 1.6)
})

test('volume confirmation delays the warmup until the volume average exists', () => {
  const bars = fixtureBars().map((bar) => ({ ...bar, volume: 1000 }))
  const plain = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, volumeConfirm: false })
  const confirmed = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, volumePeriod: 8 })
  assert.equal(plain.prepare(bars).warmup, 4)
  assert.equal(confirmed.prepare(bars).warmup, 9)
  assert.equal(confirmed.prepare(bars).volumeAvg[7], null)
  assert.equal(confirmed.prepare(bars).volumeAvg[8], 1000)
  assert.equal(plain.prepare(bars).volumeAvg, null)
})

test('sizing risks the configured percentage over the ATR stop distance', () => {
  const strategy = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, volumeConfirm: false })
  const shares = strategy.sizeUnit({ equity: 100000, price: 100, atrValue: 4, cash: 100000, lotSize: 100 })
  // risk budget 1000, per-share risk 8 -> 125 -> lot 100 -> 100
  assert.equal(shares, 100)
  assert.equal(strategy.sizeUnit({ equity: 100000, price: 100, atrValue: 4, cash: 150, lotSize: 1 }), 1)
  assert.equal(strategy.sizeUnit({ equity: 100000, price: 100, atrValue: 0, cash: 100000, lotSize: 1 }), 0)
})

test('simulator fills a breakout at the next open and closes on the channel exit', () => {
  const bars = fixtureBars()
  const strategy = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, maxUnits: 1, volumeConfirm: false })
  const result = simulate({ bars, strategy, capital: 100000, costs: COSTS, lotSize: 1, market: 'US' })

  assert.equal(result.fills.length, 2)
  assert.equal(result.fills[0].side, 'buy')
  assert.equal(result.fills[0].date, bars[5].date)
  assert.equal(result.fills[0].reason, 'breakout')
  assert.equal(result.fills[0].price, 107.5215)
  assert.equal(result.fills[0].shares, 129)
  assert.equal(result.fills[1].side, 'sell')
  assert.equal(result.fills[1].date, bars[10].date)
  assert.equal(result.fills[1].reason, 'signal')
  assert.equal(result.fills[1].price, 104.979)

  assert.equal(result.roundTrips.length, 1)
  assert.ok(result.roundTrips[0].pnl < 0)
  assert.equal(result.roundTrips[0].exitDate, bars[10].date)
  assert.equal(result.equity.length, bars.length)
  assert.equal(result.equity.at(-1).shares, 0)
  assert.equal(result.finalEquity, result.equity.at(-1).equity)
  assert.ok(result.finalEquity < 100000)
})

test('simulator pyramid-adds a second unit after a 0.5N advance', () => {
  const bars = fixtureBars()
  const strategy = createTurtle({
    entryPeriod: 3,
    exitPeriod: 2,
    atrPeriod: 3,
    maxUnits: 2,
    addOnAtrMultiple: 0.5,
    volumeConfirm: false
  })
  const result = simulate({ bars, strategy, capital: 100000, costs: COSTS, lotSize: 1, market: 'US' })
  const buys = result.fills.filter((fill) => fill.side === 'buy')
  assert.equal(buys.length, 2)
  assert.equal(buys[1].reason, 'add')
  assert.equal(buys[1].index, 6)
  assert.equal(result.roundTrips.length, 1)
  assert.equal(result.roundTrips[0].units, 2)
})

test('simulator stops out when the low pierces the 2N stop', () => {
  const bars = fixtureBars().map((bar) => ({ ...bar }))
  bars[6] = { date: bars[6].date, open: 106, high: 106.5, low: 99, close: 100 }
  const strategy = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, maxUnits: 1, volumeConfirm: false })
  const result = simulate({ bars, strategy, capital: 100000, costs: COSTS, lotSize: 1, market: 'US' })
  const sell = result.fills.find((fill) => fill.side === 'sell')
  assert.equal(sell.reason, 'stop')
  assert.equal(sell.index, 6)
  assert.ok(sell.price <= 99.82)
  assert.ok(Math.abs(sell.price - 99.7977) < 0.01)
})

test('simulator refuses invalid input and short windows', () => {
  const strategy = createTurtle({ entryPeriod: 3, exitPeriod: 2, atrPeriod: 3, volumeConfirm: false })
  assert.throws(() => simulate({ bars: [], strategy, capital: 100000 }), /requires bars/)
  assert.throws(() => simulate({ bars: fixtureBars(), strategy, capital: 0 }), /positive capital/)
  assert.throws(
    () => simulate({ bars: fixtureBars(), strategy, capital: 1000, fillModel: 'close' }),
    /unsupported fillModel/
  )
  const short = simulate({ bars: fixtureBars().slice(0, 3), strategy, capital: 100000, costs: COSTS })
  assert.equal(short.fills.length, 0)
  assert.equal(short.finalEquity, 100000)
})

test('fillCost adds commission both sides and stamp duty on sells only', () => {
  assert.equal(fillCost('buy', 100, 100, COSTS, 'CN'), 3)
  assert.equal(fillCost('sell', 100, 100, COSTS, 'CN'), 8)
  assert.equal(fillCost('sell', 100, 100, COSTS, 'US'), 3)
  assert.equal(fillCost('buy', 100, 100, { commissionBps: 1, minCommission: 5 }, 'US'), 5)
})

test('computeMetrics reports return, drawdown, trade stats and benchmark', () => {
  const equity = [
    { equity: 100000, close: 100, exposure: 0 },
    { equity: 101000, close: 101, exposure: 1 },
    { equity: 99000, close: 99, exposure: 1 },
    { equity: 110000, close: 110, exposure: 0 }
  ]
  const metrics = computeMetrics({
    equity,
    roundTrips: [
      { pnl: 1200, returnPct: 1.2, days: 5 },
      { pnl: -200, returnPct: -0.2, days: 2 }
    ],
    capital: 100000,
    riskFreeRatePct: 2,
    tradingDaysPerYear: 252
  })
  assert.equal(metrics.totalReturnPct, 10)
  assert.equal(metrics.maxDrawdownPct, 1.9802)
  assert.equal(metrics.tradeCount, 2)
  assert.equal(metrics.winRatePct, 50)
  assert.equal(metrics.profitFactor, 6)
  assert.equal(metrics.exposurePct, 50)
  assert.equal(metrics.benchmarkReturnPct, 10)
  assert.equal(metrics.alphaPct, 0)
  assert.equal(metrics.tradingDays, 4)
  assert.ok(metrics.annualVolPct > 0)
  // Kelly from the realized sample: p = 0.5, b = 1.2 / 0.2 = 6, so f* = 0.5 - 0.5/6.
  assert.equal(metrics.kelly.available, true)
  assert.equal(metrics.kelly.trades, 2)
  assert.equal(metrics.kelly.hitRatePct, 50)
  assert.equal(metrics.kelly.payoffRatio, 6)
  assert.equal(metrics.kelly.fraction, 0.4167)
  assert.equal(metrics.kelly.halfFraction, 0.2083)
  // Volatility drag is the gap between the arithmetic annual return and the
  // geometric one: the number compounding actually pays.
  assert.ok(metrics.annualReturnPct !== null)
  assert.ok(metrics.volatilityDragPct >= 0)
  assert.equal(computeMetrics({ equity: [], capital: 100000 }).tradingDays, 0)
})

test('computeMetrics names the degenerate Kelly cases instead of inventing a fraction', () => {
  const equity = [
    { equity: 100000, close: 100, exposure: 1 },
    { equity: 110000, close: 110, exposure: 0 }
  ]
  const winnerOnly = computeMetrics({ equity, roundTrips: [{ pnl: 1000, returnPct: 10, days: 3 }], capital: 100000 })
  // No losing trade: the payoff ratio is infinite, so f* has no finite value.
  assert.equal(winnerOnly.kelly.available, false)
  assert.match(winnerOnly.kelly.note, /没有亏损交易/)

  const loserOnly = computeMetrics({ equity, roundTrips: [{ pnl: -1000, returnPct: -10, days: 3 }], capital: 100000 })
  assert.equal(loserOnly.kelly.available, true)
  assert.equal(loserOnly.kelly.fraction, 0)
  assert.match(loserOnly.kelly.note, /没有优势/)

  const noTrades = computeMetrics({ equity, roundTrips: [], capital: 100000 })
  assert.equal(noTrades.kelly.available, false)
  assert.match(noTrades.kelly.note, /无法估计胜率与赔率/)
})

test('TURTLE_DEFAULTS stay in sync with the documented system-1 values', () => {
  assert.equal(TURTLE_DEFAULTS.entryPeriod, 20)
  assert.equal(TURTLE_DEFAULTS.exitPeriod, 10)
  assert.equal(TURTLE_DEFAULTS.atrPeriod, 20)
  assert.equal(TURTLE_DEFAULTS.riskPerUnitPct, 1)
  assert.equal(TURTLE_DEFAULTS.maxUnits, 4)
  assert.equal(TURTLE_DEFAULTS.system2.enabled, false)
})
