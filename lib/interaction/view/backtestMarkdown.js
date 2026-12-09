/**
 * Trading-strategy Markdown view (design: view layer).
 * Pure rendering over facade payloads; performs no data access and no computation
 * beyond formatting.
 * @module lib/interaction/view/backtestMarkdown
 */
import { listStrategies } from '../../domain/strategy/registry.js'

const STRATEGY_NAMES = new Map(listStrategies().map((strategy) => [strategy.id, strategy.name]))
const strategyLabel = (id) => STRATEGY_NAMES.get(id) ?? id

const num = (value, digits = 2) =>
  typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '—'
const pct = (value, digits = 2) => (typeof value === 'number' && Number.isFinite(value) ? `${num(value, digits)}%` : '—')
const money = (value, currency = '') =>
  typeof value === 'number' && Number.isFinite(value)
    ? `${currency}${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
    : '—'

const METRIC_ROWS = [
  ['总收益', (m) => pct(m.totalReturnPct)],
  ['年化收益（CAGR）', (m) => pct(m.cagrPct)],
  ['年化波动', (m) => pct(m.annualVolPct)],
  ['夏普比率', (m) => num(m.sharpe)],
  ['最大回撤', (m) => pct(m.maxDrawdownPct)],
  ['卡玛比率', (m) => num(m.calmar)],
  ['胜率', (m) => pct(m.winRatePct, 1)],
  ['盈亏比', (m) => num(m.profitFactor)],
  ['交易次数', (m) => String(m.tradeCount ?? 0)],
  ['平均持仓天数', (m) => num(m.avgTradeDays, 1)],
  ['平均仓位暴露', (m) => pct(m.exposurePct, 1)],
  ['算术年化收益', (m) => pct(m.annualReturnPct)],
  ['波动拖累', (m) => pct(m.volatilityDragPct)],
  ['基准（买入持有）', (m) => pct(m.benchmarkReturnPct)],
  ['超额收益（alpha）', (m) => pct(m.alphaPct)]
]

/** Render a backtest run (build or query-by-id payload). */
export function renderRun(run) {
  const strategyName = strategyLabel(run.strategy)
  const lines = [`## ${run.ticker}（${run.market}）· ${strategyName}回测`]
  lines.push('')
  lines.push(
    `区间 ${run.startDate} ~ ${run.endDate}｜初始资金 ${money(run.capital)}｜` +
      `复权 ${run.autype}/${run.ktype}｜引擎 v${run.engineVersion}`
  )
  lines.push('')
  lines.push(`\`${run.runId}\``)
  const metrics = run.metrics
  if (!metrics) {
    lines.push('')
    lines.push('该记录缺少指标数据。')
  } else {
    lines.push('')
    lines.push('| 指标 | 数值 |')
    lines.push('| --- | --- |')
    for (const [label, format] of METRIC_ROWS) lines.push(`| ${label} | ${format(metrics)} |`)
    lines.push('')
    lines.push(`最终权益 ${money(metrics.finalEquity ?? run.capital)}，共 ${metrics.tradingDays ?? 0} 个交易日。`)
    // Kelly describes THIS sample. It is shown with its trade count so nobody
    // mistakes a six-trade estimate for an edge, and its note carries the rest.
    const kelly = metrics.kelly
    if (kelly) {
      lines.push('')
      lines.push(
        kelly.available
          ? `Kelly 建议仓位 ${num(kelly.fraction * 100, 1)}%（半凯利 ${num(kelly.halfFraction * 100, 1)}%），` +
              `按 ${kelly.trades} 笔交易、胜率 ${pct(kelly.hitRatePct, 1)}、赔率 ${num(kelly.payoffRatio)} 估算。`
          : `Kelly 不可用：${kelly.note ?? '未知原因'}`
      )
      if (kelly.note) lines.push(`${kelly.note}。`)
    }
  }

  const params = run.params ?? {}
  lines.push('')
  lines.push('**参数**')
  lines.push('')
  lines.push('| 参数 | 值 |')
  lines.push('| --- | --- |')
  for (const [key, value] of Object.entries(params)) {
    if (value && typeof value === 'object') continue
    lines.push(`| ${key} | ${String(value)} |`)
  }

  const fills = run.trades?.fills ?? []
  if (fills.length) {
    lines.push('')
    lines.push(`**成交明细（最近 ${Math.min(fills.length, 10)} 笔，共 ${fills.length} 笔）**`)
    lines.push('')
    lines.push('| 日期 | 方向 | 价格 | 股数 | 原因 | 手续费 |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const fill of fills.slice(-10)) {
      lines.push(
        `| ${fill.date} | ${fill.side === 'buy' ? '买入' : '卖出'} | ${num(fill.price, 4)} | ` +
          `${fill.shares} | ${fill.reason ?? ''} | ${num(fill.fee, 2)} |`
      )
    }
  } else {
    lines.push('')
    lines.push('区间内无成交（未触发入场信号）。')
  }

  const warnings = run.warnings ?? []
  if (warnings.length) {
    lines.push('')
    lines.push('**提示**')
    lines.push('')
    for (const warning of warnings) lines.push(`- ${warning}`)
  }
  return lines.join('\n')
}

/** Render the stored-run query result. */
export function renderQuery(result) {
  const runs = result.runs ?? []
  if (!runs.length) return '尚无已保存的回测记录。'
  const lines = [`## 已保存的回测（${runs.length} 条）`]
  lines.push('')
  lines.push('| RunId | 标的 | 区间 | 资金 | 总收益 | 最大回撤 | 交易次数 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const run of runs) {
    lines.push(
      `| \`${run.runId}\` | ${run.ticker} | ${run.startDate}~${run.endDate} | ${money(run.capital)} | ` +
        `${pct(run.metrics?.totalReturnPct)} | ${pct(run.metrics?.maxDrawdownPct)} | ${run.tradeCount ?? 0} |`
    )
  }
  if (runs.length === 1 && runs[0].trades) lines.push('', renderRun(runs[0]))
  return lines.join('\n')
}

/** Render the strategy catalog. */
export function renderCatalog(payload) {
  const lines = ['## 可回测的交易策略']
  for (const strategy of payload.strategies ?? []) {
    lines.push('')
    lines.push(`**${strategy.name}**（\`${strategy.id}\`）`)
    lines.push('')
    lines.push(strategy.description)
    lines.push('')
    lines.push('| 参数 | 说明 | 默认 | 范围 |')
    lines.push('| --- | --- | --- | --- |')
    for (const spec of strategy.paramSpecs ?? []) {
      const range = spec.options ? spec.options.join(' / ') : [spec.min, spec.max].filter((v) => v != null).join(' ~ ')
      lines.push(`| \`${spec.key}\` | ${spec.label ?? ''} | ${String(spec.default ?? '')} | ${range || '—'} |`)
    }
  }
  return lines.join('\n')
}
