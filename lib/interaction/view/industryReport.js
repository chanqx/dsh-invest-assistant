/**
 * Durable industry-analysis report (design: view layer).
 *
 * The chat answer is the summary; this module writes the full record to
 * <workspace>/industry/reports/<industryId>-industry-<stamp>.md and returns the
 * link, so a finished council run can be re-read (and quoted) long after the
 * conversation scrolls away. Rendering only — the caller supplies the payload.
 * @module lib/interaction/view/industryReport
 */
import path from 'node:path'
import { writeTextAtomic } from '../../infra/base/util.js'
import { renderIndustry } from './industryMarkdown.js'

const show = (value) => (value == null || value === '' ? '—' : String(value))
// Written as an escape because a literal backtick would end the code span row.
const BACKTICK = '\u0060'
const ROLE_ORDER = ['market', 'moat', 'profit', 'company', 'auditor']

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

/** Rendering order inside one round's trail. */
function orderedEntries(entries) {
  const rank = (entry) => {
    const index = ROLE_ORDER.indexOf(entry.agentId)
    return index < 0 ? ROLE_ORDER.length : index
  }
  return entries.map((entry, index) => ({ entry, index })).sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index).map((item) => item.entry)
}

/** Every round's full modules, which the verdict list alone cannot reproduce. */
function roundsSection(history) {
  const rounds = byRound(history)
  if (!rounds.length) return ['', '### 八、逐轮完整发言', '', '（本次会话未保存逐轮记录）']
  const lines = ['', '### 八、逐轮完整发言', '']
  for (const [round, entries] of rounds) {
    const label = round === 0 ? '首轮（各自独立陈述）' : round === 1 ? '审计轮' : '第 ' + (round - 1) + ' 轮讨论'
    lines.push('#### ' + label + '（round ' + round + '）', '')
    for (const entry of orderedEntries(entries)) {
      const changed = entry.changed === true ? '（本轮修改了模块）' : entry.changed === false ? '（本轮维持原判）' : ''
      lines.push('**' + show(entry.name ?? entry.agentId) + '**' + changed, '')
      lines.push(show(entry.module ?? '').trim() || '（空）', '')
      if (entry.keyPoints?.length) lines.push('核心结论：', ...bullets(entry.keyPoints), '')
      if (entry.sources?.length) {
        lines.push('引用来源：')
        for (const source of entry.sources) {
          const parts = [source.url, source.date, source.note].filter((item) => String(item ?? '').trim())
          lines.push('- ' + show(source.name) + (parts.length ? '：' + parts.join(' · ') : ''))
        }
        lines.push('')
      }
      if (entry.challenges?.length) {
        lines.push('对其他成员的质询：')
        for (const item of entry.challenges) lines.push('- → ' + show(item.target) + '：' + show(item.point))
        lines.push('')
      }
      if (entry.verification?.length) {
        lines.push('核验结果：')
        for (const item of entry.verification) lines.push('- ' + show(item.item) + '（' + show(item.verdict) + '）：' + show(item.detail))
        lines.push('')
      }
      if (entry.gaps?.length) lines.push('数据缺口：', ...bullets(entry.gaps), '')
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

/** Segment block: the stored markdown, or the reason it is missing. */
function segmentLines(segment) {
  if (!segment?.available) return ['- 分部：不可用（' + show(segment?.note) + '）']
  return String(segment.markdown ?? '').split('\n')
}

/** Key-metric block lines. */
function keyMetricLines(block) {
  if (!block?.available) return ['- 关键指标：不可用（' + show(block?.note) + '）']
  return (block.rows ?? []).map((row) => '- ' + show(row.metric_code) + ' ' + show(row.fiscal_period) + ' = ' + show(row.value) + ' ' + show(row.currency))
}

/** Evidence appendix: the numbers behind every module's argument. */
function evidenceSection(evidence) {
  if (!evidence) return []
  const lines = ['', '### 九、证据包明细', '']
  lines.push('#### 行业配置与口径', '', show(evidence.industry?.name ?? evidence.industry?.id), '')
  if (evidence.industry?.profitFunction) lines.push('- 利润函数：' + evidence.industry.profitFunction)
  for (const item of evidence.industry?.moatChecks ?? []) lines.push('- 护城河核验：' + item)
  for (const item of evidence.industry?.sensitivity ?? []) lines.push('- 敏感性/失效情景：' + item)
  if (evidence.guidance?.text) lines.push('', '#### 行业分析指引', '', String(evidence.guidance.text), '')
  lines.push('', '#### 公司证据')
  for (const company of evidence.companies ?? []) {
    lines.push('', '##### ' + show(company.ticker), '', '**财务数据**', '', ...financialLines(company.financial), '')
    lines.push('**业务分部**', '', ...segmentLines(company.segment), '')
    lines.push('**资本配置关键指标**', '', ...keyMetricLines(company.keyMetrics), '')
  }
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
  return String(payload.industryId ?? 'industry') + '-industry-' + stamp + '.md'
}

/**
 * Body of the durable report: the chat answer, then what it had to leave out.
 * @param {any} payload completed (or paused) industry payload
 * @param {{disclaimer?:string, exportedAt?:string}} [options]
 */
export function renderIndustryReport(payload, options = {}) {
  const head = options.exportedAt ? ['> 导出时间：' + options.exportedAt, ''] : []
  return [
    ...head,
    renderIndustry(payload, { disclaimer: options.disclaimer }),
    ...roundsSection(payload.history),
    ...evidenceSection(payload.evidence)
  ].join('\n')
}

/**
 * Write the report to the workspace and return its path and link.
 * @param {any} config runtime config
 * @param {any} payload industry payload
 * @param {string} [sessionId] host session id authorizing the file read
 * @returns {{path:string, link:string, fileLink:string, absolutePath:string}}
 */
export function saveIndustryReport(config, payload, sessionId) {
  const dir = config?.paths?.industryReports
  if (!dir) throw new Error('缺少 paths.industryReports')
  const file = path.join(dir, reportFileName(payload))
  writeTextAtomic(file, renderIndustryReport(payload, {
    disclaimer: config?.industry?.report?.disclaimer,
    exportedAt: new Date().toISOString()
  }))
  const absolute = path.resolve(file)
  const normalized = absolute.split(path.sep).join('/')
  const link = sessionId
    ? 'dsh-resource://file/session/' + encodeSegment(sessionId) + '/' + encodeFilePath(normalized)
    : 'dsh-resource://file/absolute' + (normalized.startsWith('/') ? normalized : '/' + normalized)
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
export function renderIndustryReportLink(saved) {
  const target = saved.fileLink ?? saved.link
  return '完整报告：[打开](<' + target + '>) · 路径：' + BACKTICK + saved.absolutePath + BACKTICK
}
