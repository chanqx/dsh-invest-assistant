/**
 * Trading-strategy engine (L3 domain): strategy catalog.
 *
 * Exposes the available rule sets, their tunable parameter metadata (so the
 * facade and Markdown renderer can explain every knob) and a stable parameter
 * hash used for backtest reuse. Adding a strategy means adding one entry here
 * plus a rules module next to `turtle.js`.
 * @module lib/domain/strategy/registry
 */
import { createHash } from 'node:crypto'
import { createHigh52, HIGH52_DEFAULTS, normalizeHigh52Params } from './high52.js'
import { createLivermore, LIVERMORE_DEFAULTS, normalizeLivermoreParams } from './livermore.js'
import { createMeanrev, MEANREV_DEFAULTS, normalizeMeanrevParams } from './meanrev.js'
import { createTrend, normalizeTrendParams, TREND_DEFAULTS } from './trend.js'
import { createTurtle, normalizeTurtleParams, TURTLE_DEFAULTS } from './turtle.js'
import { createVcp, normalizeVcpParams, VCP_DEFAULTS } from './vcp.js'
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
  {
    key: 'volTargetPct',
    label: '波动率目标（年化 %，0=关闭）',
    type: 'number',
    min: 0,
    max: 100,
    default: TURTLE_DEFAULTS.volTargetPct
  },
  { key: 'maxPositionPct', label: '单标的最大仓位（%）', type: 'number', min: 1, max: 100, default: TURTLE_DEFAULTS.maxPositionPct },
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
  {
    key: 'volTargetPct',
    label: '波动率目标（年化 %，0=关闭）',
    type: 'number',
    min: 0,
    max: 100,
    default: VSA_DEFAULTS.volTargetPct
  },
  { key: 'exitOnNoDemand', label: '无量上涨离场（No Demand）', type: 'bool', default: VSA_DEFAULTS.exitOnNoDemand },
  { key: 'exitOnUpthrust', label: '上冲回落离场（Upthrust）', type: 'bool', default: VSA_DEFAULTS.exitOnUpthrust },
  { key: 'upthrustVolumeRatio', label: '上冲回落放量下限（量比）', type: 'number', min: 0.5, max: 10, default: VSA_DEFAULTS.upthrustVolumeRatio },
  { key: 'exitOnClimax', label: '买入高潮离场（Buying Climax）', type: 'bool', default: VSA_DEFAULTS.exitOnClimax },
  { key: 'minHoldBars', label: 'VSA 离场最短持有（日）', type: 'int', min: 0, max: 60, default: VSA_DEFAULTS.minHoldBars }
]

const TREND_PARAM_SPECS = [
  { key: 'mode', label: '趋势判定方式', type: 'enum', options: ['dual_ma', 'tsmom', 'both'], default: TREND_DEFAULTS.mode },
  { key: 'fastPeriod', label: '快均线周期（日）', type: 'int', min: 2, max: 500, default: TREND_DEFAULTS.fastPeriod },
  { key: 'slowPeriod', label: '慢均线周期（日）', type: 'int', min: 2, max: 500, default: TREND_DEFAULTS.slowPeriod },
  { key: 'tsmomPeriod', label: '动量回看周期（日）', type: 'int', min: 2, max: 500, default: TREND_DEFAULTS.tsmomPeriod },
  { key: 'atrPeriod', label: 'ATR 周期（日）', type: 'int', min: 2, max: 250, default: TREND_DEFAULTS.atrPeriod },
  { key: 'atrMethod', label: 'ATR 算法', type: 'enum', options: ['wilder', 'sma'], default: TREND_DEFAULTS.atrMethod },
  { key: 'stopAtrMultiple', label: '止损距离（N 的倍数）', type: 'number', min: 0.1, max: 20, default: TREND_DEFAULTS.stopAtrMultiple },
  {
    key: 'trailingAtrMultiple',
    label: '吊灯移动止损（N 的倍数，0=关闭）',
    type: 'number',
    min: 0,
    max: 20,
    default: TREND_DEFAULTS.trailingAtrMultiple
  },
  { key: 'riskPerUnitPct', label: '单笔风险占净值（%）', type: 'number', min: 0.01, max: 25, default: TREND_DEFAULTS.riskPerUnitPct },
  { key: 'maxPositionPct', label: '最大仓位占净值（%）', type: 'number', min: 1, max: 100, default: TREND_DEFAULTS.maxPositionPct }
]

const MEANREV_PARAM_SPECS = [
  { key: 'mode', label: '入场信号类型', type: 'enum', options: ['either', 'bollinger', 'rsi2'], default: MEANREV_DEFAULTS.mode },
  { key: 'bandPeriod', label: '布林带周期（日）', type: 'int', min: 2, max: 250, default: MEANREV_DEFAULTS.bandPeriod },
  { key: 'bandMultiple', label: '布林带标准差倍数', type: 'number', min: 0.1, max: 10, default: MEANREV_DEFAULTS.bandMultiple },
  { key: 'rsiPeriod', label: 'RSI 周期（日）', type: 'int', min: 1, max: 250, default: MEANREV_DEFAULTS.rsiPeriod },
  { key: 'rsiEntry', label: '入场 RSI 上限', type: 'number', min: 1, max: 50, default: MEANREV_DEFAULTS.rsiEntry },
  { key: 'rsiExit', label: '出场 RSI 下限', type: 'number', min: 50, max: 99, default: MEANREV_DEFAULTS.rsiExit },
  { key: 'exitMode', label: '出场判定', type: 'enum', options: ['middle', 'opposite', 'either'], default: MEANREV_DEFAULTS.exitMode },
  { key: 'maxHoldBars', label: '最长持有（日，0=不限）', type: 'int', min: 0, max: 250, default: MEANREV_DEFAULTS.maxHoldBars },
  { key: 'trendPeriod', label: '趋势过滤均线（日）', type: 'int', min: 2, max: 500, default: MEANREV_DEFAULTS.trendPeriod },
  { key: 'requireUptrend', label: '要求处在上行趋势', type: 'bool', default: MEANREV_DEFAULTS.requireUptrend },
  { key: 'atrPeriod', label: 'ATR 周期（日）', type: 'int', min: 2, max: 250, default: MEANREV_DEFAULTS.atrPeriod },
  { key: 'atrMethod', label: 'ATR 算法', type: 'enum', options: ['wilder', 'sma'], default: MEANREV_DEFAULTS.atrMethod },
  {
    key: 'stopAtrMultiple',
    label: '灾难止损距离（N 的倍数）',
    type: 'number',
    min: 0.1,
    max: 20,
    default: MEANREV_DEFAULTS.stopAtrMultiple
  },
  { key: 'riskPerUnitPct', label: '单笔风险占净值（%）', type: 'number', min: 0.01, max: 25, default: MEANREV_DEFAULTS.riskPerUnitPct },
  { key: 'maxPositionPct', label: '最大仓位占净值（%）', type: 'number', min: 1, max: 100, default: MEANREV_DEFAULTS.maxPositionPct }
]

const LIVERMORE_PARAM_SPECS = [
  { key: 'trendPeriod', label: '趋势均线周期（日）', type: 'int', min: 2, max: 500, default: LIVERMORE_DEFAULTS.trendPeriod },
  { key: 'trendSlopeBars', label: '趋势斜率回看（日）', type: 'int', min: 1, max: 120, default: LIVERMORE_DEFAULTS.trendSlopeBars },
  { key: 'swingLookback', label: '关键点回看周期（日）', type: 'int', min: 5, max: 250, default: LIVERMORE_DEFAULTS.swingLookback },
  {
    key: 'consolidationLookback',
    label: '整固箱体回看周期（日）',
    type: 'int',
    min: 5,
    max: 250,
    default: LIVERMORE_DEFAULTS.consolidationLookback
  },
  {
    key: 'consolidationMinBars',
    label: '整固最少根数（日）',
    type: 'int',
    min: 1,
    max: 250,
    default: LIVERMORE_DEFAULTS.consolidationMinBars
  },
  { key: 'atrPeriod', label: 'ATR 周期（日）', type: 'int', min: 2, max: 250, default: LIVERMORE_DEFAULTS.atrPeriod },
  { key: 'atrMethod', label: 'ATR 算法', type: 'enum', options: ['wilder', 'sma'], default: LIVERMORE_DEFAULTS.atrMethod },
  {
    key: 'entries',
    label: '关键点类型',
    type: 'enum',
    options: ['continuation', 'reversal', 'either'],
    default: LIVERMORE_DEFAULTS.entries
  },
  { key: 'entryTrigger', label: '突破判定', type: 'enum', options: ['close', 'touch'], default: LIVERMORE_DEFAULTS.entryTrigger },
  {
    key: 'breakoutAtrMultiple',
    label: '穿越幅度（N 的倍数）',
    type: 'number',
    min: 0,
    max: 5,
    default: LIVERMORE_DEFAULTS.breakoutAtrMultiple
  },
  {
    key: 'closeUpperFraction',
    label: '收盘位于区间上沿比例',
    type: 'number',
    min: 0.5,
    max: 1,
    default: LIVERMORE_DEFAULTS.closeUpperFraction
  },
  { key: 'volumeConfirm', label: '要求放量确认', type: 'bool', default: LIVERMORE_DEFAULTS.volumeConfirm },
  { key: 'volumePeriod', label: '量比基准周期（日）', type: 'int', min: 2, max: 250, default: LIVERMORE_DEFAULTS.volumePeriod },
  { key: 'volumeMultiple', label: '放量倍数', type: 'number', min: 0.1, max: 10, default: LIVERMORE_DEFAULTS.volumeMultiple },
  { key: 'confirmBars', label: '确认根数（日）', type: 'int', min: 1, max: 10, default: LIVERMORE_DEFAULTS.confirmBars },
  { key: 'requireConsolidation', label: '要求整固箱体', type: 'bool', default: LIVERMORE_DEFAULTS.requireConsolidation },
  {
    key: 'consolidationMaxAtrMultiple',
    label: '箱体最大宽度（N 的倍数）',
    type: 'number',
    min: 0.5,
    max: 20,
    default: LIVERMORE_DEFAULTS.consolidationMaxAtrMultiple
  },
  {
    key: 'reversalLookback',
    label: '反转关键点回看周期（日）',
    type: 'int',
    min: 5,
    max: 250,
    default: LIVERMORE_DEFAULTS.reversalLookback
  },
  {
    key: 'riskPerUnitPct',
    label: '单单位风险占净值（%）',
    type: 'number',
    min: 0.01,
    max: 25,
    default: LIVERMORE_DEFAULTS.riskPerUnitPct
  },
  {
    key: 'maxPositionPct',
    label: '最大仓位占净值（%）',
    type: 'number',
    min: 1,
    max: 100,
    default: LIVERMORE_DEFAULTS.maxPositionPct
  },
  { key: 'maxUnits', label: '最多单位数', type: 'int', min: 1, max: 20, default: LIVERMORE_DEFAULTS.maxUnits },
  {
    key: 'probeFraction',
    label: '试探仓占满仓规模比例',
    type: 'number',
    min: 0.1,
    max: 1,
    default: LIVERMORE_DEFAULTS.probeFraction
  },
  {
    key: 'addOnAtrMultiple',
    label: '加仓间距（N 的倍数）',
    type: 'number',
    min: 0.1,
    max: 10,
    default: LIVERMORE_DEFAULTS.addOnAtrMultiple
  },
  { key: 'addScale', label: '加仓规模衰减系数', type: 'number', min: 0.1, max: 1, default: LIVERMORE_DEFAULTS.addScale },
  {
    key: 'stopAtrMultiple',
    label: '止损距离（N 的倍数）',
    type: 'number',
    min: 0.1,
    max: 20,
    default: LIVERMORE_DEFAULTS.stopAtrMultiple
  },
  { key: 'maxLossPct', label: '单笔最大亏损（%，0=不限）', type: 'number', min: 0, max: 50, default: LIVERMORE_DEFAULTS.maxLossPct },
  {
    key: 'stopMode',
    label: '止损锚定方式',
    type: 'enum',
    options: ['last_entry', 'first_entry'],
    default: LIVERMORE_DEFAULTS.stopMode
  },
  {
    key: 'volTargetPct',
    label: '波动率目标（%，0=按风险预算）',
    type: 'number',
    min: 0,
    max: 100,
    default: LIVERMORE_DEFAULTS.volTargetPct
  },
  { key: 'exitOnKeyPointBreak', label: '跌破出场关键点离场', type: 'bool', default: LIVERMORE_DEFAULTS.exitOnKeyPointBreak },
  {
    key: 'exitBreakLookback',
    label: '出场关键点回看周期（日）',
    type: 'int',
    min: 3,
    max: 250,
    default: LIVERMORE_DEFAULTS.exitBreakLookback
  },
  { key: 'exitOnTrendBreak', label: '跌破趋势均线离场', type: 'bool', default: LIVERMORE_DEFAULTS.exitOnTrendBreak },
  {
    key: 'trailingAtrMultiple',
    label: '移动止盈距离（N 的倍数，0=关闭）',
    type: 'number',
    min: 0,
    max: 20,
    default: LIVERMORE_DEFAULTS.trailingAtrMultiple
  },
  { key: 'maxHoldBars', label: '最长持有（日，0=不限）', type: 'int', min: 0, max: 250, default: LIVERMORE_DEFAULTS.maxHoldBars },
  {
    key: 'timeStopMinGainAtr',
    label: '时间止损最小浮盈（N 的倍数）',
    type: 'number',
    min: 0,
    max: 20,
    default: LIVERMORE_DEFAULTS.timeStopMinGainAtr
  },
  {
    key: 'extensionAtrMultiple',
    label: '过度延伸离场（N 的倍数，0=关闭）',
    type: 'number',
    min: 0,
    max: 20,
    default: LIVERMORE_DEFAULTS.extensionAtrMultiple
  }
]

const HIGH52_PARAM_SPECS = [
  {
    key: 'lookbackPeriod',
    label: '新高回看周期（日）',
    type: 'int',
    min: 3,
    max: 500,
    default: HIGH52_DEFAULTS.lookbackPeriod
  },
  { key: 'exitMaPeriod', label: '离场均线周期（日）', type: 'int', min: 2, max: 250, default: HIGH52_DEFAULTS.exitMaPeriod },
  { key: 'requireMomentum', label: '同时要求动量为正', type: 'bool', default: HIGH52_DEFAULTS.requireMomentum },
  { key: 'tsmomPeriod', label: '动量回看周期（日）', type: 'int', min: 2, max: 500, default: HIGH52_DEFAULTS.tsmomPeriod },
  { key: 'atrPeriod', label: 'ATR 周期（日）', type: 'int', min: 2, max: 250, default: HIGH52_DEFAULTS.atrPeriod },
  { key: 'atrMethod', label: 'ATR 算法', type: 'enum', options: ['wilder', 'sma'], default: HIGH52_DEFAULTS.atrMethod },
  {
    key: 'stopAtrMultiple',
    label: '止损距离（N 的倍数）',
    type: 'number',
    min: 0.1,
    max: 20,
    default: HIGH52_DEFAULTS.stopAtrMultiple
  },
  {
    key: 'trailingAtrMultiple',
    label: '移动止盈距离（N 的倍数，0=关闭）',
    type: 'number',
    min: 0,
    max: 20,
    default: HIGH52_DEFAULTS.trailingAtrMultiple
  },
  { key: 'volumeConfirm', label: '要求放量突破', type: 'bool', default: HIGH52_DEFAULTS.volumeConfirm },
  { key: 'volumePeriod', label: '量比基准（日）', type: 'int', min: 2, max: 250, default: HIGH52_DEFAULTS.volumePeriod },
  {
    key: 'volumeMultiple',
    label: '放量下限（量比）',
    type: 'number',
    min: 0.1,
    max: 10,
    default: HIGH52_DEFAULTS.volumeMultiple
  },
  {
    key: 'riskPerUnitPct',
    label: '每笔风险占净值（%）',
    type: 'number',
    min: 0.01,
    max: 25,
    default: HIGH52_DEFAULTS.riskPerUnitPct
  },
  {
    key: 'maxPositionPct',
    label: '最大仓位（%）',
    type: 'number',
    min: 1,
    max: 100,
    default: HIGH52_DEFAULTS.maxPositionPct
  }
]

const VCP_PARAM_SPECS = [
  { key: 'trendPeriod', label: '趋势均线周期（日）', type: 'int', min: 2, max: 500, default: VCP_DEFAULTS.trendPeriod },
  { key: 'midPeriod', label: '中期均线周期（日）', type: 'int', min: 2, max: 250, default: VCP_DEFAULTS.midPeriod },
  { key: 'trendSlopeBars', label: '趋势斜率回看（日）', type: 'int', min: 1, max: 120, default: VCP_DEFAULTS.trendSlopeBars },
  {
    key: 'maxFromHighPct',
    label: '距 52 周高点上限（%）',
    type: 'number',
    min: 1,
    max: 90,
    default: VCP_DEFAULTS.maxFromHighPct
  },
  { key: 'baseLookback', label: '基底回看周期（日）', type: 'int', min: 10, max: 500, default: VCP_DEFAULTS.baseLookback },
  { key: 'reversalPct', label: '摆动确认幅度（%）', type: 'number', min: 0.5, max: 30, default: VCP_DEFAULTS.reversalPct },
  { key: 'minContractions', label: '最少收缩次数', type: 'int', min: 1, max: 6, default: VCP_DEFAULTS.minContractions },
  { key: 'maxContractions', label: '最多收缩次数', type: 'int', min: 1, max: 6, default: VCP_DEFAULTS.maxContractions },
  {
    key: 'contractionRatio',
    label: '每次收缩幅度上限（相对上一次）',
    type: 'number',
    min: 0.1,
    max: 1,
    default: VCP_DEFAULTS.contractionRatio
  },
  {
    key: 'maxBaseDepthPct',
    label: '单次收缩最大深度（%）',
    type: 'number',
    min: 5,
    max: 90,
    default: VCP_DEFAULTS.maxBaseDepthPct
  },
  { key: 'dryUpPeriod', label: '缩量观察窗口（日）', type: 'int', min: 2, max: 250, default: VCP_DEFAULTS.dryUpPeriod },
  { key: 'volumePeriod', label: '量比基准（日）', type: 'int', min: 2, max: 500, default: VCP_DEFAULTS.volumePeriod },
  { key: 'dryUpRatio', label: '缩量上限（短期均量/长期均量）', type: 'number', min: 0.1, max: 2, default: VCP_DEFAULTS.dryUpRatio },
  {
    key: 'breakoutVolumeMultiple',
    label: '突破放量下限（量比）',
    type: 'number',
    min: 0.1,
    max: 10,
    default: VCP_DEFAULTS.breakoutVolumeMultiple
  },
  { key: 'exitMaPeriod', label: '离场均线周期（日）', type: 'int', min: 2, max: 250, default: VCP_DEFAULTS.exitMaPeriod },
  { key: 'atrPeriod', label: 'ATR 周期（日）', type: 'int', min: 2, max: 250, default: VCP_DEFAULTS.atrPeriod },
  { key: 'atrMethod', label: 'ATR 算法', type: 'enum', options: ['wilder', 'sma'], default: VCP_DEFAULTS.atrMethod },
  {
    key: 'stopAtrMultiple',
    label: '止损距离（N 的倍数）',
    type: 'number',
    min: 0.1,
    max: 20,
    default: VCP_DEFAULTS.stopAtrMultiple
  },
  {
    key: 'trailingAtrMultiple',
    label: '移动止盈距离（N 的倍数，0=关闭）',
    type: 'number',
    min: 0,
    max: 20,
    default: VCP_DEFAULTS.trailingAtrMultiple
  },
  {
    key: 'riskPerUnitPct',
    label: '每笔风险占净值（%）',
    type: 'number',
    min: 0.01,
    max: 25,
    default: VCP_DEFAULTS.riskPerUnitPct
  },
  {
    key: 'maxPositionPct',
    label: '最大仓位（%）',
    type: 'number',
    min: 1,
    max: 100,
    default: VCP_DEFAULTS.maxPositionPct
  }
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
  },
  trend: {
    id: 'trend',
    name: '趋势跟踪（双均线/TSMOM）',
    description:
      '快慢均线金叉（dual_ma）或 12 个月动量转正（tsmom）入场，条件失效离场，ATR 止损 + 可选吊灯移动止损，多头单笔、无加仓。',
    defaults: TREND_DEFAULTS,
    normalizeParams: normalizeTrendParams,
    create: createTrend,
    paramSpecs: TREND_PARAM_SPECS
  },
  meanrev: {
    id: 'meanrev',
    name: '均值回归（布林带/RSI-2）',
    description:
      '收盘跌破布林带下轨（bollinger）或 RSI(2) 跌破阈值（rsi2）入场，回到中轨/RSI 反向阈值/时间止损离场，趋势过滤 + ATR 灾难止损。',
    defaults: MEANREV_DEFAULTS,
    normalizeParams: normalizeMeanrevParams,
    create: createMeanrev,
    paramSpecs: MEANREV_PARAM_SPECS
  },
  high52: {
    id: 'high52',
    name: '52 周新高动量',
    description:
      '收盘创下前 lookbackPeriod（默认 252 日）新高入场，可选同时要求动量为正与放量确认，跌破离场均线、ATR 止损或移动止盈离场，多头单笔、无加仓。',
    defaults: HIGH52_DEFAULTS,
    normalizeParams: normalizeHigh52Params,
    create: createHigh52,
    paramSpecs: HIGH52_PARAM_SPECS
  },
  livermore: {
    id: 'livermore',
    name: '利弗莫尔关键点',
    description:
      '前 swingLookback 关键点被穿越（放量 + 收盘强势 + 可选确认根数）才试探建仓，每上涨 1N 加仓且规模递减，2N 快速止损并遵守 10% 单笔亏损上限，跌破入场时冻结的出场关键点离场。',
    defaults: LIVERMORE_DEFAULTS,
    normalizeParams: normalizeLivermoreParams,
    create: createLivermore,
    paramSpecs: LIVERMORE_PARAM_SPECS
  },
  vcp: {
    id: 'vcp',
    name: 'VCP 波动收缩',
    description:
      '米内尔维尼波动收缩形态：趋势均线之上、距 52 周高点不超过阈值，基底内至少 minContractions 次回撤且每次幅度不超过上一次的 contractionRatio，量能萎缩后放量突破最后一次收缩高点入场；跌破离场均线或最后一次收缩低点离场，多头单笔、无加仓。',
    defaults: VCP_DEFAULTS,
    normalizeParams: normalizeVcpParams,
    create: createVcp,
    paramSpecs: VCP_PARAM_SPECS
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
