/**
 * Trading-strategy engine (L3 domain): trend following (dual moving average / TSMOM).
 *
 * Two flavours of the same idea — "hold while the trend is up" — selected by
 * `mode`:
 *
 *   dual_ma  fast SMA above slow SMA. The classic 50/200 golden cross. Enters
 *            when the fast average is above the slow one, exits on the reverse
 *            cross. Continuously true, so a stopped-out trade re-enters on the
 *            next bar while the trend survives.
 *   tsmom    time-series momentum: enters while the close is above the close
 *            `tsmomPeriod` bars earlier (12 months by default), exits when the
 *            lookback return turns negative. This is the Moskowitz/Ooi/Pedersen
 *            rule as a long-only daily approximation.
 *   both     requires both conditions, which materially cuts whipsaw.
 *
 * Risk is controlled twice: a volatility-based position size (risk budget over
 * an `stopAtrMultiple`-ATR stop, capped by `maxPositionPct` of equity) and an
 * optional chandelier trailing stop (`trailingAtrMultiple`, 0 disables it).
 *
 * Pure rule set: no capital, cash, costs, clock or configuration is read.
 * @module lib/domain/strategy/trend
 */
import { atr, priorHigh, priorLow, sma } from './indicators.js'

/** Canonical trend defaults, mirrored by config/strategy/strategy.json. */
export const TREND_DEFAULTS = {
  mode: 'dual_ma',
  fastPeriod: 50,
  slowPeriod: 200,
  tsmomPeriod: 252,
  atrPeriod: 20,
  atrMethod: 'wilder',
  stopAtrMultiple: 3,
  trailingAtrMultiple: 0,
  riskPerUnitPct: 2,
  maxPositionPct: 100
}

/** @param {any} value @param {string} name @param {{min?:number,max?:number}} bounds */
function numberParam(value, name, bounds) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`trend param ${name} must be a number, got ${JSON.stringify(value)}`)
  if (bounds.min != null && number < bounds.min) throw new Error(`trend param ${name} must be >= ${bounds.min}`)
  if (bounds.max != null && number > bounds.max) throw new Error(`trend param ${name} must be <= ${bounds.max}`)
  return number
}

/** @param {any} value @param {string} name @param {string[]} allowed */
function enumParam(value, name, allowed) {
  const text = String(value ?? '')
  if (!allowed.includes(text)) throw new Error(`trend param ${name} must be one of ${allowed.join(', ')}`)
  return text
}

/**
 * Validate and fill trend parameters.
 * @param {Partial<typeof TREND_DEFAULTS>} [raw]
 * @returns {typeof TREND_DEFAULTS}
 */
export function normalizeTrendParams(raw = {}) {
  const merged = { ...TREND_DEFAULTS, ...(raw ?? {}) }
  const params = {
    mode: enumParam(merged.mode, 'mode', ['dual_ma', 'tsmom', 'both']),
    fastPeriod: Math.round(numberParam(merged.fastPeriod, 'fastPeriod', { min: 2, max: 500 })),
    slowPeriod: Math.round(numberParam(merged.slowPeriod, 'slowPeriod', { min: 2, max: 500 })),
    tsmomPeriod: Math.round(numberParam(merged.tsmomPeriod, 'tsmomPeriod', { min: 2, max: 500 })),
    atrPeriod: Math.round(numberParam(merged.atrPeriod, 'atrPeriod', { min: 2, max: 250 })),
    atrMethod: enumParam(merged.atrMethod, 'atrMethod', ['wilder', 'sma']),
    stopAtrMultiple: numberParam(merged.stopAtrMultiple, 'stopAtrMultiple', { min: 0.1, max: 20 }),
    trailingAtrMultiple: numberParam(merged.trailingAtrMultiple, 'trailingAtrMultiple', { min: 0, max: 20 }),
    riskPerUnitPct: numberParam(merged.riskPerUnitPct, 'riskPerUnitPct', { min: 0.01, max: 25 }),
    maxPositionPct: numberParam(merged.maxPositionPct, 'maxPositionPct', { min: 1, max: 100 })
  }
  if (params.fastPeriod >= params.slowPeriod) {
    throw new Error(`trend fastPeriod (${params.fastPeriod}) must be < slowPeriod (${params.slowPeriod})`)
  }
  return params
}

/**
 * Build a trend-following rule set.
 * @param {Partial<typeof TREND_DEFAULTS>} [raw]
 */
export function createTrend(raw = {}) {
  const params = normalizeTrendParams(raw)
  const state = { highestClose: null }
  const warmup = Math.max(params.slowPeriod, params.tsmomPeriod, params.atrPeriod) + 1

  /** Lookback close `period` bars before `index`, or null. */
  const lookbackClose = (bars, index, period) => {
    const target = index - period
    if (target < 0) return null
    const value = Number(bars[target]?.close)
    return Number.isFinite(value) ? value : null
  }

  return {
    id: 'trend',
    params: { ...params, maxUnits: 1 },
    entryPeriod: params.slowPeriod,
    exitPeriod: params.slowPeriod,

    /**
     * Precompute the averages once per backtest.
     * @param {Array<{high:number, low:number, close:number}>} bars
     */
    prepare(bars) {
      const closes = bars.map((bar) => (Number.isFinite(Number(bar.close)) ? Number(bar.close) : null))
      return {
        atr: atr(bars, params.atrPeriod, params.atrMethod),
        fast: sma(closes, params.fastPeriod),
        slow: sma(closes, params.slowPeriod),
        priorHigh: priorHigh(bars, params.slowPeriod),
        priorLow: priorLow(bars, params.slowPeriod),
        warmup
      }
    },

    /**
     * Trend-up signal on the close of bar `index`.
     *
     * The dual-MA leg compares the two averages directly (`fast > slow`); the
     * TSMOM leg compares the close with its own value `tsmomPeriod` bars back,
     * which is the long-only form of the 12-month momentum sign rule.
     * @param {number} index @param {Array<any>} bars @param {any} series
     * @returns {{level:number, mode:string}|null}
     */
    entrySignal(index, bars, series) {
      if (index < series.warmup) return null
      const bar = bars[index]
      const close = Number(bar.close)
      if (!Number.isFinite(close)) return null

      const fast = series.fast[index]
      const slow = series.slow[index]
      const dualOk = Number.isFinite(fast) && Number.isFinite(slow) && fast > slow
      const past = lookbackClose(bars, index, params.tsmomPeriod)
      const tsmomOk = past != null && close > past

      let mode = null
      if (params.mode === 'dual_ma' && dualOk) mode = 'dual_ma'
      else if (params.mode === 'tsmom' && tsmomOk) mode = 'tsmom'
      else if (params.mode === 'both' && dualOk && tsmomOk) mode = 'both'
      if (!mode) return null
      state.highestClose = close
      return { level: close, mode }
    },

    /**
     * Trend-down exit, plus the optional chandelier trailing stop.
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

      const fast = series.fast[index]
      const slow = series.slow[index]
      const dualBroken = Number.isFinite(fast) && Number.isFinite(slow) && fast < slow
      const past = lookbackClose(bars, index, params.tsmomPeriod)
      const tsmomBroken = past != null && close < past

      if (params.mode === 'dual_ma') return dualBroken
      if (params.mode === 'tsmom') return tsmomBroken
      return dualBroken || tsmomBroken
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
     * Risk-based size: risk budget divided by the ATR stop distance, capped by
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
