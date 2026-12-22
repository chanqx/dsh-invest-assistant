/**
 * L2 industry-analysis: the coordinator.
 *
 * The coordinator owns sequencing and nothing else — it never forms its own
 * industry view. It gathers one frozen evidence pack (industry config plus each
 * member company's statements), runs the analysts in parallel, hands their
 * modules to the auditor, then runs bounded discussion rounds only while a
 * conflict stays open (explicit challenge or a failed verification).
 *
 * Budget discipline: every agent call costs exactly one step. The budget is
 * checked *before* dispatch, so a paused run always stops on a round boundary
 * and its saved state is replayable — resuming with the same sessionId
 * continues the same rounds instead of restarting them.
 * @module lib/application/industry/coordinator
 */
import { listIndustries, loadIndustryConfig } from '../../infra/base/config.js'
import { detectIndustryConflicts } from './conflict.js'
import { gatherIndustryEvidence, renderIndustryEvidenceText } from './evidence.js'
import { auditPrompt, discussionPrompt, firstRoundPrompt, systemPrompt } from './prompt.js'
import { isAuditor, personaWarnings, resolveRoles } from './roles.js'
import { createSession, loadSession, saveSession } from './session.js'
import { createHostSubagentExecutor } from './executors/hostSubagent.js'
import { createInlineRoleExecutor } from './executors/inlineRole.js'
import { annotateSources, webWhitelist, whitelistEmpty, whitelistPromptText } from '../whitelist.js'

/**
 * Choose the executor. `auto` prefers real host subagents and degrades to
 * inline role play; an explicit choice is honoured even when unavailable, so a
 * misconfiguration is reported instead of silently downgraded.
 * @param {any} config
 * @param {{executor?:string, deps:any}} options
 */
function pickExecutor(config, options) {
  // An injected executor wins outright: tests and embedders pin one instead of
  // relying on whichever host services happen to be present.
  if (options.deps?.executorOverride) return options.deps.executorOverride
  const settings = config?.industry ?? {}
  const wanted = String(options.executor ?? settings.executor ?? 'auto').toLowerCase()
  const host = createHostSubagentExecutor({
    subagents: options.deps?.subagents,
    parent: options.deps?.parent,
    provider: settings.subagent?.provider,
    maxDepth: settings.subagent?.maxDepth,
    timeoutMs: settings.subagent?.timeoutMs
  })
  const inline = createInlineRoleExecutor({
    chat: options.deps?.chat,
    retries: settings.llm?.retries,
    timeoutMs: settings.llm?.timeoutMs
  })
  if (wanted === 'host' || wanted === 'subagent') return host
  if (wanted === 'inline' || wanted === 'llm') return inline
  if (host.available) return host
  return inline
}

/**
 * Choose the executor for the audit and discussion rounds.
 *
 * Those rounds hand the member the same frozen evidence pack it already read:
 * the task is to defend or revise a position, not to go fetch data. The default
 * is one plain LLM call per member; `industry.discussionExecutor: "host"` keeps
 * the heavier path, and an unconfigured LLM degrades to the main executor.
 * @param {any} config
 * @param {{deps:any}} options
 * @returns {any|null} null means "reuse the main executor"
 */
function pickDiscussionExecutor(config, options) {
  if (options.deps?.executorOverride) return null
  const settings = config?.industry ?? {}
  const wanted = String(settings.discussionExecutor ?? 'inline').toLowerCase()
  if (wanted === 'host' || wanted === 'subagent') return null
  const inline = createInlineRoleExecutor({
    chat: options.deps?.chat,
    retries: settings.llm?.retries,
    timeoutMs: settings.llm?.timeoutMs
  })
  return inline.available ? inline : null
}

/** Run one participant and record the outcome. */
async function runRole(executor, role, prompt, project, signal) {
  const result = await executor.run({
    agentId: role.id,
    name: role.name,
    system: systemPrompt(role, project),
    user: prompt,
    contract: 'module',
    signal
  })
  if (result?.ok && result.verdict) return { verdict: result.verdict, error: null }
  return { verdict: null, error: String(result?.error ?? '未知错误') }
}

/**
 * Dispatch a batch of roles under a step budget.
 * @param {{executor:any, roles:Array<any>, promptFor:(role:any)=>string, phase:string,
 *   state:any, concurrency:number, project:any, signal?:AbortSignal}} options
 */
async function dispatch(options) {
  const { executor, roles, promptFor, state, concurrency, project, phase } = options
  const outcomes = []
  let paused = false
  const queue = [...roles]
  const worker = async () => {
    for (;;) {
      if (paused) return
      if (queue.length === 0) return
      if (state.steps >= state.maxSteps) {
        paused = true
        return
      }
      const role = queue.shift()
      state.steps += 1
      const outcome = await runRole(executor, role, promptFor(role), project, options.signal)
      outcomes.push({ role, phase, ...outcome })
    }
  }
  const width = Math.max(1, Math.min(concurrency, roles.length))
  await Promise.all(Array.from({ length: width }, () => worker()))
  return { outcomes, paused }
}

/** Ids of the members who already spoke in one round. */
function answeredIds(state, round) {
  const seen = new Set()
  for (const verdict of state.verdicts ?? []) {
    if (verdict.round === round) seen.add(verdict.agentId)
  }
  return seen
}

/** Everything about a module that counts as "the judgment". */
function signatureOf(entry) {
  return JSON.stringify({
    module: entry.module,
    keyPoints: entry.keyPoints,
    sources: entry.sources,
    challenges: entry.challenges,
    verification: entry.verification,
    gaps: entry.gaps
  })
}

/** Merge a fresh module into the state's verdict list. */
function applyVerdict(state, verdict, round) {
  const entry = { ...verdict, round }
  const index = state.verdicts.findIndex((item) => item.agentId === verdict.agentId)
  if (index >= 0) {
    const previous = state.verdicts[index]
    entry.changed = signatureOf(previous) !== signatureOf(verdict)
    state.verdicts[index] = entry
  } else {
    state.verdicts.push(entry)
  }
  // The per-round trail is append-only: `verdicts` keeps the latest position so
  // the report reads as one view, while the transcript quotes every round.
  state.history ??= []
  state.history.push({ ...entry })
  return entry
}

/**
 * Assemble the payload shared by every terminal state (completed/paused/failed).
 *
 * Cited sources are checked against the web whitelist here rather than at parse
 * time: this is the single exit every terminal state passes through, so a paused
 * run reports the same violations a completed one would.
 */
function basePayload(state, warnings, config) {
  const checked = annotateSources(state.verdicts ?? [], config)
  return {
    ok: true,
    status: state.status,
    sessionId: state.sessionId,
    industryId: state.industryId,
    industryName: state.industryName,
    tickers: state.tickers,
    ticker: state.tickers?.[0] ?? '',
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    executor: state.executor,
    steps: state.steps,
    maxSteps: state.maxSteps,
    rounds: state.discussionRound,
    discussionRound: state.discussionRound,
    maxRounds: state.maxRounds,
    roles: state.roles,
    verdicts: checked.verdicts,
    history: state.history,
    conflicts: state.conflicts,
    /** False when no whitelist is configured, so the report can say "not checked". */
    whitelistChecked: checked.checked,
    sourceViolations: checked.violations,
    consensus: null,
    failures: state.failures,
    transcript: state.transcript,
    evidence: state.evidence,
    disclaimer: config?.industry?.report?.disclaimer ?? '',
    warnings
  }
}

/** Mark the session paused and persist it. */
function pause(config, state, reason) {
  state.status = 'paused'
  state.pauseReason = reason
  state.updatedAt = new Date().toISOString()
  state.conflicts = detectIndustryConflicts(state.verdicts).items
  saveSession(config, state)
  return { ...basePayload(state, state.evidence?.warnings ?? [], config), pauseReason: reason }
}

/** The session ended with no usable module from anyone. */
function failedPayload(state, warnings, config) {
  state.status = 'failed'
  state.updatedAt = new Date().toISOString()
  saveSession(config, state)
  return {
    ...basePayload(state, warnings, config),
    ok: false,
    error: '全部 ' + state.roles.length + ' 个角色都没有给出可解析的结论，本次行业分析无效'
  }
}

/** Collect the failure entries from one dispatch batch. */
function recordOutcomes(state, outcomes, round) {
  for (const outcome of outcomes) {
    if (outcome.verdict) {
      applyVerdict(state, outcome.verdict, round)
    } else {
      state.failures.push({ agentId: outcome.role.id, phase: outcome.phase, round, error: outcome.error })
    }
  }
}

/**
 * Run (or resume) one industry-analysis session.
 * @param {any} config runtime config
 * @param {{industry?:string, tickers?:string[]|string, sessionId?:string, continue?:boolean,
 *   only?:string[], exclude?:string[], executor?:string, maxSteps?:number, maxRounds?:number}} [input]
 * @param {{executorOverride?:any, evidenceOverride?:any, signal?:AbortSignal, parent?:any,
 *   subagents?:any, chat?:Function}} [deps]
 */
export async function runIndustry(config, input = {}, deps = {}) {
  const settings = config?.industry ?? {}
  const warnings = []
  let state = null

  if (input.sessionId && input.continue !== false) {
    state = loadSession(config, input.sessionId)
    if (!state) warnings.push('未找到会话 ' + input.sessionId + '，已按新会话启动')
  }

  if (state) {
    if (Number.isFinite(input.maxSteps) && input.maxSteps > 0) state.maxSteps = input.maxSteps
    if (Number.isFinite(input.maxRounds) && input.maxRounds >= 0) state.maxRounds = input.maxRounds
  } else {
    const industryId = String(input.industry ?? '').trim().toLowerCase()
    if (!industryId) return { ok: false, error: '缺少 industry 参数（例如 industry: "coal" 或 "liner"）' }
    const industryCfg = loadIndustryConfig(config, industryId)
    if (!industryCfg) {
      const available = listIndustries(config).join('、') || '（无）'
      return { ok: false, error: '未找到行业配置：' + industryId + '（可用：' + available + '）' }
    }
    const roles = resolveRoles(config, { only: input.only, exclude: input.exclude })
    if (roles.length === 0) return { ok: false, error: '没有可用的行业分析角色' }
    const evidence = deps.evidenceOverride ?? await gatherIndustryEvidence(config, industryCfg, {
      tickers: input.tickers,
      web: deps.web,
      signal: deps.signal,
      webSettings: config?.industry?.webEvidence
    })
    warnings.push(...(evidence.warnings ?? []))
    state = createSession(config, {
      industryId: industryCfg.id,
      industryName: industryCfg.name ?? industryCfg.id,
      tickers: evidence.tickers,
      roles: roles.map((role) => ({
        id: role.id,
        name: role.name,
        kind: role.kind,
        focus: role.focus,
        personaFile: role.personaFile ?? ''
      })),
      evidence,
      maxSteps: input.maxSteps ?? settings.maxSteps,
      maxRounds: input.maxRounds ?? settings.maxRounds
    })
  }

  const evidenceText = renderIndustryEvidenceText(state.evidence)
  const storedIds = (state.roles ?? []).map((role) => role.id)
  const only = input.only?.length ? input.only : storedIds
  const allRoles = resolveRoles(config, { only, exclude: input.exclude })
  if (allRoles.length === 0) return { ok: false, error: '没有可用的行业分析角色' }
  warnings.push(...personaWarnings(allRoles))
  const roleById = new Map(allRoles.map((role) => [role.id, role]))
  const project = {
    guidance: state.evidence?.guidance?.text ?? '',
    outputTables: state.evidence?.industry?.outputTables ?? settings.outputTables,
    webGapFill: settings.webGapFill === true,
    // The whitelist is rendered once per run: it is config, not state, so every
    // member and every round sees exactly the same allowed domains.
    whitelistText: whitelistPromptText(webWhitelist(config))
  }
  const target = { industryId: state.industryId, industryName: state.industryName, tickers: state.tickers }

  const executor = pickExecutor(config, { executor: input.executor, deps })
  if (!executor.available) {
    return {
      ok: false,
      error: '没有可用的执行器：' + (executor.reason ?? '未知原因'),
      hint: '请配置 config/industry/industry.json 的 llm 端点，或在启用了 tool-subagent 的宿主会话中运行。'
    }
  }
  state.executor = executor.kind
  const discussionExecutor = pickDiscussionExecutor(config, { deps }) ?? executor
  const concurrency = Math.max(1, Number(settings.concurrency) || 3)
  const maxSpeakers = Math.max(2, Number(settings.maxSpeakersPerRound) || 4)

  const analysts = allRoles.filter((role) => !isAuditor(role))
  const auditorRole = allRoles.find((role) => isAuditor(role)) ?? null

  // Phase 1 — openings: every analyst reads the same pack and writes a module.
  if (state.round === 0) {
    const peers = allRoles.map((role) => ({ id: role.id, name: role.name }))
    const answered = answeredIds(state, 0)
    const pending = analysts.filter((role) => !answered.has(role.id))
    const batch = pending.length
      ? await dispatch({
          executor,
          roles: pending,
          promptFor: (role) => firstRoundPrompt(target, evidenceText, peers.filter((peer) => peer.id !== role.id), role),
          phase: 'opening',
          state,
          concurrency,
          project,
          signal: deps.signal
        })
      : { outcomes: [], paused: false }
    recordOutcomes(state, batch.outcomes, 0)
    if (batch.paused) return pause(config, state, '首轮分析未能在步数预算内完成')
    state.round = 1
    state.transcript.push({ round: 0, kind: 'opening', speakers: batch.outcomes.filter((o) => o.verdict).map((o) => o.role.id), at: new Date().toISOString() })
  }

  // Phase 2 — audit: the auditor reviews the analysts' modules against the pack.
  if (state.round === 1) {
    if (auditorRole) {
      const answered = answeredIds(state, 1)
      const pending = answered.has(auditorRole.id) ? [] : [auditorRole]
      if (pending.length) {
        const analystVerdicts = state.verdicts.filter((verdict) => verdict.agentId !== auditorRole.id)
        const batch = await dispatch({
          executor: discussionExecutor,
          roles: pending,
          promptFor: (role) => auditPrompt(target, evidenceText, analystVerdicts, role),
          phase: 'audit',
          state,
          concurrency: 1,
          project,
          signal: deps.signal
        })
        recordOutcomes(state, batch.outcomes, 1)
        if (batch.paused) return pause(config, state, '审计轮未能在步数预算内完成')
        const spoke = batch.outcomes.filter((o) => o.verdict).map((o) => o.role.id)
        state.transcript.push({ round: 1, kind: 'audit', speakers: spoke, at: new Date().toISOString() })
        if (spoke.length === 0) warnings.push('审计师未能给出结论，后续报告不含审计校验表')
      }
    }
    state.round = 2
  }

  // Phase 3 — bounded discussion rounds, only while a conflict is still open.
  while (state.discussionRound < state.maxRounds) {
    const detected = detectIndustryConflicts(state.verdicts)
    state.conflicts = detected.items
    if (!detected.conflicted) break
    const speakers = detected.speakers.map((id) => roleById.get(id)).filter(Boolean).slice(0, maxSpeakers)
    if (speakers.length === 0) break
    const round = state.round
    const roster = Array.isArray(state.roundSpeakers) && state.roundSpeakers.length
      ? state.roundSpeakers.map((id) => roleById.get(id)).filter(Boolean)
      : speakers
    if (roster.length === 0) break
    const answered = answeredIds(state, round)
    const pending = roster.filter((role) => !answered.has(role.id))
    state.roundSpeakers = roster.map((role) => role.id)
    let stop = false
    if (pending.length) {
      const roundNo = state.discussionRound + 1
      const batch = await dispatch({
        executor: discussionExecutor,
        roles: pending,
        promptFor: (role) => discussionPrompt(target, evidenceText, state.verdicts, detected.items, roundNo, role),
        phase: 'discussion',
        state,
        concurrency,
        project,
        signal: deps.signal
      })
      let revised = 0
      for (const outcome of batch.outcomes) {
        if (outcome.verdict) {
          const entry = applyVerdict(state, outcome.verdict, round)
          if (entry.changed) revised += 1
        } else {
          state.failures.push({ agentId: outcome.role.id, phase: 'discussion', round, error: outcome.error })
        }
      }
      if (batch.paused) return pause(config, state, '第 ' + roundNo + ' 轮讨论未能在步数预算内完成')
      const spoke = batch.outcomes.filter((o) => o.verdict).map((o) => o.role.id)
      if (spoke.length === 0) {
        warnings.push('第 ' + roundNo + ' 轮讨论全体失败，已停止讨论')
        stop = true
      } else if (revised === 0) {
        // Every speaker re-submitted the same judgment: another identical round
        // would waste steps, so converge early.
        warnings.push('第 ' + roundNo + ' 轮讨论无人修改模块，已提前收敛')
        stop = true
      }
      state.transcript.push({ round, kind: 'discussion', speakers: state.roundSpeakers ?? spoke, at: new Date().toISOString() })
    }
    state.roundSpeakers = null
    state.discussionRound += 1
    state.round += 1
    if (stop) break
  }

  // Finalize.
  state.conflicts = detectIndustryConflicts(state.verdicts).items
  state.updatedAt = new Date().toISOString()
  if (state.conflicts.length > 0 && state.discussionRound >= state.maxRounds) {
    warnings.push('仍有 ' + state.conflicts.length + ' 项分歧未在 ' + state.maxRounds + ' 轮讨论内收敛，已按当前立场写报告')
  }
  const missing = (state.roles ?? []).filter((role) => !state.verdicts.some((verdict) => verdict.agentId === role.id))
  if (missing.length > 0) {
    warnings.push('以下成员未给出结论，本次分析不含其模块：' + missing.map((role) => role.name).join('、'))
  }
  if (state.verdicts.length === 0) return failedPayload(state, warnings, config)
  state.status = 'completed'
  saveSession(config, state)
  return { ...basePayload(state, warnings, config), ok: true }
}
