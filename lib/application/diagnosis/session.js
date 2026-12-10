/**
 * L2 stock-diagnosis: durable session state.
 *
 * A diagnosis is resumable by design: when the step budget runs out the run
 * pauses, and the next call loads this file to continue from the same round
 * instead of re-arguing from scratch. State lives under
 * `<workspace>/diagnosis/<sessionId>.json`.
 * @module lib/application/diagnosis/session
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { readJson, writeJsonAtomic } from '../../infra/base/util.js'

/** Stable-ish id for one diagnosis run. @param {string} ticker */
export function newSessionId(ticker) {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
  return 'dx_' + stamp + '_' + createHash('sha1').update(ticker + randomUUID()).digest('hex').slice(0, 8)
}

/** Absolute path of one session file. @param {any} config @param {string} sessionId */
export function sessionPath(config, sessionId) {
  return path.join(config.paths.diagnosis, String(sessionId) + '.json')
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

/** Create the initial state for a fresh run. */
export function createSession(config, input) {
  return {
    sessionId: newSessionId(input.ticker),
    ticker: input.ticker,
    market: input.market,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'running',
    steps: 0,
    round: 0,
    // `|| default` would turn an explicit maxRounds:0 into 3, and 0 means
    // "skip discussion, converge on the opening round".
    maxSteps: Number.isFinite(Number(input.maxSteps)) && Number(input.maxSteps) > 0 ? Number(input.maxSteps) : 50,
    maxRounds: Number.isFinite(Number(input.maxRounds)) && Number(input.maxRounds) >= 0 ? Number(input.maxRounds) : 3,
    roles: input.roles,
    evidence: input.evidence,
    verdicts: [],
    // Every round's answer, appended (never overwritten) so the durable report
    // can quote what each member actually said in each round: `verdicts` only
    // keeps the latest position per member.
    history: [],
    conflicts: [],
    transcript: [],
    failures: [],
    // The closing round: one question per member, asked after the debate ends.
    // Kept apart from `verdicts`/`history` because it is not a position on the
    // stock — it is what the member wants the investor to settle first.
    questions: [],
    // Roster of the round in progress; kept across a pause so a resumed round
    // asks the same members instead of re-deriving speakers from partial data.
    roundSpeakers: null,
    pauseReason: null
  }
}
