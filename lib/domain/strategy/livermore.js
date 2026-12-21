/**
 * Trading-strategy engine (L3 domain): the Livermore pivotal-point rule set.
 *
 * Livermore's framework is a process, not an indicator system:
 * **wait for a pivotal point → probe with a small position → add on strength →
 * cut the loss fast**. This module quantifies that process on daily bars:
 *
 * 1. **Pivotal point** — the prior `swingLookback` extreme (excluding the bar
 *    itself). A trade only starts when price *travels through* it by
 *    `breakoutAtrMultiple` ATR.
 * 2. **Two kinds of pivotal point** — `continuation` (breakout of a
 *    consolidation inside an uptrend) and `reversal` (the first rally high
 *    broken inside a downtrend), selected by `entries`.
 * 3. **Confirmation** — volume expansion, a close in the upper part of the bar,
 *    and optionally `confirmBars` closes holding above the level.
 * 4. **Probe then pyramid** — the first unit is `probeFraction` of full size,
 *    each `addOnAtrMultiple` ATR advance adds one unit scaled by
 *    `addScale ** k`, never averaging down.
 * 5. **Cut fast** — a 2N stop, and the 10% rule: when the stop distance alone
 *    would exceed `maxLossPct` of the price, the trade is rejected outright
 *    instead of widening the stop.
 * 6. **Exit on structural failure** — the exit pivotal point is *frozen* at
 *    entry, so a close below it ends the trade. Trailing, time and extension
 *    exits are optional layers on top.
 *
 * Everything here is a pure rule set: no capital, cash, costs, clock or
 * configuration is read. `simulator.js` is the broker.
 * @module lib/domain/strategy/livermore
 */
import { atr, priorHigh, priorLow, priorRange, priorSma, sma } from './indicators.js'
import { volTargetShares } from './volatility.js'

/** Canonical Livermore defaults, mirrored by config/strategy/strategy.json. */
export const LIVERMORE_DEFAULTS = {
  trendPeriod: 150,
  trendSlopeBars: 20,
  swingLookback: 20,
  consolidationLookback: 20,
  consolidationMinBars: 10,
  atrPeriod: 20,
  atrMethod: 'wilder',
  entries: 'continuation',
  entryTrigger: 'close',
  breakoutAtrMultiple: 0.25,
  closeUpperFraction: 0.6,
  volumeConfirm: true,
  volumePeriod: 20,
  volumeMultiple: 1.5,
  confirmBars: 1,
  requireConsolidation: true,
  consolidationMaxAtrMultiple: 3,
  reversalLookback: 30,
  riskPerUnitPct: 1,
  maxPositionPct: 100,
  maxUnits: 4,
  probeFraction: 0.5,
  addOnAtrMultiple: 1,
  addScale: 0.6,
  stopAtrMultiple: 2,
  maxLossPct: 10,
  stopMode: 'last_entry',
  volTargetPct: 0,
  exitOnKeyPointBreak: true,
  exitBreakLookback: 10,
  exitOnTrendBreak: false,
  trailingAtrMultiple: 3,
  maxHoldBars: 0,
  timeStopMinGainAtr: 1,
  extensionAtrMultiple: 0
}

/** @param {any} value @param {string} name @param {{min?:number,max?:number}} bounds */
function numberParam(value, name, bounds) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`livermore param ${name} must be a number, got ${JSON.stringify(value)}`)
  if (bounds.min != null && number < bounds.min) throw new Error(`livermore param ${name} must be >= ${bounds.min}`)
  if (bounds.max != null && number > bounds.max) throw new Error(`livermore param ${name} must be <= ${bounds.max}`)
  return number
}

/** @param {any} value @param {string} name @param {string[]} allowed */
function enumParam(value, name, allowed) {
  const text = String(value ?? '')
  if (!allowed.includes(text)) throw new Error(`livermore param ${name} must be one of ${allowed.join(', ')}`)
  return text
}

/** @param {any} value */
function boolParam(value) {
  return value === true || value === 'true'
}

/**
 * Validate and fill Livermore parameters. Unknown enums and out-of-range
 * numbers throw, mirroring `normalizeTurtleParams`.
 * @param {Partial<typeof LIVERMORE_DEFAULTS>} [raw]
 * @returns {typeof LIVERMORE_DEFAULTS}
 */
export function normalizeLivermoreParams(raw = {}) {
  const merged = { ...LIVERMORE_DEFAULTS, ...(raw ?? {}) }
  const params = {
    trendPeriod: Math.round(numberParam(merged.trendPeriod, 'trendPeriod', { min: 2, max: 500 })),
    trendSlopeBars: Math.round(numberParam(merged.trendSlopeBars, 'trendSlopeBars', { min: 1, max: 120 })),
    swingLookback: Math.round(numberParam(merged.swingLookback, 'swingLookback', { min: 5, max: 250 })),
    consolidationLookback: Math.round(
      numberParam(merged.consolidationLookback, 'consolidationLookback', { min: 5, max: 250 })
    ),
    consolidationMinBars: Math.round(numberParam(merged.consolidationMinBars, 'consolidationMinBars', { min: 1, max: 250 })),
    atrPeriod: Math.round(numberParam(merged.atrPeriod, 'atrPeriod', { min: 2, max: 250 })),
    atrMethod: enumParam(merged.atrMethod, 'atrMethod', ['wilder', 'sma']),
    entries: enumParam(merged.entries, 'entries', ['continuation', 'reversal', 'either']),
    entryTrigger: enumParam(merged.entryTrigger, 'entryTrigger', ['close', 'touch']),
    breakoutAtrMultiple: numberParam(merged.breakoutAtrMultiple, 'breakoutAtrMultiple', { min: 0, max: 5 }),
    closeUpperFraction: numberParam(merged.closeUpperFraction, 'closeUpperFraction', { min: 0.5, max: 1 }),
    volumeConfirm: boolParam(merged.volumeConfirm),
    volumePeriod: Math.round(numberParam(merged.volumePeriod, 'volumePeriod', { min: 2, max: 250 })),
    volumeMultiple: numberParam(merged.volumeMultiple, 'volumeMultiple', { min: 0.1, max: 10 }),
    confirmBars: Math.round(numberParam(merged.confirmBars, 'confirmBars', { min: 1, max: 10 })),
    requireConsolidation: boolParam(merged.requireConsolidation),
    consolidationMaxAtrMultiple: numberParam(merged.consolidationMaxAtrMultiple, 'consolidationMaxAtrMultiple', {
      min: 0.5,
      max: 20
    }),
    reversalLookback: Math.round(numberParam(merged.reversalLookback, 'reversalLookback', { min: 5, max: 250 })),
    riskPerUnitPct: numberParam(merged.riskPerUnitPct, 'riskPerUnitPct', { min: 0.01, max: 25 }),
    maxPositionPct: numberParam(merged.maxPositionPct, 'maxPositionPct', { min: 1, max: 100 }),
    maxUnits: Math.round(numberParam(merged.maxUnits, 'maxUnits', { min: 1, max: 20 })),
    probeFraction: numberParam(merged.probeFraction, 'probeFraction', { min: 0.1, max: 1 }),
    addOnAtrMultiple: numberParam(merged.addOnAtrMultiple, 'addOnAtrMultiple', { min: 0.1, max: 10 }),
    addScale: numberParam(merged.addScale, 'addScale', { min: 0.1, max: 1 }),
    stopAtrMultiple: numberParam(merged.stopAtrMultiple, 'stopAtrMultiple', { min: 0.1, max: 20 }),
    maxLossPct: numberParam(merged.maxLossPct, 'maxLossPct', { min: 0, max: 50 }),
    stopMode: enumParam(merged.stopMode, 'stopMode', ['last_entry', 'first_entry']),
    volTargetPct: numberParam(merged.volTargetPct ?? 0, 'volTargetPct', { min: 0, max: 100 }),
    exitOnKeyPointBreak: boolParam(merged.exitOnKeyPointBreak),
    exitBreakLookback: Math.round(numberParam(merged.exitBreakLookback, 'exitBreakLookback', { min: 3, max: 250 })),
    exitOnTrendBreak: boolParam(merged.exitOnTrendBreak),
    trailingAtrMultiple: numberParam(merged.trailingAtrMultiple, 'trailingAtrMultiple', { min: 0, max: 20 }),
    maxHoldBars: Math.round(numberParam(merged.maxHoldBars, 'maxHoldBars', { min: 0, max: 250 })),
    timeStopMinGainAtr: numberParam(merged.timeStopMinGainAtr, 'timeStopMinGainAtr', { min: 0, max: 20 }),
    extensionAtrMultiple: numberParam(merged.extensionAtrMultiple, 'extensionAtrMultiple', { min: 0, max: 20 })
  }
  if (params.consolidationMinBars > params.consolidationLookback) {
    throw new Error('livermore consolidationMinBars must be <= consolidationLookback')
  }
  return params
}

/**
 * Build a Livermore rule set.
 * @param {Partial<typeof LIVERMORE_DEFAULTS>} [raw]
 */
export function createLivermore(raw = {}) {
  const params = normalizeLivermoreParams(raw)
  // Trade state lives in a closure: the simulator creates one rule instance per
  // run. `units` is counted here because the simulator only hands the fill price
  // to `stopLevel` (called once per buy), never the unit index.
  const state = {
    armed: null,
    entryKeyPoint: null,
    exitKeyPoint: null,
    signalLow: null,
    highestClose: null,
    barsHeld: 0,
    units: 0,
    firstEntryPrice: null
  }

  /** Where the close landed inside the bar; 0.5 for a zero-range bar (VSA convention). */
  const closePosOf = (bar) => {
    const spread = Number(bar.high) - Number(bar.low)
    return spread > 0 ? (Number(bar.close) - Number(bar.low)) / spread : 0.5
  }

  /** Volume ratio against the prior average; `null` when the baseline is missing. */
  const volRatioOf = (bar, series, index) => {
    const base = series.volBase?.[index]
    const volume = Number(bar.volume)
    if (!Number.isFinite(base) || !(base > 0) || !Number.isFinite(volume)) return null
    return volume / base
  }

  /** Freeze the anchors at the moment the signal is accepted. */
  const freeze = (index, bars, series, level, mode) => {
    state.entryKeyPoint = level
    state.exitKeyPoint = series.exitLow[index]
    state.signalLow = Number(bars[index].low)
    state.highestClose = Number(bars[index].close)
    state.barsHeld = 0
    state.units = 0
    state.firstEntryPrice = null
    state.armed = null
    return { level, mode, closePos: closePosOf(bars[index]) }
  }

  /** The 10% rule + freeze: the last gate before a signal reaches the broker. */
  const accept = (index, bars, series, level, mode) => {
    const price = Number(bars[index].close)
    const atrValue = series.atr[index]
    if (!(price > 0) || !Number.isFinite(atrValue)) return null
    // Livermore never widens a stop to fit a position: if 2N is already more than
    // maxLossPct of the price, the trade is not worth taking.
    if (params.maxLossPct > 0 && (params.stopAtrMultiple * atrValue) / price > params.maxLossPct / 100) return null
    return freeze(index, bars, series, level, mode)
  }

  /** Apply the optional time confirmation, then accept. */
  const finish = (index, bars, series, level, mode) => {
    if (params.confirmBars > 1) {
      state.armed = { level, mode, barsAbove: 1 }
      return null
    }
    return accept(index, bars, series, level, mode)
  }

  /** Volume + close-strength gates shared by both pivotal-point flavours. */
  const qualityOk = (index, bars, series) => {
    const bar = bars[index]
    if (closePosOf(bar) < params.closeUpperFraction) return false
    if (!params.volumeConfirm) return true
    const ratio = volRatioOf(bar, series, index)
    return ratio != null && ratio >= params.volumeMultiple
  }

  /** Breakout of the prior `swingLookback` high inside an uptrend. */
  const tryContinuation = (index, bars, series) => {
    const bar = bars[index]
    const trend = series.trend[index]
    const slope = series.trendSlope[index]
    if (!(Number.isFinite(trend) && Number.isFinite(slope) && bar.close > trend && slope > 0)) return null
    const level = series.upper[index]
    if (level == null) return null
    const atrValue = series.atr[index]
    const trigger = params.entryTrigger === 'touch' ? Number(bar.high) : Number(bar.close)
    if (!(trigger > level + params.breakoutAtrMultiple * atrValue)) return null
    if (params.requireConsolidation) {
      const box = series.range[index]
      if (!box || box.count < params.consolidationMinBars) return null
      if (box.width / atrValue > params.consolidationMaxAtrMultiple) return null
    }
    if (!qualityOk(index, bars, series)) return null
    return finish(index, bars, series, level, 'continuation')
  }

  /** Breakout of the last rally high inside a downtrend. */
  const tryReversal = (index, bars, series) => {
    const bar = bars[index]
    const trend = series.trend[index]
    const slope = series.trendSlope[index]
    if (!(Number.isFinite(trend) && Number.isFinite(slope) && bar.close < trend && slope < 0)) return null
    const level = series.reversalHigh[index]
    if (level == null) return null
    const atrValue = series.atr[index]
    const trigger = params.entryTrigger === 'touch' ? Number(bar.high) : Number(bar.close)
    if (!(trigger > level + params.breakoutAtrMultiple * atrValue)) return null
    if (!qualityOk(index, bars, series)) return null
    return finish(index, bars, series, level, 'reversal')
  }

  return {
    id: 'livermore',
    params,
    entryPeriod: params.swingLookback,
    exitPeriod: params.exitBreakLookback,

    /**
     * Precompute every series once per backtest.
     * @param {Array<{high:number, low:number, close:number, volume?:number}>} bars
     */
    prepare(bars) {
      const closes = bars.map((bar) => (Number.isFinite(Number(bar.close)) ? Number(bar.close) : null))
      const volumes = bars.map((bar) => (Number(bar.volume) > 0 ? Number(bar.volume) : null))
      const trend = sma(closes, params.trendPeriod)
      const trendSlope = trend.map((value, i) => {
        if (value == null || i < params.trendSlopeBars) return null
        const past = trend[i - params.trendSlopeBars]
        return past == null ? null : value - past
      })
      const warmup =
        Math.max(
          params.trendPeriod + params.trendSlopeBars,
          params.swingLookback,
          params.consolidationLookback,
          params.reversalLookback,
          params.exitBreakLookback,
          params.atrPeriod,
          params.volumeConfirm ? params.volumePeriod : 0
        ) +
        params.confirmBars +
        1
      return {
        atr: atr(bars, params.atrPeriod, params.atrMethod),
        trend,
        trendSlope,
        upper: priorHigh(bars, params.swingLookback),
        lower: priorLow(bars, params.swingLookback),
        reversalHigh: priorHigh(bars, params.reversalLookback),
        exitLow: priorLow(bars, params.exitBreakLookback),
        range: priorRange(bars, params.consolidationLookback),
        volBase: params.volumeConfirm ? priorSma(volumes, params.volumePeriod) : null,
        warmup
      }
    },

    /**
     * Pivotal-point entry signal evaluated on the close of bar `index`.
     * @param {number} index @param {Array<any>} bars @param {any} series
     * @returns {{level:number, mode:string, closePos:number}|null}
     */
    entrySignal(index, bars, series) {
      if (index < series.warmup) return null
      const atrValue = series.atr[index]
      if (!Number.isFinite(atrValue) || !(atrValue > 0)) return null

      // A pending confirmation only needs the close to keep holding the level.
      if (state.armed) {
        const bar = bars[index]
        if (!(Number(bar.close) > state.armed.level)) {
          state.armed = null
        } else {
          state.armed.barsAbove += 1
          if (state.armed.barsAbove >= params.confirmBars) {
            const armed = state.armed
            state.armed = null
            return accept(index, bars, series, armed.level, armed.mode)
          }
          return null
        }
      }

      if (params.entries !== 'reversal') {
        const continuation = tryContinuation(index, bars, series)
        if (continuation) return continuation
      }
      if (params.entries !== 'continuation') return tryReversal(index, bars, series)
      return null
    },

    /**
     * Structural exit: the pivotal point frozen at entry, then the optional
     * trend / trailing / time / extension layers.
     * @param {number} index @param {Array<any>} bars @param {any} series
     */
    exitSignal(index, bars, series) {
      const bar = bars[index]
      const price = Number(bar.close)
      const atrValue = series.atr[index]
      state.barsHeld = (state.barsHeld ?? 0) + 1
      const highest = state.highestClose == null ? price : Math.max(state.highestClose, price)
      state.highestClose = highest

      if (params.exitOnKeyPointBreak && state.exitKeyPoint != null && price < state.exitKeyPoint) return true
      const trend = series.trend[index]
      if (params.exitOnTrendBreak && Number.isFinite(trend) && price < trend) return true
      if (params.trailingAtrMultiple > 0 && Number.isFinite(atrValue)) {
        if (price < highest - params.trailingAtrMultiple * atrValue) return true
      }
      if (params.maxHoldBars > 0 && state.barsHeld >= params.maxHoldBars) {
        const entry = state.firstEntryPrice
        if (!Number.isFinite(entry) || highest - entry < params.timeStopMinGainAtr * atrValue) return true
      }
      if (params.extensionAtrMultiple > 0 && Number.isFinite(trend) && Number.isFinite(atrValue)) {
        if (price - trend >= params.extensionAtrMultiple * atrValue) return true
      }
      return false
    },

    /** The next unit is added `addOnAtrMultiple` ATR above the last fill. */
    addLevel(lastEntryPrice, atrValue) {
      return lastEntryPrice + params.addOnAtrMultiple * atrValue
    },

    /**
     * Protective stop for the unit just filled. `last_entry` ratchets the whole
     * position up with every add-on (turtle semantics, the pyramid's discipline);
     * `first_entry` anchors the stop to the probe price and never ratchets.
     * The unit count is tallied here because this is the only per-fill callback.
     */
    stopLevel(entryPrice, atrValue) {
      if (state.firstEntryPrice == null) state.firstEntryPrice = entryPrice
      state.units = (state.units ?? 0) + 1
      const anchor = params.stopMode === 'first_entry' ? state.firstEntryPrice : entryPrice
      return anchor - params.stopAtrMultiple * atrValue
    },

    /**
     * Probe-first pyramid sizing: unit 0 risks `probeFraction` of full size, unit
     * k >= 1 is `addScale ** k` of it, so size strictly shrinks as price rises.
     * @param {{equity:number, price:number, atrValue:number, cash:number, lotSize:number}} input
     */
    sizeUnit({ equity, price, atrValue, cash, lotSize = 1 }) {
      const lot = Math.max(1, Math.round(Number(lotSize) || 1))
      const k = Math.max(0, state.units ?? 0)
      const scale = k === 0 ? params.probeFraction : params.addScale ** k
      if (params.volTargetPct > 0) {
        const shares = volTargetShares({
          equity,
          price,
          atrValue,
          targetVolPct: params.volTargetPct,
          maxPositionPct: params.maxPositionPct,
          cash,
          lotSize: 1
        })
        return Math.max(0, Math.floor((shares * scale) / lot) * lot)
      }
      const perShareRisk = params.stopAtrMultiple * atrValue
      const riskBudget = equity * (params.riskPerUnitPct / 100)
      if (!(price > 0) || !(perShareRisk > 0) || !(riskBudget > 0)) return 0
      const byRisk = Math.floor(riskBudget / perShareRisk)
      const byPosition = Math.floor((equity * (params.maxPositionPct / 100)) / price)
      const byCash = cash > 0 ? Math.floor(cash / price) : 0
      const fullSize = Math.min(byRisk, byPosition, byCash)
      if (!(fullSize > 0)) return 0
      return Math.max(0, Math.floor(Math.floor(fullSize * scale) / lot) * lot)
    }
  }
}
