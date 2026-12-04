/**
 * Trading-strategy engine (RANK 3): strategy catalog.
 *
 * Exposes the available rule sets, their tunable parameter metadata (so the
 * facade and Markdown renderer can explain every knob) and a stable parameter
 * hash used for backtest reuse. Adding a strategy means adding one entry here
 * plus a rules module next to `turtle.js`.
 * @module lib/strategy/engine/registry
 */
import { createHash } from 'node:crypto'
import { createTurtle, normalizeTurtleParams, TURTLE_DEFAULTS } from './turtle.js'
import { createVsa, normalizeVsaParams, VSA_DEFAULTS } from './vsa.js'

export const ENGINE_VERSION = 1

/** Parameter metadata for forms, tool descriptions and docs. */
const TURTLE_PARAM_SPECS = [
  { key: 'entryPeriod', label: '入场通道周期（日）', type: 'int', min: 2, max: 250, default: TURTLE_DEFAULTS.entryPeriod },
  { key: 'exitPeriod', label: '出场通道周期（日）', type: 'int', min: 2, max: 250, default: TURTLE_DEFAULTS.exitPeriod },
  { key: 'atrPeriod', label: 'ATR 周期（日）', type: 'int', min: 2, max: 250, default: TURTLE_DEFAULTS.atrPeriod },
  { key: 'atrMethod', label: 'ATR 算法', type: 'enum', options: ['wilder', 'sma'], default: TURTLE_DEFAULTS.atrMethod },
  {
    key: 'stopAtrMultiple',
    label: '止损距离（N 的倍数）',
    type: 'number',
    min: 0.1,
    max: 20,
    default: TURTLE_DEFAULTS.stopAtrMultiple
  },
  { key: 'riskPerUnitPct', label: '每单位风险占净值（%）', type: 'number', min: 0.01, max: 25, default: TURTLE_DEFAULTS.riskPerUnitPct },
  { key: 'maxUnits', label: '最大加仓单位数', type: 'int', min: 1, max: 20, default: TURTLE_DEFAULTS.maxUnits },
  {
    key: 'addOnAtrMultiple',
    label: '加仓间距（N 的倍数）',
    type: 'number',
    min: 0,
    max: 10,
    default: TURTLE_DEFAULTS.addOnAtrMultiple
  },
  { key: 'stopMode', label: '止损基准', type: 'enum', options: ['last_entry', 'per_unit'], default: TURTLE_DEFAULTS.stopMode },
  { key: 'entryTrigger', label: '入场触发', type: 'enum', options: ['close', 'touch'], default: TURTLE_DEFAULTS.entryTrigger },
  { key: 'exitTrigger', label: '出场触发', type: 'enum', options: ['close', 'touch'], default: TURTLE_DEFAULTS.exitTrigger },
  { key: 'volumeConfirm', label: '要求量能确认', type: 'bool', default: TURTLE_DEFAULTS.volumeConfirm },
  {
    key: 'volumePeriod',
    label: '量能均线周期（日）',
    type: 'int',
    min: 2,
    max: 250,
    default: TURTLE_DEFAULTS.volumePeriod
  },
  {
    key: 'volumeMultiple',
    label: '突破放量下限（量比）',
    type: 'number',
    min: 0.1,
    max: 10,
    default: TURTLE_DEFAULTS.volumeMultiple
  },
  { key: 'allowShort', label: '允许做空（首期未实现）', type: 'bool', default: TURTLE_DEFAULTS.allowShort },
  { key: 'system2.enabled', label: '启用系统2（55/20）', type: 'bool', default: false },
  { key: 'system2.entryPeriod', label: '系统2 入场周期', type: 'int', min: 2, max: 500, default: 55 },
  { key: 'system2.exitPeriod', label: '系统2 出场周期', type: 'int', min: 2, max: 500, default: 20 }
]

const VSA_PARAM_SPECS = [
  { key: 'atrPeriod', label: 'ATR 周期（日）', type: 'int', min: 2, max: 250, default: VSA_DEFAULTS.atrPeriod },
  { key: 'atrMethod', label: 'ATR 算法', type: 'enum', options: ['wilder', 'sma'], default: VSA_DEFAULTS.atrMethod },
  { key: 'spreadPeriod', label: '均幅周期（日）', type: 'int', min: 2, max: 250, default: VSA_DEFAULTS.spreadPeriod },
  { key: 'volumePeriod', label: '均量周期（日）', type: 'int', min: 2, max: 250, default: VSA_DEFAULTS.volumePeriod },
  { key: 'closeLookback', label: '高低点回看周期（日）', type: 'int', min: 5, max: 250, default: VSA_DEFAULTS.closeLookback },
  { key: 'trendPeriod', label: '趋势过滤均线（日）', type: 'int', min: 2, max: 500, default: VSA_DEFAULTS.trendPeriod },
  { key: 'entries', label: '入场信号类型', type: 'enum', options: ['either', 'test', 'stopping'], default: VSA_DEFAULTS.entries },
  {
    key: 'narrowSpreadRatio',
    label: '窄幅判定（相对均幅）',
    type: 'number',
    min: 0.1,
    max: 2,
    default: VSA_DEFAULTS.narrowSpreadRatio
  },
  {
    key: 'wideSpreadMultiple',
    label: '宽幅判定（相对均幅）',
    type: 'number',
    min: 0.5,
    max: 10,
    default: VSA_DEFAULTS.wideSpreadMultiple
  },
  {
    key: 'noSupplyVolumeRatio',
    label: '缩量判定（相对均量）',
    type: 'number',
    min: 0.05,
    max: 2,
    default: VSA_DEFAULTS.noSupplyVolumeRatio
  },
  {
    key: 'ultraVolumeMultiple',
    label: '超量判定（相对均量）',
    type: 'number',
    min: 0.5,
    max: 10,
    default: VSA_DEFAULTS.ultraVolumeMultiple
  },
  {
    key: 'closeUpperFraction',
    label: '收盘强势线（区间上部）',
    type: 'number',
    min: 0.3,
    max: 1,
    default: VSA_DEFAULTS.closeUpperFraction
  },
  {
    key: 'closeLowerFraction',
    label: '收盘弱势线（区间下部）',
    type: 'number',
    min: 0,
    max: 0.7,
    default: VSA_DEFAULTS.closeLowerFraction
  },
  { key: 'testTolerancePct', label: '测试低点容差（%）', type: 'number', min: 0, max: 10, default: VSA_DEFAULTS.testTolerancePct },
  { key: 'requireSupportTouch', label: '要求回测前低', type: 'bool', default: VSA_DEFAULTS.requireSupportTouch },
  { key: 'requireTrend', label: '要求处在上行趋势', type: 'bool', default: VSA_DEFAULTS.requireTrend },
  { key: 'stopAtrMultiple', label: 'ATR 兜底止损（N 的倍数）', type: 'number', min: 0.1, max: 20, default: VSA_DEFAULTS.stopAtrMultiple },
  { key: 'stopBufferAtr', label: '信号低点下方缓冲（N）', type: 'number', min: 0, max: 10, default: VSA_DEFAULTS.stopBufferAtr },
  { key: 'riskCapAtrMultiple', label: '止损最大风险距离（N）', type: 'number', min: 0, max: 20, default: VSA_DEFAULTS.riskCapAtrMultiple },
  { key: 'riskPerUnitPct', label: '单笔风险占净值（%）', type: 'number', min: 0.01, max: 25, default: VSA_DEFAULTS.riskPerUnitPct },
  { key: 'maxPositionPct', label: '最大仓位占净值（%）', type: 'number', min: 1, max: 100, default: VSA_DEFAULTS.maxPositionPct },
  { key: 'exitAtrMultiple', label: '移动止盈回撤（N 的倍数）', type: 'number', min: 0, max: 20, default: VSA_DEFAULTS.exitAtrMultiple },
  { key: 'exitOnNoDemand', label: '无量上涨离场（No Demand）', type: 'bool', default: VSA_DEFAULTS.exitOnNoDemand },
  { key: 'exitOnUpthrust', label: '上冲回落离场（Upthrust）', type: 'bool', default: VSA_DEFAULTS.exitOnUpthrust },
  { key: 'upthrustVolumeRatio', label: '上冲回落放量下限（量比）', type: 'number', min: 0.5, max: 10, default: VSA_DEFAULTS.upthrustVolumeRatio },
  { key: 'exitOnClimax', label: '买入高潮离场（Buying Climax）', type: 'bool', default: VSA_DEFAULTS.exitOnClimax },
  { key: 'minHoldBars', label: 'VSA 离场最短持有（日）', type: 'int', min: 0, max: 60, default: VSA_DEFAULTS.minHoldBars }
]

const STRATEGIES = {
  turtle: {
    id: 'turtle',
    name: '海龟交易法',
    description: '唐奇安通道突破入场 + ATR 风险头寸 + 2N 止损 + 0.5N 金字塔加仓，首期仅多头、系统1（20/10）。',
    defaults: TURTLE_DEFAULTS,
    normalizeParams: normalizeTurtleParams,
    create: createTurtle,
    paramSpecs: TURTLE_PARAM_SPECS
  },
  vsa: {
    id: 'vsa',
    name: 'VSA 量价分析',
    description: '逐根判定价差/收盘位置/量比：低量回测前低（Test）或放量止跌（Stopping Volume）入场，无量上涨、上冲回落、买入高潮或 ATR 移动止盈离场，多头单笔。',
    defaults: VSA_DEFAULTS,
    normalizeParams: normalizeVsaParams,
    create: createVsa,
    paramSpecs: VSA_PARAM_SPECS
  }
}

/** @returns {Array<{id:string,name:string,description:string,defaults:any,paramSpecs:any[]}>} */
export function listStrategies() {
  return Object.values(STRATEGIES).map(({ id, name, description, defaults, paramSpecs }) => ({
    id,
    name,
    description,
    defaults,
    paramSpecs
  }))
}

/**
 * @param {string} id
 * @returns {typeof STRATEGIES.turtle}
 */
export function getStrategy(id) {
  const strategy = STRATEGIES[String(id ?? '').trim().toLowerCase()]
  if (!strategy) {
    throw new Error(`unknown strategy "${id}"; available: ${Object.keys(STRATEGIES).join(', ')}`)
  }
  return strategy
}

/**
 * Validate parameters for a strategy and return the normalized object.
 * @param {string} id @param {any} raw
 */
export function validateParams(id, raw = {}) {
  return getStrategy(id).normalizeParams(raw ?? {})
}

/** Deterministic JSON: object keys sorted, arrays kept in order. @param {any} value */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Stable SHA-256 over the normalized parameters; two runs with the same params
 * share a hash regardless of key order.
 * @param {any} params
 */
export function hashParams(params) {
  return createHash('sha256').update(canonicalJson(params)).digest('hex')
}
