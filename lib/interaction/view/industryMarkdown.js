/**
 * Industry-analysis Markdown view (design: view layer).
 *
 * Pure rendering over the L2 industry payload: no data access, no LLM calls.
 * Two entry points, because a paused run and a finished run ask the reader for
 * different things — one needs a decision, the other needs the conclusion.
 * @module lib/interaction/view/industryMarkdown
 */
import { CONFLICT_LABEL } from '../../application/industry/conflict.js'
import { MATRIX_DIMENSIONS, REQUIRED_QUESTIONS } from '../../application/industry/prompt.js'

const show = (value) => (value == null || value === '' ? '—' : String(value))
/** Section order of the finished report: analysts first, then profit, company, auditor. */
const ROLE_ORDER = ['market', 'moat', 'profit', 'company', 'auditor']
const VERIFICATION_LABEL = { verified: '✅ 一致', conflict: '⚠️ 矛盾', missing: '❌ 缺失' }
/** Whitelist verdict marks shown in the source table. */
const SOURCE_MARK = { allowed: '✅ 白名单内', blocked: '⚠️ 白名单外', unlisted: '❌ 无链接' }
/** Evidence drafts in the order requested by the report template. */
const DRAFTS = [
  { agentId: 'company', title: '财务对比表（个股分析师底稿）' },
  { agentId: 'moat', title: '五力表与护城河五源表（竞争优势分析师底稿）' },
  { agentId: 'profit', title: 'ROE/杜邦表与利润桥（利润分析师底稿）' },
  { agentId: 'market', title: '周期与市场体量底稿（市场体量分析师底稿）' }
]
const DRAFT_INDEX = [
  ['财务对比表', '3.2 个股分析师底稿'],
  ['五力表', '3.3 竞争优势分析师底稿'],
  ['护城河五源表', '3.3 竞争优势分析师底稿'],
  ['ROE/杜邦表', '3.4 利润分析师底稿'],
  ['利润桥', '3.4 利润分析师底稿'],
  ['缺口表', '3.6 缺口表'],
  ['审计意见', '3.7 审计意见、方法与口径声明'],
  ['方法与口径声明', '3.7 审计意见、方法与口径声明（复核：审计师）']
]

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
  if (!violations.length) return ['', '#### 来源白名单校验', '', '全部引用来源均在白名单内。']
  const lines = ['', '#### 来源白名单校验', '', '以下来源不在白名单内，其数据不应作为结论依据，请人工复核：', '']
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

/** Final verdict of one role, or null when that role did not answer. */
function roleVerdict(verdicts, agentId) {
  return (verdicts ?? []).find((verdict) => verdict.agentId === agentId) ?? null
}

/** Summary: one-sentence industry positioning. */
function positioningSection(verdicts) {
  const value = String(roleVerdict(verdicts, 'market')?.positioning ?? '').trim()
  return ['**一句话行业定位**：' + (value || '数据不足')]
}

/** Summary: exactly four numbered theses, one per analyst. */
function thesesSection(verdicts) {
  const lines = ['', '**四条中心论点**（每条含 1 个数字）：', '']
  const ids = ['market', 'profit', 'moat', 'company']
  ids.forEach((id, index) => {
    const thesis = String(roleVerdict(verdicts, id)?.thesis ?? '').trim()
    lines.push((index + 1) + '. ' + (thesis || '数据不足'))
  })
  return lines
}

/** Summary: conclusion matrix, four dimension rows across M companies. */
function matrixSection(verdicts, payload) {
  const rows = roleVerdict(verdicts, 'company')?.matrix ?? []
  const companies = rows.length
    ? rows.map((row) => row.company)
    : ((payload.tickers ?? payload.evidence?.tickers ?? []).length ? payload.tickers ?? payload.evidence.tickers : ['（成员公司）'])
  const lines = [
    '',
    '**结论矩阵**（' + companies.length + ' 家公司 × 4 行）：',
    '',
    '| 维度 | ' + companies.map(cell).join(' | ') + ' |',
    '| --- | ' + companies.map(() => '---').join(' | ') + ' |'
  ]
  const byCompany = new Map(rows.map((row) => [row.company, row]))
  for (const dim of MATRIX_DIMENSIONS) {
    const cells = companies.map((name) => cell(byCompany.get(name)?.[dim.key] || '数据不足'))
    lines.push('| ' + dim.label + ' | ' + cells.join(' | ') + ' |')
  }
  return lines
}

/** Summary: what this draft explicitly cannot answer. */
function cannotAnswerSection(verdicts) {
  const items = roleVerdict(verdicts, 'auditor')?.cannotAnswer ?? []
  const lines = ['', '**本稿不能回答什么**：', '']
  lines.push(...(items.length ? items.map((item) => '- ' + show(item)) : ['- 数据不足（详见 3.6 缺口表）']))
  return lines
}

/** Four required questions, answered by the accountable role. */
function questionsSection(verdicts) {
  const lines = []
  for (const question of REQUIRED_QUESTIONS) {
    const answer = String(roleVerdict(verdicts, question.roleId)?.answer ?? '').trim()
    lines.push('', '#### ' + question.label, '', answer || '数据不足（该角色本轮未给出此问答案）')
  }
  return lines
}

/** Draft index and each role's full evidence module. */
function draftsSection(payload) {
  const lines = ['', '#### 3.1 底稿索引', '', '| 底稿项 | 出处 |', '| --- | --- |']
  for (const [item, where] of DRAFT_INDEX) lines.push('| ' + item + ' | ' + where + ' |')
  DRAFTS.forEach((draft, index) => {
    const verdict = roleVerdict(payload.verdicts, draft.agentId)
    lines.push('', '#### 3.' + (index + 2) + ' ' + draft.title, '')
    lines.push(String(verdict?.module ?? '').trim() || '（该角色本轮未产出底稿）')
  })
  return lines
}

/** Evidence coverage: what each member company's pack actually contained. */
function evidenceSection(evidence) {
  if (!evidence) return []
  const lines = ['', '成员公司：' + ((evidence.tickers ?? []).join('、') || '（无）')]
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
  const lines = ['', '#### 未完成的分支', '']
  for (const failure of failures) {
    lines.push('- ' + show(nameOf(failure.agentId)) + '（' + show(failure.phase ?? '第 ' + failure.round + ' 轮') + '）：' + show(failure.error))
  }
  return lines
}

/** Warning list. */
function warningSection(warnings) {
  if (!warnings?.length) return []
  const lines = ['', '#### 数据提示', '']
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
  lines.push('', '### 一、报告摘要', '')
  lines.push(...positioningSection(payload.verdicts))
  lines.push(...thesesSection(payload.verdicts))
  lines.push(...matrixSection(payload.verdicts, payload))
  lines.push(...cannotAnswerSection(payload.verdicts))
  lines.push('', '### 二、四个必答问题')
  lines.push(...questionsSection(payload.verdicts))
  lines.push('', '### 三、证据与底稿')
  lines.push(...draftsSection(payload))
  lines.push('', '#### 3.6 缺口表', '')
  lines.push(...gapsList(payload.verdicts))
  lines.push('', '#### 3.7 审计意见、方法与口径声明（复核：审计师）', '')
  lines.push(String(roleVerdict(payload.verdicts, 'auditor')?.module ?? '').trim() || '（审计师本轮未产出审计意见）', '')
  lines.push(...verificationTable(payload.verdicts))
  lines.push('', '#### 3.8 来源总表', '')
  lines.push(...sourceTable(payload.verdicts))
  lines.push(...whitelistSection(payload))
  lines.push('', '#### 3.9 讨论轨迹与证据包覆盖', '')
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
