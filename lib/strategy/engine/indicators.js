/**
 * Trading-strategy engine (RANK 3): indicator primitives.
 *
 * Pure functions over an ascending array of daily bars `{date, open, high, low,
 * close, volume, ...}`. Every series has the same length as the input and uses
 * `null` for "not enough history yet", so a caller can index it by bar without
 * tracking offsets.
 * @module lib/strategy/engine/indicators
 */

/** @param {number} value */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Simple moving average.
 * @param {number[]} values
 * @param {number} period
 * @returns {(number|null)[]}
 */
export function sma(values, period) {
  const out = new Array(values.length).fill(null)
  for (let i = period - 1; i < values.length; i += 1) {
    let sum = 0
    let ok = true
    for (let j = i - period + 1; j <= i; j += 1) {
      if (!finite(values[j])) {
        ok = false
        break
      }
      sum += values[j]
    }
    if (ok) out[i] = sum / period
  }
  return out
}

/** True range of bar i (first bar falls back to high - low). */
export function trueRangeSeries(bars) {
  return bars.map((bar, i) => {
    if (i === 0) return bar.high - bar.low
    const prevClose = bars[i - 1].close
    return Math.max(bar.high - bar.low, Math.abs(bar.high - prevClose), Math.abs(bar.low - prevClose))
  })
}

/**
 * Average true range. `wilder` seeds the average with the first `period` true
 * ranges and then smooths recursively; `sma` is a plain rolling mean.
 * @param {Array<{high:number, low:number, close:number}>} bars
 * @param {number} period
 * @param {'wilder'|'sma'} [method]
 * @returns {(number|null)[]}
 */
export function atr(bars, period, method = 'wilder') {
  const tr = trueRangeSeries(bars)
  if (method === 'sma') return sma(tr, period)
  const out = new Array(bars.length).fill(null)
  const seed = sma(tr, period)[period - 1]
  if (!finite(seed)) return out
  out[period - 1] = seed
  for (let i = period; i < bars.length; i += 1) out[i] = (out[i - 1] * (period - 1) + tr[i]) / period
  return out
}

/**
 * Rolling mean of the `period` values strictly BEFORE bar i. Used as the volume
 * baseline: a bar must not be compared against an average that already contains
 * its own (possibly inflated) value, otherwise the ratio dilutes itself.
 * `null` until enough history exists.
 * @param {number[]} values
 * @param {number} period
 * @returns {(number|null)[]}
 */
export function priorSma(values, period) {
  const out = new Array(values.length).fill(null)
  for (let i = period; i < values.length; i += 1) {
    let sum = 0
    let ok = true
    for (let j = i - period; j < i; j += 1) {
      if (!finite(values[j])) {
        ok = false
        break
      }
      sum += values[j]
    }
    if (ok) out[i] = sum / period
  }
  return out
}

/**
 * Rolling extreme of the `period` bars strictly BEFORE bar i (the Donchian
 * channel a breakout compares against). `null` until enough history exists.
 * @param {Array<any>} bars
 * @param {number} period
 * @param {'high'|'low'|'close'} key
 * @param {'max'|'min'} pick
 * @returns {(number|null)[]}
 */
export function priorExtreme(bars, period, key, pick) {
  const out = new Array(bars.length).fill(null)
  for (let i = period; i < bars.length; i += 1) {
    let value = pick === 'max' ? -Infinity : Infinity
    let ok = true
    for (let j = i - period; j < i; j += 1) {
      const v = bars[j][key]
      if (!finite(v)) {
        ok = false
        break
      }
      value = pick === 'max' ? Math.max(value, v) : Math.min(value, v)
    }
    if (ok) out[i] = value
  }
  return out
}

/**
 * Prior N-bar high, the turtle entry channel.
 * @param {Array<any>} bars @param {number} period
 */
export function priorHigh(bars, period) {
  return priorExtreme(bars, period, 'high', 'max')
}

/**
 * Prior N-bar low, the turtle exit channel.
 * @param {Array<any>} bars @param {number} period
 */
export function priorLow(bars, period) {
  return priorExtreme(bars, period, 'low', 'min')
}

/**
 * Daily simple returns from a value series (`null` where undefined).
 * @param {number[]} values
 * @returns {(number|null)[]}
 */
export function dailyReturns(values) {
  return values.map((value, i) => {
    if (i === 0 || !finite(value) || !finite(values[i - 1]) || values[i - 1] === 0) return null
    return value / values[i - 1] - 1
  })
}
