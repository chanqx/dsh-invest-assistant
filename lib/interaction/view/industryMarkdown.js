/**
 * Industry-analysis Markdown view (design: view layer).
 *
 * Pure rendering over the L2 industry payload: no data access, no LLM calls.
 * Two entry points, because a paused run and a finished run ask the reader for
 * different things — one needs a decision, the other needs the conclusion.
 * @module lib/interaction/view/industryMarkdown
 */
import { CONFLICT_LABEL } from '../../application/industry/conflict.js'

const show = (value) => (value == null || value === '' ? '—' : String(value))
/** Section order of the finished report: analysts first, then profit, company, auditor. */
const ROLE_ORDER = ['market', 'moat', 'profit', 'company', 'auditor']
const VERIFICATION_LABEL = { verified: '✅ 一致', conflict: '⚠️ 矛盾', missing: '❌ 缺失' }
/** Whitelist verdict marks shown in the source table. */
const SOURCE_MARK = { allowed: '✅ 白名单内', blocked: '⚠️ 白名单外', unlisted: '❌ 无链接' }

/** Escape a value for use inside one Markdown table cell. */
function cell(value) {
  return show(value).replace(/\|/g, '\\|').replace(/\r?\n+/g, ' ').trim()
}

/** Sort verdicts into the report order; unknown custom ids follow in their given order. */
function orderedVerdicts(verdicts) {
  const list = [...(verdicts ?? [])]
  const rank = (verdict) => {
    const index = ROLE_ORDER.indexOf(verdict.agentId)
    return index < 0 ? ROLE_ORDER.length : index
  }
  return list.map((verdict, index) => ({ verdict, index })).sort((a, b) => rank(a.verdict) - rank(b.verdict) || a.index - b.index).map((item) => item.verdict)
}

/** Map agent ids to display names, so a conflict table reads like prose. */
function nameLookup(verdicts, roles) {
  const names = new Map()
  for (const role of roles ?? []) names.set(role.id, role.name ?? role.id)
  for (const verdict of verdicts ?? []) names.set(verdict.agentId, verdict.name ?? verdict.agentId)
  return (agentId) => names.get(agentId) ?? String(agentId)
}

/** Every role's module body. */
function moduleSection(verdicts) {
  const list = orderedVerdicts(verdicts)
  if (!list.length) return ['（尚无有效模块）']
  const lines = []
  for (const verdict of list) {
    lines.push('#### ' + show(verdict.name ?? verdict.agentId), '', String(verdict.module ?? '').trim() || '（空）', '')
  }
  return lines
}

/** One row per module: its core conclusions. */
function keyPointsTable(verdicts) {
  if (!verdicts?.length) return ['（尚无核心结论）']
  const lines = ['| 成员 | 核心结论 |', '| --- | --- |']
  for (const verdict of orderedVerdicts(verdicts)) {
    const points = (verdict.keyPoints ?? []).length ? verdict.keyPoints.map(cell).join('；') : '—'
    lines.push('| ' + cell(verdict.name ?? verdict.agentId) + ' | ' + points + ' |')
  }
  return lines
}

/** Union of every module's cited sources, de-duplicated by name + url. */
function sourceTable(verdicts) {
  const seen = new Set()
  const rows = []
  for (const verdict of verdicts ?? []) {
    for (const source of verdict.sources ?? []) {
      const key = String(source?.name ?? '') + '|' + String(source?.url ?? '')
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ owner: verdict.name ?? verdict.agentId, ...source })
    }
  }
  if (!rows.length) return ['（未列出引用来源）']
  const lines = ['| 来源 | 链接 | 日期 | 备注 | 引用者 | 白名单 |', '| --- | --- | --- | --- | --- | --- |']
  for (const row of rows) {
    const mark = SOURCE_MARK[row.whitelist] ?? '—'
    lines.push('| ' + [row.name, row.url, row.date, row.note, row.owner, mark].map(cell).join(' | ') + ' |')
  }
  return lines
}

/**
 * Whitelist violations, or a single line saying the check ran clean.
 *
 * Only emitted when a whitelist is actually configured: with no list there is
 * nothing to violate, and claiming "all clear" would be misleading.
 * @param {any} payload
 */
function whitelistSection(payload) {
  if (payload.whitelistChecked !== true) return []
  const violations = payload.sourceViolations ?? []
  if (!violations.length) return ['', '### 来源白名单校验', '', '全部引用来源均在白名单内。']
  const lines = ['', '### 来源白名单校验', '', '以下来源不在白名单内，其数据不应作为结论依据，请人工复核：', '']
  lines.push('| 引用者 | 来源 | 域名 | 问题 |', '| --- | --- | --- | --- |')
  for (const item of violations) {
    const problem = item.state === 'blocked' ? '域名不在白名单' : '缺少可核验链接'
    lines.push('| ' + [item.name, item.source, item.host || '—', problem].map(cell).join(' | ') + ' |')
  }
  return lines
}

/** Auditor verification table, one row per checked item. */
function verificationTable(verdicts) {
  const checks = []
  for (const verdict of orderedVerdicts(verdicts)) {
    if (verdict.agentId !== 'auditor') continue
    for (const check of verdict.verification ?? []) checks.push(check)
  }
  if (!checks.length) return ['（无审计校验结果）']
  const lines = ['| 核验项 | 结论 | 说明 |', '| --- | --- | --- |']
  for (const check of checks) {
    lines.push('| ' + cell(check.item) + ' | ' + (VERIFICATION_LABEL[check.verdict] ?? cell(check.verdict)) + ' | ' + cell(check.detail) + ' |')
  }
  return lines
}

/** All reported data gaps, de-duplicated in first-seen order. */
function gapsList(verdicts) {
  const seen = new Set()
  const rows = []
  for (const verdict of orderedVerdicts(verdicts)) {
    for (const gap of verdict.gaps ?? []) {
      const text = String(gap ?? '').trim()
      if (!text || seen.has(text)) continue
      seen.add(text)
      rows.push('- ' + text + '（' + show(verdict.name ?? verdict.agentId) + '）')
    }
  }
  return rows.length ? rows : ['未报告数据缺口。']
}

/** Conflict list, or an explicit no-conflict line. */
function conflictSection(conflicts, verdicts, roles) {
  if (!conflicts?.length) return ['未检出冲突（无质询，审计无矛盾）。']
  const nameOf = nameLookup(verdicts, roles)
  const lines = ['| 类型 | 涉及成员 | 说明 |', '| --- | --- | --- |']
  for (const conflict of conflicts) {
    lines.push(
      '| ' + cell(conflict.kindLabel ?? CONFLICT_LABEL[conflict.kind] ?? conflict.kind) + ' | ' +
      cell((conflict.agents ?? []).map(nameOf).join('、')) + ' | ' + cell(conflict.detail) + ' |'
    )
  }
  return lines
}

/** How many discussion rounds actually happened. */
function discussionCount(payload) {
  return (payload.transcript ?? []).filter((entry) => entry.kind === 'discussion').length
}

/** One-line run header shared by both renderers. */
function runHeader(payload) {
  return (
    '> 执行器：' + show(payload.executor) + ' · 步数 ' + payload.steps + '/' + payload.maxSteps +
    ' · 讨论 ' + discussionCount(payload) + '/' + payload.maxRounds + ' 轮 · 会话 ' + payload.sessionId
  )
}

/** Evidence coverage: what each member company's pack actually contained. */
function evidenceSection(evidence) {
  if (!evidence) return []
  const lines = ['', '### 七、证据包覆盖', '', '成员公司：' + ((evidence.tickers ?? []).join('、') || '（无）')]
  for (const company of evidence.companies ?? []) {
    const marks = []
    marks.push('财务 ' + (company.financial?.available ? '✅ ' + (company.financial.periods ?? []).length + ' 期' : '❌'))
    marks.push('分部 ' + (company.segment?.available ? '✅' : '❌'))
    marks.push('关键指标 ' + (company.keyMetrics?.available ? '✅' : '❌'))
    lines.push('- ' + company.ticker + '：' + marks.join(' · '))
  }
  return lines
}

/** Failure list, so a partial run is never mistaken for a full one. */
function failureSection(failures, verdicts, roles) {
  if (!failures?.length) return []
  const nameOf = nameLookup(verdicts, roles)
  const lines = ['', '### 未完成的分支', '']
  for (const failure of failures) {
    lines.push('- ' + show(nameOf(failure.agentId)) + '（' + show(failure.phase ?? '第 ' + failure.round + ' 轮') + '）：' + show(failure.error))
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
 * Render a finished industry analysis.
 * @param {any} payload from application/industry/coordinator.js
 * @param {{disclaimer?:string}} [options]
 */
export function renderIndustry(payload, options = {}) {
  const title = payload.industryName ?? payload.industryId ?? '行业'
  const lines = ['## ' + title + ' 行业分析报告', '', runHeader(payload)]
  lines.push('', '### 一、分析报告正文', '')
  lines.push(...moduleSection(payload.verdicts))
  lines.push('', '### 二、各模块核心结论', '')
  lines.push(...keyPointsTable(payload.verdicts))
  lines.push('', '### 三、来源总表', '')
  lines.push(...sourceTable(payload.verdicts))
  lines.push('', '### 四、审计校验表', '')
  lines.push(...verificationTable(payload.verdicts))
  lines.push('', '### 五、数据缺口清单', '')
  lines.push(...gapsList(payload.verdicts))
  lines.push('', '### 六、讨论轨迹', '')
  const discussions = (payload.transcript ?? []).filter((entry) => entry.kind === 'discussion')
  const auditEntry = (payload.transcript ?? []).find((entry) => entry.kind === 'audit')
  const nameOf = nameLookup(payload.verdicts, payload.roles)
  lines.push('审计：' + (auditEntry ? ((auditEntry.speakers ?? []).map(nameOf).join('、') || '（未给出结论）') + ' 已尝试核验各模块' : '未执行'))
  lines.push('讨论：' + (discussions.length
    ? discussions.map((entry) => '第 ' + entry.round + ' 轮 ' + ((entry.speakers ?? []).map(nameOf).join('、') || '（无有效发言）')).join('；')
    : '首轮后无待解决冲突，未进入讨论'))
  lines.push(...whitelistSection(payload))
  lines.push(...evidenceSection(payload.evidence))
  lines.push(...failureSection(payload.failures, payload.verdicts, payload.roles))
  lines.push(...warningSection(payload.warnings))
  const disclaimer = options.disclaimer ?? payload.disclaimer
  if (disclaimer) lines.push('', '---', '', disclaimer)
  return lines.join('\n')
}

/**
 * Render a paused industry analysis: progress so far plus the decision the user owes.
 * @param {any} payload from application/industry/coordinator.js
 */
export function renderIndustryPause(payload) {
  const title = payload.industryName ?? payload.industryId ?? '行业'
  const lines = ['## ' + title + ' 行业分析已暂停', '']
  lines.push('> ' + show(payload.pauseReason))
  lines.push(runHeader(payload))
  lines.push('', '### 当前进展', '')
  lines.push(...keyPointsTable(payload.verdicts))
  lines.push('', '### 尚未收敛的分歧', '')
  lines.push(...conflictSection(payload.conflicts, payload.verdicts, payload.roles))
  lines.push(...failureSection(payload.failures, payload.verdicts, payload.roles))
  lines.push('', '### 需要你决定', '')
  lines.push('继续讨论会消耗更多步数，你可以：')
  lines.push('- 继续：invest_industry({ sessionId: "' + payload.sessionId + '", continue: true })')
  lines.push('- 加预算：invest_industry({ sessionId: "' + payload.sessionId + '", continue: true, maxSteps: 80 })')
  lines.push('- 直接收敛：invest_industry({ sessionId: "' + payload.sessionId + '", maxRounds: 0 })')
  return lines.join('\n')
}
