/**
 * Trading-strategy engine (L3 domain): condition-level diagnosis.
 *
 * Answers "why did (or didn't) the strategy act on this bar?" by replaying the
 * window with the very same rule set, then re-checking every gate the rules
 * apply - warm-up, channel / band / oscillator levels, volume and close-position
 * filters, stop distance - and reporting each one as a comparison row
 * (requirement vs actual value, satisfied or not). Position state is rebuilt
 * from the simulator's fills, so the rows agree with what the backtest did and
 * no second, drifting copy of the rules is kept in a closure.
 *
 * This module renders nothing: rows are plain data, and the facade
 * lib/application/strategy/explain.js turns them into comparison tables, reasons
 * and parameter suggestions.
 * @module lib/domain/strategy/explain
 */
import { loadKline } from '../../infra/futu/kline.js'
import { getStrategy, listStrategies } from './registry.js'
import { computeMetrics } from './metrics.js'
import { simulate } from './simulator.js'
import { contractionsAt } from './vcp.js'

/** Actions a user may expect from a strategy. */
export const ACTIONS = ['buy', 'add', 'exit', 'hold']

/** Human labels (Chinese) for the four actions. */
export const ACTION_LABELS = { buy: '买入建仓', add: '加仓', exit: '卖出离场', hold: '持有不动' }

const ACTION_ALIASES = new Map([
  ['buy', 'buy'],
  ['long', 'buy'],
  ['建仓', 'buy'],
  ['买入', 'buy'],
  ['做多', 'buy'],
  ['add', 'add'],
  ['加仓', 'add'],
  ['增仓', 'add'],
  ['exit', 'exit'],
  ['sell', 'exit'],
  ['卖出', 'exit'],
  ['离场', 'exit'],
  ['平仓', 'exit'],
  ['清仓', 'exit'],
  ['hold', 'hold'],
  ['持有', 'hold'],
  ['不动', 'hold'],
  ['观望', 'hold']
])

/**
 * Map a user-facing action word (English or Chinese) to one of ACTIONS.
 * @param {string} value
 * @returns {'buy'|'add'|'exit'|'hold'}
 */
export function normalizeAction(value) {
  const key = String(value ?? '').trim().toLowerCase()
  const action = ACTION_ALIASES.get(key) ?? (ACTIONS.includes(key) ? key : null)
  if (!action) {
    throw new Error(
      'unknown action "' + value + '"; expected one of buy / add / exit / hold (或 建仓 / 加仓 / 离场 / 持有)'
    )
  }
  return action
}

/** @param {number} value @param {number} digits */
function fixed(value, digits = 2) {
  return Number.isFinite(value) ? Number(value).toFixed(digits) : '—'
}

/** @param {number} value @param {number} digits */
function round(value, digits = 2) {
  return Number.isFinite(value) ? Number(Number(value).toFixed(digits)) : null
}

/**
 * One comparison row: what the rule demands, what the data shows, and whether
 * the gate passed. relax names the knob value that would have changed the answer.
 * @param {string} key @param {string} label
 * @param {boolean|null} satisfied
 * @param {string} required @param {string} actual
 * @param {{params?:string[], gap?:number|null, relax?:any[], note?:string}} [extra]
 */
function gate(key, label, satisfied, required, actual, extra = {}) {
  return { key, label, satisfied, required, actual, params: [], gap: null, relax: [], ...extra }
}

/** Unusable-history row (the rule cannot be evaluated yet). */
function warmupGate(index, warmup, params) {
  const ok = index >= warmup
  const missing = warmup - index
  return gate('warmup', '预热K线', ok, '≥ ' + (warmup + 1) + ' 根', index + 1 + ' 根', {
    params,
    gap: ok ? null : missing,
    note: ok
      ? undefined
      : '还差 ' + missing + ' 根K线；把窗口起点提前，或调小 ' + (params?.join(' / ') ?? '相关周期参数')
  })
}

/** Widest channel period whose prior N-bar high is still below trigger. */
function widestBreakoutPeriod(bars, index, trigger) {
  let high = -Infinity
  let widest = null
  for (let period = 1; period <= 250 && index - period >= 0; period += 1) {
    const bar = bars[index - period]
    const value = Number(bar?.high)
    if (!Number.isFinite(value)) break
    high = Math.max(high, value)
    if (high < trigger) widest = period
    else break
  }
  return widest
}

/** @param {any} bar */
function closePosOf(bar) {
  const spread = Number(bar.high) - Number(bar.low)
  return spread > 0 ? (Number(bar.close) - Number(bar.low)) / spread : 0.5
}

/** Volume of the bar over the mean of the prior period bars (series[key]). */
function volumeRatio(bar, index, series, key) {
  const base = series[key]?.[index]
  const volume = Number(bar.volume)
  if (!Number.isFinite(base) || !(base > 0) || !Number.isFinite(volume)) return null
  return volume / base
}

/**
 * Rebuild the open position at the reference bar from the fills, ignoring the
 * simulator's end-of-data wind-down (it is bookkeeping, not a signal).
 * @param {Array<any>} fills
 */
function rebuildPosition(fills) {
  const position = { shares: 0, units: 0, lastEntryPrice: null, entryIndex: null, entryDate: null }
  for (const fill of fills) {
    if (fill.reason === 'end_of_data') continue
    if (fill.side === 'buy') {
      if (!position.shares) {
        position.entryIndex = fill.index
        position.entryDate = fill.date
      }
      position.shares += fill.shares
      position.units = Number.isFinite(fill.units) ? fill.units : position.units + 1
      position.lastEntryPrice = fill.price
    } else {
      position.shares = 0
      position.units = 0
      position.lastEntryPrice = null
      position.entryIndex = null
      position.entryDate = null
    }
  }
  return position
}

/** Snapshot of the numbers the rules looked at, one row per indicator. */
function snapshotRows(impl, bars, series, index, params) {
  const bar = bars[index]
  const close = Number(bar.close)
  const atrValue = series.atr?.[index]
  const rows = [
    { label: '收盘价', value: fixed(close), note: String(bar.date) },
    { label: 'ATR', value: fixed(atrValue, 4), note: params.atrPeriod + ' 日 · ' + (params.atrMethod ?? '') }
  ]
  if (impl.id === 'turtle') {
    rows.push(
      { label: '入场通道（前N日最高）', value: fixed(series.entryChannel?.[index], 4), note: 'N=' + impl.entryPeriod },
      { label: '出场通道（前N日最低）', value: fixed(series.exitChannel?.[index], 4), note: 'N=' + impl.exitPeriod },
      { label: '量比', value: fixed(volumeRatio(bar, index, series, 'volumeAvg'), 2), note: '基准 ' + params.volumePeriod + ' 日均量' }
    )
  } else if (impl.id === 'trend') {
    rows.push(
      { label: '快均线', value: fixed(series.fast?.[index], 4), note: 'SMA ' + params.fastPeriod },
      { label: '慢均线', value: fixed(series.slow?.[index], 4), note: 'SMA ' + params.slowPeriod },
      {
        label: '动量回看收盘',
        value: fixed(index - params.tsmomPeriod >= 0 ? Number(bars[index - params.tsmomPeriod]?.close) : null, 4),
        note: params.tsmomPeriod + ' 日前'
      }
    )
  } else if (impl.id === 'meanrev') {
    rows.push(
      { label: '布林中轨', value: fixed(series.middle?.[index], 4), note: params.bandPeriod + ' 日均线' },
      { label: '布林下轨', value: fixed(series.lower?.[index], 4), note: '- ' + params.bandMultiple + ' 倍标准差' },
      { label: 'RSI', value: fixed(series.rsi?.[index], 2), note: '周期 ' + params.rsiPeriod },
      { label: '趋势均线', value: fixed(series.trend?.[index], 4), note: 'SMA ' + params.trendPeriod }
    )
  } else if (impl.id === 'vsa') {
    const spread = Number(bar.high) - Number(bar.low)
    const avgSpread = series.spreadAvg?.[index]
    rows.push(
      {
        label: '相对波幅',
        value: fixed(Number.isFinite(avgSpread) && avgSpread > 0 ? spread / avgSpread : null, 2),
        note: '本根振幅 / 均幅'
      },
      { label: '量比', value: fixed(volumeRatio(bar, index, series, 'volAvg'), 2), note: '基准 ' + params.volumePeriod + ' 日均量' },
      { label: '收盘位置', value: fixed(closePosOf(bar), 2), note: '0=最低 1=最高' },
      { label: '前低', value: fixed(series.priorLow?.[index], 4), note: params.closeLookback + ' 日' },
      { label: '趋势均线', value: fixed(series.trend?.[index], 4), note: 'SMA ' + params.trendPeriod }
    )
  } else if (impl.id === 'high52') {
    rows.push(
      { label: '前 N 日最高（52 周高）', value: fixed(series.priorHigh?.[index], 4), note: params.lookbackPeriod + ' 日' },
      { label: '离场均线', value: fixed(series.exitMa?.[index], 4), note: 'SMA ' + params.exitMaPeriod },
      {
        label: '动量回看收盘',
        value: fixed(index - params.tsmomPeriod >= 0 ? Number(bars[index - params.tsmomPeriod]?.close) : null, 4),
        note: params.tsmomPeriod + ' 日前'
      },
      { label: '量比', value: fixed(volumeRatio(bar, index, series, 'volumeAvg'), 2), note: '基准 ' + params.volumePeriod + ' 日均量' }
    )
  } else if (impl.id === 'vcp') {
    const contractions = contractionsAt(series.pivots ?? [], index, params)
    const last = contractions[contractions.length - 1] ?? null
    const short = series.volumeShort?.[index]
    const long = series.volumeLong?.[index]
    rows.push(
      { label: '趋势均线', value: fixed(series.trend?.[index], 4), note: 'SMA ' + params.trendPeriod },
      { label: '52 周最高', value: fixed(series.high52?.[index], 4), note: '回看 ' + Math.max(params.baseLookback, 252) + ' 日' },
      { label: '已确认收缩次数', value: String(contractions.length), note: '要求 ≥ ' + params.minContractions },
      { label: '最后一次收缩深度', value: fixed(last?.depthPct, 2), note: '%（自高点回撤）' },
      { label: '最后一次收缩高点', value: fixed(last?.high, 4), note: '突破线' },
      {
        label: '缩量比',
        value: fixed(Number.isFinite(short) && Number.isFinite(long) && long > 0 ? short / long : null, 2),
        note: params.dryUpPeriod + ' 日均量 / ' + params.volumePeriod + ' 日均量'
      },
      { label: '量比', value: fixed(volumeRatio(bar, index, series, 'volumeLong'), 2), note: '基准 ' + params.volumePeriod + ' 日均量' }
    )
  } else if (impl.id === 'livermore') {
    const box = series.range?.[index]
    rows.push(
      { label: '趋势均线', value: fixed(series.trend?.[index], 4), note: 'SMA ' + params.trendPeriod },
      { label: '趋势斜率', value: fixed(series.trendSlope?.[index], 4), note: params.trendSlopeBars + ' 日变化' },
      { label: '关键点上沿', value: fixed(series.upper?.[index], 4), note: params.swingLookback + ' 日最高' },
      {
        label: '箱体宽度',
        value: fixed(box && Number.isFinite(atrValue) && atrValue > 0 ? box.width / atrValue : null, 2),
        note: 'N 的倍数（' + params.consolidationLookback + ' 日）'
      },
      { label: '收盘位置', value: fixed(closePosOf(bar), 2), note: '0=最低 1=最高' },
      { label: '量比', value: fixed(volumeRatio(bar, index, series, 'volBase'), 2), note: '基准 ' + params.volumePeriod + ' 日均量' }
    )
  }
  return rows
}

/** Entry gates for the reference bar. */
function entryGates(impl, bars, series, index, params) {
  const bar = bars[index]
  const close = Number(bar.close)
  const atrValue = series.atr?.[index]
  const rows = []
  if (impl.id === 'turtle') {
    rows.push(warmupGate(index, series.warmup, ['entryPeriod', 'entryTrigger', 'volumeMultiple']))
    const level = series.entryChannel?.[index]
    const touch = params.entryTrigger === 'touch' ? Number(bar.high) : close
    const ok = Number.isFinite(level) && touch > level
    const relax = []
    if (!ok && Number.isFinite(level)) {
      const period = widestBreakoutPeriod(bars, index, touch)
      if (period) {
        relax.push({
          param: 'entryPeriod',
          value: period,
          why: '把通道缩到 ' + period + ' 日，上轨将低于当日' + (params.entryTrigger === 'touch' ? '最高价' : '收盘价')
        })
      }
      if (params.entryTrigger === 'close' && Number(bar.high) > level) {
        relax.push({ param: 'entryTrigger', value: 'touch', why: '当日最高价已越过通道，改成盘中触及即算突破' })
      }
    }
    rows.push(
      gate('channel', '通道突破', Number.isFinite(level) ? ok : null, '收盘 > ' + fixed(level, 4), '收盘 ' + fixed(close, 4), {
        params: ['entryPeriod'],
        gap: Number.isFinite(level) ? round(level - close, 4) : null,
        relax
      })
    )
    if (params.volumeConfirm) {
      const ratio = volumeRatio(bar, index, series, 'volumeAvg')
      const volOk = ratio != null && ratio >= params.volumeMultiple
      rows.push(
        gate(
          'volume',
          '突破放量',
          ratio == null ? null : volOk,
          '量比 ≥ ' + params.volumeMultiple,
          ratio == null ? '—' : '量比 ' + fixed(ratio, 2),
          {
            params: ['volumeMultiple', 'volumePeriod'],
            gap: ratio == null ? null : round(params.volumeMultiple - ratio, 2),
            relax:
              !volOk && ratio != null && ratio > 0
                ? [{ param: 'volumeMultiple', value: round(ratio, 2), why: '把放量下限降到当日量比 ' + fixed(ratio, 2) }]
                : []
          }
        )
      )
    }
    if (!(atrValue > 0)) rows.push(gate('atr', 'ATR 可用', false, 'ATR > 0', fixed(atrValue, 4), { params: ['atrPeriod'] }))
  } else if (impl.id === 'trend') {
    rows.push(warmupGate(index, series.warmup, ['fastPeriod', 'slowPeriod', 'tsmomPeriod']))
    const fast = series.fast?.[index]
    const slow = series.slow?.[index]
    const dualOk = Number.isFinite(fast) && Number.isFinite(slow) && fast > slow
    rows.push(
      gate('dual', '快线在慢线之上', Number.isFinite(fast) && Number.isFinite(slow) ? dualOk : null, '快线 > 慢线', '快 ' + fixed(fast, 4) + ' / 慢 ' + fixed(slow, 4), {
        params: ['fastPeriod', 'slowPeriod'],
        gap: Number.isFinite(fast) && Number.isFinite(slow) ? round(fast - slow, 4) : null,
        note: dualOk ? undefined : '缩短慢线或拉长快线能让金叉更早出现（同时会改变信号频率）'
      })
    )
    const past = index - params.tsmomPeriod >= 0 ? Number(bars[index - params.tsmomPeriod]?.close) : null
    const tsmomOk = past != null && close > past
    rows.push(
      gate('tsmom', '动量为正', past == null ? null : tsmomOk, '收盘 > ' + params.tsmomPeriod + ' 日前收盘', '收盘 ' + fixed(close, 4) + ' / 回看 ' + fixed(past, 4), {
        params: ['tsmomPeriod'],
        gap: past == null ? null : round(past - close, 4)
      })
    )
  } else if (impl.id === 'meanrev') {
    rows.push(warmupGate(index, series.warmup, ['bandPeriod', 'rsiPeriod', 'trendPeriod']))
    if (params.requireUptrend) {
      const trend = series.trend?.[index]
      const ok = Number.isFinite(trend) && close > trend
      rows.push(
        gate('uptrend', '处在上行趋势', Number.isFinite(trend) ? ok : null, '收盘 > ' + params.trendPeriod + ' 日均线', '收盘 ' + fixed(close, 4) + ' / 均线 ' + fixed(trend, 4), {
          params: ['trendPeriod', 'requireUptrend'],
          gap: Number.isFinite(trend) ? round(trend - close, 4) : null,
          relax: !ok ? [{ param: 'requireUptrend', value: false, why: '关掉趋势过滤，允许在下行趋势里接下跌' }] : []
        })
      )
    }
    const middle = series.middle?.[index]
    const lower = series.lower?.[index]
    const bandOk = Number.isFinite(lower) && close < lower
    const deviation = Number.isFinite(middle) && Number.isFinite(lower) ? (middle - lower) / params.bandMultiple : null
    rows.push(
      gate('band', '跌破布林下轨', Number.isFinite(lower) ? bandOk : null, '收盘 < ' + fixed(lower, 4), '收盘 ' + fixed(close, 4), {
        params: ['bandMultiple', 'bandPeriod'],
        gap: Number.isFinite(lower) ? round(close - lower, 4) : null,
        relax:
          !bandOk && Number.isFinite(deviation) && deviation > 0 && Number.isFinite(middle)
            ? [{ param: 'bandMultiple', value: round((middle - close) / deviation, 2), why: '把带宽倍数放宽到当日价格正好触及下轨' }]
            : []
      })
    )
    const oscillator = series.rsi?.[index]
    const rsiOk = Number.isFinite(oscillator) && oscillator <= params.rsiEntry
    rows.push(
      gate('rsi', 'RSI 超卖', Number.isFinite(oscillator) ? rsiOk : null, 'RSI ≤ ' + params.rsiEntry, 'RSI ' + fixed(oscillator, 2), {
        params: ['rsiEntry', 'rsiPeriod'],
        gap: Number.isFinite(oscillator) ? round(oscillator - params.rsiEntry, 2) : null,
        relax:
          !rsiOk && Number.isFinite(oscillator) && oscillator < 50
            ? [{ param: 'rsiEntry', value: Math.min(50, Math.ceil(oscillator)), why: '把超卖阈值抬到当日的 RSI 水平' }]
            : []
      })
    )
  } else if (impl.id === 'vsa') {
    rows.push(warmupGate(index, series.warmup, ['spreadPeriod', 'volumePeriod', 'closeLookback', 'trendPeriod']))
    const trend = series.trend?.[index]
    if (params.requireTrend) {
      const ok = Number.isFinite(trend) && close > trend
      rows.push(
        gate('uptrend', '处在上行趋势', Number.isFinite(trend) ? ok : null, '收盘 > ' + params.trendPeriod + ' 日均线', '收盘 ' + fixed(close, 4) + ' / 均线 ' + fixed(trend, 4), {
          params: ['trendPeriod', 'requireTrend'],
          gap: Number.isFinite(trend) ? round(trend - close, 4) : null,
          relax: !ok ? [{ param: 'requireTrend', value: false, why: '关掉趋势过滤，允许在弱势里找止跌信号' }] : []
        })
      )
    }
    const spread = Number(bar.high) - Number(bar.low)
    const avgSpread = series.spreadAvg?.[index]
    const relSpread = Number.isFinite(avgSpread) && avgSpread > 0 && spread >= 0 ? spread / avgSpread : null
    const ratio = volumeRatio(bar, index, series, 'volAvg')
    const closePos = closePosOf(bar)
    const isDown = Number(bar.close) <= Number(bar.open)
    if (params.entries !== 'stopping') {
      rows.push(
        gate('test_down', 'Test：阴线', isDown, '收盘 ≤ 开盘', isDown ? '是' : '否', { params: [] }),
        gate(
          'test_narrow',
          'Test：窄幅',
          relSpread == null ? null : relSpread <= params.narrowSpreadRatio,
          '相对波幅 ≤ ' + params.narrowSpreadRatio,
          relSpread == null ? '—' : fixed(relSpread, 2),
          {
            params: ['narrowSpreadRatio'],
            gap: relSpread == null ? null : round(relSpread - params.narrowSpreadRatio, 2),
            relax:
              relSpread != null && relSpread > params.narrowSpreadRatio && relSpread <= 2
                ? [{ param: 'narrowSpreadRatio', value: round(relSpread, 2), why: '把窄幅上限放宽到当日相对波幅' }]
                : []
          }
        ),
        gate(
          'test_weak_volume',
          'Test：缩量',
          ratio == null ? null : ratio <= params.noSupplyVolumeRatio,
          '量比 ≤ ' + params.noSupplyVolumeRatio,
          ratio == null ? '—' : fixed(ratio, 2),
          {
            params: ['noSupplyVolumeRatio'],
            gap: ratio == null ? null : round(ratio - params.noSupplyVolumeRatio, 2),
            relax:
              ratio != null && ratio > params.noSupplyVolumeRatio && ratio <= 2
                ? [{ param: 'noSupplyVolumeRatio', value: round(ratio, 2), why: '把缩量上限放宽到当日量比' }]
                : []
          }
        ),
        gate('test_close', 'Test：收盘强势', closePos >= params.closeUpperFraction, '收盘位置 ≥ ' + params.closeUpperFraction, fixed(closePos, 2), {
          params: ['closeUpperFraction'],
          gap: round(params.closeUpperFraction - closePos, 2),
          relax:
            closePos < params.closeUpperFraction
              ? [{ param: 'closeUpperFraction', value: Math.max(0.3, round(closePos, 2)), why: '把收盘强势线下移到当日收盘位置' }]
              : []
        })
      )
      if (params.requireSupportTouch) {
        const support = series.priorLow?.[index]
        const tolerance = params.testTolerancePct / 100
        const ok = support != null && Number(bar.low) <= support * (1 + tolerance) && close > support
        rows.push(
          gate(
            'test_touch',
            'Test：回测前低',
            support == null ? null : ok,
            '最低 ≤ 前低 × (1+' + params.testTolerancePct + '%)',
            '最低 ' + fixed(bar.low, 4) + ' / 前低 ' + fixed(support, 4),
            {
              params: ['requireSupportTouch', 'testTolerancePct'],
              relax: !ok ? [{ param: 'requireSupportTouch', value: false, why: '不再强制要求价格回到前低' }] : []
            }
          )
        )
      }
    }
    if (params.entries !== 'test') {
      const support = series.priorLow?.[index]
      const madeNewLow = support != null && Number(bar.low) < support
      rows.push(
        gate('stop_newlow', 'Stopping：创新低', support == null ? null : madeNewLow, '最低 < 前低 ' + fixed(support, 4), '最低 ' + fixed(bar.low, 4), {
          params: ['closeLookback']
        }),
        gate(
          'stop_wide',
          'Stopping：宽幅',
          relSpread == null ? null : relSpread >= params.wideSpreadMultiple,
          '相对波幅 ≥ ' + params.wideSpreadMultiple,
          relSpread == null ? '—' : fixed(relSpread, 2),
          {
            params: ['wideSpreadMultiple'],
            gap: relSpread == null ? null : round(params.wideSpreadMultiple - relSpread, 2),
            relax:
              relSpread != null && relSpread < params.wideSpreadMultiple && relSpread >= 0.5
                ? [{ param: 'wideSpreadMultiple', value: round(relSpread, 2), why: '把宽幅下限降到当日相对波幅' }]
                : []
          }
        ),
        gate(
          'stop_ultra',
          'Stopping：超量',
          ratio == null ? null : ratio >= params.ultraVolumeMultiple,
          '量比 ≥ ' + params.ultraVolumeMultiple,
          ratio == null ? '—' : fixed(ratio, 2),
          {
            params: ['ultraVolumeMultiple'],
            gap: ratio == null ? null : round(params.ultraVolumeMultiple - ratio, 2),
            relax:
              ratio != null && ratio < params.ultraVolumeMultiple && ratio >= 0.5
                ? [{ param: 'ultraVolumeMultiple', value: round(ratio, 2), why: '把超量下限降到当日量比' }]
                : []
          }
        ),
        gate('stop_close', 'Stopping：收盘强势', closePos >= params.closeUpperFraction, '收盘位置 ≥ ' + params.closeUpperFraction, fixed(closePos, 2), {
          params: ['closeUpperFraction'],
          gap: round(params.closeUpperFraction - closePos, 2)
        })
      )
    }
  } else if (impl.id === 'high52') {
    rows.push(warmupGate(index, series.warmup, ['lookbackPeriod', 'exitMaPeriod', 'tsmomPeriod']))
    const level = series.priorHigh?.[index]
    const highOk = Number.isFinite(level) && close > level
    rows.push(
      gate('new_high', '创前 N 日新高', Number.isFinite(level) ? highOk : null, '收盘 > ' + fixed(level, 4), '收盘 ' + fixed(close, 4), {
        params: ['lookbackPeriod'],
        gap: Number.isFinite(level) ? round(level - close, 4) : null,
        relax:
          !highOk && Number.isFinite(level)
            ? (() => {
                const period = widestBreakoutPeriod(bars, index, close)
                return period
                  ? [{ param: 'lookbackPeriod', value: period, why: '把回看周期缩到 ' + period + ' 日，前高将低于当日收盘' }]
                  : []
              })()
            : []
      })
    )
    if (params.requireMomentum) {
      const past = index - params.tsmomPeriod >= 0 ? Number(bars[index - params.tsmomPeriod]?.close) : null
      const momentumOk = past != null && close > past
      rows.push(
        gate('momentum', '动量为正', past == null ? null : momentumOk, '收盘 > ' + params.tsmomPeriod + ' 日前收盘', '收盘 ' + fixed(close, 4) + ' / 回看 ' + fixed(past, 4), {
          params: ['tsmomPeriod', 'requireMomentum'],
          gap: past == null ? null : round(past - close, 4),
          relax: !momentumOk ? [{ param: 'requireMomentum', value: false, why: '只要求新高，不再叠加动量确认' }] : []
        })
      )
    }
    if (params.volumeConfirm) {
      const ratio = volumeRatio(bar, index, series, 'volumeAvg')
      const volOk = ratio != null && ratio >= params.volumeMultiple
      rows.push(
        gate('volume', '突破放量', ratio == null ? null : volOk, '量比 ≥ ' + params.volumeMultiple, ratio == null ? '—' : '量比 ' + fixed(ratio, 2), {
          params: ['volumeMultiple', 'volumePeriod'],
          gap: ratio == null ? null : round(params.volumeMultiple - ratio, 2),
          relax:
            !volOk && ratio != null && ratio > 0
              ? [{ param: 'volumeMultiple', value: round(ratio, 2), why: '把放量下限降到当日量比 ' + fixed(ratio, 2) }]
              : []
        })
      )
    }
  } else if (impl.id === 'vcp') {
    rows.push(warmupGate(index, series.warmup, ['trendPeriod', 'baseLookback', 'volumePeriod', 'exitMaPeriod']))
    // Stage-2 template first: no contraction pattern matters on a broken chart.
    const trend = series.trend?.[index]
    const pastTrend = series.trend?.[index - params.trendSlopeBars]
    const uptrendOk = Number.isFinite(trend) && Number.isFinite(pastTrend) && close > trend && trend > pastTrend
    rows.push(
      gate(
        'uptrend',
        '处于上升趋势',
        Number.isFinite(trend) && Number.isFinite(pastTrend) ? uptrendOk : null,
        '收盘 > 趋势均线 且 均线斜率 > 0',
        '收盘 ' + fixed(close, 4) + ' / 均线 ' + fixed(trend, 4) + ' / ' + params.trendSlopeBars + ' 日前 ' + fixed(pastTrend, 4),
        {
          params: ['trendPeriod', 'trendSlopeBars'],
          note: uptrendOk ? undefined : '趋势过滤未通过；VCP 只在第二阶段（上升趋势）里成立'
        }
      )
    )
    const high52 = series.high52?.[index]
    const limit = Number.isFinite(high52) ? high52 * (1 - params.maxFromHighPct / 100) : null
    const nearHighOk = Number.isFinite(limit) && close >= limit
    rows.push(
      gate('near_high', '距 52 周高点不远', Number.isFinite(limit) ? nearHighOk : null, '收盘 ≥ ' + fixed(limit, 4), '收盘 ' + fixed(close, 4), {
        params: ['maxFromHighPct'],
        gap: Number.isFinite(limit) ? round(limit - close, 4) : null,
        relax:
          !nearHighOk && Number.isFinite(high52)
            ? [
                {
                  param: 'maxFromHighPct',
                  value: Math.max(1, round(((high52 - close) / high52) * 100, 2)),
                  why: '把回撤上限放宽到当日距高点的实际幅度'
                }
              ]
            : []
      })
    )
    const contractions = contractionsAt(series.pivots ?? [], index, params)
    const countOk = contractions.length >= params.minContractions
    rows.push(
      gate(
        'contractions',
        '收缩次数',
        countOk,
        '≥ ' + params.minContractions + ' 次',
        contractions.length + ' 次',
        {
          params: ['minContractions', 'baseLookback', 'reversalPct'],
          gap: countOk ? null : params.minContractions - contractions.length,
          relax: countOk ? [] : [{ param: 'minContractions', value: contractions.length, why: '按已确认的收缩次数下调要求' }]
        }
      )
    )
    let previous = null
    let shrinkingOk = contractions.length > 0
    let detail = '—'
    const parts = []
    for (const contraction of contractions) {
      parts.push(fixed(contraction.depthPct, 2) + '%')
      if (!(contraction.depthPct > 0)) shrinkingOk = false
      if (contraction.depthPct > params.maxBaseDepthPct) shrinkingOk = false
      if (previous !== null && contraction.depthPct > previous * params.contractionRatio) shrinkingOk = false
      previous = contraction.depthPct
    }
    if (parts.length) detail = parts.join(' → ')
    rows.push(
      gate(
        'shrinking',
        '回撤逐次收窄',
        contractions.length === 0 ? null : shrinkingOk,
        '每次 ≤ 上一次 × ' + params.contractionRatio + '，且单次 ≤ ' + params.maxBaseDepthPct + '%',
        detail,
        {
          params: ['contractionRatio', 'maxBaseDepthPct'],
          note: shrinkingOk ? undefined : '收缩没有递减就不是 VCP，而是震荡；放宽 contractionRatio 或减少 minContractions 才可能成立'
        }
      )
    )
    const short = series.volumeShort?.[index]
    const long = series.volumeLong?.[index]
    const dryRatio = Number.isFinite(short) && Number.isFinite(long) && long > 0 ? short / long : null
    const dryOk = dryRatio != null && dryRatio <= params.dryUpRatio
    rows.push(
      gate('dry_up', '基底缩量', dryRatio == null ? null : dryOk, '≤ ' + params.dryUpRatio, dryRatio == null ? '—' : fixed(dryRatio, 2), {
        params: ['dryUpRatio', 'dryUpPeriod', 'volumePeriod'],
        gap: dryRatio == null ? null : round(dryRatio - params.dryUpRatio, 2),
        relax:
          !dryOk && dryRatio != null
            ? [{ param: 'dryUpRatio', value: round(dryRatio, 2), why: '把缩量上限放宽到当日实际比值' }]
            : []
      })
    )
    const pivot = contractions.length ? contractions[contractions.length - 1].high : null
    const breakoutOk = Number.isFinite(pivot) && close > pivot
    rows.push(
      gate('breakout', '突破最后一次收缩高点', Number.isFinite(pivot) ? breakoutOk : null, '收盘 > ' + fixed(pivot, 4), '收盘 ' + fixed(close, 4), {
        params: ['minContractions', 'reversalPct'],
        gap: Number.isFinite(pivot) ? round(pivot - close, 4) : null
      })
    )
    const ratio = volumeRatio(bar, index, series, 'volumeLong')
    const volOk = ratio != null && ratio >= params.breakoutVolumeMultiple
    rows.push(
      gate('volume', '突破放量', ratio == null ? null : volOk, '量比 ≥ ' + params.breakoutVolumeMultiple, ratio == null ? '—' : '量比 ' + fixed(ratio, 2), {
        params: ['breakoutVolumeMultiple', 'volumePeriod'],
        gap: ratio == null ? null : round(params.breakoutVolumeMultiple - ratio, 2),
        relax:
          !volOk && ratio != null && ratio > 0
            ? [{ param: 'breakoutVolumeMultiple', value: round(ratio, 2), why: '把放量下限降到当日量比 ' + fixed(ratio, 2) }]
            : []
      })
    )
  } else if (impl.id === 'livermore') {
    rows.push(warmupGate(index, series.warmup, ['trendPeriod', 'swingLookback', 'consolidationLookback']))
    const trend = series.trend?.[index]
    const slope = series.trendSlope?.[index]
    const trendOk = Number.isFinite(trend) && Number.isFinite(slope) && close > trend && slope > 0
    rows.push(
      gate(
        'uptrend',
        '处于上升趋势',
        Number.isFinite(trend) && Number.isFinite(slope) ? trendOk : null,
        '收盘 > 趋势均线 且 斜率 > 0',
        '收盘 ' + fixed(close, 4) + ' / 均线 ' + fixed(trend, 4) + ' / 斜率 ' + fixed(slope, 4),
        {
          params: ['trendPeriod', 'trendSlopeBars'],
          note: trendOk ? undefined : '趋势过滤未通过；可缩短 trendPeriod，或改用 reversal 关键点类型'
        }
      )
    )
    const level = series.upper?.[index]
    const trigger = params.entryTrigger === 'touch' ? Number(bar.high) : close
    const need = Number.isFinite(atrValue) ? level + params.breakoutAtrMultiple * atrValue : null
    const breakoutOk = Number.isFinite(need) && trigger > need
    rows.push(
      gate('breakout', '穿越关键点', Number.isFinite(need) ? breakoutOk : null, '收盘 > ' + fixed(need, 4), '收盘 ' + fixed(close, 4), {
        params: ['swingLookback', 'breakoutAtrMultiple'],
        gap: Number.isFinite(need) ? round(need - close, 4) : null,
        relax:
          Number.isFinite(need) && Number.isFinite(level) && Number.isFinite(atrValue) && atrValue > 0 && close > level
            ? [{ param: 'breakoutAtrMultiple', value: Math.max(0, round((close - level) / atrValue, 2)), why: '降低穿越幅度要求，当日收盘即可视为突破' }]
            : []
      })
    )
    if (params.requireConsolidation) {
      const box = series.range?.[index]
      const countOk = Boolean(box) && box.count >= params.consolidationMinBars
      rows.push(
        gate('box_count', '整固箱体根数', box ? countOk : null, '≥ ' + params.consolidationMinBars + ' 根', box ? box.count + ' 根' : '—', {
          params: ['consolidationMinBars', 'consolidationLookback'],
          gap: box ? round(params.consolidationMinBars - box.count, 0) : null
        })
      )
      if (box && Number.isFinite(atrValue) && atrValue > 0) {
        const widthN = box.width / atrValue
        const widthOk = widthN <= params.consolidationMaxAtrMultiple
        rows.push(
          gate('box_width', '箱体宽度', widthOk, '≤ ' + params.consolidationMaxAtrMultiple + 'N', fixed(widthN, 2) + 'N', {
            params: ['consolidationMaxAtrMultiple'],
            gap: round(widthN - params.consolidationMaxAtrMultiple, 2),
            relax: !widthOk ? [{ param: 'consolidationMaxAtrMultiple', value: round(widthN, 2), why: '把箱体宽度上限放宽到当日实际宽度' }] : []
          })
        )
      }
    }
    const closePos = closePosOf(bar)
    rows.push(
      gate('close_pos', '收盘位于上沿', closePos >= params.closeUpperFraction, '收盘位置 ≥ ' + params.closeUpperFraction, fixed(closePos, 2), {
        params: ['closeUpperFraction'],
        gap: round(params.closeUpperFraction - closePos, 2),
        relax:
          closePos < params.closeUpperFraction
            ? [{ param: 'closeUpperFraction', value: Math.max(0.5, round(closePos, 2)), why: '把收盘强势线下移到当日收盘位置' }]
            : []
      })
    )
    if (params.volumeConfirm) {
      const ratio = volumeRatio(bar, index, series, 'volBase')
      const volOk = ratio != null && ratio >= params.volumeMultiple
      rows.push(
        gate('volume', '放量确认', ratio == null ? null : volOk, '量比 ≥ ' + params.volumeMultiple, ratio == null ? '—' : '量比 ' + fixed(ratio, 2), {
          params: ['volumeMultiple'],
          gap: ratio == null ? null : round(params.volumeMultiple - ratio, 2),
          relax: !volOk && ratio != null && ratio > 0 ? [{ param: 'volumeMultiple', value: round(ratio, 2), why: '把放量下限降到当日量比' }] : []
        })
      )
    }
    if (params.maxLossPct > 0 && Number.isFinite(atrValue) && atrValue > 0 && close > 0) {
      const lossPct = ((params.stopAtrMultiple * atrValue) / close) * 100
      const ok = lossPct <= params.maxLossPct
      rows.push(
        gate('max_loss', '单笔最大亏损', ok, '止损距离 ≤ ' + params.maxLossPct + '% 价格', fixed(lossPct, 2) + '%', {
          params: ['stopAtrMultiple', 'maxLossPct'],
          gap: round(lossPct - params.maxLossPct, 2),
          relax: !ok
            ? [
                { param: 'stopAtrMultiple', value: round(((params.maxLossPct / 100) * close) / atrValue, 2), why: '收紧止损倍数，使止损距离落在 ' + params.maxLossPct + '% 以内' },
                { param: 'maxLossPct', value: Math.ceil(lossPct), why: '放宽单笔亏损上限到当日止损距离' }
              ]
            : []
        })
      )
    }
  }
  return rows
}

/** Gates that would let an existing position add another unit. */
function addGates(impl, bars, series, index, params, position) {
  if (!position.shares) {
    return [gate('holding', '已有持仓', false, '需要先建仓', '空仓', { note: '加仓只发生在已持仓的标的上' })]
  }
  const bar = bars[index]
  const atrValue = series.atr?.[index]
  const rows = [gate('holding', '已有持仓', true, '持仓 > 0', position.shares + ' 股 / ' + position.units + ' 单位', {})]
  // Only a strategy with a unit cap has anything to check here; without one the
  // row would read "单位数 < undefined", so it is simply omitted.
  if (Number.isFinite(Number(params.maxUnits))) {
    const cap = Number(params.maxUnits)
    rows.push(
      gate('units', '未达最大单位数', position.units < cap, '单位数 < ' + cap, position.units + ' 单位', {
        params: ['maxUnits'],
        relax: position.units >= cap ? [{ param: 'maxUnits', value: position.units + 1, why: '提高最大单位数，允许再金字塔一层' }] : []
      })
    )
  }
  if (!Number.isFinite(atrValue) || !(atrValue > 0)) {
    rows.push(gate('atr', 'ATR 可用', false, 'ATR > 0', fixed(atrValue, 4), { params: ['atrPeriod'] }))
    return rows
  }
  if (impl.id === 'turtle' || impl.id === 'livermore') {
    const level = impl.addLevel(position.lastEntryPrice, atrValue)
    const ok = Number(bar.high) >= level
    rows.push(
      gate('add_level', '价格达到加仓线', ok, '最高 ≥ ' + fixed(level, 4), '最高 ' + fixed(bar.high, 4), {
        params: ['addOnAtrMultiple'],
        gap: round(level - Number(bar.high), 4),
        relax: !ok
          ? [
              {
                param: 'addOnAtrMultiple',
                value: Math.max(0, round((Number(bar.high) - position.lastEntryPrice) / atrValue, 2)),
                why: '缩短加仓间距，让当日最高价触发加仓'
              }
            ]
          : []
      })
    )
  } else {
    rows.push(gate('add_level', '不支持加仓', null, '该策略单笔进出', '—', { note: '这一策略没有金字塔加仓规则' }))
  }
  return rows
}

/** Gates that would close an existing position. */
function exitGates(impl, bars, series, index, params, position) {
  if (!position.shares) {
    return [gate('holding', '已有持仓', false, '需要先建仓', '空仓', { note: '没有持仓时不会触发离场' })]
  }
  const bar = bars[index]
  const close = Number(bar.close)
  const atrValue = series.atr?.[index]
  const rows = [gate('holding', '已有持仓', true, '持仓 > 0', position.shares + ' 股', {})]
  const barsHeld = position.entryIndex == null ? null : index - position.entryIndex
  const highest =
    position.entryIndex == null
      ? null
      : bars.slice(position.entryIndex, index + 1).reduce((max, b) => Math.max(max, Number(b.close) || -Infinity), -Infinity)

  if (impl.id === 'turtle') {
    const level = series.exitChannel?.[index]
    const touch = params.exitTrigger === 'touch' ? Number(bar.low) : close
    const ok = Number.isFinite(level) && touch < level
    rows.push(
      gate('exit_channel', '跌破出场通道', Number.isFinite(level) ? ok : null, '收盘 < ' + fixed(level, 4), '收盘 ' + fixed(close, 4), {
        params: ['exitPeriod', 'exitTrigger'],
        gap: Number.isFinite(level) ? round(close - level, 4) : null
      })
    )
    if (Number.isFinite(atrValue) && atrValue > 0 && position.lastEntryPrice != null) {
      const stop = position.lastEntryPrice - params.stopAtrMultiple * atrValue
      const above = close > stop
      rows.push(
        gate('stop', '止损价未触及', above, '收盘 > ' + fixed(stop, 4), '收盘 ' + fixed(close, 4), {
          params: ['stopAtrMultiple'],
          gap: round(stop - close, 4),
          relax: above
            ? [{ param: 'stopAtrMultiple', value: round((position.lastEntryPrice - close) / atrValue, 2), why: '收紧止损，让止损价抬到当日收盘之上' }]
            : []
        })
      )
    }
  } else if (impl.id === 'trend') {
    const fast = series.fast?.[index]
    const slow = series.slow?.[index]
    const broken = Number.isFinite(fast) && Number.isFinite(slow) && fast < slow
    rows.push(
      gate('cross', '跌破慢线', Number.isFinite(fast) && Number.isFinite(slow) ? broken : null, '快线 < 慢线', '快 ' + fixed(fast, 4) + ' / 慢 ' + fixed(slow, 4), {
        params: ['fastPeriod', 'slowPeriod'],
        gap: Number.isFinite(fast) && Number.isFinite(slow) ? round(slow - fast, 4) : null
      })
    )
    if (params.trailingAtrMultiple > 0 && Number.isFinite(atrValue) && Number.isFinite(highest)) {
      const stop = highest - params.trailingAtrMultiple * atrValue
      const above = close > stop
      rows.push(
        gate('trailing', '移动止损未触及', above, '收盘 > ' + fixed(stop, 4), '收盘 ' + fixed(close, 4) + ' / 最高 ' + fixed(highest, 4), {
          params: ['trailingAtrMultiple'],
          gap: round(stop - close, 4),
          relax: above ? [{ param: 'trailingAtrMultiple', value: round((highest - close) / atrValue, 2), why: '收紧吊灯止损倍数' }] : []
        })
      )
    }
  } else if (impl.id === 'meanrev') {
    if (params.maxHoldBars > 0) {
      const ok = barsHeld != null && barsHeld > params.maxHoldBars
      rows.push(
        gate('time_stop', '时间止损', barsHeld == null ? null : ok, '持有 > ' + params.maxHoldBars + ' 日', barsHeld == null ? '—' : barsHeld + ' 日', {
          params: ['maxHoldBars'],
          gap: barsHeld == null ? null : round(params.maxHoldBars - barsHeld, 0),
          relax: ok ? [] : [{ param: 'maxHoldBars', value: Math.max(0, barsHeld ?? 1), why: '把最长持有压到当前持仓天数，下一根即触发时间止损' }]
        })
      )
    }
    const middle = series.middle?.[index]
    const backAtMean = Number.isFinite(middle) && close >= middle
    rows.push(
      gate('mean', '回到中轨', Number.isFinite(middle) ? backAtMean : null, '收盘 ≥ ' + fixed(middle, 4), '收盘 ' + fixed(close, 4), {
        params: ['bandPeriod'],
        gap: Number.isFinite(middle) ? round(middle - close, 4) : null
      })
    )
    const oscillator = series.rsi?.[index]
    const rsiDone = Number.isFinite(oscillator) && oscillator >= params.rsiExit
    rows.push(
      gate('rsi_exit', 'RSI 到位', Number.isFinite(oscillator) ? rsiDone : null, 'RSI ≥ ' + params.rsiExit, 'RSI ' + fixed(oscillator, 2), {
        params: ['rsiExit'],
        gap: Number.isFinite(oscillator) ? round(params.rsiExit - oscillator, 2) : null,
        relax: rsiDone ? [] : [{ param: 'rsiExit', value: Math.max(50, Math.floor(oscillator ?? 50)), why: '把 RSI 出场阈值降到当日水平' }]
      })
    )
  } else if (impl.id === 'vsa') {
    if (params.exitAtrMultiple > 0 && Number.isFinite(atrValue) && Number.isFinite(highest)) {
      const stop = highest - params.exitAtrMultiple * atrValue
      const above = close > stop
      rows.push(
        gate('trailing', '移动止损未触及', above, '收盘 > ' + fixed(stop, 4), '收盘 ' + fixed(close, 4) + ' / 最高 ' + fixed(highest, 4), {
          params: ['exitAtrMultiple'],
          gap: round(stop - close, 4),
          relax: above ? [{ param: 'exitAtrMultiple', value: round((highest - close) / atrValue, 2), why: '收紧移动止盈倍数' }] : []
        })
      )
    }
    rows.push(
      gate('min_hold', '最短持有', barsHeld != null && barsHeld > params.minHoldBars, '持有 > ' + params.minHoldBars + ' 日', barsHeld == null ? '—' : barsHeld + ' 日', {
        params: ['minHoldBars'],
        relax:
          barsHeld != null && barsHeld <= params.minHoldBars
            ? [{ param: 'minHoldBars', value: Math.max(0, barsHeld - 1), why: '缩短最短持有，让分布类离场立刻生效' }]
            : []
      })
    )
  } else if (impl.id === 'high52') {
    const ma = series.exitMa?.[index]
    const broken = Number.isFinite(ma) && close < ma
    rows.push(
      gate('exit_ma', '跌破离场均线', Number.isFinite(ma) ? broken : null, '收盘 < ' + fixed(ma, 4), '收盘 ' + fixed(close, 4), {
        params: ['exitMaPeriod'],
        gap: Number.isFinite(ma) ? round(close - ma, 4) : null
      })
    )
    if (params.trailingAtrMultiple > 0 && Number.isFinite(atrValue) && Number.isFinite(highest)) {
      const stop = highest - params.trailingAtrMultiple * atrValue
      const above = close > stop
      rows.push(
        gate('trailing', '移动止损未触及', above, '收盘 > ' + fixed(stop, 4), '收盘 ' + fixed(close, 4) + ' / 最高 ' + fixed(highest, 4), {
          params: ['trailingAtrMultiple'],
          gap: round(stop - close, 4),
          relax: above ? [{ param: 'trailingAtrMultiple', value: round((highest - close) / atrValue, 2), why: '收紧吊灯止损倍数' }] : []
        })
      )
    }
  } else if (impl.id === 'vcp') {
    const ma = series.exitMa?.[index]
    const broken = Number.isFinite(ma) && close < ma
    rows.push(
      gate('exit_ma', '跌破离场均线', Number.isFinite(ma) ? broken : null, '收盘 < ' + fixed(ma, 4), '收盘 ' + fixed(close, 4), {
        params: ['exitMaPeriod'],
        gap: Number.isFinite(ma) ? round(close - ma, 4) : null
      })
    )
    // The final contraction's low is the pattern's invalidation level: once it
    // breaks, the base that justified the entry no longer exists.
    const entryIndex = position.entryIndex
    const entryContractions = entryIndex == null ? [] : contractionsAt(series.pivots ?? [], entryIndex, params)
    const floor = entryContractions.length ? entryContractions[entryContractions.length - 1].low : null
    rows.push(
      gate('base_low', '最后一次收缩低点', floor == null ? null : close < floor, '收盘 < ' + fixed(floor, 4), '收盘 ' + fixed(close, 4), {
        params: ['reversalPct', 'baseLookback'],
        gap: floor == null ? null : round(close - floor, 4)
      })
    )
    if (params.trailingAtrMultiple > 0 && Number.isFinite(atrValue) && Number.isFinite(highest)) {
      const stop = highest - params.trailingAtrMultiple * atrValue
      const above = close > stop
      rows.push(
        gate('trailing', '移动止损未触及', above, '收盘 > ' + fixed(stop, 4), '收盘 ' + fixed(close, 4) + ' / 最高 ' + fixed(highest, 4), {
          params: ['trailingAtrMultiple'],
          gap: round(stop - close, 4),
          relax: above ? [{ param: 'trailingAtrMultiple', value: round((highest - close) / atrValue, 2), why: '收紧吊灯止损倍数' }] : []
        })
      )
    }
  } else if (impl.id === 'livermore') {
    const keyPoint = position.entryIndex == null ? null : series.exitLow?.[position.entryIndex]
    rows.push(
      gate('key_point', '跌破出场关键点', keyPoint == null ? null : close < keyPoint, '收盘 < ' + fixed(keyPoint, 4), '收盘 ' + fixed(close, 4), {
        params: ['exitBreakLookback', 'exitOnKeyPointBreak'],
        gap: keyPoint == null ? null : round(close - keyPoint, 4)
      })
    )
    if (params.trailingAtrMultiple > 0 && Number.isFinite(atrValue) && Number.isFinite(highest)) {
      const stop = highest - params.trailingAtrMultiple * atrValue
      const above = close > stop
      rows.push(
        gate('trailing', '移动止损未触及', above, '收盘 > ' + fixed(stop, 4), '收盘 ' + fixed(close, 4) + ' / 最高 ' + fixed(highest, 4), {
          params: ['trailingAtrMultiple'],
          gap: round(stop - close, 4),
          relax: above ? [{ param: 'trailingAtrMultiple', value: round((highest - close) / atrValue, 2), why: '收紧移动止盈倍数' }] : []
        })
      )
    }
    if (params.maxHoldBars > 0) {
      const ok = barsHeld != null && barsHeld >= params.maxHoldBars
      rows.push(
        gate('time_stop', '时间止损', barsHeld == null ? null : ok, '持有 ≥ ' + params.maxHoldBars + ' 日且浮盈不足', barsHeld == null ? '—' : barsHeld + ' 日', {
          params: ['maxHoldBars'],
          gap: barsHeld == null ? null : round(params.maxHoldBars - barsHeld, 0),
          relax: ok ? [] : [{ param: 'maxHoldBars', value: Math.max(0, barsHeld ?? 1), why: '把最长持有压到当前持仓天数' }]
        })
      )
    }
  }
  return rows
}

/**
 * Judge one strategy's gate rows for the expected action. "hold" means "no
 * entry signal", so it is satisfied exactly when no entry gate fires.
 * @param {'buy'|'add'|'exit'|'hold'} action
 * @param {Array<any>} gates
 */
export function judgeGates(action, gates) {
  const total = gates.length
  const passed = gates.filter((gate) => gate.satisfied === true).length
  if (total === 0) return { satisfied: false, passed: 0, total }
  return { satisfied: action === 'hold' ? passed === 0 : passed === total, passed, total }
}

/**
 * The gates the expected action has to pass on the reference bar. "hold" is
 * judged with the entry gates and expects them NOT to fire.
 */
function planGates({ expected, impl, bars, series, index, params, position }) {
  const gates =
    expected === 'add'
      ? addGates(impl, bars, series, index, params, position)
      : expected === 'exit'
        ? exitGates(impl, bars, series, index, params, position)
        : entryGates(impl, bars, series, index, params)
  return { action: expected, label: ACTION_LABELS[expected], gates }
}

/** Empty position row, used when a strategy could not be evaluated. */
function emptyPosition() {
  return { shares: 0, units: 0, entryDate: null, entryPrice: null, barsHeld: null }
}

/** Shift a YYYY-MM-DD day back by whole years (UTC, so no DST surprises). */
export function shiftYears(text, years) {
  const [year, month, day] = String(text).split('-').map(Number)
  const ms = Date.UTC(year, month - 1, day) - years * 365.25 * 86400000
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * Diagnose ONE reference date for ONE expected action: every strategy is
 * evaluated on the same bar, each reporting its key indicator values next to the
 * threshold the rule demands, plus whether the action would fire.
 *
 * The window is derived, not user-supplied: the reference date is the last bar,
 * and lookbackYears of history sits behind it so warm-up and position state are
 * real. Only bars up to the reference date are replayed, so a diagnosis can never
 * leak future prices.
 *
 * @param {{
 *   ticker: string, date: string, action?: string, strategy?: string, params?: any,
 *   capital?: number, config: any, lookbackYears?: number
 * }} options
 */
export async function explainWindow({ ticker, date, action = 'buy', strategy, params, capital, config, lookbackYears }) {
  const expected = normalizeAction(action)
  const wanted = String(date ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(wanted)) throw new Error('date must be YYYY-MM-DD, got ' + JSON.stringify(date))
  const years = Math.max(1, Number(lookbackYears ?? config?.strategy?.explain?.lookbackYears ?? 2))
  const start = shiftYears(wanted, years)
  const backtest = config?.strategy?.backtest ?? {}
  const configured = config?.strategy?.strategies ?? {}
  const initialCapital = Number(capital) > 0 ? Number(capital) : Number(backtest.defaultCapital ?? 1000000)
  const costs = {
    commissionBps: backtest.commissionBps,
    minCommission: backtest.minCommission,
    slippageBps: backtest.slippageBps,
    stampDutyBps: backtest.stampDutyBps
  }

  const kline = await loadKline({ ticker, start, end: wanted, config, force: false })
  const bars = kline.bars ?? []
  if (!bars.length) throw new Error('no bars for ' + ticker + ' up to ' + wanted)
  if (String(bars[0].date) > wanted) {
    throw new Error('date ' + wanted + ' is before the first available bar (' + bars[0].date + ')')
  }
  // Reference bar: the last bar on or before the requested date, so a holiday or
  // weekend falls back to the previous trading day instead of failing.
  const index = bars.length - 1
  const scoped = bars.slice(0, index + 1)
  const lotSize = Number(backtest.lotSize?.[kline.market] ?? 1)

  const targetId = String(strategy ?? 'turtle').trim().toLowerCase()
  const targetSpec = getStrategy(targetId)
  const targetParams = targetSpec.normalizeParams({ ...(configured[targetId]?.params ?? {}), ...(params ?? {}) })

  // Every enabled strategy is judged on the same bar, so the comparison table is
  // apples-to-apples. The target strategy always runs, even when config disables it.
  const rows = []
  for (const meta of listStrategies()) {
    if (configured[meta.id]?.enabled === false && meta.id !== targetId) continue
    const target = meta.id === targetId
    try {
      const spec = target ? targetSpec : getStrategy(meta.id)
      const runParams = target ? targetParams : spec.normalizeParams(configured[meta.id]?.params ?? {})
      const impl = spec.create(runParams)
      const series = impl.prepare(scoped)
      const simulation = simulate({
        bars: scoped,
        strategy: impl,
        capital: initialCapital,
        costs,
        lotSize,
        market: kline.market,
        fillModel: backtest.fillModel ?? 'next_open'
      })
      const position = rebuildPosition(simulation.fills ?? [])
      const plan = planGates({ expected, impl, bars: scoped, series, index, params: runParams, position })
      rows.push({
        id: meta.id,
        name: meta.name,
        description: spec.description,
        target,
        params: runParams,
        indicators: snapshotRows(impl, scoped, series, index, runParams),
        gates: plan.gates,
        verdict: judgeGates(expected, plan.gates),
        position: {
          shares: position.shares,
          units: position.units,
          entryDate: position.entryDate,
          entryPrice: position.lastEntryPrice,
          barsHeld: position.entryIndex == null ? null : index - position.entryIndex
        },
        error: null
      })
    } catch (err) {
      rows.push({
        id: meta.id,
        name: meta.name,
        description: '',
        target,
        params: null,
        indicators: [],
        gates: [],
        verdict: { satisfied: false, passed: 0, total: 0 },
        position: emptyPosition(),
        error: String(err?.message ?? err).split('\n')[0]
      })
    }
  }

  return {
    ticker: kline.ticker,
    market: kline.market,
    ktype: kline.ktype,
    autype: kline.autype,
    action: expected,
    date: { requested: wanted, resolved: String(scoped[index].date) },
    window: {
      start,
      end: String(scoped[index].date),
      barCount: scoped.length,
      refDate: String(scoped[index].date),
      refIndex: index,
      refIndexFromEnd: scoped.length - 1 - index,
      lookbackYears: years
    },
    strategy: { id: targetId, name: targetSpec.name, description: targetSpec.description, params: targetParams },
    strategies: rows,
    warnings: [...new Set(kline.warnings ?? [])]
  }
}
