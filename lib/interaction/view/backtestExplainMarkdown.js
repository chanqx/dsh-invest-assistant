/**
 * Trading-strategy explain Markdown view (design: view layer).
 * Pure rendering over the L2 explain payload; no data access, no computation.
 * @module lib/interaction/view/backtestExplainMarkdown
 */
import { ACTION_LABELS } from '../../domain/strategy/explain.js'

const num = (value, digits = 2) =>
  typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '—'
const mark = (satisfied) => (satisfied === true ? '✅' : satisfied === false ? '❌' : '—')
const show = (value) => (value == null || value === '' ? '—' : String(value))
const paramCell = (row) => (row.params?.length ? row.params.join(' / ') : '—')

/** "收盘价 100.19（2024-06-28）· ATR 2.34" — one line of indicator context. */
function snapshotLine(rows) {
  if (!rows?.length) return ''
  return rows.map((row) => row.label + ' ' + row.value + (row.note ? '（' + row.note + '）' : '')).join(' · ')
}

/**
 * Render the comparison: strategies horizontally, then each strategy's key
 * indicators against the thresholds, then reasons and the knobs to change.
 * @param {any} report payload from application/strategy/explain.js
 */
export function renderExplain(report) {
  const label = report.action?.label ?? ACTION_LABELS[report.action?.id] ?? '期望动作'
  const refDate = report.window?.refDate ?? report.date?.resolved ?? ''
  const lines = ['## ' + report.ticker + '（' + report.market + '）· ' + label + ' · 观察日 ' + refDate]
  lines.push('')
  lines.push('**结论**：' + report.verdict.summary)
  lines.push('')
  lines.push(
    '诊断口径：以 ' + refDate + ' 收盘为判定日，回看 ' +
      (report.window?.lookbackYears ?? '—') + ' 年日线（' + report.window?.barCount + ' 根）重放各策略；' +
      '只用到观察日为止的K线，不含之后的价格。'
  )

  // Stage 1: every enabled strategy, same bar, same action.
  lines.push('')
  lines.push('### 一、策略横向对照')
  lines.push('')
  lines.push('| 策略 | 结论 | 通过条件 | 未满足的关键条件 |')
  lines.push('| --- | --- | --- | --- |')
  for (const row of report.strategies) {
    const name = row.target ? '**' + row.name + '**（目标）' : row.name
    if (row.error) {
      lines.push('| ' + name + ' | 计算失败 | — | ' + show(row.error) + ' |')
      continue
    }
    const missed = (row.conditions ?? []).filter((item) => item.satisfied !== true).map((item) => item.label)
    lines.push(
      '| ' + name + ' | ' + (row.satisfied ? '✅ 满足' : '❌ 未满足') + ' | ' +
        row.passed + '/' + row.total + ' | ' + (missed.length ? missed.join('、') : '—') + ' |'
    )
  }

  // Stage 2: indicator values against the thresholds, one block per strategy.
  lines.push('')
  lines.push('### 二、各策略关键指标对照（' + refDate + '）')
  for (const row of report.strategies) {
    if (row.error) continue
    const head = row.target ? row.name + '（目标）' : row.name
    lines.push('')
    lines.push('#### ' + head + ' · ' + (row.satisfied ? '✅ 满足' : '❌ 未满足') + '（' + row.passed + '/' + row.total + '）')
    const snapshot = snapshotLine(row.indicators)
    if (snapshot) {
      lines.push('')
      lines.push('指标：' + snapshot)
    }
    lines.push('')
    lines.push('| 条件 | 阈值要求 | 当日实际 | 结果 | 差距 | 可调参数 |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const item of row.conditions ?? []) {
      lines.push(
        '| ' + item.label + ' | ' + show(item.required) + ' | ' + show(item.actual) + ' | ' + mark(item.satisfied) +
          ' | ' + (item.gap == null ? '—' : item.gap) + ' | ' + paramCell(item) + ' |'
      )
    }
  }

  // Reasons, per strategy: only the ones that missed.
  const failing = report.strategies.filter((row) => !row.error && !row.satisfied)
  if (failing.length) {
    lines.push('')
    lines.push('### 三、未执行该动作的原因')
    for (const row of failing) {
      lines.push('')
      lines.push('**' + row.name + '**')
      lines.push('')
      for (const reason of row.reasons ?? []) lines.push('- ' + reason)
      for (const note of row.notes ?? []) lines.push('> ' + note)
    }
  }
  for (const note of report.notes ?? []) lines.push('> ' + note)

  // Suggestions, per strategy: what to change so that strategy would act.
  const tunable = failing.filter((row) => (row.suggestions ?? []).length)
  if (tunable.length) {
    lines.push('')
    lines.push('### 四、若要实现该动作，需要修改的配置')
    for (const row of tunable) {
      lines.push('')
      lines.push('**' + row.name + '**')
      lines.push('')
      lines.push('| 参数 | 参数名 | 当前值 | 建议值 | 对应条件 | 配置位置 |')
      lines.push('| --- | --- | --- | --- | --- | --- |')
      for (const item of row.suggestions) {
        const value = item.suggested === false ? '关闭' : item.suggested === true ? '开启' : item.suggested
        const current = item.current === false ? '关闭' : item.current === true ? '开启' : show(item.current)
        lines.push(
          '| ' +
            [item.param, item.label, current, value, item.condition, item.path]
              .map((cell) => '`' + String(cell) + '`')
              .join(' | ') +
            ' |'
        )
      }
    }
    lines.push('')
    lines.push('以上为按当日数据反推的临界值，改完请重跑回测确认整体绩效没有变差。')
  } else if (report.verdict.satisfied) {
    lines.push('')
    lines.push('### 四、配置建议')
    lines.push('')
    lines.push('期望动作已发生，无需调整配置。')
  }

  if (report.warnings?.length) {
    lines.push('')
    lines.push('> 警告：' + report.warnings.join('；'))
  }
  return lines.join('\n')
}
