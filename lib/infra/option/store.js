/**
 * Option persistence (L4): JSON documents under `<workspace>/option/`.
 *
 * Option data is day-granular, small, and rebuildable on demand, so it is stored
 * as files rather than tables: no schema migration, no dialect split, and a
 * recommendation run stays inspectable with any editor. Three document kinds:
 *
 *   chains/<TICKER>/<expiry>/<YYYY-MM-DD>.json    static chain rows for one expiry
 *   snapshots/<TICKER>/<expiry>/<tradeDate>.json  that day's quotes (IV / greeks / volume / OI)
 *   runs/<runId>.json                             one recommendation run (content-addressed)
 *
 * Chains and snapshots share the `<TICKER>/<expiry>/<date>` shape on purpose. A
 * day-level chain file would hold one expiry only, so capturing a second expiry
 * on the same session overwrote the first and the stored contracts stopped
 * matching the quotes still on disk. Keying by expiry makes each capture an
 * independent atomic write of its own file.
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
 * @param {any} config @param {string} ticker @param {string} [expiry]
 * @param {string} [date] capture day
 */
export function chainFile(config, ticker, expiry, date) {
  const dirs = optionPaths(config)
  const bare = safeSegment(ticker, TICKER_SAFE, 'ticker').toUpperCase()
  const day = date ? safeSegment(date, DATE_SAFE, 'date') : new Date().toISOString().slice(0, 10)
  // A chain capture always belongs to one expiry, so the file does too.
  const exp = safeSegment(expiry, DATE_SAFE, 'expiry')
  return assertInside(dirs.chains, path.join(dirs.chains, bare, exp, `${day}.json`))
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
 * Persist a chain capture (overwrites the same ticker/expiry/day).
 * @param {any} config
 * @param {{ticker:string, expiry:string, tradeDate:string, [key:string]:any}} doc
 */
export function writeOptionChain(config, doc) {
  if (!doc?.expiry) throw new Error('option chain capture needs an expiry to be stored')
  const file = chainFile(config, doc.ticker, doc.expiry, doc.tradeDate)
  writeJsonAtomic(file, doc)
  return file
}

/**
 * Read the newest chain capture for one expiry, or for any expiry when the caller
 * does not pin one.
 *
 * Without an `expiry` this looks at every expiry directory and returns the freshest
 * capture, because that is what "what does the chain look like now" means. With one,
 * it returns that series only. Legacy flat files are still read as a last resort so
 * an existing workspace does not have to be re-captured.
 *
 * @param {any} config @param {string} ticker
 * @param {{maxAgeDays?:number, tradeDate?:string, expiry?:string|null}} [options]
 * @returns {{doc:any, file:string, tradeDate:string}|null}
 */
export function readOptionChain(config, ticker, { maxAgeDays = 1, tradeDate = null, expiry = null } = {}) {
  const dirs = optionPaths(config)
  const bare = safeSegment(ticker, TICKER_SAFE, 'ticker').toUpperCase()
  if (expiry && tradeDate) {
    const file = chainFile(config, bare, expiry, tradeDate)
    return isFile(file) ? { doc: readJson(file), file, tradeDate } : null
  }
  const cutoff = Date.now() - Math.max(0, maxAgeDays) * 86400000
  const fresh = (day) => Date.parse(`${day}T23:59:59Z`) >= cutoff
  const readFirst = (files) => {
    for (const { file, day } of files) {
      if (!isFile(file)) continue
      try {
        return { doc: readJson(file), file, tradeDate: day }
      } catch {
        // A truncated file must not break the capture path: try the next day.
      }
    }
    return null
  }
  const listDir = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return []
    }
  }
  const dated = (names, dir) =>
    names
      .filter((name) => name.isFile() && DATE_SAFE.test(name.name.replace(/\.json$/, '')))
      .map((name) => ({ file: path.join(dir, name.name), day: name.name.replace(/\.json$/, '') }))
      .filter((item) => (tradeDate ? item.day === tradeDate : fresh(item.day)))
      .sort((a, b) => b.day.localeCompare(a.day))

  const tickerDir = path.join(dirs.chains, bare)
  if (expiry) {
    const exp = safeSegment(expiry, DATE_SAFE, 'expiry')
    const dir = path.join(tickerDir, exp)
    const hit = readFirst(dated(listDir(dir), dir))
    if (hit) return hit
  } else {
    // Newest capture across every expiry series of this ticker.
    const found = []
    for (const entry of listDir(tickerDir)) {
      if (!entry.isDirectory() || !DATE_SAFE.test(entry.name)) continue
      const dir = path.join(tickerDir, entry.name)
      found.push(...dated(listDir(dir), dir))
    }
    found.sort((a, b) => b.day.localeCompare(a.day))
    const hit = readFirst(found)
    if (hit) return hit
  }
  // Legacy flat files (`<ticker>/<date>.json`) from before the expiry keying:
  // read-only, so a workspace captured by an older build stays usable. They can
  // only serve the expiry they were captured for, so a pinned expiry only matches
  // a flat document that says it is that expiry — never "whatever is on disk".
  const legacy = listDir(tickerDir)
    .filter((entry) => entry.isFile() && DATE_SAFE.test(entry.name.replace(/\.json$/, '')))
    .map((entry) => ({ file: path.join(tickerDir, entry.name), day: entry.name.replace(/\.json$/, '') }))
    .filter((item) => (tradeDate ? item.day === tradeDate : fresh(item.day)))
    .sort((a, b) => b.day.localeCompare(a.day))
  for (const item of legacy) {
    if (!isFile(item.file)) continue
    try {
      const doc = readJson(item.file)
      if (expiry && String(doc?.expiry ?? '').slice(0, 10) !== expiry) continue
      return { doc, file: item.file, tradeDate: item.day }
    } catch {
      // Unreadable legacy file: try the next day.
    }
  }
  return null
}

/**
 * Expiries with a captured chain on disk, ascending.
 *
 * Separate from `readOptionChain` on purpose: a single capture only knows the
 * expiry list its own fetch reported, so resolving "which series can I actually
 * recommend on" has to look at what was captured, not only at one document.
 *
 * @param {any} config @param {string} ticker @returns {string[]}
 */
export function listOptionChainExpiries(config, ticker) {
  const dirs = optionPaths(config)
  const bare = safeSegment(ticker, TICKER_SAFE, 'ticker').toUpperCase()
  try {
    return fs
      .readdirSync(path.join(dirs.chains, bare), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && DATE_SAFE.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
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
