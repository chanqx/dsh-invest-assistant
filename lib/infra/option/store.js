/**
 * Option persistence (L4): JSON documents under `<workspace>/option/`.
 *
 * Option data is day-granular, small, and rebuildable on demand, so it is stored
 * as files rather than tables: no schema migration, no dialect split, and a
 * recommendation run stays inspectable with any editor. Three document kinds:
 *
 *   chains/<TICKER>/<YYYY-MM-DD>.json          static chain rows, one file per capture day
 *   snapshots/<TICKER>/<expiry>/<tradeDate>.json  that day's quotes (IV / greeks / volume / OI)
 *   runs/<runId>.json                          one recommendation run (content-addressed)
 *
 * Contract daily bars are NOT stored here: they reuse `fin_kline` through the
 * regular store, so the backtest replay path stays single-sourced.
 * @module lib/infra/option/store
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDirs, isFile, pathsFor, readJson, resolveHome, writeJsonAtomic } from '../base/util.js'

const TICKER_SAFE = /^[A-Za-z0-9._-]+$/
const DATE_SAFE = /^\d{4}-\d{2}-\d{2}$/
const RUN_ID_SAFE = /^[A-Za-z0-9._-]+$/

/** @param {any} config */
export function optionPaths(config) {
  const paths = pathsFor(resolveHome(config))
  ensureDirs(paths)
  return {
    root: paths.option,
    chains: paths.optionChains,
    snapshots: paths.optionSnapshots,
    runs: paths.optionRuns
  }
}

/** Reject a segment that could escape the option directory. */
function safeSegment(value, pattern, label) {
  const text = String(value ?? '').trim()
  if (!pattern.test(text)) throw new Error(`${label} is not a safe path segment: ${JSON.stringify(value)}`)
  return text
}

/** Keep every produced path inside the option root, whatever the input. */
function assertInside(root, file) {
  const resolved = path.resolve(file)
  if (!resolved.startsWith(path.resolve(root) + path.sep)) {
    throw new Error(`option path escaped the workspace: ${resolved}`)
  }
  return resolved
}

/**
 * @param {any} config @param {string} ticker @param {string} [date] capture day
 */
export function chainFile(config, ticker, date) {
  const dirs = optionPaths(config)
  const bare = safeSegment(ticker, TICKER_SAFE, 'ticker').toUpperCase()
  const day = date ? safeSegment(date, DATE_SAFE, 'date') : new Date().toISOString().slice(0, 10)
  return assertInside(dirs.chains, path.join(dirs.chains, bare, `${day}.json`))
}

/**
 * @param {any} config @param {string} ticker @param {string} expiry @param {string} tradeDate
 */
export function snapshotFile(config, ticker, expiry, tradeDate) {
  const dirs = optionPaths(config)
  const bare = safeSegment(ticker, TICKER_SAFE, 'ticker').toUpperCase()
  const exp = safeSegment(expiry, DATE_SAFE, 'expiry')
  const day = safeSegment(tradeDate, DATE_SAFE, 'tradeDate')
  return assertInside(dirs.snapshots, path.join(dirs.snapshots, bare, exp, `${day}.json`))
}

/** @param {any} config @param {string} runId */
export function runFile(config, runId) {
  const dirs = optionPaths(config)
  const id = safeSegment(runId, RUN_ID_SAFE, 'runId')
  return assertInside(dirs.runs, path.join(dirs.runs, `${id}.json`))
}

/**
 * Persist a chain capture (overwrites the same day).
 * @param {any} config
 * @param {{ticker:string, tradeDate:string, [key:string]:any}} doc
 */
export function writeOptionChain(config, doc) {
  const file = chainFile(config, doc.ticker, doc.tradeDate)
  writeJsonAtomic(file, doc)
  return file
}

/**
 * Read the newest chain capture not older than `maxAgeDays`.
 * @param {any} config @param {string} ticker @param {{maxAgeDays?:number, tradeDate?:string}} [options]
 * @returns {{doc:any, file:string, tradeDate:string}|null}
 */
export function readOptionChain(config, ticker, { maxAgeDays = 1, tradeDate = null } = {}) {
  const dirs = optionPaths(config)
  const bare = safeSegment(ticker, TICKER_SAFE, 'ticker').toUpperCase()
  if (tradeDate) {
    const file = chainFile(config, bare, tradeDate)
    return isFile(file) ? { doc: readJson(file), file, tradeDate } : null
  }
  const dir = path.join(dirs.chains, bare)
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => DATE_SAFE.test(name.replace(/\.json$/, '')))
  } catch {
    return null
  }
  const cutoff = Date.now() - Math.max(0, maxAgeDays) * 86400000
  const candidates = names
    .map((name) => ({ name, day: name.replace(/\.json$/, '') }))
    .filter((item) => Date.parse(`${item.day}T23:59:59Z`) >= cutoff)
    .sort((a, b) => b.day.localeCompare(a.day))
  for (const candidate of candidates) {
    const file = path.join(dir, candidate.name)
    if (!isFile(file)) continue
    try {
      return { doc: readJson(file), file, tradeDate: candidate.day }
    } catch {
      // A truncated file must not break the capture path: try the next day.
    }
  }
  return null
}

/**
 * Persist one day of contract quotes for an expiry.
 * @param {any} config
 * @param {{ticker:string, expiry:string, tradeDate:string, [key:string]:any}} doc
 */
export function writeOptionSnapshot(config, doc) {
  const file = snapshotFile(config, doc.ticker, doc.expiry, doc.tradeDate)
  writeJsonAtomic(file, doc)
  return file
}

/**
 * @param {any} config @param {string} ticker @param {string} expiry @param {string} tradeDate
 * @returns {any|null}
 */
export function readOptionSnapshot(config, ticker, expiry, tradeDate) {
  const file = snapshotFile(config, ticker, expiry, tradeDate)
  if (!isFile(file)) return null
  try {
    return readJson(file)
  } catch {
    return null
  }
}

/**
 * Trade dates captured for one (ticker, expiry), newest first.
 * @param {any} config @param {string} ticker @param {string} expiry
 * @returns {string[]}
 */
export function listOptionSnapshotDates(config, ticker, expiry) {
  const dirs = optionPaths(config)
  const bare = safeSegment(ticker, TICKER_SAFE, 'ticker').toUpperCase()
  const exp = safeSegment(expiry, DATE_SAFE, 'expiry')
  try {
    return fs
      .readdirSync(path.join(dirs.snapshots, bare, exp))
      .filter((name) => DATE_SAFE.test(name.replace(/\.json$/, '')))
      .map((name) => name.replace(/\.json$/, ''))
      .sort((a, b) => b.localeCompare(a))
  } catch {
    return []
  }
}

/**
 * Drop all but the newest `keep` snapshot days for one expiry.
 * @param {any} config @param {string} ticker @param {string} expiry @param {number} keep
 */
export function pruneOptionSnapshots(config, ticker, expiry, keep) {
  const limit = Math.max(0, Number(keep) || 0)
  if (!limit) return []
  const dates = listOptionSnapshotDates(config, ticker, expiry)
  const removed = []
  for (const day of dates.slice(limit)) {
    try {
      fs.rmSync(snapshotFile(config, ticker, expiry, day), { force: true })
      removed.push(day)
    } catch {
      // A file removed concurrently is the desired end state either way.
    }
  }
  return removed
}

/** @param {any} config @param {any} run */
export function writeOptionRun(config, run) {
  const file = runFile(config, run.runId)
  writeJsonAtomic(file, run)
  return file
}

/**
 * @param {any} config @param {string} runId @returns {any|null}
 */
export function readOptionRun(config, runId) {
  const file = runFile(config, runId)
  if (!isFile(file)) return null
  try {
    return readJson(file)
  } catch {
    return null
  }
}

/**
 * Stored runs, newest first. `ticker` filters to one underlying.
 * @param {any} config @param {{ticker?:string, limit?:number}} [options]
 */
export function listOptionRuns(config, { ticker = null, limit = 20 } = {}) {
  const dirs = optionPaths(config)
  let names = []
  try {
    names = fs.readdirSync(dirs.runs).filter((name) => name.endsWith('.json'))
  } catch {
    return []
  }
  const bare = ticker ? safeSegment(ticker, TICKER_SAFE, 'ticker').toUpperCase() : null
  const runs = []
  for (const name of names) {
    const file = path.join(dirs.runs, name)
    if (!isFile(file)) continue
    try {
      const doc = readJson(file)
      if (bare && String(doc.ticker ?? '').toUpperCase() !== bare) continue
      runs.push(doc)
    } catch {
      // Skip unreadable runs instead of failing the listing.
    }
  }
  runs.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
  return Number(limit) > 0 ? runs.slice(0, Number(limit)) : runs
}

/**
 * Keep the newest `keep` runs of one ticker, removing older ones.
 * @param {any} config @param {string} ticker @param {number} keep
 */
export function pruneOptionRuns(config, ticker, keep) {
  const limit = Math.max(0, Number(keep) || 0)
  if (!limit) return []
  const bare = safeSegment(ticker, TICKER_SAFE, 'ticker').toUpperCase()
  const runs = listOptionRuns(config, { ticker: bare, limit: 0 })
  const removed = []
  for (const run of runs.slice(limit)) {
    if (!run?.runId) continue
    try {
      fs.rmSync(runFile(config, run.runId), { force: true })
      removed.push(run.runId)
    } catch {
      // Ignore: the run is already gone or locked.
    }
  }
  return removed
}
