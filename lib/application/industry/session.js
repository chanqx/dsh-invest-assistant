/**
 * L2 industry-analysis: durable session state.
 *
 * An industry run is resumable by design: when the step budget runs out the run
 * pauses, and the next call loads this file to continue from the same round
 * instead of re-running finished modules. State lives under
 * `<workspace>/industry/<sessionId>.json`.
 * @module lib/application/industry/session
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { readJson, writeJsonAtomic } from '../../infra/base/util.js'

/** Stable-ish id for one industry run. @param {string} industryId */
export function newSessionId(industryId) {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
  return 'ix_' + stamp + '_' + createHash('sha1').update(industryId + randomUUID()).digest('hex').slice(0, 8)
}

/** Absolute path of one session file. @param {any} config @param {string} sessionId */
export function sessionPath(config, sessionId) {
  return path.join(config.paths.industry, String(sessionId) + '.json')
}

/** Load a stored session, or null when it does not exist. */
export function loadSession(config, sessionId) {
  const file = sessionPath(config, sessionId)
  if (!existsSync(file)) return null
  try {
    return readJson(file)
  } catch {
    return null
  }
}

/** Persist a session atomically. */
export function saveSession(config, state) {
  const file = sessionPath(config, state.sessionId)
  writeJsonAtomic(file, state)
  return file
}

/**
 * Create the initial state for a fresh run.
 *
 * `round` is the next round to execute: 0 = opening (analyst modules),
 * 1 = auditor review, 2+ = discussion rounds driven by conflicts.
 */
export function createSession(config, input) {
  return {
    sessionId: newSessionId(input.industryId),
    industryId: input.industryId,
    industryName: input.industryName ?? input.industryId,
    tickers: input.tickers ?? [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'running',
    steps: 0,
    round: 0,
    discussionRound: 0,
    // `|| default` would turn an explicit maxRounds:0 into 3, and 0 means
    // "skip discussion, converge on the opening round".
    maxSteps: Number.isFinite(Number(input.maxSteps)) && Number(input.maxSteps) > 0 ? Number(input.maxSteps) : 50,
    maxRounds: Number.isFinite(Number(input.maxRounds)) && Number(input.maxRounds) >= 0 ? Number(input.maxRounds) : 2,
    roles: input.roles,
    evidence: input.evidence,
    verdicts: [],
    // Every round's answer, appended (never overwritten) so the durable report
    // can quote what each member actually said: `verdicts` keeps the latest.
    history: [],
    conflicts: [],
    transcript: [],
    failures: [],
    // Roster of the discussion round in progress; kept across a pause so a
    // resumed round asks the same members instead of re-deriving speakers.
    roundSpeakers: null,
    pauseReason: null
  }
}
