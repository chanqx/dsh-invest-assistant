/**
 * Trading-strategy engine (L3 domain): Minervini's volatility contraction pattern.
 *
 * A VCP is a base built from a series of pullbacks where each pullback is
 * SHALLOWER than the one before, volume dries up as the base tightens, and the
 * breakout leaves the last contraction on expanding volume. The shrinking depth
 * is the whole point: supply is being absorbed, so less selling is needed to
 * stop the advance, and the final contraction is the tightest coil.
 *
 *   entry  price above the trend average with a rising slope, within
 *          `maxFromHighPct` of the 52-week high (Minervini's stage-2 template),
 *          at least `minContractions` contractions inside `baseLookback`, each
 *          at most `contractionRatio` of the previous one's depth, the whole
 *          base no deeper than `maxBaseDepthPct`, volume dried up over the last
 *          `dryUpPeriod` bars, and the close above the final contraction's high
 *          on `breakoutVolumeMultiple` times average volume.
 *   exit   close below the `exitMaPeriod` average, close below the final
 *          contraction's low (thesis invalidated), or an optional chandelier
 *          trailing stop.
 *
 * Pivots are confirmed with a `reversalPct` zigzag and carry the bar at which
 * they became knowable (`confirmedAt`), so a contraction is only visible to the
 * rule once price had actually reversed — no pivot is read before it existed.
 *
 * Pure rule set: no capital, cash, costs, clock or configuration is read.
 * @module lib/domain/strategy/vcp
 */
import { atr, priorHigh, priorSma, sma } from './indicators.js'

/** Canonical defaults, mirrored by config/strategy/strategy.json. */
export const VCP_DEFAULTS = {
  trendPeriod: 200,
  midPeriod: 50,
  trendSlopeBars: 20,
  maxFromHighPct: 25,
  baseLookback: 120,
  reversalPct: 3,
  minContractions: 2,
  maxContractions: 4,
  contractionRatio: 0.8,
  maxBaseDepthPct: 35,
  dryUpPeriod: 10,
  volumePeriod: 50,
  dryUpRatio: 0.8,
  breakoutVolumeMultiple: 1.5,
  exitMaPeriod: 50,
  atrPeriod: 20,
  atrMethod: 'wilder',
  stopAtrMultiple: 2,
  trailingAtrMultiple: 0,
  riskPerUnitPct: 2,
  maxPositionPct: 100
}

/** @param {any} value @param {string} name @param {{min?:number,max?:number}} bounds */
function numberParam(value, name, bounds) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`vcp param ${name} must be a number, got ${JSON.stringify(value)}`)
  if (bounds.min != null && number < bounds.min) throw new Error(`vcp param ${name} must be >= ${bounds.min}`)
  if (bounds.max != null && number > bounds.max) throw new Error(`vcp param ${name} must be <= ${bounds.max}`)
  return number
}

/** @param {any} value @param {string} name @param {string[]} allowed */
function enumParam(value, name, allowed) {
  const text = String(value ?? '')
  if (!allowed.includes(text)) throw new Error(`vcp param ${name} must be one of ${allowed.join(', ')}`)
  return text
}

/**
 * Validate and fill the VCP parameters.
 * @param {Partial<typeof VCP_DEFAULTS>} [raw]
 * @returns {typeof VCP_DEFAULTS}
 */
export function normalizeVcpParams(raw = {}) {
  const merged = { ...VCP_DEFAULTS, ...(raw ?? {}) }
  return {
    trendPeriod: Math.round(numberParam(merged.trendPeriod, 'trendPeriod', { min: 2, max: 500 })),
    midPeriod: Math.round(numberParam(merged.midPeriod, 'midPeriod', { min: 2, max: 250 })),
    trendSlopeBars: Math.round(numberParam(merged.trendSlopeBars, 'trendSlopeBars', { min: 1, max: 120 })),
    maxFromHighPct: numberParam(merged.maxFromHighPct, 'maxFromHighPct', { min: 1, max: 90 }),
    baseLookback: Math.round(numberParam(merged.baseLookback, 'baseLookback', { min: 10, max: 500 })),
    reversalPct: numberParam(merged.reversalPct, 'reversalPct', { min: 0.5, max: 30 }),
    minContractions: Math.round(numberParam(merged.minContractions, 'minContractions', { min: 1, max: 6 })),
    maxContractions: Math.round(numberParam(merged.maxContractions, 'maxContractions', { min: 1, max: 6 })),
    contractionRatio: numberParam(merged.contractionRatio, 'contractionRatio', { min: 0.1, max: 1 }),
    maxBaseDepthPct: numberParam(merged.maxBaseDepthPct, 'maxBaseDepthPct', { min: 5, max: 90 }),
    dryUpPeriod: Math.round(numberParam(merged.dryUpPeriod, 'dryUpPeriod', { min: 2, max: 250 })),
    volumePeriod: Math.round(numberParam(merged.volumePeriod, 'volumePeriod', { min: 2, max: 500 })),
    dryUpRatio: numberParam(merged.dryUpRatio, 'dryUpRatio', { min: 0.1, max: 2 }),
    breakoutVolumeMultiple: numberParam(merged.breakoutVolumeMultiple, 'breakoutVolumeMultiple', { min: 0.1, max: 10 }),
    exitMaPeriod: Math.round(numberParam(merged.exitMaPeriod, 'exitMaPeriod', { min: 2, max: 250 })),
    atrPeriod: Math.round(numberParam(merged.atrPeriod, 'atrPeriod', { min: 2, max: 250 })),
    atrMethod: enumParam(merged.atrMethod, 'atrMethod', ['wilder', 'sma']),
    stopAtrMultiple: numberParam(merged.stopAtrMultiple, 'stopAtrMultiple', { min: 0.1, max: 20 }),
    trailingAtrMultiple: numberParam(merged.trailingAtrMultiple, 'trailingAtrMultiple', { min: 0, max: 20 }),
    riskPerUnitPct: numberParam(merged.riskPerUnitPct, 'riskPerUnitPct', { min: 0.01, max: 25 }),
    maxPositionPct: numberParam(merged.maxPositionPct, 'maxPositionPct', { min: 1, max: 100 })
  }
}

/**
 * Zigzag pivots over the close series.
 *
 * A swing high is only recorded once price has fallen `reversalPct` from it, and
 * `confirmedAt` carries that bar: the pivot existed in hindsight from its own
 * bar, but the rule may not see it before it was confirmable.
 * @param {Array<any>} bars @param {number} reversalPct
 * @returns {Array<{type:'high'|'low', index:number, price:number, confirmedAt:number}>}
 */
export function buildPivots(bars, reversalPct) {
  const pivots = []
  const step = reversalPct / 100
  let first = null
  for (let i = 0; i < bars.length; i += 1) {
    const close = Number(bars[i].close)
    if (Number.isFinite(close)) {
      first = { index: i, price: close }
      break
    }
  }
  if (!first) return pivots
  let direction = 1
  let high = { ...first }
  let low = { ...first }
  for (let i = first.index + 1; i < bars.length; i += 1) {
    const close = Number(bars[i].close)
    if (!Number.isFinite(close)) continue
    if (direction === 1) {
      if (close > high.price) high = { index: i, price: close }
      else if (high.price > 0 && close <= high.price * (1 - step)) {
        pivots.push({ type: 'high', index: high.index, price: high.price, confirmedAt: i })
        direction = -1
        low = { index: i, price: close }
      }
    } else if (close < low.price) low = { index: i, price: close }
    else if (low.price > 0 && close >= low.price * (1 + step)) {
      pivots.push({ type: 'low', index: low.index, price: low.price, confirmedAt: i })
      direction = 1
      high = { index: i, price: close }
    }
  }
  return pivots
}

/**
 * Contractions visible at `index`: consecutive high→low pivots, newest last.
 * @param {Array<any>} pivots @param {number} index @param {typeof VCP_DEFAULTS} params
 */
export function contractionsAt(pivots, index, params) {
  const from = index - params.baseLookback
  const visible = []
  for (const pivot of pivots) {
    if (pivot.confirmedAt > index) break
    if (pivot.index < from) continue
    visible.push(pivot)
  }
  const out = []
  for (let i = 0; i < visible.length - 1; i += 1) {
    const start = visible[i]
    const end = visible[i + 1]
    if (start.type !== 'high' || end.type !== 'low') continue
    if (!(start.price > 0)) continue
    out.push({
      from: start.index,
      to: end.index,
      high: start.price,
      low: end.price,
      depthPct: ((start.price - end.price) / start.price) * 100
    })
  }
  return out.slice(-params.maxContractions)
}

/**
 * Build a VCP rule set.
 * @param {Partial<typeof VCP_DEFAULTS>} [raw]
 */
export function createVcp(raw = {}) {
  const params = normalizeVcpParams(raw)
  const state = { highestClose: null, contractionLow: null }
  const warmup =
    Math.max(
      params.trendPeriod + params.trendSlopeBars,
      params.baseLookback,
      params.volumePeriod,
      params.dryUpPeriod,
      params.exitMaPeriod,
      params.atrPeriod
    ) + 1

  return {
    id: 'vcp',
    params: { ...params, maxUnits: 1 },
    entryPeriod: params.baseLookback,
    exitPeriod: params.exitMaPeriod,

    /** Precompute pivots, averages, ATR and the 52-week high. */
    prepare(bars) {
      const closes = bars.map((bar) => (Number.isFinite(Number(bar.close)) ? Number(bar.close) : null))
      return {
        atr: atr(bars, params.atrPeriod, params.atrMethod),
        trend: sma(closes, params.trendPeriod),
        mid: sma(closes, params.midPeriod),
        exitMa: sma(closes, params.exitMaPeriod),
        high52: priorHigh(bars, Math.min(252, Math.max(params.baseLookback, 252))),
        volumeShort: priorSma(bars.map((bar) => Number(bar.volume)), params.dryUpPeriod),
        volumeLong: priorSma(bars.map((bar) => Number(bar.volume)), params.volumePeriod),
        pivots: buildPivots(bars, params.reversalPct),
        warmup
      }
    },

    /**
     * Breakout from a tightening base.
     * @param {number} index @param {Array<any>} bars @param {any} series
     * @returns {{level:number, mode:string}|null}
     */
    entrySignal(index, bars, series) {
      if (index < series.warmup) return null
      const bar = bars[index]
      const close = Number(bar.close)
      if (!Number.isFinite(close)) return null

      // Stage-2 template: above a rising trend average, near the 52-week high.
      const trend = series.trend?.[index]
      const past = series.trend?.[index - params.trendSlopeBars]
      if (!(Number.isFinite(trend) && Number.isFinite(past) && close > trend && trend > past)) return null
      const high52 = series.high52?.[index]
      if (Number.isFinite(high52) && close < high52 * (1 - params.maxFromHighPct / 100)) return null

      const contractions = contractionsAt(series.pivots ?? [], index, params)
      if (contractions.length < params.minContractions) return null
      let previous = null
      for (const contraction of contractions) {
        if (!(contraction.depthPct > 0)) return null
        if (contraction.depthPct > params.maxBaseDepthPct) return null
        if (previous !== null && contraction.depthPct > previous * params.contractionRatio) return null
        previous = contraction.depthPct
      }

      // Volume dried up going into the breakout.
      const short = series.volumeShort?.[index]
      const long = series.volumeLong?.[index]
      if (!(Number.isFinite(short) && Number.isFinite(long) && long > 0)) return null
      if (short / long > params.dryUpRatio) return null

      const pivot = contractions[contractions.length - 1].high
      if (!(close > pivot)) return null
      const volume = Number(bar.volume)
      if (!(Number.isFinite(volume) && volume / long >= params.breakoutVolumeMultiple)) return null

      state.highestClose = close
      state.contractionLow = contractions[contractions.length - 1].low
      return { level: close, mode: 'vcp' }
    },

    /**
     * Leave when the trend average breaks, the final contraction's low breaks,
     * or the optional chandelier trailing stop is hit.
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
      if (state.contractionLow != null && close < state.contractionLow) return true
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

    /** Risk-based size: risk budget over the ATR stop distance. */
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
