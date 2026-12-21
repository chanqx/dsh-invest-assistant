/**
 * Trading-strategy engine (L3 domain): mean reversion (Bollinger / Connors RSI-2).
 *
 * Mean reversion buys a stretch *below* normal and sells the snap back to
 * normal. Two entry vocabularies share the same exit machinery:
 *
 *   bollinger  close below the lower Bollinger band (`sma - k * stddev`). The
 *              band width adapts to realized volatility, so the trigger is a
 *              statistical stretch rather than a fixed percentage.
 *   rsi2       Wilder RSI(2) below `rsiEntry` — Connors' short-term panic rule.
 *              Aggressive, demands a trend filter to avoid buying a downtrend.
 *   either     both triggers accepted.
 *
 * Exits: back inside the middle band (or RSI above `rsiExit`), an optional
 * `maxHoldBars` time stop (a mean-reversion trade that has not reverted is a
 * failed thesis), and an `stopAtrMultiple` disaster stop.
 *
 * `requireUptrend` gates entries to closes above the `trendPeriod` average:
 * Connors' own result is built on buying dips *within* an uptrend, and the same
 * filter is what keeps a falling knife from filling the book.
 *
 * Pure rule set: no capital, cash, costs, clock or configuration is read.
 * @module lib/domain/strategy/meanrev
 */
import { atr, rsi, sma, stddev } from './indicators.js'

/** Canonical mean-reversion defaults, mirrored by config/strategy/strategy.json. */
export const MEANREV_DEFAULTS = {
  mode: 'either',
  bandPeriod: 20,
  bandMultiple: 2,
  rsiPeriod: 2,
  rsiEntry: 10,
  rsiExit: 70,
  exitMode: 'middle',
  maxHoldBars: 10,
  trendPeriod: 200,
  requireUptrend: true,
  atrPeriod: 20,
  atrMethod: 'wilder',
  stopAtrMultiple: 3,
  riskPerUnitPct: 2,
  maxPositionPct: 100
}

/** @param {any} value @param {string} name @param {{min?:number,max?:number}} bounds */
function numberParam(value, name, bounds) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`meanrev param ${name} must be a number, got ${JSON.stringify(value)}`)
  if (bounds.min != null && number < bounds.min) throw new Error(`meanrev param ${name} must be >= ${bounds.min}`)
  if (bounds.max != null && number > bounds.max) throw new Error(`meanrev param ${name} must be <= ${bounds.max}`)
  return number
}

/** @param {any} value @param {string} name @param {string[]} allowed */
function enumParam(value, name, allowed) {
  const text = String(value ?? '')
  if (!allowed.includes(text)) throw new Error(`meanrev param ${name} must be one of ${allowed.join(', ')}`)
  return text
}

/** @param {any} value */
function boolParam(value) {
  return value === true || value === 'true'
}

/**
 * Validate and fill mean-reversion parameters.
 * @param {Partial<typeof MEANREV_DEFAULTS>} [raw]
 * @returns {typeof MEANREV_DEFAULTS}
 */
export function normalizeMeanrevParams(raw = {}) {
  const merged = { ...MEANREV_DEFAULTS, ...(raw ?? {}) }
  return {
    mode: enumParam(merged.mode, 'mode', ['either', 'bollinger', 'rsi2']),
    bandPeriod: Math.round(numberParam(merged.bandPeriod, 'bandPeriod', { min: 2, max: 250 })),
    bandMultiple: numberParam(merged.bandMultiple, 'bandMultiple', { min: 0.1, max: 10 }),
    rsiPeriod: Math.round(numberParam(merged.rsiPeriod, 'rsiPeriod', { min: 1, max: 250 })),
    rsiEntry: numberParam(merged.rsiEntry, 'rsiEntry', { min: 1, max: 50 }),
    rsiExit: numberParam(merged.rsiExit, 'rsiExit', { min: 50, max: 99 }),
    exitMode: enumParam(merged.exitMode, 'exitMode', ['middle', 'opposite', 'either']),
    maxHoldBars: Math.round(numberParam(merged.maxHoldBars, 'maxHoldBars', { min: 0, max: 250 })),
    trendPeriod: Math.round(numberParam(merged.trendPeriod, 'trendPeriod', { min: 2, max: 500 })),
    requireUptrend: boolParam(merged.requireUptrend),
    atrPeriod: Math.round(numberParam(merged.atrPeriod, 'atrPeriod', { min: 2, max: 250 })),
    atrMethod: enumParam(merged.atrMethod, 'atrMethod', ['wilder', 'sma']),
    stopAtrMultiple: numberParam(merged.stopAtrMultiple, 'stopAtrMultiple', { min: 0.1, max: 20 }),
    riskPerUnitPct: numberParam(merged.riskPerUnitPct, 'riskPerUnitPct', { min: 0.01, max: 25 }),
    maxPositionPct: numberParam(merged.maxPositionPct, 'maxPositionPct', { min: 1, max: 100 })
  }
}

/**
 * Build a mean-reversion rule set.
 * @param {Partial<typeof MEANREV_DEFAULTS>} [raw]
 */
export function createMeanrev(raw = {}) {
  const params = normalizeMeanrevParams(raw)
  const state = { barsHeld: 0 }
  const warmup = Math.max(params.bandPeriod, params.rsiPeriod + 1, params.trendPeriod, params.atrPeriod) + 1

  return {
    id: 'meanrev',
    params: { ...params, maxUnits: 1 },
    entryPeriod: params.bandPeriod,
    exitPeriod: params.bandPeriod,

    /**
     * Precompute the bands, RSI and trend average once per backtest.
     * @param {Array<{high:number, low:number, close:number}>} bars
     */
    prepare(bars) {
      const closes = bars.map((bar) => (Number.isFinite(Number(bar.close)) ? Number(bar.close) : null))
      const middle = sma(closes, params.bandPeriod)
      const deviation = stddev(closes, params.bandPeriod)
      const lower = middle.map((value, i) =>
        Number.isFinite(value) && Number.isFinite(deviation[i]) ? value - params.bandMultiple * deviation[i] : null
      )
      return {
        atr: atr(bars, params.atrPeriod, params.atrMethod),
        middle,
        lower,
        rsi: rsi(closes, params.rsiPeriod),
        trend: sma(closes, params.trendPeriod),
        warmup
      }
    },

    /**
     * Buy a stretch below the lower band, or an RSI-2 panic, optionally only
     * while price is above its long trend average.
     * @param {number} index @param {Array<any>} bars @param {any} series
     * @returns {{level:number, mode:string}|null}
     */
    entrySignal(index, bars, series) {
      if (index < series.warmup) return null
      const bar = bars[index]
      const close = Number(bar.close)
      if (!Number.isFinite(close)) return null

      if (params.requireUptrend) {
        const trend = series.trend[index]
        if (!(Number.isFinite(trend) && close > trend)) return null
      }

      const lower = series.lower[index]
      const oscillator = series.rsi[index]
      const bandOk = Number.isFinite(lower) && close < lower
      const rsiOk = Number.isFinite(oscillator) && oscillator <= params.rsiEntry

      let mode = null
      if (params.mode === 'bollinger' && bandOk) mode = 'bollinger'
      else if (params.mode === 'rsi2' && rsiOk) mode = 'rsi2'
      else if (params.mode === 'either' && (bandOk || rsiOk)) mode = bandOk ? 'bollinger' : 'rsi2'
      if (!mode) return null
      state.barsHeld = 0
      return { level: close, mode }
    },

    /**
     * Exit back at the mean, on the opposite oscillator extreme, on the time
     * stop, or on the disaster stop handled by `stopLevel`.
     * @param {number} index @param {Array<any>} bars @param {any} series
     */
    exitSignal(index, bars, series) {
      const bar = bars[index]
      const close = Number(bar.close)
      if (!Number.isFinite(close)) return false
      state.barsHeld = (state.barsHeld ?? 0) + 1
      if (params.maxHoldBars > 0 && state.barsHeld > params.maxHoldBars) return true

      const middle = series.middle[index]
      const oscillator = series.rsi[index]
      const backAtMean = Number.isFinite(middle) && close >= middle
      const oscillatorDone = Number.isFinite(oscillator) && oscillator >= params.rsiExit

      if (params.exitMode === 'middle') return backAtMean
      if (params.exitMode === 'opposite') return oscillatorDone
      return backAtMean || oscillatorDone
    },

    /** No pyramiding: the add-on level is unreachable. */
    addLevel() {
      return Infinity
    },

    /** Disaster stop `stopAtrMultiple` ATR below the entry price. */
    stopLevel(entryPrice, atrValue) {
      return entryPrice - params.stopAtrMultiple * atrValue
    },

    /**
     * Risk-based size: risk budget over the ATR stop distance, capped by
     * `maxPositionPct` of equity, available cash and the lot.
     * @param {{equity:number, price:number, atrValue:number, cash:number, lotSize:number}} input
     */
    sizeUnit({ equity, price, atrValue, cash, lotSize = 1 }) {
      const perShareRisk = params.stopAtrMultiple * atrValue
      const riskBudget = equity * (params.riskPerUnitPct / 100)
      if (!(price > 0) || !(perShareRisk > 0) || !(riskBudget > 0)) return 0
      const byRisk = Math.floor(riskBudget / perShareRisk)
      const byPosition = Math.floor((equity * (params.maxPositionPct / 100)) / price)
      const byCash = cash > 0 ? Math.floor(cash / price) : 0
      const lot = Math.max(1, Math.round(Number(lotSize) || 1))
      const shares = Math.min(byRisk, byPosition, byCash)
      return Math.max(0, Math.floor(shares / lot) * lot)
    }
  }
}
