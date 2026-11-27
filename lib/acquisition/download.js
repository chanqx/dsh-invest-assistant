/**
 * M7 filing downloader: market routing to official sources with retries,
 * rate limiting, and the file-name contract shared with M6/M8.
 * @module lib/acquisition/download
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fetchText, filingDir, normalizeTicker, sleep, writeTextAtomic, DEFAULT_CURRENCY, PACKAGE_ROOT } from '../core/util.js'
import { interpreterCandidates, resolvePythonWithModules } from './futuEnv.js'

const execFileAsync = promisify(execFile)

/**
 * Eastmoney (东方财富) announcement downloader — independent capability.
 * Delegates to the bundled Python script that resolves a ticker's announcement
 * list, then downloads the ORIGINAL PDFs (solving the site's EO_Bot_Ssid
 * anti-bot cookie). No login required. Files land in financial_reports/<TICKER>/.
 * @param {import('../core/config.js').InvestConfig} config
 * @param {string} inputTicker
 * @param {{startYear?:number,endYear?:number,type?:'pdf'|'txt'|'both'}} [options]
 */
export async function downloadEastmoney(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const script = path.join(PACKAGE_ROOT, 'scripts', 'eastmoney_filings.py')
  if (!fs.existsSync(script)) return { ticker, market, success: false, warnings: [`东方财富下载脚本缺失: ${script}`], files: [] }
  const sy = options.startYear ?? config.download.startYear ?? new Date().getUTCFullYear() - 5
  const ey = options.endYear ?? config.download.endYear ?? new Date().getUTCFullYear()
  const type = options.type ?? 'pdf'
  const args = [script, '--ticker', ticker, '--workspace', config.paths.home, '--years', `${sy}-${ey}`, '--type', type]
  // Prefer an interpreter with a PDF text layer library (for PDF->TXT sidecars).
  // The downloader itself only needs the standard library, so a bare python3
  // still works — it just cannot extract text.
  const withPdf = await resolvePythonWithModules({ config, modules: ['pymupdf', 'fitz', 'pypdf', 'PyPDF2'], kind: 'pdf' })
  const interpreter = withPdf?.python ?? interpreterCandidates({ config, kind: 'pdf' }).find((c) => c.python === 'python3')?.python ?? 'python3'
  const warnings = []
  if (!withPdf) warnings.push('未找到带 PDF 解析库（pymupdf/fitz/pypdf）的 Python，TXT 文本层可能缺失；安装后重试可获得全文。')
  try {
    const { stdout, stderr } = await execFileAsync(interpreter, args, { timeout: 600000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
    const lines = String(stdout).trim().split(/\r?\n/).filter(Boolean)
    let summary = null
    for (let i = lines.length - 1; i >= 0; i--) {
      try { summary = JSON.parse(lines[i]); break } catch { /* keep scanning */ }
    }
    const dir = filingDir(config.paths, ticker)
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith('EM_')).map((f) => path.join(dir, f)) : []
    warnings.push(...(summary?.errors ?? []).map((e) => `${e.art_code}: ${e.error}`))
    return {
      ticker, market, success: (summary?.written ?? 0) > 0,
      message: `${ticker}：东方财富下载 ${summary?.written ?? 0} 份（公告 ${summary?.announcements ?? 0} 条）`,
      warnings, files,
    }
  } catch (err) {
    return { ticker, market, success: false, warnings: [`东方财富下载失败: ${String(err?.message ?? err)}`], files: [] }
  }
}

const TYPES_BY_MARKET = {
  US: ['10-K', '10-Q'],
  HK: ['ANNUAL', 'INTERIM', 'QUARTERLY'],
  CN: ['ANNUAL', 'INTERIM', 'QUARTERLY'],
}
const TYPE_TO_SUFFIX = {
  ANNUAL: 'ANNUAL', INTERIM: 'INTERIM', QUARTERLY: 'QUARTERLY',
  '10-K': '10-K', '10-Q': '10-Q', '6-K': '6-K', '8-K': '8-K', '20-F': '20-F',
}

/**
 * @param {import('../core/config.js').InvestConfig} config
 * @param {string} inputTicker
 * @param {{types?:string|string[], startYear?:number, endYear?:number}} [options]
 */
export async function download(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const warnings = []
  const startYear = Number(options.startYear ?? config.download.startYear ?? new Date().getUTCFullYear() - 5)
  const endYear = Number(options.endYear ?? config.download.endYear ?? new Date().getUTCFullYear())
  const types = normalizeTypes(options.types) ?? TYPES_BY_MARKET[market] ?? TYPES_BY_MARKET.US
  const outDir = filingDir(config.paths, ticker)
  fs.mkdirSync(outDir, { recursive: true })
  let downloaded = 0
  const files = []
  try {
    for (const type of types) {
      let docs = await findFilings({ market, ticker, type, startYear, endYear, config })
      // HK/CN official pages often change structure (披露易 WAF / 巨潮 filters).
      // Fall back to Eastmoney's no-login announcement API, which downloads the
      // original PDFs. Triggered once per market when no filing was found.
      if (!docs.filings.length && (market === 'HK' || market === 'CN')) {
        const em = await downloadEastmoney(config, ticker, { startYear, endYear, type: 'pdf' })
        warnings.push(...em.warnings)
        if (em.success) {
          for (const f of em.files) {
            if (!files.includes(f)) files.push(f)
          }
          warnings.push(`东方财富兜底下载 ${em.files.length} 份财报`)
          continue
        }
      }
      warnings.push(...docs.warnings)
      for (const doc of docs.filings) {
        const fileName = makeFileName(ticker, doc.date, type, doc.extension ?? 'pdf')
        const file = path.join(outDir, fileName)
        if (fs.existsSync(file)) {
          files.push(file)
          continue
        }
        try {
          await downloadFile(doc.url, file, config)
          downloaded += 1
          files.push(file)
        } catch (err) {
          warnings.push(`下载失败 ${type} ${doc.date}: ${String(err?.message ?? err)}`)
        }
        await sleep(300)
      }
    }
  } catch (err) {
    warnings.push(`下载流程异常（不阻断）: ${String(err?.message ?? err)}`)
  }
  const periodCount = new Set(files.map((f) => extractDate(path.basename(f))?.slice(0, 7))).size
  return {
    ticker,
    market,
    success: warnings.length === 0 || files.length > 0,
    message: `${ticker}：下载 ${downloaded} 份，共 ${files.length} 份财报，周期 ${periodCount}`,
    periodCount,
    warnings,
    files,
  }
}

function normalizeTypes(value) {
  if (!value) return null
  const arr = Array.isArray(value) ? value : String(value).split(/[,，]/)
  return arr.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
}

/** File-name contract: <ticker>_<yyyy-MM-dd>_<TYPE>.<ext> */
export function makeFileName(ticker, date, type, extension = 'pdf') {
  const normalized = String(date).replace(/[^0-9]/g, '').slice(0, 8)
  const iso = normalized.length === 8 ? `${normalized.slice(0, 4)}-${normalized.slice(4, 6)}-${normalized.slice(6, 8)}` : String(date)
  return `${ticker}_${iso}_${TYPE_TO_SUFFIX[type] ?? type}.${extension.replace(/^\./, '')}`
}

function extractDate(name) {
  const m = String(name).match(/_(\d{4}-\d{2}-\d{2}|\d{8})_/)
  if (!m) return null
  return m[1]
}

/**
 * Discover filing documents by market.
 * US: SEC EDGAR ( submissions + EFTS ); HK/CN: best-effort public search pages.
 * Each finder returns {filings: [{date, url, extension, type}], warnings}.
 */
async function findFilings({ market, ticker, type, startYear, endYear, config }) {
  if (market === 'US') return findEdgar({ ticker, type, startYear, endYear, config })
  if (market === 'HK') return findHkex({ ticker, type, startYear, endYear, config })
  return findCninfo({ ticker, type, startYear, endYear, config })
}

/** SEC EDGAR: company tickers → CIK → submissions → filing index. */
async function findEdgar({ ticker, type, startYear, endYear, config }) {
  const warnings = []
  const filings = []
  const ua = config.download.userAgent
  try {
    const tickersRes = await fetchText('https://www.sec.gov/files/company_tickers.json', {
      headers: { 'user-agent': ua }, timeoutMs: 30000,
    })
    const byTicker = new Map()
    for (const entry of Object.values(JSON.parse(tickersRes.text))) {
      byTicker.set(String(entry.ticker).toUpperCase(), entry)
    }
    const entry = byTicker.get(ticker)
    if (!entry) return { filings, warnings: [`EDGAR 未找到 ${ticker} 的 CIK`] }
    const cik10 = String(entry.cik_str).padStart(10, '0')
    const subRes = await fetchText(`https://data.sec.gov/submissions/CIK${cik10}.json`, {
      headers: { 'user-agent': ua }, timeoutMs: 30000,
    })
    const subs = JSON.parse(subRes.text)
    const recent = subs.filings?.recent ?? {}
    const forms = Array.isArray(recent.form) ? recent.form : []
    for (let i = 0; i < forms.length; i++) {
      const form = forms[i]
      const wanted = type === '10-K' ? ['10-K', '20-F'] : ['10-Q', '6-K', '8-K']
      if (!wanted.includes(form)) continue
      const date = String(recent.filingDate?.[i] ?? '').slice(0, 10)
      const year = Number(date.slice(0, 4))
      if (!year || year < startYear || year > endYear) continue
      const accession = String(recent.accessionNumber?.[i] ?? '').replace(/-/g, '')
      const primary = String(recent.primaryDocument?.[i] ?? '')
      if (!accession || !primary) continue
      filings.push({
        date,
        url: `https://www.sec.gov/Archives/edgar/data/${Number(entry.cik_str)}/${accession}/${primary}`,
        extension: /\.htm?$/i.test(primary) ? 'html' : 'pdf',
        type: form,
      })
      if (filings.length >= 8) break
    }
  } catch (err) {
    warnings.push(`EDGAR 检索失败: ${String(err?.message ?? err)}`)
  }
  return { filings, warnings }
}

/** HKEX 披露易: best-effort public title search. */
async function findHkex({ ticker, type, startYear, endYear, config }) {
  const warnings = []
  const filings = []
  try {
    const url = new URL('https://www1.hkexnews.hk/search/titlesearch.xhtml')
    url.searchParams.set('lang', 'ZH')
    url.searchParams.set('category', '0')
    url.searchParams.set('market', 'SEHK')
    url.searchParams.set('stockId', ticker)
    url.searchParams.set('fromDate', `${startYear}0101`)
    url.searchParams.set('toDate', `${endYear}1231`)
    const res = await fetchText(url, { headers: { 'user-agent': config.download.userAgent }, timeoutMs: 30000 })
    const links = [...res.text.matchAll(/href="([^"]+\.pdf)"/gi)].map((m) => m[1])
    for (const href of links.slice(0, 8)) {
      const absolute = href.startsWith('http') ? href : 'https://www1.hkexnews.hk' + href
      const dateMatch = absolute.match(/(\d{8})/)
      const date = dateMatch ? `${dateMatch[1].slice(0, 4)}-${dateMatch[1].slice(4, 6)}-${dateMatch[1].slice(6, 8)}` : new Date().toISOString().slice(0, 10)
      filings.push({ date, url: absolute, extension: 'pdf', type })
    }
    if (links.length === 0) warnings.push('披露易未解析到 PDF 链接（页面结构可能已变更）')
  } catch (err) {
    warnings.push(`披露易检索失败: ${String(err?.message ?? err)}`)
  }
  return { filings, warnings }
}

/** CNINFO 巨潮: best-effort public search. */
async function findCninfo({ ticker, type, startYear, endYear, config }) {
  const warnings = []
  const filings = []
  try {
    const body = new URLSearchParams({
      pageNum: '1', pageSize: '30', column: 'szse', tabName: 'fulltext',
      plate: '', stock: ticker, searchkey: '', secid: '', category: '',
      trade: '', seDate: `${startYear}-01-01~${endYear}-12-31`, sortName: '', sortType: '', isHLtitle: 'true',
    })
    const res = await fetchText('https://www.cninfo.com.cn/new/hisAnnouncement/query', {
      method: 'POST',
      headers: {
        'user-agent': config.download.userAgent,
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        referer: 'https://www.cninfo.com.cn/',
      },
      body: body.toString(),
      timeoutMs: 30000,
    })
    const data = JSON.parse(res.text)
    for (const ann of data.announcements ?? []) {
      const title = String(ann.announcementTitle ?? '')
      if (type === 'ANNUAL' && !/年报|年度报告/.test(title)) continue
      if (type === 'INTERIM' && !/中报|半年度报告|中期报告/.test(title)) continue
      if (type === 'QUARTERLY' && !/季报|季度报告/.test(title)) continue
      const date = new Date(Number(ann.announcementTime)).toISOString().slice(0, 10)
      const url = `https://static.cninfo.com.cn/${ann.adjunctUrl}`
      filings.push({ date, url, extension: 'pdf', type })
      if (filings.length >= 8) break
    }
    if (filings.length === 0) warnings.push('巨潮未解析到符合条件的公告')
  } catch (err) {
    warnings.push(`巨潮检索失败: ${String(err?.message ?? err)}`)
  }
  return { filings, warnings }
}

async function downloadFile(url, file, config) {
  const retries = config.download.retries ?? 3
  let lastError
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetchText(url, { headers: { 'user-agent': config.download.userAgent }, timeoutMs: 60000 })
      writeTextAtomic(file, res.text)
      return
    } catch (err) {
      lastError = err
      await sleep((config.download.retryDelayMs ?? 1500) * (attempt + 1))
    }
  }
  throw lastError ?? new Error(`download failed: ${url}`)
}

/** downloadAndBuild: download first, then build the full chain. */
export async function downloadAndBuild(config, ticker, options = {}) {
  const report = await download(config, ticker, options)
  const { build } = await import('../processing/ingest.js')
  const built = await build(config, ticker, { periods: options.periods, withSegments: true, withKeyword: true })
  return {
    ticker,
    success: report.success && built.success,
    message: `下载：${report.message}；采集：${built.message}`,
    periodCount: built.periodCount || report.periodCount,
    warnings: [...report.warnings, ...built.warnings],
    download: report,
    build: built,
  }
}
