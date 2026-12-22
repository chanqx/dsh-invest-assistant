/**
 * Stock-diagnosis Markdown view (design: view layer).
 *
 * Pure rendering over the L2 diagnosis payload: no data access, no LLM calls.
 * Two entry points, because a paused run and a finished run ask the reader for
 * different things — one needs a decision, the other needs the conclusion.
 * @module lib/interaction/view/diagnosisMarkdown
 */
import { ACTION_LABEL } from '../../application/diagnosis/prompt.js'

const show = (value) => (value == null || value === '' ? '—' : String(value))
const pct = (value) => (typeof value === 'number' && Number.isFinite(value) ? value + '%' : '—')
const actionLabel = (action) => ACTION_LABEL[action] ?? show(action)

/** One row of the council table. */
function verdictRow(verdict) {
  const changed = verdict.changed ? '（原 ' + actionLabel(verdict.previousAction) + '）' : ''
  return (
    '| ' + (verdict.name ?? verdict.agentId) + ' | ' + actionLabel(verdict.action) + changed +
    ' | ' + verdict.confidence + ' | ' + show(verdict.thesis) + ' |'
  )
}

/** Council table: one row per participant. */
function councilTable(verdicts) {
  if (!verdicts?.length) return ['（本轮尚无有效结论）']
  const lines = ['| 成员 | 建议 | 置信度 | 核心理由 |', '| --- | --- | --- | --- |']
  for (const verdict of verdicts) lines.push(verdictRow(verdict))
  return lines
}

/**
 * Scorecard table: one row per (participant, declared dimension).
 *
 * Only verdicts that carry dimensions appear — a plain verdict has no scorecard
 * to show, and inventing an empty one would read as "assessed and found empty".
 * The dimension names come from the role that declared them, so the table stays
 * readable even when a model reports an id nobody declared.
 * @param {Array<any>} verdicts
 * @param {Array<any>} roles roster as stored on the session
 */
function scorecardSection(verdicts, roles) {
  const names = new Map()
  for (const role of roles ?? []) {
    for (const item of role.dimensions ?? []) names.set(role.id + '/' + item.id, item.name)
  }
  const rows = []
  for (const verdict of verdicts ?? []) {
    for (const item of verdict.dimensions ?? []) {
      // `||` rather than `??`: a parsed verdict carries an empty name when the
      // model omitted it, and an empty cell would hide which dimension it is.
      const label = names.get(verdict.agentId + '/' + item.dimension) || item.name || item.dimension
      rows.push(
        '| ' + show(verdict.name ?? verdict.agentId) + ' | ' + show(label) +
        ' | ' + (item.score == null ? '—' : item.score) + ' | ' + show(item.summary) + ' |'
      )
    }
  }
  if (!rows.length) return []
  // A bold label, not another `###`: this table belongs to the section above it,
  // and a heading would read as a fourth numbered section that has no number.
  return ['', '**公司评估打分**', '', '| 成员 | 维度 | 分数 | 要点 |', '| --- | --- | --- | --- |', ...rows]
}

/**
 * Basic-data report block: the frozen five-year table the fundamental analyst
 * returns (income statement / cash flow / operating efficiency / shareholder
 * returns). Rendered as a compact table with the period labels from the
 * evidence block, so the reader sees the same frozen numbers the role read.
 * @param {Array<any>} verdicts
 */
function dataReportSection(verdicts) {
  const reports = (verdicts ?? []).filter((verdict) => verdict.dataReport?.periods?.length)
  if (!reports.length) return []
  const lines = ['', '**基础数据报告**']
  for (const verdict of reports) {
    const report = verdict.dataReport
    lines.push('')
    lines.push('数据提供：' + show(verdict.name ?? verdict.agentId) + '（过去 5 年，同比附单元格内；不含同比的为缺失）')
    lines.push('')
    lines.push('| 分组 | 指标 | 单位 | ' + report.periods.map(show).join(' | ') + ' |')
    lines.push('| --- | --- | --- | ' + report.periods.map(() => '---').join(' | ') + ' |')
    for (const row of report.rows ?? []) {
      const values = report.periods.map((_, index) => show(row.values?.[index] ?? '—'))
      lines.push('| ' + show(row.group) + ' | ' + show(row.metric) + ' | ' + show(row.unit ?? '—') + ' | ' + values.join(' | ') + ' |')
    }
  }
  return lines
}

/** Map agent ids to display names, so a conflict table reads like prose. */
function nameLookup(verdicts) {
  const names = new Map()
  for (const verdict of verdicts ?? []) names.set(verdict.agentId, verdict.name ?? verdict.agentId)
  return (agentId) => names.get(agentId) ?? String(agentId)
}

/** Conflict list, or an explicit no-conflict line. */
function conflictSection(conflicts, verdicts) {
  if (!conflicts?.length) return ['委员会意见一致，未检出冲突。']
  const nameOf = nameLookup(verdicts)
  const lines = ['| 类型 | 涉及成员 | 说明 |', '| --- | --- | --- |']
  for (const conflict of conflicts) {
    lines.push(
      '| ' + show(conflict.kindLabel ?? conflict.kind) + ' | ' +
      (conflict.agents ?? []).map(nameOf).join('、') + ' | ' + show(conflict.detail) + ' |'
    )
  }
  return lines
}

/** Consensus block. */
function consensusSection(consensus) {
  if (!consensus) return ['（尚无汇总结论）']
  const lines = [
    '**委员会结论**：' + show(consensus.label) + '（' + show(consensus.stanceLabel) + '，方向加权支持度 ' + pct(consensus.support) + '）'
  ]
  if (consensus.contested) {
    lines.push('', '提示：各成员对「好价格」使用的尺子不同（DCF / PEG / 赔率 / 风险溢价 / PE 定价等），方向分歧时应以证据覆盖度而非置信度大小判读，本报告不替你仲裁。')
  }
  if (consensus.unanimous) lines.push('', '方向完全一致。')
  else {
    lines.push('', '保留意见：')
    for (const item of consensus.dissent) lines.push('- ' + item.name + '：' + actionLabel(item.action))
  }
  return lines
}

/** Failure list, so a partial run is never mistaken for a full one. */
function failureSection(failures) {
  if (!failures?.length) return []
  const lines = ['', '### 未完成的分支', '']
  for (const failure of failures) {
    lines.push('- ' + show(failure.agentId) + '（第 ' + show(failure.round) + ' 轮）：' + show(failure.error))
  }
  return lines
}

/** Warning list. */
function warningSection(warnings) {
  if (!warnings?.length) return []
  const lines = ['', '### 数据提示', '']
  for (const warning of warnings) lines.push('- ' + warning)
  return lines
}

/**
 * Whitelist check over URLs cited in the verdicts. Only rendered when a
 * whitelist is configured; with no list there is nothing to verify.
 */
function whitelistSection(payload) {
  if (payload.whitelistChecked !== true) return []
  const violations = payload.sourceViolations ?? []
  if (!violations.length) return ['', '### 来源白名单校验', '', '成员引用的链接均在白名单内。']
  const lines = ['', '### 来源白名单校验', '', '以下引用链接不在白名单内，请人工复核：', '']
  lines.push('| 成员 | 链接 | 域名 | 问题 |', '| --- | --- | --- | --- |')
  for (const item of violations) {
    const problem = item.state === 'blocked' ? '域名不在白名单' : '缺少可核验链接'
    lines.push('| ' + [item.name, item.url || item.source, item.host || '—', problem].map((v) => show(v).replace(/\|/g, '\\|')).join(' | ') + ' |')
  }
  return lines
}

/** Technical block date, which the strategy layer reports as a requested/resolved pair. */
function technicalDate(technical) {
  const date = technical?.date
  if (!date) return '—'
  if (typeof date === 'string') return date
  return show(date.resolved ?? date.requested)
}


/** Valuation headline: the numbers a reader would otherwise ask for first. */
function valuationLine(valuation) {
  if (!valuation?.available) return null
  const computed = valuation.computed ?? {}
  const parts = []
  if (computed.price != null) parts.push('价格 ' + computed.price + ' ' + (computed.quoteCurrency ?? ''))
  if (computed.marketCap != null) parts.push('市值 ' + Math.round(computed.marketCap).toLocaleString('en-US') + ' 百万')
  if (computed.peTtm != null) parts.push('PE(TTM) ' + computed.peTtm)
  if (computed.pb != null) parts.push('PB ' + computed.pb)
  if (computed.evEbit != null) parts.push('EV/EBIT ' + computed.evEbit)
  if (computed.roe != null) parts.push('ROE ' + computed.roe + '%')
  if (computed.roic != null) parts.push('ROIC ' + computed.roic + '%')
  if (computed.fcfYield != null) parts.push('FCF 收益率 ' + computed.fcfYield + '%')
  return parts.length ? parts.join(' · ') : null
}

/** Accounting-quality headline: the three scores a reader looks for first. */
function forensicsHeadline(forensics) {
  const computed = forensics?.computed ?? {}
  const parts = []
  const f = computed.piotroski
  if (f?.available) parts.push('F ' + f.score + '/' + f.evaluable)
  const z = computed.altman
  if (z?.available) parts.push('Z ' + z.z)
  const m = computed.beneish
  if (m?.available) parts.push('M ' + m.m)
  const a = computed.accruals
  if (a?.available) parts.push('应计 ' + a.pct + '%')
  return parts.length ? parts.join(' · ') : '已计算（明细见报告）'
}

/** Graham headline: the two yardsticks a reader looks for first. */
function grahamHeadline(graham) {
  const computed = graham?.computed ?? {}
  const parts = []
  const n = computed.ncav
  if (n?.available) parts.push('NCAV ' + (n.ncav > 0 ? '+' : '') + n.ncav)
  const g = computed.grahamNumber
  if (g?.available) parts.push('Graham 标尺市值 ' + g.value)
  return parts.length ? parts.join(' · ') : '已计算（明细见报告）'
}

/**
 * The closing round: one question per member, addressed to the investor.
 *
 * Kept out of the council table on purpose. A table cell invites a verdict; the
 * point of this block is the opposite — it hands the decision back with the one
 * thing the member would want settled first, so it reads as a numbered list of
 * questions rather than another row of advice.
 */
function questionSection(questions) {
  if (!questions?.length) return []
  const lines = ['', '### 四、专家提问', '', '讨论结束后，每位成员留下一个最希望你动手前想清楚的问题：']
  for (const item of questions) {
    lines.push('')
    lines.push('- **' + show(item.name) + '**：' + show(item.question))
    if (item.why) lines.push('  - 为什么关键：' + item.why)
  }
  return lines
}

/** Evidence coverage summary (what the council actually saw). */
function evidenceSection(evidence) {
  if (!evidence) return []
  const marks = []
  marks.push('财务 ' + (evidence.financial?.available ? '✅ ' + (evidence.financial.periods ?? []).length + ' 期' : '❌'))
  marks.push('分部 ' + (evidence.segment?.available ? '✅' : '❌'))
  marks.push('关键指标 ' + (evidence.keyMetrics?.available ? '✅' : '❌'))
  marks.push('技术面 ' + (evidence.technical?.available ? '✅ ' + technicalDate(evidence.technical) : '❌'))
  marks.push('估值 ' + (evidence.valuation?.available ? '✅ ' + show(evidence.valuation.asOf) : '❌'))
  marks.push('会计质量 ' + (evidence.forensics?.available ? '✅ ' + forensicsHeadline(evidence.forensics) : '❌'))
  marks.push('格雷厄姆 ' + (evidence.graham?.available ? '✅ ' + grahamHeadline(evidence.graham) : '❌'))
  marks.push('基础数据 ' + (evidence.basics?.available ? '✅ ' + (evidence.basics.periods ?? []).length + ' 年' : '❌'))
  // Numbered, because the durable report continues the same sequence (逐轮发言 /
  // 证据包明细) and an unnumbered block in between would read as a gap.
  const lines = ['', '### 五、证据包覆盖', '', marks.join(' · ')]
  const headline = valuationLine(evidence.valuation)
  if (headline) lines.push('', '估值快照：' + headline)
  return lines
}

/** How many discussion rounds actually happened (the opening round is not one). */
function discussionCount(payload) {
  return (payload.transcript ?? []).filter((entry) => entry.kind === 'discussion').length
}

/** Discussion trail, naming speakers rather than listing their ids. */
function transcriptSection(transcript, verdicts) {
  if (!transcript?.length) return []
  const nameOf = nameLookup(verdicts)
  const discussions = transcript.filter((entry) => entry.kind === 'discussion')
  const lines = ['', '讨论轨迹：首轮各自独立陈述' + (discussions.length ? '，其后 ' + discussions.length + ' 轮讨论' : '，未进入讨论')]
  for (const entry of discussions) {
    lines.push('- 第 ' + entry.round + ' 轮：' + (entry.speakers ?? []).map(nameOf).join('、') + ' 参与讨论')
  }
  return lines
}

/** One-line run header shared by both renderers. */
function runHeader(payload) {
  return (
    '> 执行器：' + show(payload.executor) + ' · 步数 ' + payload.steps + '/' + payload.maxSteps +
    ' · 讨论 ' + discussionCount(payload) + '/' + payload.maxRounds + ' 轮 · 会话 ' + payload.sessionId
  )
}

/**
 * Render a finished diagnosis.
 * @param {any} payload from application/diagnosis/coordinator.js
 * @param {{disclaimer?:string}} [options]
 */
export function renderDiagnosis(payload, options = {}) {
  const lines = ['## ' + payload.ticker + '（' + payload.market + '）个股诊断报告', '', runHeader(payload)]
  lines.push('', '### 一、委员会结论', '')
  lines.push(...consensusSection(payload.consensus))
  lines.push('', '### 二、各成员观点', '')
  lines.push(...councilTable(payload.verdicts))
  lines.push(...scorecardSection(payload.verdicts, payload.roles))
  lines.push(...dataReportSection(payload.verdicts))
  lines.push('', '### 三、分歧与讨论', '')
  lines.push(...conflictSection(payload.conflicts, payload.verdicts))
  lines.push(...transcriptSection(payload.transcript, payload.verdicts))
  lines.push(...questionSection(payload.questions))
  lines.push(...whitelistSection(payload))
  lines.push(...evidenceSection(payload.evidence))
  lines.push(...failureSection(payload.failures))
  lines.push(...warningSection(payload.warnings))
  const disclaimer = options.disclaimer ?? payload.disclaimer
  if (disclaimer) lines.push('', '---', '', disclaimer)
  return lines.join('\n')
}

/**
 * Render a paused diagnosis: progress so far plus the decision the user owes.
 * @param {any} payload from application/diagnosis/coordinator.js
 */
export function renderDiagnosisPause(payload) {
  const lines = ['## ' + payload.ticker + '（' + payload.market + '）诊断已暂停', '']
  lines.push('> ' + show(payload.pauseReason))
  lines.push(runHeader(payload))
  lines.push('', '### 当前进展', '')
  lines.push(...councilTable(payload.verdicts))
  lines.push(...scorecardSection(payload.verdicts, payload.roles))
  lines.push(...dataReportSection(payload.verdicts))
  lines.push('', '### 尚未收敛的分歧', '')
  lines.push(...conflictSection(payload.conflicts, payload.verdicts))
  lines.push('', '### 阶段性倾向', '')
  lines.push(...consensusSection(payload.consensus))
  lines.push(...whitelistSection(payload))
  lines.push(...failureSection(payload.failures))
  lines.push('', '### 需要你决定', '')
  lines.push('继续讨论会消耗更多步数，你可以：')
  lines.push('- 继续：invest_diagnose({ sessionId: "' + payload.sessionId + '", continue: true })')
  lines.push('- 加预算：invest_diagnose({ sessionId: "' + payload.sessionId + '", continue: true, maxSteps: 80 })')
  lines.push('- 直接收敛：invest_diagnose({ sessionId: "' + payload.sessionId + '", maxRounds: 0 })')
  return lines.join('\n')
}
