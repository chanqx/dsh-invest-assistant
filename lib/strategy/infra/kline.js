/**
 * Trading-strategy infra layer (RANK 4): historical K-line access.
 *
 * Bars come from Futu OpenD through the bundled Python sidecar
 * (scripts/fetch_kline_json.py), are upserted into `fin_kline`, and are then read
 * back from the local database. The experiment layer therefore always replays the
 * same stored window: a cached run is reproducible without OpenD while stale or
 * missing windows are refreshed explicitly.
 * @module lib/strategy/infra/kline
 */
import path from 'node:path'
import { PACKAGE_ROOT, normalizeTicker, toDataSourceCode } from '../../infra/base/util.js'
import { runFutuScript, readScriptOutput } from '../../infra/futu/client.js'
import { createStore, closeStore } from '../../infra/db/store.js'

/** Bundled OpenD bridge script for historical K-line bars. */
export const KLINE_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'fetch_kline_json.py')

const DAY_MS = 86400000
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
/** A window edge may fall on a non-trading day, so coverage allows this much slack. */
const EDGE_SLACK_MS = 10 * DAY_MS

/**
 * Effective K-line settings: config/strategy.json < plugin config, with the
 * defaults shipped in lib/infra/base/config.js.
 * @param {any} config
 */
export function klineSettings(config) {
  const kline = config?.strategy?.kline ?? {}
  return {
    ktype: String(kline.ktype ?? 'K_DAY'),
    autype: String(kline.autype ?? 'QFQ'),
    maxCount: Math.max(1, Number(kline.maxCount ?? 1000)),
    pageDelayMs: Math.max(0, Number(kline.pageDelayMs ?? 350)),
    maxAgeDays: Math.max(0, Number(kline.maxAgeDays ?? 7)),
    timeoutMs: Number(kline.timeoutMs ?? 180000),
    maxWindowYears: Math.max(1, Number(config?.strategy?.backtest?.maxWindowYears ?? 20))
  }
}

/** @param {string} text @param {string} label @returns {number} UTC epoch ms */
function parseDay(text, label) {
  const match = DATE_RE.exec(String(text ?? '').trim())
  if (!match) throw new Error(`${label} must be YYYY-MM-DD, got ${JSON.stringify(text)}`)
  const [, year, month, day] = match
  const value = Date.UTC(Number(year), Number(month) - 1, Number(day))
  // Reject impossible dates such as 2025-02-30 (Date.UTC would roll them over).
  const check = new Date(value)
  if (check.getUTCFullYear() !== Number(year) || check.getUTCMonth() !== Number(month) - 1 || check.getUTCDate() !== Number(day)) {
    throw new Error(`${label} is not a real date: ${text}`)
  }
  return value
}

/**
 * Validate a backtest window: both dates real, start <= end, span within
 * config.strategy.backtest.maxWindowYears.
 * @param {string} start @param {string} end @param {number} [maxWindowYears]
 */
export function assertWindow(start, end, maxWindowYears = 20) {
  const first = parseDay(start, 'start')
  const last = parseDay(end, 'end')
  if (first > last) throw new Error(`kline window start ${start} is after end ${end}`)
  const years = (last - first) / (365.25 * DAY_MS)
  if (years > maxWindowYears) {
    throw new Error(`kline window ${start}..${end} spans ${years.toFixed(1)} years (max ${maxWindowYears})`)
  }
  return { start, end }
}

/** Parse a stored timestamp: ISO with zone, or the sqlite/mysql "YYYY-MM-DD HH:MM:SS" UTC form. */
function parseUpdatedAt(text) {
  const value = String(text ?? '').trim()
  if (!value) return Number.NaN
  if (/Z$|[+-]\d{2}:?\d{2}$/.test(value)) return Date.parse(value)
  return Date.parse(value.replace(' ', 'T') + 'Z')
}

/**
 * Whether the stored window can serve a cached run: fresh enough, and covering
 * both edges within the non-trading-day slack.
 * @param {{count:number, firstDate:string|null, lastDate:string|null, updatedAt:string|null}} stats
 * @param {string} start @param {string} end @param {number} maxAgeDays
 */
export function cacheUsable(stats, start, end, maxAgeDays) {
  if (!stats?.count || !stats.firstDate || !stats.lastDate || !stats.updatedAt) return false
  const first = Date.parse(stats.firstDate)
  const last = Date.parse(stats.lastDate)
  const requestedFirst = Date.parse(start)
  const requestedLast = Date.parse(end)
  if (![first, last, requestedFirst, requestedLast].every(Number.isFinite)) return false
  if (first > requestedFirst + EDGE_SLACK_MS) return false
  if (last < requestedLast - EDGE_SLACK_MS) return false
  const updated = parseUpdatedAt(stats.updatedAt)
  if (!Number.isFinite(updated)) return false
  return Date.now() - updated <= maxAgeDays * DAY_MS
}

/** Map a stored fin_kline row back to the bar shape used by the engine. */
export function toBar(row) {
  return {
    timeKey: row.time_key,
    date: row.trade_date,
    open: row.open,
    high: row.high,
    low: row.low,
    close: row.close,
    volume: row.volume,
    turnover: row.turnover,
    changeRate: row.change_rate,
    lastClose: row.last_close
  }
}

/**
 * Normalize the sidecar document into sorted, deduplicated bars.
 * @param {any[]|undefined} bars
 */
export function normalizeBars(bars) {
  if (!Array.isArray(bars)) return []
  const byKey = new Map()
  for (const bar of bars) {
    if (!bar?.timeKey || !bar?.date) continue
    if (![bar.open, bar.high, bar.low, bar.close].every((n) => Number.isFinite(Number(n)))) continue
    byKey.set(String(bar.timeKey), {
      timeKey: String(bar.timeKey),
      date: String(bar.date).slice(0, 10),
      open: Number(bar.open),
      high: Number(bar.high),
      low: Number(bar.low),
      close: Number(bar.close),
      volume: Number.isFinite(Number(bar.volume)) ? Number(bar.volume) : null,
      turnover: Number.isFinite(Number(bar.turnover)) ? Number(bar.turnover) : null,
      changeRate: Number.isFinite(Number(bar.changeRate)) ? Number(bar.changeRate) : null,
      lastClose: Number.isFinite(Number(bar.lastClose)) ? Number(bar.lastClose) : null
    })
  }
  return [...byKey.values()].sort((a, b) => a.timeKey.localeCompare(b.timeKey))
}

/**
 * Fetch a window from OpenD without touching the database.
 * @param {{ticker:string, start:string, end:string, config:any, settings?:ReturnType<typeof klineSettings>}} options
 */
export async function fetchKline({ ticker, start, end, config, settings = klineSettings(config) }) {
  const code = toDataSourceCode(ticker)
  const args = [
    code,
    '--start',
    start,
    '--end',
    end,
    '--ktype',
    settings.ktype,
    '--autype',
    settings.autype,
    '--max-count',
    String(settings.maxCount),
    '--page-delay',
    String(settings.pageDelayMs / 1000)
  ]
  const { stdout, stderr } = await runFutuScript(config, {
    script: KLINE_SCRIPT,
    args,
    timeoutMs: settings.timeoutMs
  })
  const parsed = readScriptOutput(stdout, stderr)
  if (!parsed) throw new Error(`futu kline produced no document (stderr: ${String(stderr).slice(0, 300)})`)
  const doc = parsed.data ?? {}
  const bars = normalizeBars(doc.bars)
  if (!bars.length) throw new Error(`futu kline returned no bars for ${code} (${start}..${end})`)
  return {
    bars,
    errors: Array.isArray(doc.errors) ? doc.errors : [],
    pages: Number(doc.pages ?? 0),
    path: parsed.path
  }
}

/**
 * Load bars for a window, refreshing from OpenD only when the local cache cannot
 * serve it. Returns bars read back from the database, so a cached and a fresh run
 * replay byte-identical input.
 * @param {{ticker:string, start:string, end:string, config:any, force?:boolean}} options
 */
export async function loadKline({ ticker, start, end, config, force = false }) {
  const settings = klineSettings(config)
  const { ticker: bare, market } = normalizeTicker(ticker)
  assertWindow(start, end, settings.maxWindowYears)
  const store = createStore(config)
  try {
    const filter = { ktype: settings.ktype, autype: settings.autype }
    const stats = store.klineStats(bare, filter)
    const cache = !force && cacheUsable(stats, start, end, settings.maxAgeDays) ? 'hit' : force ? 'refresh' : 'miss'
    let fetched = 0
    let pages = 0
    let warnings = []
    if (cache !== 'hit') {
      const result = await fetchKline({ ticker: bare, start, end, config, settings })
      store.upsertKlines(bare, market, settings.ktype, settings.autype, result.bars)
      fetched = result.bars.length
      pages = result.pages
      warnings = result.errors
    }
    const bars = store.listKlines(bare, { ...filter, start, end }).map(toBar)
    return {
      ticker: bare,
      market,
      ktype: settings.ktype,
      autype: settings.autype,
      start,
      end,
      bars,
      cache,
      fetched,
      pages,
      warnings,
      stats
    }
  } finally {
    await closeStore(store)
  }
}
