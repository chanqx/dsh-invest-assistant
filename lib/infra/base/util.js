/**
 * Shared helpers: paths, tickers, periods, formatting, IO, HTTP.
 * No runtime dependencies outside the Node standard library.
 * @module lib/infra/base/util
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

/** Package root (…/dsh-invest-assistant). */
// lib/infra/base/util.js -> package root is three levels up (lib/infra/base -> lib/infra -> lib -> root).
export const PACKAGE_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

/**
 * Resolve the runtime home directory.
 * Order: explicit config.home -> $INVEST_ASSISTANT_HOME -> $DSH_HOME/invest-assistant -> ~/.dsh/invest-assistant.
 * @param {{home?: string}} [config]
 * @returns {string}
 */
export function resolveHome(config = {}) {
  if (config && typeof config.home === 'string' && config.home.trim()) {
    return path.resolve(expandTilde(config.home.trim()))
  }
  if (process.env.INVEST_ASSISTANT_HOME) return path.resolve(expandTilde(process.env.INVEST_ASSISTANT_HOME))
  if (process.env.DSH_HOME) return path.join(process.env.DSH_HOME, 'invest-assistant', 'workspace')
  return path.join(os.homedir(), '.dsh', 'invest-assistant', 'workspace')
}

/** @param {string} p */
export function expandTilde(p) {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

/**
 * All runtime directories derived from home.
 * @param {string} home
 */
export function pathsFor(home) {
  const workspace = path.resolve(home)
  const temp = path.join(workspace, 'temp')
  return {
    home: workspace,
    workspace,
    db: path.join(workspace, 'data', 'fin.db'),
    reports: path.join(workspace, 'financial_reports'),
    earningsCall: path.join(workspace, 'earnings-call'),
    // Diagnosis sessions: one JSON per council session, kept for continuation.
    diagnosis: path.join(workspace, 'diagnosis'),
    // Durable Markdown reports, one file per finished council run.
    diagnosisReports: path.join(workspace, 'diagnosis', 'reports'),
    // Industry council: sessions and durable reports share the industry dir.
    industry: path.join(workspace, 'industry'),
    industryReports: path.join(workspace, 'industry', 'reports'),
    userConfig: path.join(workspace, 'config'),
    companyProfiles: path.join(workspace, 'company_profiles'),
    // Option data is day-granular and rebuildable, so it lives as JSON files
    // instead of tables: chains/<TICKER>/<expiry>/, snapshots/<TICKER>/<expiry>/, runs/.
    // Both data lines are keyed by expiry: one day can hold several captured series.
    option: path.join(workspace, 'option'),
    optionChains: path.join(workspace, 'option', 'chains'),
    optionSnapshots: path.join(workspace, 'option', 'snapshots'),
    optionRuns: path.join(workspace, 'option', 'runs'),
    // Stock screen: runs are point-in-time results (never reused), stored as
    // JSON files under stock-screen/runs/; the factor catalog is a cache.
    stockScreen: path.join(workspace, 'stock-screen'),
    stockScreenRuns: path.join(workspace, 'stock-screen', 'runs'),
    stockScreenCatalog: path.join(workspace, 'stock-screen', 'catalog.json'),
    temp,
    tempScripts: path.join(temp, 'scripts'),
    tempDocs: path.join(temp, 'docs'),
    cache: path.join(temp, 'cache'),
    textCache: path.join(temp, 'cache', 'text'),
    logs: path.join(temp, 'logs')
  }
}

/**
 * Return the filing directory for a ticker: {workspace}/financial_reports/<TICKER>/
 * @param {ReturnType<typeof pathsFor>} paths
 * @param {string} ticker
 */
export function filingDir(paths, ticker) {
  return path.join(paths.reports, String(ticker).toUpperCase())
}

/**
 * Return the earnings-call transcript directory for a ticker: {workspace}/earnings-call/<TICKER>/
 * @param {ReturnType<typeof pathsFor>} paths
 * @param {string} ticker
 */
export function earningsCallDir(paths, ticker) {
  return path.join(paths.earningsCall, String(ticker).toUpperCase())
}

/** Create every runtime directory. @param {ReturnType<typeof pathsFor>} paths */
export function ensureDirs(paths) {
  for (const dir of [
    paths.home,
    path.dirname(paths.db),
    paths.reports,
    paths.earningsCall,
    paths.diagnosis,
    paths.diagnosisReports,
    paths.industry,
    paths.industryReports,
    paths.companyProfiles,
    paths.userConfig,
    paths.option,
    paths.optionChains,
    paths.optionSnapshots,
    paths.optionRuns,
    paths.stockScreen,
    paths.stockScreenRuns,
    paths.temp,
    paths.tempScripts,
    paths.tempDocs,
    paths.cache,
    paths.textCache,
    paths.logs
  ]) {
    fs.mkdirSync(dir, { recursive: true })
  }
}

/**
 * Remove the temp directory (called after a task completes).
 * Only paths inside <workspace>/temp are removed; persistent data stays.
 * @param {ReturnType<typeof pathsFor>} paths
 */
export function cleanupTemp(paths) {
  const temp = path.resolve(paths.temp ?? '')
  const workspace = path.resolve(paths.workspace ?? paths.home ?? '')
  if (!temp || !workspace || !temp.startsWith(workspace + path.sep) || temp === workspace) return false
  fs.rmSync(temp, { recursive: true, force: true })
  return true
}

/**
 * Read and parse a JSON file.
 *
 * BOM-tolerant on purpose: Windows editors (Notepad, PowerShell 5.1's
 * `Set-Content -Encoding UTF8`, some IDE plugins) silently prepend a UTF-8 BOM,
 * and `JSON.parse` rejects it with `Unexpected token '\uFEFF'`. That single
 * invisible byte is enough to abort a host startup, so every JSON document this
 * plugin reads goes through here rather than parsing raw file text.
 * @param {string} file
 */
export function readJson(file) {
  return JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
}

/** Atomic JSON write (tmp + rename). @param {string} file @param {unknown} value */
export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

/** Atomic text write. @param {string} file @param {string} text */
export function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * Report-type tokens shared by every filing source (SEC forms, HKEX/CNINFO
 * report kinds). Kept here because the file-name contract depends on them.
 */
export const TYPE_TO_SUFFIX = {
  ANNUAL: 'ANNUAL',
  INTERIM: 'INTERIM',
  QUARTERLY: 'QUARTERLY',
  '10-K': '10-K',
  '10-Q': '10-Q',
  '6-K': '6-K',
  '8-K': '8-K',
  '20-F': '20-F'
}

/**
 * File-name contract for a downloaded filing: `<ticker>_<yyyy-MM-dd>_<TYPE>.<ext>`.
 * Every gateway writes through this so `query` can decode the period from the
 * name without reading the file.
 * @param {string} ticker
 * @param {string} date yyyy-MM-dd or 8 raw digits
 * @param {string} type report type token (see TYPE_TO_SUFFIX)
 * @param {string} [extension]
 */
export function makeFileName(ticker, date, type, extension = 'pdf') {
  const normalized = String(date)
    .replace(/[^0-9]/g, '')
    .slice(0, 8)
  const iso =
    normalized.length === 8
      ? `${normalized.slice(0, 4)}-${normalized.slice(4, 6)}-${normalized.slice(6, 8)}`
      : String(date)
  return `${ticker}_${iso}_${TYPE_TO_SUFFIX[type] ?? type}.${extension.replace(/^\./, '')}`
}

/**
 * Atomic binary write (tmp + rename). PDFs and other binaries must be written
 * as bytes: decoding them as UTF-8 replaces every non-text byte with U+FFFD and
 * silently produces an unparseable file.
 * @param {string} file
 * @param {Uint8Array|Buffer} bytes
 */
export function writeBytesAtomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, bytes)
  fs.renameSync(tmp, file)
}

/** True when a path exists and is a regular file. @param {string} p */
export function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * Normalize any accepted ticker form to a bare ticker.
 * US.BABA / BABA.US / BABA -> BABA; HK.00700 / 00700.HK -> 00700; SH.600519 -> 600519.
 * @param {string} input
 * @returns {{ ticker: string, market: 'US'|'HK'|'CN' }}
 */
export function normalizeTicker(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('ticker is required')
  let t = input.trim().toUpperCase()
  // Prefix form: US.BABA / HK.00700 / SH.600519 / SZ.000001
  const prefix = t.match(/^(US|HK|SH|SZ|CN)\.(.+)$/)
  if (prefix)
    return {
      ticker: normalizeBare(prefix[2]),
      market: prefix[1] === 'SH' || prefix[1] === 'SZ' || prefix[1] === 'CN' ? 'CN' : prefix[1]
    }
  // Suffix form: BABA.US / 00700.HK / 600519.SH
  const suffix = t.match(/^(.+)\.(US|HK|SH|SZ)$/)
  if (suffix)
    return { ticker: normalizeBare(suffix[1]), market: suffix[2] === 'SH' || suffix[2] === 'SZ' ? 'CN' : suffix[2] }
  return { ticker: normalizeBare(t), market: marketOfBare(t) }
}

/** @param {string} raw */
function normalizeBare(raw) {
  const t = raw.trim().toUpperCase().replace(/\s+/g, '')
  if (!t) throw new Error('ticker is required')
  return t
}

/**
 * Market from a bare ticker: pure digits -> HK (5) / CN (6), else US.
 * @param {string} ticker
 * @returns {'US'|'HK'|'CN'}
 */
export function marketOfBare(ticker) {
  if (/^\d+$/.test(ticker)) {
    if (ticker.length === 5) return 'HK'
    if (ticker.length === 6) return 'CN'
    throw new Error(`unsupported numeric ticker "${ticker}": expected 5-digit HK or 6-digit CN`)
  }
  return 'US'
}

/**
 * Data-source code (futu namespace) for a bare ticker.
 * US -> US.BABA, HK -> HK.00700, CN -> SH.600519/SZ.000001/... (6 -> SH, 0/3 -> SZ, 4/8 -> BJ).
 * @param {string} ticker
 */
export function toDataSourceCode(ticker) {
  const { ticker: bare, market } = normalizeTicker(ticker)
  if (market === 'US') return 'US.' + bare
  if (market === 'HK') return 'HK.' + bare
  if (bare.startsWith('6') || bare.startsWith('9')) return 'SH.' + bare
  if (bare.startsWith('0') || bare.startsWith('2') || bare.startsWith('3')) return 'SZ.' + bare
  return 'BJ.' + bare
}

/** Report currency default by market (used when the source omits it). */
export const DEFAULT_CURRENCY = { US: 'USD', HK: 'HKD', CN: 'CNY' }

/**
 * Parse a report period label.
 * Accepts 2025Q1, FY2025, 2025H1, 2025H2, 2025M9, 2025/9M.
 * H1->Q2, 9M/H2->Q3 are label-level aliases in cumulative data.
 * @param {string} text
 * @returns {{ label: string, year: number, quarter: number, fy: boolean } | null}
 */
export function parsePeriod(text) {
  if (typeof text !== 'string') return null
  const s = text.trim().toUpperCase().replace(/\s+/g, '')
  let m = s.match(/^FY(\d{4})$/)
  if (m) return { label: 'FY' + m[1], year: Number(m[1]), quarter: 0, fy: true }
  m = s.match(/^(\d{4})[QH]([1-9])$/)
  if (m) {
    let q = Number(m[2])
    if (s.includes('H')) q = q === 1 ? 2 : q === 2 ? 4 : q
    return { label: `${m[1]}Q${q}`, year: Number(m[1]), quarter: q, fy: false }
  }
  m = s.match(/^(\d{4})M(9)$/)
  if (m) return { label: `${m[1]}Q3`, year: Number(m[1]), quarter: 3, fy: false }
  m = s.match(/^(\d{4})\/(?:FY|Q4)$/)
  if (m) return { label: 'FY' + m[1], year: Number(m[1]), quarter: 0, fy: true }
  m = s.match(/^(\d{4})\/(\d)M$/)
  if (m) return { label: `${m[1]}Q${m[2]}`, year: Number(m[1]), quarter: Number(m[2]), fy: false }
  return null
}

/**
 * Natural quarter from an ISO-ish date (report period end).
 * @param {string} dateText
 */
export function quarterOfDate(dateText) {
  const d = new Date(dateText)
  if (Number.isNaN(d.getTime())) return null
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, quarter: Math.floor(d.getUTCMonth() / 3) + 1 }
}

/** Natural label for a date. @param {string} dateText */
export function naturalLabel(dateText) {
  const q = quarterOfDate(dateText)
  return q ? `${q.year}Q${q.quarter}` : null
}

/**
 * Normalize a fiscal year end month. Anything unusable (null / undefined / "" /
 * blank / NaN / out of range) falls back to 12 = calendar year, matching the
 * engine, the config loader and fin_company.fy_end_month defaults.
 * @param {number|string|null|undefined} value
 * @returns {number} 1-12
 */
export function normalizeFyeMonth(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 12
  const month = Math.trunc(n)
  return month >= 1 && month <= 12 ? month : 12
}

/**
 * Natural calendar quarter that ends a fiscal year ending in `fyeMonth`
 * (Dec -> Q4, Sep -> Q3, Jun -> Q2, Mar/Jan -> Q1).
 * @param {number|string|null|undefined} value fiscal year end month
 * @returns {number} 1-4
 */
export function fyeEndQuarter(value) {
  return Math.floor((normalizeFyeMonth(value) - 1) / 3) + 1
}

/**
 * Fiscal year/quarter inside the fiscal year, aligned on fyEndMonth.
 * For fye=3: 2025-06 -> FY2026 Q2 ; 2025-03 -> FY2025 Q4.
 * @param {string} dateText
 * @param {number} fyEndMonth
 */
export function fiscalSlot(dateText, fyEndMonth) {
  const q = quarterOfDate(dateText)
  if (!q) return null
  const fye = normalizeFyeMonth(fyEndMonth)
  const fiscalYear = q.month > fye ? q.year + 1 : q.year
  // Months elapsed since the fiscal year starts (the month after fyEndMonth).
  const offset = (q.month - ((fye % 12) + 1) + 12) % 12
  const qIndex = Math.floor(offset / 3) + 1
  return { fiscalYear, qIndex, naturalYear: q.year, naturalQuarter: q.quarter }
}

/**
 * Sort key: year*10 + quarter; FY counts as the fiscal-year-end natural quarter.
 * @param {string} period
 * @param {number} [fyEndMonth=12]
 */
export function periodSortKey(period, fyEndMonth = 12) {
  const p = parsePeriod(period)
  if (!p) return -Infinity
  if (p.fy) return p.year * 10 + fyeEndQuarter(fyEndMonth)
  return p.year * 10 + p.quarter
}

/** Previous natural quarter label. @param {string} period */
export function previousQuarter(period) {
  const p = parsePeriod(period)
  if (!p || p.fy) return null
  if (p.quarter > 1) return `${p.year}Q${p.quarter - 1}`
  return `${p.year - 1}Q4`
}

/** Same period one year earlier. @param {string} period */
export function yearAgo(period) {
  const p = parsePeriod(period)
  if (!p) return null
  return (p.fy ? 'FY' : '') + (p.year - 1) + (p.fy ? '' : 'Q' + p.quarter)
}

/** Format a money value in millions with thousands separators + 1 decimal. */
export function formatMoney(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—'
  const n = Number(value)
  const fixed = Math.abs(n).toFixed(1)
  const [int, dec] = fixed.split('.')
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return (n < 0 ? '-' : '') + grouped + '.' + dec
}

/** Format a ratio (percent number) with 2 decimals. */
export function formatRatio(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—'
  return Number(value).toFixed(2) + '%'
}

/** Format a YoY percent in parentheses with 1 decimal. */
export function formatYoy(yoy) {
  if (yoy === null || yoy === undefined || Number.isNaN(Number(yoy))) return ''
  return ` (${Number(yoy).toFixed(1)}%)`
}

/** Percent change; null when the base is 0/absent. */
export function percentChange(current, base) {
  if (current === null || current === undefined || base === null || base === undefined) return null
  const b = Number(base)
  if (!Number.isFinite(b) || b === 0) return null
  return ((Number(current) - b) / Math.abs(b)) * 100
}

/** Round to n decimals (avoid -0). */
export function round(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return null
  const f = 10 ** digits
  const r = Math.round((Number(value) + Number.EPSILON) * f) / f
  return Object.is(r, -0) ? 0 : r
}

/** Split a comma list, accepting full-width commas and Chinese comma. */
export function splitList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean)
  if (typeof value !== 'string') return []
  return value
    .split(/[,，]/)
    .map((v) => v.trim())
    .filter(Boolean)
}

/** Strip a UTF-8 BOM. @param {string} text */
export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * fetch with timeout and a stable user agent.
 * @param {string|URL} url
 * @param {{timeoutMs?: number, headers?: Record<string,string>, method?: string, body?: string}} [options]
 */
export async function fetchText(url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20000)
  try {
    // Header lookup is case-insensitive: callers pass 'User-Agent' or 'user-agent'.
    const provided = options.headers ?? {}
    const uaKey = Object.keys(provided).find((k) => k.toLowerCase() === 'user-agent')
    const userAgent =
      (uaKey ? provided[uaKey] : null) ?? 'dsh-invest-assistant/0.1 (+https://github.com/deepseek-ai/deepseek-harness)'
    const rest = Object.fromEntries(Object.entries(provided).filter(([k]) => k.toLowerCase() !== 'user-agent'))
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      headers: { 'user-agent': userAgent, ...rest },
      body: options.body,
      signal: controller.signal,
      redirect: 'follow'
    })
    const text = await res.text()
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} ${res.statusText} for ${String(url)}`)
      err.status = res.status
      err.body = text.slice(0, 500)
      throw err
    }
    return { text, headers: res.headers, status: res.status }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * fetch that keeps the response bytes intact (PDFs, XBRL zips, images).
 * Never decodes as text: `res.text()` would replace every non-UTF-8 byte with
 * U+FFFD and turn a readable PDF into an unparseable blank.
 * @param {string|URL} url
 * @param {{timeoutMs?: number, headers?: Record<string,string>, method?: string, body?: string}} [options]
 * @returns {Promise<{bytes: Buffer, headers: Headers, status: number, contentType: string}>}
 */
export async function fetchBytes(url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 60000)
  try {
    const provided = options.headers ?? {}
    const uaKey = Object.keys(provided).find((k) => k.toLowerCase() === 'user-agent')
    const userAgent =
      (uaKey ? provided[uaKey] : null) ?? 'dsh-invest-assistant/0.1 (+https://github.com/deepseek-ai/deepseek-harness)'
    const rest = Object.fromEntries(Object.entries(provided).filter(([k]) => k.toLowerCase() !== 'user-agent'))
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      headers: { 'user-agent': userAgent, ...rest },
      body: options.body,
      signal: controller.signal,
      redirect: 'follow'
    })
    const bytes = Buffer.from(await res.arrayBuffer())
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} ${res.statusText} for ${String(url)}`)
      err.status = res.status
      err.body = bytes.toString('utf8').slice(0, 500)
      throw err
    }
    return {
      bytes,
      headers: res.headers,
      status: res.status,
      contentType: String(res.headers.get('content-type') ?? '')
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Sleep. @param {number} ms */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
