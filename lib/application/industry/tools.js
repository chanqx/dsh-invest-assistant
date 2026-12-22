/**
 * L2 industry-analysis: tool-facing facade.
 *
 * Thin wrapper that owns argument normalization and the payload envelope, so
 * `index.js` stays a registration table and the Markdown view stays a renderer.
 * @module lib/application/industry/tools
 */
import { listIndustries } from '../../infra/base/config.js'
import { runIndustry } from './coordinator.js'
import { loadSession } from './session.js'
import { personaWarnings, resolveRoles } from './roles.js'

/** Split a comma / Chinese-comma / whitespace separated id list. */
function idList(value) {
  return String(value ?? '')
    .split(/[,，\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
}

/** Split a ticker list that may arrive as an array or as "600519, 601088". */
function tickerList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean)
  return String(value ?? '')
    .split(/[,，\s;；]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * `invest_industry`: run or resume an industry-analysis session.
 * @param {any} config
 * @param {any} args {industry, tickers, sessionId, continue, roles, exclude, executor, maxSteps, maxRounds}
 * @param {{subagents?:any, parent?:any, chat?:Function, web?:any, signal?:AbortSignal, executorOverride?:any,
 *   evidenceOverride?:any}} [deps]
 */
export async function industry(config, args = {}, deps = {}) {
  const industryId = String(args.industry ?? '').trim().toLowerCase()
  const sessionId = args.sessionId ? String(args.sessionId).trim() : undefined
  if (!industryId && !sessionId) {
    return {
      ok: false,
      error: 'industry 或 sessionId 至少提供一个',
      available: listIndustries(config)
    }
  }
  // Resuming from a session id alone: the coordinator loads the stored run.
  if (!industryId && sessionId && args.continue !== false) {
    const state = loadSession(config, sessionId)
    if (!state) return { ok: false, error: '未找到会话 ' + sessionId }
  }
  const input = {
    industry: industryId || undefined,
    tickers: tickerList(args.tickers),
    sessionId,
    continue: args.continue !== false,
    only: idList(args.roles),
    exclude: idList(args.exclude),
    executor: args.executor,
    maxSteps: args.maxSteps,
    maxRounds: args.maxRounds
  }
  return runIndustry(config, input, deps)
}

/**
 * `invest_industry_roles`: list the configured industry council and available industries.
 * @param {any} config
 */
export function listRoles(config) {
  const roles = resolveRoles(config)
  return {
    ok: true,
    count: roles.length,
    roles: roles.map((role) => ({
      id: role.id,
      name: role.name,
      kind: role.kind,
      focus: role.focus,
      personaSource: role.personaSource,
      personaFile: role.personaFile || null
    })),
    industries: listIndustries(config),
    warnings: personaWarnings(roles),
    settings: {
      executor: config?.industry?.executor ?? 'auto',
      discussionExecutor: config?.industry?.discussionExecutor ?? 'inline',
      maxSteps: config?.industry?.maxSteps ?? 50,
      maxRounds: config?.industry?.maxRounds ?? 2,
      concurrency: config?.industry?.concurrency ?? 5
    }
  }
}

/**
 * `invest_industry_session`: inspect a stored industry run without spending steps.
 * @param {any} config
 * @param {{sessionId?:string}} args
 */
export function industrySession(config, args = {}) {
  const sessionId = String(args.sessionId ?? '').trim()
  if (!sessionId) return { ok: false, error: 'sessionId 必填' }
  const state = loadSession(config, sessionId)
  if (!state) return { ok: false, error: '未找到会话 ' + sessionId }
  return {
    ok: true,
    status: state.status,
    pauseReason: state.pauseReason ?? (state.status === 'running' ? '上次运行被中断，可续跑' : null),
    sessionId: state.sessionId,
    industryId: state.industryId,
    industryName: state.industryName,
    tickers: state.tickers ?? [],
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    executor: state.executor ?? null,
    steps: state.steps,
    maxSteps: state.maxSteps,
    rounds: state.round,
    discussionRound: state.discussionRound ?? 0,
    maxRounds: state.maxRounds,
    roles: state.roles ?? [],
    verdicts: state.verdicts,
    history: state.history ?? [],
    conflicts: state.conflicts,
    consensus: null,
    failures: state.failures,
    transcript: state.transcript,
    evidence: state.evidence,
    disclaimer: config?.industry?.report?.disclaimer ?? null,
    warnings: state.evidence?.warnings ?? []
  }
}
