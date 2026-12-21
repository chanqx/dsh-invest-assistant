/**
 * Trading-strategy engine (L3 domain): Volume Spread Analysis (VSA) rule set.
 *
 * VSA is the quantified, bar-by-bar core of the Wyckoff method (Tom Williams).
 * Instead of a range state machine it judges every bar on three measurements:
 *
 *   spread        = high - low, relative to `spreadPeriod` average spread
 *   close position = (close - low) / spread, where in the bar the close landed
 *   volume ratio  = volume / `volumePeriod` average volume
 *
 * A wide bar closing on its low is supply; a narrow bar on low volume is the
 * absence of demand (or of supply). The rule set below uses that vocabulary:
 *
 * 1. **No Supply / Test** (entry)  a down bar on narrow spread and low volume
 *    that still closes in the upper part of its range, while price is above the
 *    trend average. Supply was offered and did not appear. Optionally the bar
 *    must also be testing the prior low (`requireSupportTouch`).
 * 2. **Stopping volume** (entry)  a wide, ultra-high-volume bar that makes a new
 *    low but closes in the upper part of its range: buyers absorbed the selling.
 * 3. **No demand** (exit)  an up bar on narrow spread and low volume closing in
 *    the lower part of its range: the rally has no professional support.
 * 4. **Upthrust** (exit)  the bar pokes above the prior `closeLookback` high but
 *    closes in the lower part of its range: supply overwhelmed the breakout.
 * 5. **Buying climax** (exit)  a wide, ultra-high-volume up bar that cannot close
 *    in the upper part of its range: effort without result.
 * 6. **Trailing stop**  close more than `exitAtrMultiple` ATR below the highest
 *    close since entry.
 *
 * Because every judgement is relative to the bar itself, there is no rolling
 * support/resistance that silently refreshes under the position — the failure
 * mode that made the earlier Wyckoff range exits fire one bar after entry.
 *
 * Everything here is a pure rule set: no capital, cash, costs, clock or
 * configuration is read. The simulator is the broker.
 *
 * Position sizing is ATR risk sizing by default; setting `volTargetPct > 0`
 * switches to volatility targeting (`volatility.js`), which holds a constant
 * annualized risk instead of a constant per-trade risk.
 * @module lib/domain/strategy/vsa
 */
import { atr, priorHigh, priorLow, sma } from './indicators.js'
import { volTargetShares } from './volatility.js'

/** Canonical VSA defaults, mirrored by config/strategy/strategy.json. */
export const VSA_DEFAULTS = {
  atrPeriod: 20,
  atrMethod: 'wilder',
  spreadPeriod: 20,
  volumePeriod: 20,
  closeLookback: 20,
  trendPeriod: 50,
  entries: 'either',
  narrowSpreadRatio: 0.8,
  wideSpreadMultiple: 1.5,
  noSupplyVolumeRatio: 0.7,
  ultraVolumeMultiple: 2,
  closeUpperFraction: 0.6,
  closeLowerFraction: 0.4,
  testTolerancePct: 0.5,
  requireSupportTouch: false,
  requireTrend: true,
  stopAtrMultiple: 2,
  stopBufferAtr: 0.25,
  riskCapAtrMultiple: 3,
  riskPerUnitPct: 1,
  maxPositionPct: 25,
  volTargetPct: 0,
  exitAtrMultiple: 3,
  exitOnNoDemand: true,
  exitOnUpthrust: true,
  upthrustVolumeRatio: 1.5,
  exitOnClimax: true,
  minHoldBars: 3
}

/** @param {any} value @param {string} name @param {{min?:number,max?:number}} bounds */
function numberParam(value, name, bounds) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`vsa param ${name} must be a number, got ${JSON.stringify(value)}`)
  if (bounds.min != null && number < bounds.min) throw new Error(`vsa param ${name} must be >= ${bounds.min}`)
  if (bounds.max != null && number > bounds.max) throw new Error(`vsa param ${name} must be <= ${bounds.max}`)
  return number
}

/** @param {any} value @param {string} name @param {string[]} allowed */
function enumParam(value, name, allowed) {
  const text = String(value ?? '')
  if (!allowed.includes(text)) throw new Error(`vsa param ${name} must be one of ${allowed.join(', ')}`)
  return text
}

/** @param {any} value */
function boolParam(value) {
  return value === true || value === 'true'
}

/**
 * Validate and fill VSA parameters.
 * @param {Partial<typeof VSA_DEFAULTS>} [raw]
 * @returns {typeof VSA_DEFAULTS}
 */
export function normalizeVsaParams(raw = {}) {
  const merged = { ...VSA_DEFAULTS, ...(raw ?? {}) }
  return {
    atrPeriod: Math.round(numberParam(merged.atrPeriod, 'atrPeriod', { min: 2, max: 250 })),
    atrMethod: enumParam(merged.atrMethod, 'atrMethod', ['wilder', 'sma']),
    spreadPeriod: Math.round(numberParam(merged.spreadPeriod, 'spreadPeriod', { min: 2, max: 250 })),
    volumePeriod: Math.round(numberParam(merged.volumePeriod, 'volumePeriod', { min: 2, max: 250 })),
    closeLookback: Math.round(numberParam(merged.closeLookback, 'closeLookback', { min: 5, max: 250 })),
    trendPeriod: Math.round(numberParam(merged.trendPeriod, 'trendPeriod', { min: 2, max: 500 })),
    entries: enumParam(merged.entries, 'entries', ['either', 'test', 'stopping']),
    narrowSpreadRatio: numberParam(merged.narrowSpreadRatio, 'narrowSpreadRatio', { min: 0.1, max: 2 }),
    wideSpreadMultiple: numberParam(merged.wideSpreadMultiple, 'wideSpreadMultiple', { min: 0.5, max: 10 }),
    noSupplyVolumeRatio: numberParam(merged.noSupplyVolumeRatio, 'noSupplyVolumeRatio', { min: 0.05, max: 2 }),
    ultraVolumeMultiple: numberParam(merged.ultraVolumeMultiple, 'ultraVolumeMultiple', { min: 0.5, max: 10 }),
    closeUpperFraction: numberParam(merged.closeUpperFraction, 'closeUpperFraction', { min: 0.3, max: 1 }),
    closeLowerFraction: numberParam(merged.closeLowerFraction, 'closeLowerFraction', { min: 0, max: 0.7 }),
    testTolerancePct: numberParam(merged.testTolerancePct, 'testTolerancePct', { min: 0, max: 10 }),
    requireSupportTouch: boolParam(merged.requireSupportTouch),
    requireTrend: boolParam(merged.requireTrend),
    stopAtrMultiple: numberParam(merged.stopAtrMultiple, 'stopAtrMultiple', { min: 0.1, max: 20 }),
    stopBufferAtr: numberParam(merged.stopBufferAtr, 'stopBufferAtr', { min: 0, max: 10 }),
    riskCapAtrMultiple: numberParam(merged.riskCapAtrMultiple, 'riskCapAtrMultiple', { min: 0, max: 20 }),
    riskPerUnitPct: numberParam(merged.riskPerUnitPct, 'riskPerUnitPct', { min: 0.01, max: 25 }),
    maxPositionPct: numberParam(merged.maxPositionPct, 'maxPositionPct', { min: 1, max: 100 }),
    volTargetPct: numberParam(merged.volTargetPct ?? 0, 'volTargetPct', { min: 0, max: 100 }),
    exitAtrMultiple: numberParam(merged.exitAtrMultiple, 'exitAtrMultiple', { min: 0, max: 20 }),
    exitOnNoDemand: boolParam(merged.exitOnNoDemand),
    exitOnUpthrust: boolParam(merged.exitOnUpthrust),
    upthrustVolumeRatio: numberParam(merged.upthrustVolumeRatio, 'upthrustVolumeRatio', { min: 0.5, max: 10 }),
    exitOnClimax: boolParam(merged.exitOnClimax),
    minHoldBars: Math.round(numberParam(merged.minHoldBars, 'minHoldBars', { min: 0, max: 60 }))
  }
}

/**
 * Spread, close position and volume ratio of one bar, all relative measures.
 * `null` when the trailing averages are not available yet.
 * @param {any} bar @param {any} series @param {number} index
 */
function barMetrics(bar, series, index) {
  const spread = Number(bar.high) - Number(bar.low)
  const avgSpread = series.spreadAvg[index]
  const avgVolume = series.volAvg[index]
  const volume = Number(bar.volume)
  return {
    spread,
    closePos: spread > 0 ? (Number(bar.close) - Number(bar.low)) / spread : 0.5,
    relSpread: Number.isFinite(avgSpread) && avgSpread > 0 && spread >= 0 ? spread / avgSpread : null,
    volRatio: Number.isFinite(avgVolume) && avgVolume > 0 && Number.isFinite(volume) ? volume / avgVolume : null
  }
}

/**
 * Build a VSA rule set.
 * @param {Partial<typeof VSA_DEFAULTS>} [raw]
 */
export function createVsa(raw = {}) {
  const params = normalizeVsaParams(raw)
  // Trade state lives in a closure: the simulator creates one rule instance per run.
  const state = { signalLow: null, highestClose: null, barsHeld: 0 }

  return {
    id: 'vsa',
    params: { ...params, maxUnits: 1 },
    entryPeriod: params.closeLookback,
    exitPeriod: params.closeLookback,

    /**
     * Precompute the relative-measure series once per backtest.
     * @param {Array<{high:number, low:number, close:number, volume?:number}>} bars
     */
    prepare(bars) {
      const spreads = bars.map((bar) => {
        const spread = Number(bar.high) - Number(bar.low)
        return Number.isFinite(spread) && spread >= 0 ? spread : null
      })
      const volumes = bars.map((bar) => (Number(bar.volume) > 0 ? Number(bar.volume) : null))
      const closes = bars.map((bar) => (Number.isFinite(Number(bar.close)) ? Number(bar.close) : null))
      return {
        atr: atr(bars, params.atrPeriod, params.atrMethod),
        spreadAvg: sma(spreads, params.spreadPeriod),
        volAvg: sma(volumes, params.volumePeriod),
        priorHigh: priorHigh(bars, params.closeLookback),
        priorLow: priorLow(bars, params.closeLookback),
        trend: sma(closes, params.trendPeriod),
        warmup: Math.max(params.spreadPeriod, params.volumePeriod, params.closeLookback, params.trendPeriod, params.atrPeriod) + 1
      }
    },

    /**
     * Long entries: a Test of supply at the prior low, or stopping volume on a
     * new low. Both require the close to sit in the upper part of the bar.
     * @param {number} index @param {Array<any>} bars @param {any} series
     * @returns {{level:number, mode:string}|null}
     */
    entrySignal(index, bars, series) {
      if (index < series.warmup) return null
      const bar = bars[index]
      const metrics = barMetrics(bar, series, index)
      if (metrics.relSpread == null || metrics.volRatio == null) return null

      const trend = series.trend[index]
      if (params.requireTrend && !(Number.isFinite(trend) && bar.close > trend)) return null

      const support = series.priorLow[index]
      const narrow = metrics.relSpread <= params.narrowSpreadRatio
      const weakVolume = metrics.volRatio <= params.noSupplyVolumeRatio
      const wide = metrics.relSpread >= params.wideSpreadMultiple
      const ultraVolume = metrics.volRatio >= params.ultraVolumeMultiple
      const closesStrong = metrics.closePos >= params.closeUpperFraction
      const isDown = bar.close <= bar.open

      const enter = (mode) => {
        state.signalLow = bar.low
        state.highestClose = null
        state.barsHeld = 0
        return { level: bar.close, mode }
      }

      if (params.entries !== 'stopping') {
        // No Supply: a down bar on narrow spread and shrinking volume that still
        // closes strong. Optionally it must also be testing the prior low — on
        // real daily data the two conditions together are far too rare, so the
        // support touch is opt-in rather than baked in.
        const tolerance = params.testTolerancePct / 100
        const touchOk =
          !params.requireSupportTouch ||
          (support != null && bar.low <= support * (1 + tolerance) && bar.close > support)
        if (touchOk && isDown && narrow && weakVolume && closesStrong) return enter('test')
      }

      if (params.entries !== 'test') {
        const madeNewLow = support != null && bar.low < support
        // Stopping volume: sellers dump into a new low, buyers absorb it.
        if (madeNewLow && wide && ultraVolume && closesStrong) return enter('stopping')
      }

      return null
    },

    /**
     * Distribution and failure exits, all judged on the bar itself.
     * @param {number} index @param {Array<any>} bars @param {any} series
     */
    exitSignal(index, bars, series) {
      const bar = bars[index]
      state.barsHeld = (state.barsHeld ?? 0) + 1
      const highest = state.highestClose == null ? bar.close : Math.max(state.highestClose, bar.close)
      state.highestClose = highest

      // The trailing stop protects from the first bar; the VSA exits need a few
      // bars of context or a single noisy bar right after entry flips the trade.
      const atrValue = series.atr[index]
      if (Number.isFinite(atrValue) && params.exitAtrMultiple > 0) {
        if (bar.close < highest - params.exitAtrMultiple * atrValue) return true
      }
      if ((state.barsHeld ?? 0) <= params.minHoldBars) return false

      const metrics = barMetrics(bar, series, index)
      if (metrics.relSpread == null || metrics.volRatio == null) return false
      const narrow = metrics.relSpread <= params.narrowSpreadRatio
      const weakVolume = metrics.volRatio <= params.noSupplyVolumeRatio
      const wide = metrics.relSpread >= params.wideSpreadMultiple
      const ultraVolume = metrics.volRatio >= params.ultraVolumeMultiple
      const isUp = bar.close >= bar.open

      if (params.exitOnNoDemand && isUp && narrow && weakVolume && metrics.closePos <= params.closeLowerFraction) {
        return true
      }
      if (params.exitOnUpthrust) {
        const resistance = series.priorHigh[index]
        // An upthrust is supply appearing on a push to new highs: the bar must
        // carry above-average volume and close weak, not merely poke the high.
        if (
          resistance != null &&
          bar.high > resistance &&
          metrics.closePos <= params.closeLowerFraction &&
          metrics.volRatio >= params.upthrustVolumeRatio
        ) {
          return true
        }
      }
      if (params.exitOnClimax && isUp && wide && ultraVolume && metrics.closePos <= params.closeUpperFraction) {
        return true
      }
      return false
    },

    /** No pyramiding in phase 1: the add-on level is unreachable. */
    addLevel() {
      return Infinity
    },

    /**
     * Protective stop under the signal bar's low. `riskCapAtrMultiple` pulls the
     * stop up when that low is so far below the fill that the risk distance would
     * shrink the position to nothing.
     * @param {number} entryPrice @param {number} atrValue
     */
    stopLevel(entryPrice, atrValue) {
      const signalStop = Number.isFinite(state.signalLow)
        ? state.signalLow - params.stopBufferAtr * atrValue
        : entryPrice - params.stopAtrMultiple * atrValue
      if (!(params.riskCapAtrMultiple > 0) || !Number.isFinite(atrValue)) return signalStop
      return Math.max(signalStop, entryPrice - params.riskCapAtrMultiple * atrValue)
    },

    /**
     * Risk-based size: risk budget divided by the distance to the signal-bar stop,
     * capped by `maxPositionPct` of equity, available cash and the lot.
     *
     * When `volTargetPct > 0` volatility targeting replaces the risk budget and
     * `maxPositionPct` becomes its leverage cap (`volatility.js`).
     * @param {{equity:number, price:number, atrValue:number, cash:number, lotSize:number}} input
     */
    sizeUnit({ equity, price, atrValue, cash, lotSize = 1 }) {
      if (params.volTargetPct > 0) {
        return volTargetShares({
          equity,
          price,
          atrValue,
          targetVolPct: params.volTargetPct,
          maxPositionPct: params.maxPositionPct,
          cash,
          lotSize
        })
      }
      const stop = this.stopLevel(price, atrValue)
      const perShareRisk = price - stop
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
