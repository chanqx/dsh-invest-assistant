/**
 * 巨潮资讯 (CNINFO) filing downloader - L4 gateway to the no-login
 * announcement query API. Downloads ORIGINAL PDFs from static.cninfo.com.cn
 * as a fallback when Eastmoney risk-control returns blank/truncated files.
 * Supports HK (hke column) and A-shares (sse/szse columns).
 *
 * This gateway only downloads: the download-then-build chain lives in the L3
 * filing domain service, so L4 never imports upwards.
 * @module lib/infra/cninfo/filings
 */
import fs from 'node:fs'
import path from 'node:path'
import { fetchText, filingDir, normalizeTicker, sleep, writeJsonAtomic, readJson, isFile } from '../base/util.js'

const DEFAULT_CONFIG = {
  baseUrl: 'https://www.cninfo.com.cn',
  staticUrl: 'https://static.cninfo.com.cn/',
  queryPath: '/new/hisAnnouncement/query',
  topSearchPath: '/new/information/topSearch/query',
  allStockPath: '/new/data/all_stock.json',
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  timeoutMs: 30000,
  pageSize: 30,
  maxPages: 10,
  requestIntervalMs: 400,
  maxRequestsPerMinute: 10,
  maxConcurrency: 4,
  retries: 2,
  backoffMs: 30000,
  orgIdTtlDays: 30,
  disclosureLagYears: 1,
  disclosureLagEndMonth: 6,
  disclosureLagEndDay: 30,
  minPdfBytes: 20480,
  rateLimitText: '查询频繁请稍后再试',
  column: { HK: 'hke', SH: 'sse', SZ: 'szse', BJ: 'szse' },
  plate: { HK: 'hke', SH: 'sh', SZ: 'sz', BJ: 'sz' },
  orgIdPrefix: { HK: 'gshk', SH: 'gssh0', SZ: 'gssz0' },
  categories: {
    ANNUAL: 'category_ndbg_szsh',
    INTERIM: 'category_bndbg_szsh',
    Q1: 'category_yjdbg_szsh',
    Q3: 'category_sjdbg_szsh'
  },
  searchKey: { HK: '业绩', ANNUAL: '年度报告', INTERIM: '半年度报告', Q1: '第一季度报告', Q3: '第三季度报告' },
  titlePattern: { ANNUAL: '年度|全年|年报', INTERIM: '中期|半年|六个月', QUARTERLY: '季度|三个月|九个月|一季|三季' }
}

function cfg(config) {
  const c = { ...DEFAULT_CONFIG, ...(config?.cninfo ?? {}) }
  for (const key of ['column', 'plate', 'orgIdPrefix', 'categories', 'searchKey', 'titlePattern']) {
    c[key] = { ...DEFAULT_CONFIG[key], ...(config?.cninfo?.[key] ?? {}) }
  }
  return c
}

/** Exchange group from a bare ticker, used for column / plate / orgId lookup. */
function exchangeOf(ticker, market) {
  if (market === 'HK') return 'HK'
  if (market !== 'CN') return null
  if (ticker.startsWith('6') || ticker.startsWith('9')) return 'SH'
  if (ticker.startsWith('4') || ticker.startsWith('8')) return 'BJ'
  return 'SZ'
}

/** Build the required 'code,orgId' stock parameter. */
function stockParam(code, orgId) {
  return orgId ? code + ',' + orgId : code
}

function orgIdCacheFile(config, c) {
  const base = config.paths?.cache ?? path.join(config.paths?.home ?? '.', 'temp', 'cache')
  return path.join(base, 'cninfo-orgids.json')
}

/**
 * Resolve the CNINFO orgId for a code.
 *
 * Lookup order is authoritative-first, guessed-last:
 *   1. local all_stock.json cache (30-day TTL)
 *   2. live all_stock.json download
 *   3. topSearch ping for this single code
 *   4. HK only: the legacy `gshk + 7-digit` guess.
 *
 * The HK guess used to be returned unconditionally. It happens to be right for
 * some codes (00700 -> gshk0000700) but wrong for others (03690 -> 9900037626),
 * and a wrong orgId makes `hisAnnouncement/query` return zero announcements, so
 * the caller silently fell back to Eastmoney (whose PDFs were corrupted). Keep
 * the guess only as a last resort, after the real lookup has been tried.
 */
async function resolveOrgId(code, exchange, config, c, notes) {
  const file = orgIdCacheFile(config, c)
  let map = null
  try {
    if (isFile(file)) {
      const cached = readJson(file)
      const age = Date.now() - Number(cached.updatedAt ?? 0)
      if (age < (c.orgIdTtlDays ?? 30) * 24 * 3600 * 1000 && cached.stocks) map = cached.stocks
    }
  } catch {
    /* corrupt cache: refresh */
  }
  if (!map) {
    try {
      const res = await fetchText(c.baseUrl + c.allStockPath, {
        headers: { 'user-agent': c.userAgent, referer: c.baseUrl + '/' },
        timeoutMs: 60000
      })
      const parsed = JSON.parse(res.text)
      map = {}
      for (const s of parsed.stockList ?? []) map[String(s.code)] = String(s.orgId ?? '')
      writeJsonAtomic(file, { updatedAt: Date.now(), stocks: map })
    } catch (err) {
      notes.push('巨潮 orgId 全量缓存获取失败: ' + String(err?.message ?? err))
      map = {}
    }
  }
  if (map[code]) return map[code]
  // Fallback: topSearch (single code, authoritative for BJ prefix inconsistencies).
  try {
    const body = new URLSearchParams({ keyWord: code, maxNum: '10' }).toString()
    const res = await fetchText(c.baseUrl + c.topSearchPath, {
      method: 'POST',
      headers: {
        'user-agent': c.userAgent,
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        referer: c.baseUrl + '/',
        'x-requested-with': 'XMLHttpRequest'
      },
      body,
      timeoutMs: c.timeoutMs
    })
    const list = JSON.parse(res.text)
    const hit = (Array.isArray(list) ? list : []).find((s) => String(s.code) === code)
    if (hit?.orgId) {
      map[code] = hit.orgId
      writeJsonAtomic(file, { updatedAt: Date.now(), stocks: map })
      return hit.orgId
    }
  } catch {
    /* keep null */
  }
  if (exchange === 'HK') {
    // Legacy guess, only when every lookup above failed.
    return c.orgIdPrefix.HK + String(code).padStart(7, '0').slice(-7)
  }
  notes.push('巨潮未找到 ' + code + ' 的 orgId（stock 参数需代码,orgId）')
  return null
}

/** Rate limiter: <= maxRequestsPerMinute and >= requestIntervalMs between requests. */
function makeLimiter(c) {
  let last = 0
  const times = []
  return async function wait() {
    const interval = c.requestIntervalMs ?? 400
    if (Date.now() - last < interval) await sleep(interval - (Date.now() - last))
    const min = c.maxRequestsPerMinute ?? 10
    if (times.length >= min) {
      const waitMs = 60000 - (Date.now() - times[0]) + 50
      if (waitMs > 0) await sleep(waitMs)
    }
    const now = Date.now()
    last = now
    times.push(now)
    while (times.length && now - times[0] >= 60000) times.shift()
  }
}

/**
 * Query one page of announcements. Returns { announcements, hasMore, rateLimited, anomaly }.
 * HTTP 403/503 trigger a backoff; rate-limit messages come back as HTTP 200.
 */
async function queryPage(c, params, limiter, notes) {
  const body = new URLSearchParams({
    tabName: 'fulltext',
    pageSize: String(Math.min(Number(c.pageSize ?? 30), 30)),
    pageNum: String(params.pageNum),
    column: params.column,
    plate: params.plate,
    stock: params.stock,
    searchkey: params.searchkey ?? '',
    secid: '',
    category: params.category ?? '',
    trade: '',
    seDate: params.seDate,
    sortName: '',
    sortType: '',
    isHLtitle: 'true'
  }).toString()
  const headers = {
    'user-agent': c.userAgent,
    'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    referer: c.baseUrl + '/',
    'x-requested-with': 'XMLHttpRequest'
  }
  let lastErr
  for (let attempt = 0; attempt <= (c.retries ?? 2); attempt++) {
    await limiter()
    try {
      const res = await fetchText(c.baseUrl + c.queryPath, { method: 'POST', headers, body, timeoutMs: c.timeoutMs })
      let data
      try {
        data = JSON.parse(res.text)
      } catch {
        notes.push('巨潮返回非 JSON 响应')
        return { announcements: [], hasMore: false, anomaly: true }
      }
      const blob = JSON.stringify(data)
      if (blob.includes(c.rateLimitText ?? '查询频繁请稍后再试')) {
        notes.push('巨潮限流：查询频繁请稍后再试')
        if (attempt < (c.retries ?? 2)) {
          await sleep(c.backoffMs ?? 30000)
          continue
        }
        return { announcements: [], hasMore: false, rateLimited: true }
      }
      return {
        announcements: data.announcements ?? [],
        hasMore: Boolean(data.hasMore) || Number(data.totalpages ?? 0) > params.pageNum,
        totalpages: Number(data.totalpages ?? 0)
      }
    } catch (err) {
      lastErr = err
      const status = Number(err?.status ?? 0)
      if (status === 403 || status === 503) {
        notes.push('巨潮限流 HTTP ' + status + '，退避 ' + (c.backoffMs ?? 30000) + 'ms')
        await sleep(c.backoffMs ?? 30000)
      } else if (attempt < (c.retries ?? 2)) {
        await sleep((c.requestIntervalMs ?? 400) * (attempt + 1))
      }
    }
  }
  notes.push('巨潮查询失败: ' + String(lastErr?.message ?? lastErr))
  return { announcements: [], hasMore: false, anomaly: true }
}

function titleMatches(title, type, c) {
  const t = String(title ?? '')
  const pat = type === 'QUARTERLY' ? c.titlePattern.QUARTERLY : (c.titlePattern[type] ?? '')
  return pat ? new RegExp(pat).test(t) : true
}

/** Download a single PDF as bytes; reject placeholders/truncated files. */
async function downloadPdf(url, file, c, config) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), c.timeoutMs ?? 30000)
  const retries = config.download?.retries ?? c.retries ?? 2
  let lastErr
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': c.userAgent, referer: c.baseUrl + '/' },
        signal: controller.signal
      })
      if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + res.statusText)
      const buf = Buffer.from(await res.arrayBuffer())
      const min = Number(c.minPdfBytes ?? 20480)
      if (!buf.length || buf.length < min || buf.slice(0, 4).toString() !== '%PDF') {
        throw new Error('疑似占位/截断 PDF（' + buf.length + ' 字节，前缀 ' + buf.slice(0, 8).toString('hex') + '）')
      }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
      fs.writeFileSync(tmp, buf)
      fs.renameSync(tmp, file)
      return
    } catch (err) {
      lastErr = err
      if (attempt < retries) await sleep((config.download?.retryDelayMs ?? c.requestIntervalMs ?? 400) * (attempt + 1))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastErr ?? new Error('download failed: ' + url)
}

function makeFileName(ticker, date, type, id) {
  const iso = date.slice(0, 4) + '-' + date.slice(4, 6) + '-' + date.slice(6, 8)
  return 'CN_' + ticker + '_' + iso + '_' + type + '_' + id + '.pdf'
}

/**
 * Download filings from CNINFO for one ticker.
 * @param {import('../base/config.js').InvestConfig} config
 * @param {string} inputTicker
 * @param {{types?:string|string[], startYear?:number, endYear?:number}} [options]
 */
export async function downloadCninfo(config, inputTicker, options = {}) {
  const c = cfg(config)
  const { ticker, market } = normalizeTicker(inputTicker)
  const exchange = exchangeOf(ticker, market)
  const notes = []
  if (!exchange) return { ticker, market, success: false, warnings: ['巨潮仅支持港股与 A 股'], files: [] }
  const sy = Number(options.startYear ?? config.download?.startYear ?? new Date().getUTCFullYear() - 5)
  const ey = Number(options.endYear ?? config.download?.endYear ?? new Date().getUTCFullYear())
  const types =
    normalizeTypes(options.types) ??
    (market === 'HK' ? ['ANNUAL', 'INTERIM', 'QUARTERLY'] : ['ANNUAL', 'INTERIM', 'Q1', 'Q3'])

  const orgId = await resolveOrgId(ticker, exchange, config, c, notes)
  // seDate filters DISCLOSURE date, not report year: widen by one reporting lag.
  const lagEnd =
    String(c.disclosureLagEndMonth ?? 6).padStart(2, '0') + '-' + String(c.disclosureLagEndDay ?? 30).padStart(2, '0')
  const seDate = sy + '-01-01~' + (ey + Number(c.disclosureLagYears ?? 1)) + '-' + lagEnd
  const limiter = makeLimiter(c)
  const outDir = filingDir(config.paths, ticker)
  fs.mkdirSync(outDir, { recursive: true })
  const files = []
  const dates = new Set()
  let downloaded = 0
  let announcements = 0
  let anomalies = 0

  const columns = exchange === 'HK' ? [c.column.HK] : exchange === 'SH' ? [c.column.SH] : [c.column.SZ]
  const plates = exchange === 'HK' ? [c.plate.HK] : [c.plate[exchange]]

  for (const type of types) {
    const keys =
      type === 'QUARTERLY' && exchange !== 'HK'
        ? ['Q1', 'Q3']
        : [type === 'QUARTERLY' && exchange === 'HK' ? 'HK' : type]
    for (const key of keys) {
      const category = exchange === 'HK' ? '' : (c.categories[key] ?? '')
      const searchkey = key === 'HK' ? c.searchKey.HK : (c.searchKey[key] ?? '')
      for (const col of columns) {
        for (const plate of plates) {
          const seen = new Set()
          for (let page = 1; page <= (c.maxPages ?? 10); page++) {
            const params = {
              pageNum: page,
              column: col,
              plate,
              stock: stockParam(ticker, orgId),
              searchkey,
              category,
              seDate
            }
            const res = await queryPage(c, params, limiter, notes)
            if (res.rateLimited) {
              anomalies += 1
              break
            }
            if (res.anomaly) {
              anomalies += 1
              break
            }
            if (res.announcements.length === 0) {
              anomalies += 1
              break
            }
            announcements += res.announcements.length
            const matched = res.announcements.filter((ann) => titleMatches(titleOf(ann), type, c))
            for (const ann of matched) {
              const id = String(ann.announcementId ?? '')
              if (seen.has(id)) continue
              seen.add(id)
              const ts = Number(ann.announcementTime)
              const date = (Number.isFinite(ts) && ts > 0 ? new Date(ts) : new Date())
                .toISOString()
                .slice(0, 10)
                .replace(/-/g, '')
              const adj = String(ann.adjunctUrl ?? '')
              const rel = adj.startsWith('/') ? adj.slice(1) : adj
              const base = c.staticUrl.endsWith('/') ? c.staticUrl.slice(0, -1) : c.staticUrl
              const url = base + '/' + rel
              const file = path.join(outDir, makeFileName(ticker, date, type, id || String(files.length)))
              if (isFile(file)) {
                files.push(file)
                dates.add(date)
                continue
              }
              try {
                await downloadPdf(url, file, c, config)
                downloaded += 1
                files.push(file)
                dates.add(date)
              } catch (err) {
                notes.push('巨潮下载失败 ' + titleOf(ann) + ': ' + String(err?.message ?? err))
                anomalies += 1
              }
              await sleep(c.requestIntervalMs ?? 400)
            }
            if (!res.hasMore) break
          }
        }
      }
    }
  }

  const warnings = [...notes]
  if (anomalies) warnings.push('巨潮异常 ' + anomalies + ' 次（限流/空结果/占位 PDF 均计为异常，不作为事实）')
  if (files.length === 0 && anomalies === 0) warnings.push('巨潮未找到符合条件的公告（空结果已计为异常）')
  return {
    ticker,
    market,
    success: files.length > 0,
    message:
      ticker +
      '：巨潮下载 ' +
      downloaded +
      ' 份（公告 ' +
      announcements +
      ' 条，异常 ' +
      anomalies +
      ' 次），共 ' +
      files.length +
      ' 份',
    warnings,
    files,
    periodCount: dates.size,
    source: 'cninfo'
  }
}

function titleOf(ann) {
  return String(ann?.announcementTitle ?? '').replace(/<[^>]+>/g, '')
}

function normalizeTypes(value) {
  if (!value) return null
  const arr = Array.isArray(value) ? value : String(value).split(/[,，]/)
  return arr.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
}
