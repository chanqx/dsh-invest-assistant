/**
 * L2 stock-diagnosis: the coordinator.
 *
 * The coordinator owns sequencing and nothing else — it never forms its own
 * market view. It gathers one frozen evidence pack, hands every participant the
 * same facts, collects their verdicts, detects conflicts, and runs bounded
 * discussion rounds until the council either converges or exhausts its budget.
 *
 * Budget discipline: every agent call costs exactly one step. The coordinator
 * checks the budget *before* dispatching, so a paused run always stops on a
 * round boundary and its saved state is replayable — resuming with the same
 * sessionId continues the same rounds instead of restarting them.
 * @module lib/application/diagnosis/coordinator
 */
import { normalizeTicker } from '../../infra/base/util.js'
import { detectConflicts, stanceOf, STANCE_LABEL } from './conflict.js'
import { gatherEvidence, renderEvidenceText } from './evidence.js'
import { ACTION_LABEL, discussionPrompt, firstRoundPrompt, systemPrompt } from './prompt.js'
import { resolveRoles } from './roles.js'
import { createSession, loadSession, saveSession } from './session.js'
import { createHostSubagentExecutor } from './executors/hostSubagent.js'
import { createInlineRoleExecutor } from './executors/inlineRole.js'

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
  const settings = config?.diagnosis ?? {}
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
 * Run one participant and record the outcome.
 * @returns {Promise<{verdict:any|null, error:string|null}>}
 */
async function runRole(executor, role, prompt, signal) {
  const result = await executor.run({
    agentId: role.id,
    name: role.name,
    system: systemPrompt(role),
    user: prompt,
    signal
  })
  if (result?.ok && result.verdict) return { verdict: result.verdict, error: null }
  return { verdict: null, error: String(result?.error ?? '未知错误') }
}

/**
 * Dispatch a batch of roles under a step budget.
 *
 * Returns the entries it managed to run plus whether the budget stopped it.
 * @param {{executor:any, roles:Array<any>, promptFor:(role:any)=>string, state:any,
 *          concurrency:number, signal?:AbortSignal}} options
 */
async function dispatch(options) {
  const { executor, roles, promptFor, state, concurrency } = options
  const outcomes = []
  let paused = false
  const queue = [...roles]
  const worker = async () => {
    for (;;) {
      if (paused) return
      // An empty queue ends the batch, not the budget: checking the budget
      // first would report a pause when the last role lands exactly on the cap.
      if (queue.length === 0) return
      // Budget is checked immediately before dispatch so a paused run never
      // overshoots by a whole batch.
      if (state.steps >= state.maxSteps) {
        paused = true
        return
      }
      const role = queue.shift()
      state.steps += 1
      const outcome = await runRole(executor, role, promptFor(role), options.signal)
      outcomes.push({ role, ...outcome })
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

/** Merge a fresh verdict into the state's verdict list. */
function applyVerdict(state, verdict, round) {
  const entry = { ...verdict, round }
  const index = state.verdicts.findIndex((item) => item.agentId === verdict.agentId)
  if (index >= 0) {
    const previous = state.verdicts[index]
    entry.changed = previous.action !== verdict.action || previous.confidence !== verdict.confidence
    entry.previousAction = previous.action
    state.verdicts[index] = entry
  } else {
    state.verdicts.push(entry)
  }
  // The per-round trail is append-only: `verdicts` keeps the latest position so
  // the council table reads as one view, while the report quotes every round.
  // `??= []` keeps a session saved before this field existed resumable.
  state.history ??= []
  state.history.push({ ...entry })
  return entry
}

/**
 * Aggregate the council's final positions into one recommendation.
 * Confidence-weighted vote: a single 90-confidence buy outweighs two 30s, which
 * is the behaviour a real investment committee has.
 * @param {Array<any>} verdicts
 */
function consensusOf(verdicts) {
  const weights = new Map()
  for (const verdict of verdicts) {
    weights.set(verdict.action, (weights.get(verdict.action) ?? 0) + Math.max(1, Number(verdict.confidence ?? 0)))
  }
  const ranked = [...weights.entries()].sort((a, b) => b[1] - a[1])
  const [action, weight] = ranked[0] ?? ['hold', 0]
  const total = ranked.reduce((sum, entry) => sum + entry[1], 0)
  const support = total > 0 ? Math.round((weight / total) * 100) : 0
  const stance = stanceOf(action)
  const dissent = verdicts.filter((verdict) => stanceOf(verdict.action) !== stance)
  return {
    action,
    label: ACTION_LABEL[action] ?? action,
    stance,
    stanceLabel: STANCE_LABEL[stance] ?? stance,
    support,
    unanimous: dissent.length === 0,
    dissent: dissent.map((verdict) => ({ agentId: verdict.agentId, name: verdict.name, action: verdict.action }))
  }
}

/**
 * Run (or resume) one diagnosis.
 *
 * @param {any} config runtime config
 * @param {{ticker:string, sessionId?:string, continue?:boolean, only?:string[],
 *   exclude?:string[], executor?:string, maxSteps?:number, maxRounds?:number}} input
 * @param {{subagents?:any, parent?:any, chat?:Function, signal?:AbortSignal}} [deps]
 */
export async function runDiagnosis(config, input = {}, deps = {}) {
  const settings = config?.diagnosis ?? {}
  const { ticker, market } = normalizeTicker(input.ticker)
  const warnings = []

  // --- resume or start ---
  let state = null
  if (input.sessionId && input.continue !== false) {
    state = loadSession(config, input.sessionId)
    if (!state) warnings.push('未找到会话 ' + input.sessionId + '，已按新会话启动')
  }
  if (state) {
    if (state.status === 'completed') {
      warnings.push('该会话已结束，返回上次结果')
      return completedPayload(state, warnings, config)
    }
    // Note: a falsy fallback would swallow an explicit 0, and maxRounds:0 is
    // the documented "stop discussing, converge now" switch.
    const nextSteps = Number(input.maxSteps)
    const nextRounds = Number(input.maxRounds)
    if (Number.isFinite(nextSteps) && nextSteps > 0) state.maxSteps = nextSteps
    if (Number.isFinite(nextRounds) && nextRounds >= 0) state.maxRounds = nextRounds
  } else {
    const roles = resolveRoles(config, { only: input.only, exclude: input.exclude })
    if (roles.length === 0) return { ok: false, error: '没有可用的诊断角色' }
    const evidence = deps?.evidenceOverride ?? (await gatherEvidence(config, ticker))
    warnings.push(...(evidence.warnings ?? []))
    state = createSession(config, {
      ticker,
      market,
      // Dimensions travel with the roster so a stored session can render its
      // scorecard without re-reading config that may have changed since.
      roles: roles.map((role) => ({ id: role.id, name: role.name, focus: role.focus, dimensions: role.dimensions })),
      evidence,
      maxSteps: input.maxSteps ?? settings.maxSteps,
      maxRounds: input.maxRounds ?? settings.maxRounds
    })
  }

  const evidenceText = renderEvidenceText(state.evidence)
  const executor = pickExecutor(config, { executor: input.executor, deps })
  if (!executor.available) {
    return {
      ok: false,
      error: '没有可用的执行器：' + (executor.reason ?? '未知原因'),
      hint: '请配置 config/diagnosis.json 的 llm 端点，或在启用了 tool-subagent 的宿主会话中运行。'
    }
  }

  state.executor = executor.kind
  // On resume the stored roster wins unless the caller asks for a different one:
  // a session started with a role filter must not silently grow to the full
  // council on its second call.
  const storedIds = (state.roles ?? []).map((role) => role.id)
  const only = input.only?.length ? input.only : storedIds
  const allRoles = resolveRoles(config, { only, exclude: input.exclude })
  // A stored roster can go stale when the config file is edited between calls;
  // refuse loudly rather than finishing a run with nobody in it.
  if (allRoles.length === 0) return { ok: false, error: '没有可用的诊断角色' }
  const roleById = new Map(allRoles.map((role) => [role.id, role]))
  const concurrency = Math.max(1, Number(settings.concurrency) || 3)
  const gap = Number(settings.conflict?.confidenceGap ?? 30)
  const maxSpeakers = Math.max(2, Number(settings.maxSpeakersPerRound) || 4)

  // --- first round ---
  if (state.round === 0) {
    const peers = allRoles.map((role) => ({ id: role.id, name: role.name }))
    // A resume may land mid-opening-round, so only ask the members who have not
    // spoken yet: re-asking the others would spend budget twice for one answer.
    const answered = answeredIds(state, 0)
    const pending = allRoles.filter((role) => !answered.has(role.id))
    const batch = pending.length
      ? await dispatch({
        executor,
        roles: pending,
        promptFor: (role) =>
          firstRoundPrompt({ ticker: state.ticker, market: state.market }, evidenceText, peers, role),
        state,
        concurrency,
        signal: deps.signal
      })
      : { outcomes: [], paused: false }
    for (const outcome of batch.outcomes) {
      if (outcome.verdict) applyVerdict(state, outcome.verdict, 0)
      else state.failures.push({ agentId: outcome.role.id, round: 0, error: outcome.error })
    }
    // Stay in round 0 while paused: an opening round that only half spoke is
    // not an opening round, and resuming continues it instead of skipping it.
    if (batch.paused) return pause(config, state, '首轮未能在步数预算内完成', gap)
    state.round = 1
    state.transcript.push({ round: 0, kind: 'opening', at: new Date().toISOString() })
  }

  // --- discussion rounds ---
  while (state.round <= state.maxRounds) {
    const detected = detectConflicts(state.verdicts, { confidenceGap: gap })
    state.conflicts = detected.items
    if (!detected.conflicted) break
    const speakers = detected.speakers
      .map((agentId) => roleById.get(agentId))
      .filter(Boolean)
      .slice(0, maxSpeakers)
    if (speakers.length === 0) break
    const round = state.round
    // A resumed round keeps the roster it was scheduled with: re-detecting
    // conflicts after a partial round could drop a member who never got to speak.
    const roster = Array.isArray(state.roundSpeakers) && state.roundSpeakers.length
      ? state.roundSpeakers.map((agentId) => roleById.get(agentId)).filter(Boolean)
      : speakers
    if (roster.length === 0) break
    // Same rule as the opening round: a resumed round only asks whoever has not
    // spoken in it yet.
    const answered = answeredIds(state, round)
    const pending = roster.filter((role) => !answered.has(role.id))
    state.roundSpeakers = roster.map((role) => role.id)
    const batch = pending.length
      ? await dispatch({
        executor,
        roles: pending,
        promptFor: (role) =>
          discussionPrompt({ ticker: state.ticker }, evidenceText, state.verdicts, detected.items, round, role),
        state,
        concurrency,
        signal: deps.signal
      })
      : { outcomes: [], paused: false }
    for (const outcome of batch.outcomes) {
      if (outcome.verdict) applyVerdict(state, outcome.verdict, round)
      else state.failures.push({ agentId: outcome.role.id, round, error: outcome.error })
    }
    // A paused round keeps its number: the transcript entry and the round
    // counter are only advanced once the whole round has been spoken.
    if (batch.paused) return pause(config, state, '第 ' + round + ' 轮讨论未能在步数预算内完成', gap)
    // Record who actually spoke, not who was asked: a round where every speaker
    // failed must not read as "the council debated for three rounds".
    const spoke = batch.outcomes.filter((outcome) => outcome.verdict).map((outcome) => outcome.role.id)
    // Nobody spoke, so the next round would replay the same failure against the
    // same conflict. Stop and surface it instead of burning the remaining budget.
    if (spoke.length === 0) {
      warnings.push('第 ' + round + ' 轮讨论全体失败，已停止讨论')
      state.roundSpeakers = null
      state.round += 1
      break
    }
    state.transcript.push({ round, kind: 'discussion', speakers: spoke, at: new Date().toISOString() })
    state.roundSpeakers = null
    state.round += 1
  }

  // A run in which nobody produced a verdict is not a diagnosis. Without this
  // guard the empty list falls through to consensusOf([]) -> "hold, 0% support",
  // which renders as an authoritative "unanimously hold" report nobody wrote.
  if (state.verdicts.length === 0) {
    state.status = 'failed'
    state.updatedAt = new Date().toISOString()
    state.consensus = null
    saveSession(config, state)
    return failedPayload(state, warnings, config)
  }
  const absent = (state.roles ?? []).filter(
    (role) => !state.verdicts.some((verdict) => verdict.agentId === role.id)
  )
  if (absent.length > 0) {
    warnings.push('以下成员未给出结论，本次共识不含其意见：' + absent.map((role) => role.name).join('、'))
  }

  const final = detectConflicts(state.verdicts, { confidenceGap: gap })
  state.conflicts = final.items
  state.status = 'completed'
  state.updatedAt = new Date().toISOString()
  state.consensus = consensusOf(state.verdicts)
  saveSession(config, state)
  return completedPayload(state, warnings, config)
}

/**
 * Shape a run that produced no verdicts for the tool layer.
 *
 * The failures array is the payload here: it carries the child agents' own
 * diagnostics, which is the only way the caller can tell a broken route from a
 * prompt that the model could not answer in the required shape.
 */
function failedPayload(state, warnings, config) {
  const reasons = state.failures.map((failure) => failure.agentId + '：' + failure.error)
  return {
    ok: false,
    status: 'failed',
    error: '全部 ' + (state.roles?.length ?? 0) + ' 位成员都没有给出可解析的结论，本次诊断无效',
    sessionId: state.sessionId,
    ticker: state.ticker,
    market: state.market,
    executor: state.executor ?? null,
    steps: state.steps,
    maxSteps: state.maxSteps,
    rounds: state.round,
    maxRounds: state.maxRounds,
    roles: state.roles ?? [],
    verdicts: [],
    conflicts: [],
    consensus: null,
    failures: state.failures,
    reasons,
    transcript: state.transcript,
    evidence: state.evidence,
    failCount: state.failures.length,
    disclaimer: config?.diagnosis?.report?.disclaimer ?? null,
    warnings
  }
}

/** Shape a finished run for the tool layer. */
function completedPayload(state, warnings, config) {
  return {
    ok: true,
    status: 'completed',
    sessionId: state.sessionId,
    ticker: state.ticker,
    market: state.market,
    // Timestamps travel with the payload so the durable report file is named
    // after the run, not after the moment someone asked for a copy.
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    executor: state.executor ?? null,
    steps: state.steps,
    maxSteps: state.maxSteps,
    rounds: state.round,
    maxRounds: state.maxRounds,
    roles: state.roles ?? [],
    verdicts: state.verdicts,
    history: state.history ?? [],
    conflicts: state.conflicts,
    consensus: state.consensus,
    failures: state.failures,
    transcript: state.transcript,
    evidence: state.evidence,
    disclaimer: config?.diagnosis?.report?.disclaimer ?? null,
    warnings
  }
}

/**
 * Persist a paused run and describe what the user has to decide.
 *
 * Conflicts are recomputed here rather than reused from the last round: a run
 * that pauses mid-round still owes the user an honest picture of who disagrees,
 * even when the discussion loop never got to run detection.
 */
function pause(config, state, reason, confidenceGap) {
  state.status = 'paused'
  state.pauseReason = reason
  state.updatedAt = new Date().toISOString()
  state.conflicts = detectConflicts(state.verdicts, { confidenceGap }).items
  state.consensus = consensusOf(state.verdicts)
  saveSession(config, state)
  return {
    ok: true,
    status: 'paused',
    sessionId: state.sessionId,
    ticker: state.ticker,
    market: state.market,
    executor: state.executor ?? null,
    steps: state.steps,
    maxSteps: state.maxSteps,
    rounds: state.round,
    maxRounds: state.maxRounds,
    pauseReason: reason,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    roles: state.roles ?? [],
    verdicts: state.verdicts,
    history: state.history ?? [],
    conflicts: state.conflicts,
    consensus: state.consensus,
    failures: state.failures,
    transcript: state.transcript,
    evidence: state.evidence,
    disclaimer: config?.diagnosis?.report?.disclaimer ?? null,
    warnings: state.evidence?.warnings ?? []
  }
}

