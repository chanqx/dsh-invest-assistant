/**
 * L2 company-list service: read fin_company plus local ROE inputs, enrich with
 * batched Futu snapshots behind a short TTL cache, retain last successful
 * snapshots on refresh failure, and open server-whitelisted report targets.
 * @module lib/application/company/service
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createStore, closeStore } from '../../infra/db/store.js'
import { fetchSnapshots } from '../../infra/futu/snapshot.js'
import { normalizeTicker, filingDir } from '../../infra/base/util.js'
import { buildCompanyRecord } from '../../domain/company/service.js'
import { computeRoe } from '../diagnosis/valuation.js'
import { query as queryEarningsCalls } from '../../domain/earningsCall/service.js'

const companyCache = new Map()
const pendingLoads = new Map()
const ROE_METRICS = ['NET_INCOME', 'TOTAL_EQUITY', 'EQUITY_PARENT']
const REVEAL_KINDS = new Set(['filings', 'diagnosis', 'earnings'])

/** Clear process-local company cache; useful for tests and explicit reloads. */
export function clearCompanyCache() {
  companyCache.clear()
  pendingLoads.clear()
}

function cacheKey(config) {
  return JSON.stringify([
    config.home,
    config.storage?.medium,
    config.storage?.path,
    config.storage?.host,
    config.storage?.port,
    config.storage?.database,
    config.sources?.futu ?? null
  ])
}

/** Keep an in-flight cached card in sync after a favorite toggle, avoiding a quote refetch. */
function markCachedFavorite(config, ticker, favorite) {
  const cached = companyCache.get(cacheKey(config))
  if (!cached) return
  for (const company of cached.payload.companies ?? []) {
    if (company.ticker === ticker) company.favorite = favorite
  }
}

/** Scope the full cached list to the view the page asked for; the cache stays scope-agnostic. */
function scopePayload(payload, scope) {
  const all = Array.isArray(payload.companies) ? payload.companies : []
  const view = scope === 'all' ? 'all' : 'favorite'
  return {
    ...payload,
    scope: view,
    total: all.length,
    favoriteCount: all.filter((company) => company.favorite).length,
    companies: view === 'all' ? all : all.filter((company) => company.favorite)
  }
}

function periodKey(period) {
  const label = String(period ?? '').toUpperCase()
  const fy = /^FY(\d{4})$/.exec(label)
  if (fy) return Number(fy[1]) * 10 + 4
  const quarter = /^(\d{4})Q([1-4])$/.exec(label)
  return quarter ? Number(quarter[1]) * 10 + Number(quarter[2]) : 0
}

/** Convert local metric rows into the diagnostic ROE definition. */
export function roeFromRows(rows, settings = {}) {
  const groups = new Map()
  for (const row of rows ?? []) {
    const type = String(row.period_type ?? 'UNKNOWN').toUpperCase()
    if (!ROE_METRICS.includes(row.metric_code)) continue
    if (row.value === null || row.value === undefined || !Number.isFinite(Number(row.value))) continue
    if (!row.fiscal_period) continue
    if (!groups.has(type)) groups.set(type, { periods: new Set(), values: {} })
    const group = groups.get(type)
    group.periods.add(String(row.fiscal_period))
    group.values[String(row.fiscal_period) + '|' + row.metric_code] = { value: Number(row.value) }
  }
  const candidates = []
  for (const [periodType, group] of groups) {
    const financial = {
      periodType,
      periods: [...group.periods].sort((a, b) => periodKey(b) - periodKey(a)),
      values: group.values
    }
    const result = computeRoe(financial, settings)
    if (result.roe === null) continue
    const priority = result.roeBasis?.startsWith('TTM') ? 0 : result.roeBasis?.startsWith('年度') ? 1 : 2
    candidates.push({ ...result, priority })
  }
  candidates.sort((a, b) => a.priority - b.priority)
  const best = candidates[0]
  return best
    ? { roe: best.roe, roeBasis: best.roeBasis }
    : { roe: null, roeBasis: null }
}

function targetExists(target, file = false) {
  try {
    const stat = fs.statSync(target)
    return file ? stat.isFile() : stat.isDirectory()
  } catch {
    return false
  }
}

/** Server-generated report targets and availability for one normalized ticker. */
export function companyDirectories(config, tickerInput) {
  const paths = config.paths
  const { ticker } = normalizeTicker(tickerInput)
  const entries = {
    filings: filingDir(paths, ticker),
    diagnosis: path.join(paths.diagnosisReports),
    earnings: queryEarningsCalls(config, ticker).files[0]?.file ?? null
  }
  const root = path.resolve(paths.workspace)
  const directories = {}
  for (const kind of REVEAL_KINDS) {
    const target = entries[kind] ? path.resolve(entries[kind]) : null
    const relative = target ? path.relative(root, target) : ''
    const inside = relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
    const available = inside && target ? targetExists(target, kind === 'earnings') : false
    directories[kind] = { path: inside && target ? target : null, exists: available }
  }
  return directories
}

function openTarget(target) {
  const platform = process.platform
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'explorer' : platform === 'linux' ? 'xdg-open' : null
  if (!command) {
    const error = new Error('当前操作系统不支持打开文件或目录')
    error.code = 'UNSUPPORTED_PLATFORM'
    return Promise.reject(error)
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, [target], {
      shell: false,
      detached: platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

/** POST /invest/api/company/reveal: open only a known company's whitelisted report directory or latest transcript file. */
export async function revealCompanyDirectory(config, { ticker: rawTicker, kind } = {}, { open = openTarget } = {}) {
  if (!REVEAL_KINDS.has(kind)) return { ok: false, code: 'INVALID_KIND', error: 'kind 仅支持 filings / diagnosis / earnings' }
  let ticker
  try {
    ticker = normalizeTicker(rawTicker).ticker
  } catch {
    return { ok: false, code: 'INVALID_TICKER', error: '股票代码无效' }
  }
  const store = createStore(config)
  let company = null
  try {
    company = await store.getCompany(ticker)
  } finally {
    await closeStore(store)
  }
  if (!company) return { ok: false, code: 'COMPANY_NOT_FOUND', error: '公司不存在于 fin_company' }
  const target = companyDirectories(config, ticker)[kind]
  if (!target.path || !target.exists) {
    return kind === 'earnings'
      ? { ok: false, code: 'FILE_NOT_FOUND', error: '电话纪要文件不存在' }
      : { ok: false, code: 'DIR_NOT_FOUND', error: '目录不存在' }
  }
  try {
    await open(target.path)
    return { ok: true, kind, ticker, path: target.path }
  } catch (err) {
    return {
      ok: false,
      code: err?.code === 'UNSUPPORTED_PLATFORM' ? 'UNSUPPORTED_PLATFORM' : 'OPEN_FAILED',
      error: String(err?.message ?? err)
    }
  }
}

async function fetchQuoteEntries({ tickers, config, fetchQuotes }) {
  const settings = config.company ?? {}
  const batchSize = Math.max(1, Math.floor(Number(settings.batchSize) || 20))
  const snapshots = new Map()
  const failures = new Map()
  for (let start = 0; start < tickers.length; start += batchSize) {
    const chunk = tickers.slice(start, start + batchSize)
    try {
      const entries = await fetchQuotes({ tickers: chunk, config, timeoutMs: settings.quoteTimeoutMs })
      if (!Array.isArray(entries)) throw new Error('批量行情返回格式无效')
      const byTicker = new Map(entries.map((entry) => [String(entry.ticker).toUpperCase(), entry]))
      for (const ticker of chunk) {
        const entry = byTicker.get(ticker.toUpperCase())
        if (entry?.snapshot && typeof entry.snapshot === 'object') snapshots.set(ticker, entry.snapshot)
        if (entry?.error || !entry?.snapshot) failures.set(ticker, entry?.error || '未返回快照')
      }
    } catch (err) {
      const message = String(err?.message ?? err)
      for (const ticker of chunk) failures.set(ticker, message)
    }
  }
  return { snapshots, failures }
}

async function loadCompanies(config, { fetchQuotes, previous }) {
  const store = createStore(config)
  const local = new Map()
  let companies = []
  try {
    companies = (await store.listCompanies()) ?? []
    for (const company of companies) {
      const ticker = String(company.ticker ?? '').trim().toUpperCase()
      if (!ticker) continue
      const rows = await store.listMetricValues(ticker, { metricCodes: ROE_METRICS })
      local.set(ticker, roeFromRows(rows, config.diagnosis?.evidence?.valuation ?? {}))
    }
  } finally {
    await closeStore(store)
  }
  const tickers = [...new Set(companies.map((company) => String(company.ticker ?? '').trim().toUpperCase()).filter(Boolean))]
  const quotes = tickers.length
    ? await fetchQuoteEntries({ tickers, config, fetchQuotes })
    : { snapshots: new Map(), failures: new Map() }
  const previousSnapshots = previous?.snapshots ?? new Map()
  const nextSnapshots = new Map()
  const warnings = []
  const payloadCompanies = []
  for (const company of companies) {
    const ticker = String(company.ticker ?? '').trim().toUpperCase()
    if (!ticker) continue
    const companyWarnings = []
    let snapshot = quotes.snapshots.get(ticker) ?? null
    if (snapshot && quotes.failures.has(ticker)) {
      companyWarnings.push('行情字段不完整：' + quotes.failures.get(ticker))
    }
    if (!snapshot && quotes.failures.has(ticker)) {
      const message = quotes.failures.get(ticker)
      if (previousSnapshots.has(ticker)) {
        snapshot = previousSnapshots.get(ticker)
        companyWarnings.push('行情刷新失败，使用上次成功数据：' + message)
      } else {
        companyWarnings.push('行情不可用：' + message)
      }
    }
    if (snapshot) nextSnapshots.set(ticker, snapshot)
    payloadCompanies.push({
      ...buildCompanyRecord({ company, snapshot, roe: local.get(ticker), warnings: companyWarnings }),
      directories: companyDirectories(config, ticker)
    })
  }
  if (quotes.failures.size) {
    warnings.push('有 ' + quotes.failures.size + ' 家公司的行情刷新失败；已保留上次成功数据或显示缺失字段')
  }
  const payload = {
    ok: true,
    fetchedAt: new Date().toISOString(),
    companies: payloadCompanies,
    warnings,
    configSource: config.configSource?.company ?? null
  }
  return { payload, snapshots: nextSnapshots }
}

/**
 * List companies with live quote enrichment. The read path never builds or
 * writes financial data, and concurrent/duplicate reads share one refresh.
 * @param {object} config resolved plugin config
 * @param {{refresh?:boolean, scope?:string, fetchQuotes?:Function}} [options]
 */
export async function listCompanies(config, { refresh = false, scope = 'favorite', fetchQuotes = fetchSnapshots } = {}) {
  const key = cacheKey(config)
  const ttl = Math.max(0, Number(config.company?.cacheTtlMs ?? 0))
  const previous = companyCache.get(key)
  if (!refresh && previous && Date.now() - previous.at < ttl)
    return scopePayload({ ...previous.payload, cached: true, stale: false }, scope)
  if (pendingLoads.has(key)) return pendingLoads.get(key).then((payload) => scopePayload(payload, scope))
  const job = (async () => {
    try {
      const result = await loadCompanies(config, { fetchQuotes, previous })
      const payload = { ...result.payload, cached: false, stale: false }
      companyCache.set(key, { at: Date.now(), payload, snapshots: result.snapshots })
      return payload
    } catch (err) {
      if (!previous) throw err
      const message = String(err?.message ?? err)
      return {
        ...previous.payload,
        cached: true,
        stale: true,
        warnings: [...new Set([...(previous.payload.warnings ?? []), '刷新失败，已保留上次成功数据：' + message])]
      }
    }
  })()
  pendingLoads.set(key, job)
  try {
    return scopePayload(await job, scope)
  } finally {
    if (pendingLoads.get(key) === job) pendingLoads.delete(key)
  }
}

/** Persist a company's favorite flag in fin_company and refresh the cached card. */
export async function setCompanyFavorite(config, { ticker: rawTicker, favorite } = {}) {
  let ticker
  try {
    ticker = normalizeTicker(rawTicker).ticker
  } catch {
    return { ok: false, code: 'INVALID_TICKER', error: '股票代码无效' }
  }
  const on = favorite === true || favorite === 1 || favorite === '1'
  const store = createStore(config)
  try {
    const company = await store.getCompany(ticker)
    if (!company) return { ok: false, code: 'COMPANY_NOT_FOUND', error: '公司不存在于 fin_company' }
    if (!store.setCompanyFavorite(ticker, on)) return { ok: false, code: 'UPDATE_FAILED', error: '收藏状态写入失败' }
  } finally {
    await closeStore(store)
  }
  markCachedFavorite(config, ticker, on)
  return { ok: true, ticker, favorite: on }
}
