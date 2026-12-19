/**
 * Durable stock-diagnosis report (design: view layer).
 *
 * The chat answer is the summary; this module writes the full record to
 * <workspace>/diagnosis/reports/<TICKER>-diagnosis-<stamp>.md and returns the
 * link, so a finished council run can be re-read (and quoted) long after the
 * conversation scrolls away. Rendering only — the caller supplies the payload.
 * @module lib/interaction/view/diagnosisReport
 */
import path from 'node:path'
import { writeTextAtomic } from '../../infra/base/util.js'
import { ACTION_LABEL } from '../../application/diagnosis/prompt.js'
import { forensicsText, grahamText } from '../../application/diagnosis/evidence.js'
import { formatBasicsCell } from '../../application/diagnosis/basics.js'
import { renderDiagnosis } from './diagnosisMarkdown.js'

const show = (value) => (value == null || value === '' ? '—' : String(value))
// Written as an escape because a literal backtick would end the code span row.
const BACKTICK = '\u0060'
const actionLabel = (action) => ACTION_LABEL[action] ?? show(action)

/** One bullet per list item, or a dash when the list is empty. */
function bullets(items) {
  const list = (items ?? []).filter((item) => String(item ?? '').trim())
  if (!list.length) return ['（未列出）']
  return list.map((item) => '- ' + show(item))
}

/** Round number -> the answers given in it, in speaking order. */
function byRound(history) {
  const rounds = new Map()
  for (const entry of history ?? []) {
    if (!rounds.has(entry.round)) rounds.set(entry.round, [])
    rounds.get(entry.round).push(entry)
  }
  return [...rounds.entries()].sort((a, b) => a[0] - b[0])
}

/** Every round's full answers, which the verdict list alone cannot reproduce. */
function roundsSection(history) {
  const rounds = byRound(history)
  if (!rounds.length) return ['', '### 六、逐轮完整发言', '', '（本次会话未保存逐轮记录）']
  const lines = ['', '### 六、逐轮完整发言', '']
  for (const [round, entries] of rounds) {
    lines.push('#### 第 ' + round + ' 轮' + (round === 0 ? '（各自独立陈述）' : ''), '')
    for (const entry of entries) {
      const changed = entry.changed ? '（上一轮 ' + actionLabel(entry.previousAction) + '）' : ''
      lines.push(
        '**' + show(entry.name ?? entry.agentId) + '**：' + actionLabel(entry.action) +
        ' · 置信度 ' + show(entry.confidence) + changed,
        '',
        '核心判断：' + show(entry.thesis),
        ''
      )
      if (entry.keyPoints?.length) lines.push('论据：', ...bullets(entry.keyPoints), '')
      if (entry.risks?.length) lines.push('自陈风险：', ...bullets(entry.risks), '')
      if (entry.challenges?.length) {
        lines.push('对其他成员的质询：')
        for (const item of entry.challenges) lines.push('- → ' + show(item.target) + '：' + show(item.point))
        lines.push('')
      }
      if (entry.dimensions?.length) {
        lines.push('维度打分：')
        for (const item of entry.dimensions) {
          lines.push('- ' + show(item.dimension) + ' ' + show(item.score) + '：' + show(item.summary))
        }
        lines.push('')
      }
    }
  }
  return lines
}

/** Financial table: one row per metric, one column per period. */
function financialLines(financial) {
  if (!financial?.available) return ['- 财务：不可用（' + show(financial?.note) + '）']
  const periods = financial.periods ?? []
  const rows = financial.rows ?? []
  if (!periods.length || !rows.length) return ['- 财务：无数据']
  const lines = [
    '| 指标 | ' + periods.join(' | ') + ' |',
    '| --- | ' + periods.map(() => '---').join(' | ') + ' |'
  ]
  for (const row of rows) {
    const cells = periods.map((period) => {
      const cell = row.cells?.[period]
      if (cell?.value == null) return '—'
      const yoy = typeof cell.yoy === 'number' ? '（' + cell.yoy + '%）' : ''
      return cell.value + yoy
    })
    lines.push('| ' + show(row.label ?? row.code) + ' | ' + cells.join(' | ') + ' |')
  }
  lines.push('', '口径：' + show(financial.periodType) + ' · 单位：百万 ' + show(financial.currency))
  return lines
}

/** Technical block: the bar the council read, the gates, the position. */
function technicalLines(technical) {
  if (!technical?.available) return ['- 技术面：不可用（' + show(technical?.note) + '）']
  const lines = []
  const date = typeof technical.date === 'string' ? technical.date : (technical.date?.resolved ?? technical.date?.requested)
  lines.push('- 观察日：' + show(date) + ' · 策略：' + show(technical.strategy?.name ?? technical.strategy?.id))
  if (technical.verdict) lines.push('- 结论：' + show(technical.verdict.summary))
  const position = technical.position
  if (position?.shares != null) {
    lines.push(
      '- 当前持仓：' + position.shares + ' 股 / ' + show(position.units) + ' 单位，成本 ' +
      show(position.entryPrice) + '（' + show(position.entryDate) + '），持有 ' + show(position.barsHeld) + ' 根'
    )
  }
  for (const item of technical.indicators ?? []) {
    lines.push('- ' + show(item.label) + '：' + show(item.value) + (item.note ? '（' + item.note + '）' : ''))
  }
  if (technical.conditions?.length) {
    lines.push('', '| 门条件 | 要求 | 实际 | 通过 |', '| --- | --- | --- | --- |')
    for (const item of technical.conditions) {
      const gap = item.gap == null ? '' : '（差 ' + item.gap + '）'
      lines.push(
        '| ' + show(item.label) + ' | ' + show(item.required) + ' | ' + show(item.actual) + gap +
        ' | ' + (item.satisfied ? '✅' : '❌') + ' |'
      )
    }
  }
  return lines
}

/**
 * Accounting-quality block: the same lines the council read, as a bullet list.
 * Reusing the evidence renderer keeps the report and the prompt in step — a
 * reader checking a member's claim sees the identical numbers.
 */
function forensicsLines(forensics) {
  const text = forensicsText(forensics ?? {})
  if (!text) return ['- 会计质量：未生成']
  return text.split('\n').map((line) => (line.startsWith('  ') ? '  - ' + line.trim() : '- ' + line))
}

/** Graham block: the same lines the council read, as a bullet list. */
function grahamLines(graham) {
  const text = grahamText(graham ?? {})
  if (!text) return ['- 格雷厄姆标尺：未生成']
  return text.split('\n').map((line) => (line.startsWith('  ') ? '  - ' + line.trim() : '- ' + line))
}

/** Valuation block: the inputs a reader would want to re-derive the call. */
function valuationLines(valuation) {
  if (!valuation?.available) return ['- 估值：不可用（' + show(valuation?.note) + '）']
  const computed = valuation.computed ?? {}
  const lines = ['- 估值日：' + show(valuation.asOf)]
  const pairs = [
    ['价格', computed.price],
    ['市值（百万）', computed.marketCap],
    ['PE(TTM)', computed.peTtm],
    ['PB', computed.pb],
    ['EV/EBIT', computed.evEbit],
    ['ROE', computed.roe == null ? null : computed.roe + '%'],
    ['ROI', computed.roi == null ? null : computed.roi + '%'],
    ['ROIC', computed.roic == null ? null : computed.roic + '%'],
    ['FCF 收益率', computed.fcfYield == null ? null : computed.fcfYield + '%'],
    ['每股股息', computed.dividendTtm],
    ['EBIT（百万）', computed.ebit]
  ]
  for (const [label, value] of pairs) {
    if (value != null) lines.push('- ' + label + '：' + value)
  }
  return lines
}

/** Basic-data block: the same frozen five-year table every prompt embedded. */
function basicsLines(basics) {
  if (!basics?.available) return ['- 基础数据：不可用（' + show(basics?.note) + '）']
  const periods = basics.periods ?? []
  if (!periods.length) return ['- 基础数据：无数据']
  const label = (item) => (item.partial ? item.label + '（不满一年 ' + item.covered + '/4季）' : item.label)
  const lines = [
    '| 分组 | 指标 | ' + periods.map(label).join(' | ') + ' |',
    '| --- | --- | ' + periods.map(() => '---').join(' | ') + ' |'
  ]
  for (const row of basics.rows ?? []) {
    const cells = row.values.map((cell) => formatBasicsCell(cell, row.kind))
    lines.push('| ' + show(row.group) + ' | ' + show(row.metric) + ' | ' + cells.join(' | ') + ' |')
  }
  for (const note of basics.notes ?? []) lines.push('- ' + note)
  return lines
}

/** Evidence appendix: the numbers behind every member's argument. */
function evidenceSection(evidence) {
  if (!evidence) return []
  const lines = ['', '### 七、证据包明细', '']
  lines.push('#### 财务数据', '', ...financialLines(evidence.financial), '')
  lines.push('#### 技术面', '', ...technicalLines(evidence.technical), '')
  lines.push('#### 估值', '', ...valuationLines(evidence.valuation), '')
  lines.push('#### 会计质量', '', ...forensicsLines(evidence.forensics), '')
  lines.push('#### 格雷厄姆标尺', '', ...grahamLines(evidence.graham), '')
  lines.push('#### 基础数据（五年）', '', ...basicsLines(evidence.basics), '')
  lines.push('#### 分部与关键指标', '')
  lines.push('- 分部：' + (evidence.segment?.available ? '✅' : '❌ ' + show(evidence.segment?.note)))
  lines.push('- 关键指标：' + (evidence.keyMetrics?.available ? '✅' : '❌ ' + show(evidence.keyMetrics?.note)))
  if (evidence.warnings?.length) {
    lines.push('', '#### 数据提示', '')
    for (const warning of evidence.warnings) lines.push('- ' + warning)
  }
  return lines
}

/** File name for one report: readable, sortable, collision-free. */
function reportFileName(payload) {
  const raw = String(payload.updatedAt ?? payload.createdAt ?? new Date().toISOString())
  const stamp = raw.replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')
  return payload.ticker + '-diagnosis-' + stamp + '.md'
}

/**
 * Body of the durable report: the chat answer, then what it had to leave out.
 * @param {any} payload completed (or paused) diagnosis payload
 * @param {{disclaimer?:string, exportedAt?:string}} [options]
 */
export function renderDiagnosisReport(payload, options = {}) {
  const head = options.exportedAt ? ['> 导出时间：' + options.exportedAt, ''] : []
  return [
    ...head,
    renderDiagnosis(payload, { disclaimer: options.disclaimer }),
    ...roundsSection(payload.history),
    ...evidenceSection(payload.evidence)
  ].join('\n')
}

/**
 * Write the report to the workspace and return its path and link.
 *
 * The absolute path travels alongside the link because the address is only
 * clickable inside the Web client; a terminal reader needs the path itself.
 * @param {any} config runtime config
 * @param {any} payload diagnosis payload
 * @param {string} [sessionId] host session id authorizing the file read
 * @returns {{path:string, link:string, fileLink:string, absolutePath:string}}
 */
export function saveDiagnosisReport(config, payload, sessionId) {
  const dir = config?.paths?.diagnosisReports
  if (!dir) throw new Error('缺少 paths.diagnosisReports')
  const file = path.join(dir, reportFileName(payload))
  writeTextAtomic(file, renderDiagnosisReport(payload, {
    disclaimer: config?.diagnosis?.report?.disclaimer,
    exportedAt: new Date().toISOString()
  }))
  const absolute = path.resolve(file)
  // The Web client resolves this address to the sidebar preview; the plain path
  // is printed next to it so a terminal reader can open the same file.
  // Windows absolute paths start with a drive letter, so the separator has to be
  // restored explicitly; POSIX paths already begin with '/'.
  const normalized = absolute.split(path.sep).join('/')
  // A session-scoped address carries the authorizing Session, which is what
  // the Web file provider needs to read the report; the session-less
  // `absolute/<path>` form parses but cannot be opened.
  const link = sessionId
    ? 'dsh-resource://file/session/' + encodeSegment(sessionId) + '/' + encodeFilePath(normalized)
    : 'dsh-resource://file/absolute' + (normalized.startsWith('/') ? normalized : '/' + normalized)
  // The chat Markdown renderer renders only an explicit filesystem path as a
  // clickable file link: `dsh-resource://…` has no click handler and opens
  // nothing. A plain absolute path is parsed as a local file, and the client's
  // openFile builds the session-scoped resource address itself, so expose the
  // forward-slash path as the Markdown destination.
  return { path: file, link, fileLink: normalized, absolutePath: absolute }
}

/** Encode one URI path segment, keeping Windows drive colons literal. */
function encodeSegment(segment) {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/** Encode a `/`-separated path segment by segment. */
function encodeFilePath(value) {
  return value.split('/').map(encodeSegment).join('/')
}

/**
 * Line appended to a tool answer so the reader can open the full report.
 * @param {{fileLink:string, absolutePath:string}} saved
 */
export function renderReportLink(saved) {
  const target = saved.fileLink ?? saved.link
  return '完整报告：[打开](<' + target + '>) · 路径：' + BACKTICK + saved.absolutePath + BACKTICK
}
