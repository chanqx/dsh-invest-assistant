/**
 * L2 stock-diagnosis: tool-facing facade.
 *
 * Thin wrapper that owns argument normalization and the payload envelope, so
 * `index.js` stays a registration table and the Markdown view stays a renderer.
 * @module lib/application/diagnosis/tools
 */
import { runDiagnosis } from './coordinator.js'
import { loadSession } from './session.js'
import { personaWarnings, resolveRoles } from './roles.js'

/** Split a comma / Chinese-comma separated id list. */
function idList(value) {
  return String(value ?? '')
    .split(/[,，\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
}

/**
 * `invest_diagnose`: run or resume a council diagnosis.
 * @param {any} config
 * @param {any} args {ticker, sessionId, continue, roles, exclude, executor, maxSteps, maxRounds}
 * @param {{subagents?:any, parent?:any, chat?:Function, signal?:AbortSignal}} [deps]
 */
export async function diagnose(config, args = {}, deps = {}) {
  const ticker = String(args.ticker ?? '').trim()
  if (!ticker && !args.sessionId) return { ok: false, error: 'ticker 或 sessionId 至少提供一个' }
  const input = {
    ticker,
    sessionId: args.sessionId ? String(args.sessionId).trim() : undefined,
    continue: args.continue !== false,
    only: idList(args.roles),
    exclude: idList(args.exclude),
    executor: args.executor,
    maxSteps: args.maxSteps,
    maxRounds: args.maxRounds
  }
  // Resuming from a session id alone: take the ticker from the stored run.
  if (!input.ticker && input.sessionId) {
    const state = loadSession(config, input.sessionId)
    if (!state) return { ok: false, error: '未找到会话 ' + input.sessionId }
    input.ticker = state.ticker
  }
  return runDiagnosis(config, input, deps)
}

/**
 * `invest_diagnose_roles`: list the configured council.
 * @param {any} config
 */
export function listRoles(config) {
  const roles = resolveRoles(config)
  return {
    ok: true,
    count: roles.length,
    // `personaSource` tells a maintainer where each persona actually came from:
    // inline config text, a referenced Markdown file, or a file that failed to
    // load and fell back to the inline text.
    roles: roles.map((role) => ({
      id: role.id,
      name: role.name,
      kind: role.kind,
      focus: role.focus,
      personaSource: role.personaSource,
      personaFile: role.personaFile || null
    })),
    warnings: personaWarnings(roles),
    settings: {
      executor: config?.diagnosis?.executor ?? 'auto',
      discussionExecutor: config?.diagnosis?.discussionExecutor ?? 'inline',
      maxSteps: config?.diagnosis?.maxSteps ?? 50,
      maxRounds: config?.diagnosis?.maxRounds ?? 2,
      concurrency: config?.diagnosis?.concurrency ?? 5
    }
  }
}

/**
 * `invest_diagnose_session`: inspect a stored run without spending steps.
 * @param {any} config
 * @param {{sessionId?:string, ticker?:string}} args
 */
export function diagnoseSession(config, args = {}) {
  const sessionId = String(args.sessionId ?? '').trim()
  if (!sessionId) return { ok: false, error: 'sessionId 必填' }
  const state = loadSession(config, sessionId)
  if (!state) return { ok: false, error: '未找到会话 ' + sessionId }
  return {
    ok: true,
    status: state.status,
    // A session left in 'running' was interrupted before it could persist a
    // pause; say so instead of letting the reader mistake it for a finished run.
    pauseReason: state.pauseReason ?? (state.status === 'running' ? '上次运行被中断，可续跑' : null),
    sessionId: state.sessionId,
    ticker: state.ticker,
    market: state.market,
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
    warnings: state.evidence?.warnings ?? []
  }
}
