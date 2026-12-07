/**
 * Company profile Markdown view (design: view layer).
 * Pure rendering over a structured profile; performs no data access.
 * @module lib/interaction/view/profileMarkdown
 */
import { formatMoney } from '../../infra/base/util.js'

/** Format a value according to its unit. */
const fmt = (v, unit) => (v == null ? '—' : unit === 'percent' ? Number(v).toFixed(2) + '%' : formatMoney(v))
/** Format a YoY change with an explicit sign. */
const yoyText = (v) => (v == null ? '—' : (v > 0 ? '+' : '') + Number(v).toFixed(1) + '%')
/** Percentage-point change, used for margins. */
const ppText = (v) => (v == null ? '—' : (v > 0 ? '+' : '') + Number(v).toFixed(2) + 'pp')

export function renderProfile(d) {
  const unit = d.company.currency ?? '',
    L = []
  L.push('# ' + d.ticker + '（' + d.market + '）公司财务档案')
  L.push('')
  L.push(
    '> 币种：' +
      (unit || '—') +
      ' · 金额单位：百万 · 最新期间：' +
      (d.rpLatest ?? d.latest) +
      ' · 收入和利润口径：' +
      (d.rpBasis ?? '最近季度') +
      ' · 现金及债务口径：' +
      (d.periodType === 'SINGLE_Q' ? '单季' : d.periodType) +
      ' · 财年结束月：' +
      d.fyEndMonth
  )
  if (d.notes.length) L.push('> 注意：' + d.notes.join('；'))
  L.push('')
  L.push('## 一、收入和利润')
  L.push('')
  L.push('### 关键指标（' + (d.rpLatest ?? d.latest) + '）')
  L.push('')
  L.push('| 指标 | 数值 | 同比 |')
  L.push('|---|---:|---:|')
  for (const m of d.rpKey) {
    const isPct = m.code === 'GROSS_MARGIN' || m.code === 'OPERATING_MARGIN' || m.code === 'NET_MARGIN'
    // Margin YoY is a percentage-point move, not a relative change.
    L.push(
      '| ' +
        m.label +
        ' | ' +
        fmt(m.value, isPct ? 'percent' : 'million') +
        ' | ' +
        (isPct ? ppText(m.yoyPp) : yoyText(m.yoy)) +
        ' |'
    )
  }
  L.push('')
  L.push('### 历史趋势（最近 ' + d.quarters + ' 期，折线图数据可按期间作图例）')
  L.push('')
  if (d.rpTrend.length) L.push(renderTrend(d.rpTrend, d.rpPeriods ?? d.periodList))
  else L.push('（无可用趋势数据）')
  L.push('')
  L.push('### 分部数据（最近 ' + d.quarters + ' 季度）')
  L.push('')
  if (d.segments.available) L.push(d.segments.markdown)
  else L.push('（暂无分部数据；需下载财报并完成分部提取）')
  L.push('')
  L.push('## 二、现金及债务')
  L.push('')
  L.push('### 关键指标（' + d.latest + '：OCF、FCF 与资产负债表全字段）')
  L.push('')
  L.push('| 指标 | 数值 | 同比 |')
  L.push('|---|---:|---:|')
  for (const m of d.cdKey) L.push('| ' + m.label + ' | ' + fmt(m.value, 'million') + ' | ' + yoyText(m.yoy) + ' |')
  L.push('')
  L.push('### 历史趋势（最近 ' + d.quarters + ' 季度）')
  L.push('')
  L.push(renderTrend(d.cdTrend, d.periodList))
  L.push('')
  L.push('## 三、股东回报')
  L.push('')
  if (d.retLatest) {
    L.push('### 关键指标（' + d.retLatest.period + '）')
    L.push('')
    L.push('| 指标 | 金额 | 同比 |')
    L.push('|---|---:|---:|')
    L.push('| 回购 | ' + fmt(d.retLatest.buyback, 'million') + ' | ' + yoyText(d.retLatest.buybackYoy) + ' |')
    L.push('| 股息 | ' + fmt(d.retLatest.dividend, 'million') + ' | ' + yoyText(d.retLatest.dividendYoy) + ' |')
    L.push('')
  }
  L.push('### 历史趋势（最近 ' + d.quarters + ' 个季度）')
  L.push('')
  if (d.retRows.length) {
    L.push('| 季度 | 回购 | 股息 |')
    L.push('|---|---:|---:|')
    for (const r of d.retRows)
      L.push('| ' + r.period + ' | ' + fmt(r.buyback, 'million') + ' | ' + fmt(r.dividend, 'million') + ' |')
  } else L.push('（暂无股东回报原始数据）')
  if (d.retSource) {
    L.push('')
    L.push('数据来源：' + d.retSource)
  }
  L.push('')
  L.push('---')
  L.push(
    '结构说明：档案同时返回结构化 JSON（profile 字段），其中 trend.metrics[].series 为 {period, value, yoy} 序列，可直接渲染折线图；同比均相对去年同期。'
  )
  return L.join('\n')
}
export function renderTrend(metrics, periods) {
  const lines = []
  lines.push('| 指标 | ' + periods.join(' | ') + ' |')
  lines.push('|---|' + periods.map(() => '---:').join('|') + '|')
  for (const m of metrics) {
    const isPct = m.unit === 'percent'
    lines.push(
      '| ' +
        m.label +
        ' | ' +
        m.series
          .map((s) => {
            const delta = isPct ? ppText(s.yoyPp) : yoyText(s.yoy)
            return fmt(s.value, m.unit) + (delta === '—' ? '' : '(' + delta + ')')
          })
          .join(' | ') +
        ' |'
    )
  }
  return lines.join('\n')
}
