/**
 * Trading-strategy engine (L3 domain): indicator primitives.
 *
 * Pure functions over an ascending array of daily bars `{date, open, high, low,
 * close, volume, ...}`. Every series has the same length as the input and uses
 * `null` for "not enough history yet", so a caller can index it by bar without
 * tracking offsets.
 * @module lib/domain/strategy/indicators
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

/**
 * Exponential moving average, seeded with the SMA of the first `period` values
 * (`2 / (period + 1)` smoothing). `null` until the seed exists.
 * @param {number[]} values
 * @param {number} period
 * @returns {(number|null)[]}
 */
export function ema(values, period) {
  const out = new Array(values.length).fill(null)
  const seed = sma(values, period)[period - 1]
  if (!finite(seed)) return out
  out[period - 1] = seed
  const k = 2 / (period + 1)
  for (let i = period; i < values.length; i += 1) {
    if (!finite(values[i]) || !finite(out[i - 1])) continue
    out[i] = values[i] * k + out[i - 1] * (1 - k)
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
 * Prior N-bar trading range drawn by `period` bars strictly BEFORE bar i: the
 * box a Livermore continuation breakout has to leave behind. `count` reports how
 * many of those bars carried a usable high/low, so a caller can demand a minimum
 * amount of consolidation instead of trusting a box built on two bars.
 * @param {Array<any>} bars @param {number} period
 * @returns {({upper:number, lower:number, width:number, count:number}|null)[]}
 */
export function priorRange(bars, period) {
  const out = new Array(bars.length).fill(null)
  for (let i = period; i < bars.length; i += 1) {
    let upper = -Infinity
    let lower = Infinity
    let count = 0
    let ok = true
    for (let j = i - period; j < i; j += 1) {
      const high = bars[j].high
      const low = bars[j].low
      if (!finite(high) || !finite(low)) {
        ok = false
        break
      }
      upper = Math.max(upper, high)
      lower = Math.min(lower, low)
      count += 1
    }
    if (ok && count > 0) out[i] = { upper, lower, width: upper - lower, count }
  }
  return out
}

/**
 * Rolling standard deviation (population, i.e. divided by `period`) over the
 * `period` values ending at bar i — the Bollinger band width input.
 * @param {number[]} values
 * @param {number} period
 * @returns {(number|null)[]}
 */
export function stddev(values, period) {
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
    if (!ok) continue
    const mean = sum / period
    let acc = 0
    for (let j = i - period + 1; j <= i; j += 1) acc += (values[j] - mean) ** 2
    out[i] = Math.sqrt(acc / period)
  }
  return out
}

/**
 * Wilder's RSI over a close series. Seeded with the mean gain/loss of the first
 * `period` changes and then smoothed recursively; `null` until `period` changes
 * exist. A flat-loss window pins the value at 100, a flat-gain window at 0.
 * @param {number[]} values
 * @param {number} period
 * @returns {(number|null)[]}
 */
export function rsi(values, period) {
  const out = new Array(values.length).fill(null)
  if (period < 1) return out
  let avgGain = 0
  let avgLoss = 0
  for (let i = 1; i < values.length; i += 1) {
    if (!finite(values[i]) || !finite(values[i - 1])) continue
    const change = values[i] - values[i - 1]
    const up = Math.max(change, 0)
    const down = Math.max(-change, 0)
    if (i <= period) {
      avgGain += up / period
      avgLoss += down / period
    } else {
      avgGain = (avgGain * (period - 1) + up) / period
      avgLoss = (avgLoss * (period - 1) + down) / period
    }
    if (i < period) continue
    if (avgLoss === 0) out[i] = 100
    else if (avgGain === 0) out[i] = 0
    else out[i] = 100 - 100 / (1 + avgGain / avgLoss)
  }
  return out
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
