/**
 * L3 filing domain service.
 *
 * Owns the "which filings do we already have on disk, and fetch the ones we
 * do not" contract for one ticker/period. Read-only lookups never trigger a
 * download; `download` is the only entry point that hits an external source.
 * Market routing (SEC EDGAR / 披露易 / 巨潮) lives in the L4 gateways.
 * @module lib/domain/filing/service
 */
import fs from 'node:fs'
import path from 'node:path'
import { filingDir, normalizeTicker, parsePeriod, periodSortKey } from '../../infra/base/util.js'
import { download as downloadFilings, downloadEastmoney } from '../../infra/eastmoney/filings.js'
import { downloadCninfo } from '../../infra/cninfo/filings.js'

const FILING_RE = /\.(pdf|html?|txt)$/i

/**
 * Matcher for the period encoded in an Eastmoney/direct file name.
 * The 8-digit date comes first: EM_20240401_123.pdf would otherwise be read as
 * the bare year 2024 and lose its quarter.
 */
const PERIOD_IN_NAME = /(\d{8}|\d{4}-\d{2}-\d{2}|(?:FY)?\d{4}(?:Q[1-4]|H[12]|M9)?)/i

/**
 * List the filing documents on disk for a ticker, newest first.
 * Pure read: never downloads.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{period?:string, year?:number, quarter?:number}} [options]
 */
export function query(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const dir = filingDir(config.paths, ticker)
  const all = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((name) => FILING_RE.test(name))
        .sort()
    : []
  const want = options.period ? (parsePeriod(options.period)?.label ?? String(options.period)) : null
  const files = all
    .map((name) => ({ name, file: path.join(dir, name), period: periodOfName(name, options) }))
    .filter((f) => (want ? f.period === want : true))
    .sort((a, b) => periodSortKey(b.period ?? '') - periodSortKey(a.period ?? '') || b.name.localeCompare(a.name))
  return {
    ticker,
    market,
    dir,
    files,
    fileCount: files.length,
    message: files.length ? `${ticker}：本地已有 ${files.length} 份财报文件` : `${ticker}：${dir} 下没有财报文件`
  }
}

/**
 * Download filings for a ticker. The only entry point that touches the network
 * `query` stays read-only so callers can probe first and download lazily.
 *
 * Download-then-build is deliberately NOT chained here: rebuilding statements
 * after a download is business orchestration, so it lives in the L2
 * orchestrator (see `downloadFilings` there).
 *
 * Source policy (only the L4 gateway is chosen here; the two-phase
 * download-then-build chain stays in L2):
 * - source='eastmoney' / 'cninfo' / 'sec' -> that gateway alone (explicit override).
 * - source='auto' (default) -> market-aware default routing:
 *   - US: SEC EDGAR first (downloadFilings -> findEdgar).
 *   - HK / CN: CNINFO original PDFs first; on failure fall back to the
 *     original chain (official pages -> Eastmoney) so risk-control blank
 *     files from Eastmoney are avoided whenever CNINFO succeeds.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{types?:string|string[], startYear?:number, endYear?:number, source?:'auto'|'eastmoney'|'cninfo'|'sec', fetcher?:Function}} [options]
 *   `fetcher` is an injection point for tests; production callers leave it unset.
 */
export async function download(config, inputTicker, options = {}) {
  if (options.fetcher) return options.fetcher(config, inputTicker, options)
  const source = String(options.source ?? 'auto').toLowerCase()
  if (source === 'eastmoney') return downloadEastmoney(config, inputTicker, options)
  if (source === 'cninfo') return downloadCninfo(config, inputTicker, options)
  if (source === 'sec') return downloadFilings(config, inputTicker, options)
  // auto: HK/CN prefer CNINFO original PDFs; US keeps SEC EDGAR first.
  const { market } = normalizeTicker(inputTicker)
  if (market !== 'US') {
    const cn = await downloadCninfo(config, inputTicker, options)
    if (cn.success) return cn
  }
  // US -> SEC EDGAR; HK/CN -> original fallback chain (official page -> Eastmoney).
  return downloadFilings(config, inputTicker, options)
}

/** Ensure at least one filing exists on disk, downloading when none is present. */
export async function ensure(config, inputTicker, options = {}) {
  const existing = query(config, inputTicker, options)
  if (existing.fileCount > 0 && options.force !== true) return { ...existing, downloaded: false }
  const report = await download(config, inputTicker, options)
  return { ...report, downloaded: true, files: query(config, inputTicker, options).files }
}

/** Derive the reporting period a filing file name refers to, when decodable. */
function periodOfName(name, options = {}) {
  const m = String(name).match(PERIOD_IN_NAME)
  if (!m) return null
  const parsed = parsePeriod(m[1])
  if (parsed) return parsed.label
  const date = String(m[1]).replace(/[^0-9]/g, '')
  if (date.length === 8) {
    const year = Number(date.slice(0, 4))
    const month = Number(date.slice(4, 6))
    const quarter = Math.ceil(month / 3)
    return options.year === year || !options.year ? `${year}Q${quarter}` : null
  }
  return null
}
