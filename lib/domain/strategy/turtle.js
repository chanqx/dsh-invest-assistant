/**
 * Trading-strategy engine (L3 domain): the turtle trading rules.
 *
 * The engine is a pure rule set — signals, sizing and stop levels — with no
 * capital, cash or cost knowledge. `simulator.js` is the broker that fills the
 * signals. Every tunable arrives through `params`, validated by
 * {@link normalizeTurtleParams}; nothing here reads configuration or the clock.
 *
 * Phase 1 is long-only System 1 (20-day breakout / 10-day exit / 2N stop). System
 * 2 (55/20) is selectable through `params.system2`; short selling is rejected.
 * An optional volume filter (`volumeConfirm` / `volumePeriod` / `volumeMultiple`)
 * requires the breakout bar to trade above average volume.
 *
 * Position sizing has two interchangeable modes: ATR risk sizing (the classic
 * "risk 1% of equity over 2N") and volatility targeting (`volTargetPct > 0`),
 * which holds a constant *risk* — exposure scales with `targetVol / realizedVol`
 * — instead of a constant per-trade risk. See `volatility.js`.
 * @module lib/domain/strategy/turtle
 */
import { atr, priorHigh, priorLow, priorSma } from './indicators.js'
import { volTargetShares } from './volatility.js'

/** Canonical turtle defaults, mirrored by config/strategy/strategy.json. */
export const TURTLE_DEFAULTS = {
  entryPeriod: 20,
  exitPeriod: 10,
  atrPeriod: 20,
  atrMethod: 'wilder',
  stopAtrMultiple: 2,
  riskPerUnitPct: 1,
  maxUnits: 4,
  addOnAtrMultiple: 0.5,
  stopMode: 'last_entry',
  entryTrigger: 'close',
  exitTrigger: 'touch',
  volumeConfirm: true,
  volumePeriod: 20,
  volumeMultiple: 1,
  volTargetPct: 0,
  maxPositionPct: 100,
  allowShort: false,
  system2: { enabled: false, entryPeriod: 55, exitPeriod: 20 }
}

/** @param {any} value @param {string} name @param {{min?:number,max?:number}} bounds */
function numberParam(value, name, bounds) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`turtle param ${name} must be a number, got ${JSON.stringify(value)}`)
  if (bounds.min != null && number < bounds.min) throw new Error(`turtle param ${name} must be >= ${bounds.min}`)
  if (bounds.max != null && number > bounds.max) throw new Error(`turtle param ${name} must be <= ${bounds.max}`)
  return number
}

/** @param {any} value @param {string} name @param {string[]} allowed */
function enumParam(value, name, allowed) {
  const text = String(value ?? '')
  if (!allowed.includes(text)) throw new Error(`turtle param ${name} must be one of ${allowed.join(', ')}`)
  return text
}

/**
 * Validate and fill turtle parameters. Throws on an unknown enum, an
 * out-of-range number, or short selling (not implemented in phase 1).
 * @param {Partial<typeof TURTLE_DEFAULTS>} [raw]
 * @returns {typeof TURTLE_DEFAULTS}
 */
export function normalizeTurtleParams(raw = {}) {
  const merged = { ...TURTLE_DEFAULTS, ...(raw ?? {}) }
  const params = {
    entryPeriod: Math.round(numberParam(merged.entryPeriod, 'entryPeriod', { min: 2, max: 250 })),
    exitPeriod: Math.round(numberParam(merged.exitPeriod, 'exitPeriod', { min: 2, max: 250 })),
    atrPeriod: Math.round(numberParam(merged.atrPeriod, 'atrPeriod', { min: 2, max: 250 })),
    atrMethod: enumParam(merged.atrMethod, 'atrMethod', ['wilder', 'sma']),
    stopAtrMultiple: numberParam(merged.stopAtrMultiple, 'stopAtrMultiple', { min: 0.1, max: 20 }),
    riskPerUnitPct: numberParam(merged.riskPerUnitPct, 'riskPerUnitPct', { min: 0.01, max: 25 }),
    maxUnits: Math.round(numberParam(merged.maxUnits, 'maxUnits', { min: 1, max: 20 })),
    addOnAtrMultiple: numberParam(merged.addOnAtrMultiple, 'addOnAtrMultiple', { min: 0, max: 10 }),
    stopMode: enumParam(merged.stopMode, 'stopMode', ['last_entry', 'per_unit']),
    entryTrigger: enumParam(merged.entryTrigger, 'entryTrigger', ['close', 'touch']),
    exitTrigger: enumParam(merged.exitTrigger, 'exitTrigger', ['close', 'touch']),
    volumeConfirm: Boolean(merged.volumeConfirm),
    volumePeriod: Math.round(numberParam(merged.volumePeriod, 'volumePeriod', { min: 2, max: 250 })),
    volumeMultiple: numberParam(merged.volumeMultiple, 'volumeMultiple', { min: 0.1, max: 10 }),
    volTargetPct: numberParam(merged.volTargetPct ?? 0, 'volTargetPct', { min: 0, max: 100 }),
    maxPositionPct: numberParam(merged.maxPositionPct ?? 100, 'maxPositionPct', { min: 1, max: 100 }),
    allowShort: Boolean(merged.allowShort),
    system2: {
      enabled: Boolean(merged.system2?.enabled),
      entryPeriod: Math.round(numberParam(merged.system2?.entryPeriod ?? 55, 'system2.entryPeriod', { min: 2, max: 500 })),
      exitPeriod: Math.round(numberParam(merged.system2?.exitPeriod ?? 20, 'system2.exitPeriod', { min: 2, max: 500 }))
    }
  }
  if (params.allowShort) throw new Error('turtle allowShort is not implemented: phase 1 is long-only')
  return params
}

/**
 * Build a turtle rule set.
 * @param {Partial<typeof TURTLE_DEFAULTS>} [raw]
 */
export function createTurtle(raw = {}) {
  const params = normalizeTurtleParams(raw)
  const entryPeriod = params.system2.enabled ? params.system2.entryPeriod : params.entryPeriod
  const exitPeriod = params.system2.enabled ? params.system2.exitPeriod : params.exitPeriod

  return {
    id: 'turtle',
    params,
    entryPeriod,
    exitPeriod,

    /**
     * Precompute the indicator series once per backtest.
     * @param {Array<{high:number, low:number, close:number}>} bars
     */
    prepare(bars) {
      const volumeAvg = params.volumeConfirm ? priorSma(bars.map((bar) => bar.volume), params.volumePeriod) : null
      const baseWarmup = Math.max(entryPeriod, exitPeriod, params.atrPeriod)
      return {
        atr: atr(bars, params.atrPeriod, params.atrMethod),
        entryChannel: priorHigh(bars, entryPeriod),
        exitChannel: priorLow(bars, exitPeriod),
        volumeAvg,
        warmup: (params.volumeConfirm ? Math.max(baseWarmup, params.volumePeriod) : baseWarmup) + 1
      }
    },

    /**
     * Breakout signal evaluated on the close of bar `index`.
     *
     * When `volumeConfirm` is on, the breakout must also be backed by volume:
     * `volume >= volumeMultiple * mean(volume, previous volumePeriod bars)`.
     * The baseline excludes the breakout bar itself (the 量比 convention) so the
     * bar is measured against real prior turnover instead of diluting its own
     * ratio. A breakout without turnover is treated as a false breakout — the
     * classic turtle filter against drift-through highs.
     * @param {number} index @param {Array<any>} bars
     * @param {{entryChannel:(number|null)[], volumeAvg:(number|null)[]|null}} series
     * @returns {{level:number, volRatio?:number}|null}
     */
    entrySignal(index, bars, series) {
      const level = series.entryChannel[index]
      if (level == null) return null
      const bar = bars[index]
      const triggered = params.entryTrigger === 'touch' ? bar.high > level : bar.close > level
      if (!triggered) return null
      if (!params.volumeConfirm) return { level }
      const avg = series.volumeAvg?.[index]
      const volume = Number(bar.volume)
      if (!Number.isFinite(avg) || !(avg > 0) || !Number.isFinite(volume)) return null
      const volRatio = volume / avg
      if (volRatio < params.volumeMultiple) return null
      return { level, volRatio }
    },

    /**
     * Channel exit: close or intrabar low below the prior exit-period low.
     * @param {number} index @param {Array<any>} bars @param {{exitChannel:(number|null)[]}} series
     */
    exitSignal(index, bars, series) {
      const level = series.exitChannel[index]
      if (level == null) return false
      const bar = bars[index]
      return params.exitTrigger === 'touch' ? bar.low < level : bar.close < level
    },

    /** Price at which the next unit is added (0.5N above the last entry). */
    addLevel(lastEntryPrice, atrValue) {
      return lastEntryPrice + params.addOnAtrMultiple * atrValue
    },

    /** Protective stop for a unit entered at `entryPrice` with ATR `atrValue`. */
    stopLevel(entryPrice, atrValue) {
      return entryPrice - params.stopAtrMultiple * atrValue
    },

    /**
     * Risk-based unit size: risking riskPerUnitPct of equity over a stop distance
     * of stopAtrMultiple * N, then clipped by available cash and the lot size.
     *
     * When `volTargetPct > 0` the volatility-targeting rule replaces the ATR risk
     * budget: the position targets a constant annualized volatility instead of a
     * constant per-trade risk (see `volatility.js`).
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
