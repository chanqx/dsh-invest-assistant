/**
 * VSA rule-set tests: relative-measure primitives, test / stopping-volume
 * entries, no-demand / upthrust / climax exits, hold window and sizing.
 * Pure functions: no OpenD, no store, no filesystem.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createVsa, normalizeVsaParams, VSA_DEFAULTS } from '../lib/domain/strategy/vsa.js'
import { getStrategy, hashParams, listStrategies } from '../lib/domain/strategy/registry.js'
import { simulate } from '../lib/domain/strategy/simulator.js'

/** Short averaging windows so a handful of bars already produce signals. */
const TIGHT = {
  atrPeriod: 3,
  spreadPeriod: 3,
  volumePeriod: 3,
  closeLookback: 5,
  trendPeriod: 3,
  requireTrend: false,
  minHoldBars: 0,
  exitAtrMultiple: 0
}

const COSTS = { commissionBps: 3, minCommission: 0, slippageBps: 2, stampDutyBps: { CN: 5, HK: 0, US: 0 } }

/**
 * A flat base whose prior low sits at 102 and prior high at 104, followed by
 * `extra` bars appended from index 8. Constant spreads keep the relative
 * measures readable: any appended bar's relSpread is spread / 2.
 * @param {Array<any>} extra
 */
function barsWith(extra) {
  const base = []
  for (let i = 0; i < 8; i += 1) {
    base.push({
      date: `2024-01-${String(i + 2).padStart(2, '0')}`,
      open: 103,
      high: 104,
      low: 102,
      close: 103,
      volume: 1000
    })
  }
  return [...base, ...extra]
}

/** Bar that dips to the prior low on a narrow range and shrinking volume. */
const TEST_BAR = { date: '2024-01-10', open: 103, high: 103, low: 102, close: 102.8, volume: 500 }

/** Bar that breaks to a new low on wide spread and huge volume but closes strong. */
const STOPPING_BAR = { date: '2024-01-10', open: 103, high: 103.5, low: 99, close: 103, volume: 4000 }

/** Ordinary continuation bar so a queued entry can fill at the next open. */
const NEXT_BAR = { date: '2024-01-11', open: 103, high: 105, low: 102.9, close: 104.5, volume: 1000 }

test('vsa defaults normalize and reject out-of-range knobs', () => {
  const params = normalizeVsaParams({})
  assert.equal(params.entries, 'either')
  assert.equal(params.closeLookback, 20)
  assert.equal(params.requireTrend, true)
  assert.throws(() => normalizeVsaParams({ atrPeriod: 'fast' }), /atrPeriod must be a number/)
  assert.throws(() => normalizeVsaParams({ entries: 'spring' }), /entries must be one of/)
  assert.throws(() => normalizeVsaParams({ closeLookback: 2 }), /closeLookback must be >= 5/)
  assert.throws(() => normalizeVsaParams({ maxPositionPct: 200 }), /maxPositionPct must be <= 100/)
})

test('vsa is registered next to turtle with its own parameter specs', () => {
  assert.deepEqual(
    listStrategies()
      .map((entry) => entry.id)
      .sort(),
    ['high52', 'livermore', 'meanrev', 'trend', 'turtle', 'vcp', 'vsa']
  )
  const vsa = getStrategy('vsa')
  assert.equal(vsa.name, 'VSA 量价分析')
  assert.equal(vsa.paramSpecs.length, 28)
  assert.ok(vsa.paramSpecs.some((spec) => spec.key === 'narrowSpreadRatio'))
  assert.ok(vsa.paramSpecs.some((spec) => spec.key === 'exitOnUpthrust'))
  assert.notEqual(hashParams(vsa.defaults), hashParams({ ...vsa.defaults, closeLookback: 30 }))
  assert.equal(createVsa().params.maxUnits, 1, 'long-only, single unit')
  assert.equal(createVsa().addLevel(100, 1), Infinity, 'no pyramiding')
})

test('a narrow low-volume dip to the prior low is a test and enters long', () => {
  const strategy = createVsa({ ...TIGHT, entries: 'test' })
  const bars = barsWith([TEST_BAR, NEXT_BAR])
  const series = strategy.prepare(bars)
  const signal = strategy.entrySignal(8, bars, series)
  assert.ok(signal, 'test signal expected')
  assert.equal(signal.mode, 'test')

  const result = simulate({ bars, strategy, capital: 100000, costs: COSTS, lotSize: 1 })
  assert.equal(result.fills.filter((fill) => fill.side === 'buy').length, 1)
  assert.equal(result.fills[0].reason, 'test')
  assert.equal(result.fills[0].date, '2024-01-11', 'fills at the next open')
})

test('a wide ultra-volume break to a new low closing strong is stopping volume', () => {
  const strategy = createVsa({ ...TIGHT, entries: 'stopping' })
  const bars = barsWith([STOPPING_BAR, NEXT_BAR])
  const series = strategy.prepare(bars)
  const signal = strategy.entrySignal(8, bars, series)
  assert.ok(signal, 'stopping-volume signal expected')
  assert.equal(signal.mode, 'stopping')
  // The same bar must not read as a test: it is wide and heavy, not narrow and light.
  assert.equal(createVsa({ ...TIGHT, entries: 'test' }).entrySignal(8, bars, series), null)
})

test('entries filter admits only the selected signal type', () => {
  const testOnly = createVsa({ ...TIGHT, entries: 'test' })
  const stoppingOnly = createVsa({ ...TIGHT, entries: 'stopping' })
  const testBars = barsWith([TEST_BAR, NEXT_BAR])
  const stoppingBars = barsWith([STOPPING_BAR, NEXT_BAR])
  const testSeries = testOnly.prepare(testBars)
  const stoppingSeries = stoppingOnly.prepare(stoppingBars)
  assert.equal(stoppingOnly.entrySignal(8, testBars, testSeries), null)
  assert.equal(testOnly.entrySignal(8, stoppingBars, stoppingSeries), null)
})

test('the trend filter blocks a test when price is below the average', () => {
  const bars = barsWith([TEST_BAR, NEXT_BAR])
  const gated = createVsa({ ...TIGHT, entries: 'test', requireTrend: true, trendPeriod: 6 })
  const series = gated.prepare(bars)
  // index 8 closes at 102.8, far below the average of the prior rising closes.
  assert.ok(series.trend[8] > bars[8].close)
  assert.equal(gated.entrySignal(8, bars, series), null)
  const open = createVsa({ ...TIGHT, entries: 'test', requireTrend: false })
  assert.ok(open.entrySignal(8, bars, open.prepare(bars)))
})

/** Hold state created by a real entry, then walk the exit bars. */
function exitRun(exitBars, params = {}) {
  const strategy = createVsa({ ...TIGHT, entries: 'test', ...params })
  const bars = barsWith([TEST_BAR, NEXT_BAR, ...exitBars])
  const series = strategy.prepare(bars)
  const reasons = []
  for (let i = 8; i < bars.length; i += 1) {
    if (strategy.entrySignal(i, bars, series)) break
  }
  for (let i = 9; i < bars.length; i += 1) {
    if (strategy.exitSignal(i, bars, series)) reasons.push(bars[i].date)
  }
  return { reasons, bars, series, strategy }
}

test('an up bar on narrow spread and light volume closing weak is no demand', () => {
  // Up bar, tiny range, thin volume, close near the low of its own range.
  const noDemand = { date: '2024-01-12', open: 103, high: 103.4, low: 102.9, close: 103.1, volume: 300 }
  const { reasons } = exitRun([noDemand], { exitOnUpthrust: false, exitOnClimax: false })
  assert.deepEqual(reasons, ['2024-01-12'])
})

test('a poke above the prior high closing weak on heavy volume is an upthrust', () => {
  // Makes a marginal new high over the base, then closes in the bottom of the range.
  const upthrust = { date: '2024-01-12', open: 111, high: 112.5, low: 110, close: 110.4, volume: 2000 }
  const { reasons } = exitRun([upthrust], { exitOnNoDemand: false, exitOnClimax: false })
  assert.deepEqual(reasons, ['2024-01-12'])
})

test('an upthrust needs real volume: a thin poke above the high does not exit', () => {
  // Same shape but the push comes on light volume, so it is not supply.
  const thin = { date: '2024-01-12', open: 111, high: 112.5, low: 110, close: 110.4, volume: 400 }
  const { reasons } = exitRun([thin], { exitOnNoDemand: false, exitOnClimax: false })
  assert.deepEqual(reasons, [])
})

test('a wide ultra-volume up bar that cannot close strong is a buying climax', () => {
  const climax = { date: '2024-01-12', open: 110, high: 116, low: 109, close: 110.5, volume: 5000 }
  const { reasons } = exitRun([climax], { exitOnNoDemand: false, exitOnUpthrust: false })
  assert.deepEqual(reasons, ['2024-01-12'])
})

test('minHoldBars suppresses the VSA exits but keeps the trailing stop live', () => {
  const noDemand = { date: '2024-01-12', open: 103, high: 103.4, low: 102.9, close: 103.1, volume: 300 }
  const held = exitRun([noDemand], { minHoldBars: 5, exitOnUpthrust: false, exitOnClimax: false })
  assert.deepEqual(held.reasons, [], 'VSA exit suppressed inside the hold window')

  const free = exitRun([noDemand], { minHoldBars: 0, exitOnUpthrust: false, exitOnClimax: false })
  assert.deepEqual(free.reasons, ['2024-01-12'], 'fires as soon as the window ends')

  // A close well through the trailing stop must still exit while the VSA exits
  // are held off for 30 bars. The bar's low stays above the protective stop, so
  // the trailing rule is what has to fire.
  const crash = { date: '2024-01-12', open: 103, high: 103, low: 94, close: 95, volume: 2000 }
  const after = { date: '2024-01-15', open: 96, high: 97, low: 95, close: 96, volume: 1000 }
  const stopped = simulate({
    bars: barsWith([TEST_BAR, NEXT_BAR, crash, after]),
    strategy: createVsa({
      ...TIGHT,
      entries: 'test',
      minHoldBars: 30,
      stopBufferAtr: 10,
      riskCapAtrMultiple: 20,
      exitAtrMultiple: 2
    }),
    capital: 100000,
    costs: COSTS,
    lotSize: 1
  })
  const exit = stopped.fills.find((fill) => fill.side === 'sell')
  assert.ok(exit, 'trailing stop still exits inside the hold window')
  assert.equal(exit.reason, 'signal')
  assert.equal(exit.date, '2024-01-15', 'queued on the crash close, filled next open')
})

test('sizeUnit respects the risk budget, the position cap and the lot', () => {
  const strategy = createVsa({ ...TIGHT, entries: 'test', riskPerUnitPct: 1, maxPositionPct: 10 })
  const loose = createVsa({ ...TIGHT, entries: 'test', riskPerUnitPct: 1, maxPositionPct: 100 })
  const input = { equity: 100000, price: 100, atrValue: 2, cash: 100000, lotSize: 1 }
  const tight = strategy.sizeUnit(input)
  assert.ok(tight > 0)
  assert.ok(tight <= 100, 'capped by maxPositionPct 10% of 100k at price 100')
  assert.ok(loose.sizeUnit(input) > tight, 'a wider position cap allows more shares')
  assert.equal(strategy.sizeUnit({ ...input, cash: 0 }), 0, 'no cash, no shares')
  assert.equal(
    createVsa({ ...TIGHT, entries: 'test', maxPositionPct: 100 }).sizeUnit({ ...input, lotSize: 100 }) % 100,
    0,
    'rounded down to a whole lot'
  )
})

test('vsa defaults match the config contract', () => {
  assert.deepEqual(Object.keys(VSA_DEFAULTS).sort(), Object.keys(normalizeVsaParams({})).sort())
  assert.equal(VSA_DEFAULTS.requireTrend, true)
  assert.equal(VSA_DEFAULTS.minHoldBars, 3)
  assert.equal(VSA_DEFAULTS.ultraVolumeMultiple, 2)
})
