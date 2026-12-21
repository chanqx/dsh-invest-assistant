/**
 * Trading-strategy engine (L3 domain): 52-week-high momentum.
 *
 * The George-Hwang result is that stocks at (or near) their 52-week high keep
 * outperforming, because the anchor of past prices makes holders reluctant to
 * sell and traders slow to short. Expressed as a long-only daily rule:
 *
 *   entry  the close exceeds the highest high of the prior `lookbackPeriod` bars
 *          (252 trading days by default, i.e. one year). Optionally the trade
 *          also needs positive 12-month momentum (`requireMomentum`), which is
 *          the "double confirmation" version of the same idea: new high AND the
 *          trailing year still up. Optional volume confirmation rejects a
 *          breakout that happens on thin trade.
 *   exit   the close falls back below the `exitMaPeriod` average (50 days by
 *          default), the thesis "price is leading" is over; plus an optional
 *          chandelier trailing stop and an ATR protective stop.
 *
 * Cross-asset relative momentum (Antonacci's dual momentum) is NOT implemented:
 * a backtest runs on one ticker, so there is no ranking to compute. Passing
 * `requireMomentum` gives the time-series half only.
 *
 * Pure rule set: no capital, cash, costs, clock or configuration is read.
 * @module lib/domain/strategy/high52
 */
import { atr, priorHigh, priorSma, sma } from './indicators.js'

/** Canonical defaults, mirrored by config/strategy/strategy.json. */
export const HIGH52_DEFAULTS = {
  lookbackPeriod: 252,
  exitMaPeriod: 50,
  requireMomentum: false,
  tsmomPeriod: 252,
  atrPeriod: 20,
  atrMethod: 'wilder',
  stopAtrMultiple: 3,
  trailingAtrMultiple: 0,
  volumeConfirm: false,
  volumePeriod: 20,
  volumeMultiple: 1,
  riskPerUnitPct: 2,
  maxPositionPct: 100
}

/** @param {any} value @param {string} name @param {{min?:number,max?:number}} bounds */
function numberParam(value, name, bounds) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`high52 param ${name} must be a number, got ${JSON.stringify(value)}`)
  if (bounds.min != null && number < bounds.min) throw new Error(`high52 param ${name} must be >= ${bounds.min}`)
  if (bounds.max != null && number > bounds.max) throw new Error(`high52 param ${name} must be <= ${bounds.max}`)
  return number
}

/** @param {any} value @param {string} name @param {string[]} allowed */
function enumParam(value, name, allowed) {
  const text = String(value ?? '')
  if (!allowed.includes(text)) throw new Error(`high52 param ${name} must be one of ${allowed.join(', ')}`)
  return text
}

/**
 * Validate and fill the 52-week-high parameters.
 * @param {Partial<typeof HIGH52_DEFAULTS>} [raw]
 * @returns {typeof HIGH52_DEFAULTS}
 */
export function normalizeHigh52Params(raw = {}) {
  const merged = { ...HIGH52_DEFAULTS, ...(raw ?? {}) }
  return {
    lookbackPeriod: Math.round(numberParam(merged.lookbackPeriod, 'lookbackPeriod', { min: 3, max: 500 })),
    exitMaPeriod: Math.round(numberParam(merged.exitMaPeriod, 'exitMaPeriod', { min: 2, max: 250 })),
    requireMomentum: Boolean(merged.requireMomentum),
    tsmomPeriod: Math.round(numberParam(merged.tsmomPeriod, 'tsmomPeriod', { min: 2, max: 500 })),
    atrPeriod: Math.round(numberParam(merged.atrPeriod, 'atrPeriod', { min: 2, max: 250 })),
    atrMethod: enumParam(merged.atrMethod, 'atrMethod', ['wilder', 'sma']),
    stopAtrMultiple: numberParam(merged.stopAtrMultiple, 'stopAtrMultiple', { min: 0.1, max: 20 }),
    trailingAtrMultiple: numberParam(merged.trailingAtrMultiple, 'trailingAtrMultiple', { min: 0, max: 20 }),
    volumeConfirm: Boolean(merged.volumeConfirm),
    volumePeriod: Math.round(numberParam(merged.volumePeriod, 'volumePeriod', { min: 2, max: 250 })),
    volumeMultiple: numberParam(merged.volumeMultiple, 'volumeMultiple', { min: 0.1, max: 10 }),
    riskPerUnitPct: numberParam(merged.riskPerUnitPct, 'riskPerUnitPct', { min: 0.01, max: 25 }),
    maxPositionPct: numberParam(merged.maxPositionPct, 'maxPositionPct', { min: 1, max: 100 })
  }
}

/**
 * Build a 52-week-high rule set.
 * @param {Partial<typeof HIGH52_DEFAULTS>} [raw]
 */
export function createHigh52(raw = {}) {
  const params = normalizeHigh52Params(raw)
  const state = { highestClose: null }
  const warmup =
    Math.max(
      params.lookbackPeriod,
      params.exitMaPeriod,
      params.requireMomentum ? params.tsmomPeriod : 0,
      params.volumeConfirm ? params.volumePeriod : 0,
      params.atrPeriod
    ) + 1

  /** Lookback close `period` bars before `index`, or null. */
  const lookbackClose = (bars, index, period) => {
    const target = index - period
    if (target < 0) return null
    const value = Number(bars[target]?.close)
    return Number.isFinite(value) ? value : null
  }

  return {
    id: 'high52',
    params: { ...params, maxUnits: 1 },
    entryPeriod: params.lookbackPeriod,
    exitPeriod: params.exitMaPeriod,

    /**
     * Precompute the prior-year high, the exit average and the volume baseline.
     * `priorHigh` looks at the bars STRICTLY BEFORE `index`, so the bar under
     * test is compared against the year behind it, never against itself.
     * @param {Array<{high:number, low:number, close:number, volume:number}>} bars
     */
    prepare(bars) {
      const closes = bars.map((bar) => (Number.isFinite(Number(bar.close)) ? Number(bar.close) : null))
      return {
        atr: atr(bars, params.atrPeriod, params.atrMethod),
        priorHigh: priorHigh(bars, params.lookbackPeriod),
        exitMa: sma(closes, params.exitMaPeriod),
        volumeAvg: params.volumeConfirm ? priorSma(bars.map((bar) => Number(bar.volume)), params.volumePeriod) : null,
        warmup
      }
    },

    /**
     * New 52-week high on the close, with the optional momentum and volume
     * confirmations.
     * @param {number} index @param {Array<any>} bars @param {any} series
     * @returns {{level:number, mode:string}|null}
     */
    entrySignal(index, bars, series) {
      if (index < series.warmup) return null
      const bar = bars[index]
      const close = Number(bar.close)
      if (!Number.isFinite(close)) return null

      const level = series.priorHigh[index]
      if (!(Number.isFinite(level) && close > level)) return null

      if (params.requireMomentum) {
        const past = lookbackClose(bars, index, params.tsmomPeriod)
        if (!(past != null && close > past)) return null
      }

      if (params.volumeConfirm) {
        const base = series.volumeAvg?.[index]
        const volume = Number(bar.volume)
        if (!(Number.isFinite(base) && base > 0) || !Number.isFinite(volume)) return null
        if (!(volume / base >= params.volumeMultiple)) return null
      }

      state.highestClose = close
      return { level: close, mode: params.requireMomentum ? 'high52+momentum' : 'high52' }
    },

    /**
     * Leave when the close drops back below the exit average, or on the
     * optional chandelier trailing stop measured from the run's highest close.
     * @param {number} index @param {Array<any>} bars @param {any} series
     */
    exitSignal(index, bars, series) {
      const bar = bars[index]
      const close = Number(bar.close)
      if (!Number.isFinite(close)) return false
      if (state.highestClose == null || close > state.highestClose) state.highestClose = close

      const atrValue = series.atr[index]
      if (params.trailingAtrMultiple > 0 && Number.isFinite(atrValue)) {
        if (close < state.highestClose - params.trailingAtrMultiple * atrValue) return true
      }

      const ma = series.exitMa[index]
      return Number.isFinite(ma) && close < ma
    },

    /** No pyramiding: the add-on level is unreachable. */
    addLevel() {
      return Infinity
    },

    /** Protective stop `stopAtrMultiple` ATR below the entry price. */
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
