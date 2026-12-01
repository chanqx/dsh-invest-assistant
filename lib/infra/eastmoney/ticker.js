/**
 * Stock ticker search: Eastmoney suggest -> filter ->
 * exchange/profile mapping -> preferred ordering -> match score, with a
 * 30-day local cache.
 * @module lib/infra/eastmoney/ticker
 */
import { fetchText } from '../base/util.js'
import { createStore, closeStore } from '../db/store.js'

/**
 * @param {import('../base/config.js').InvestConfig} config
 * @param {string} companyName
 * @param {{preferredExchanges?: string|string[], limit?:number, forceRefresh?:boolean, store?:any}} [options]
 */
export async function getStockTicker(config, companyName, options = {}) {
  const cfg = config.stockSearch
  const limit = Math.max(1, Number(options.limit ?? 1))
  const preferred = normalizePreferred(options.preferredExchanges, cfg)
  const cacheKey = String(companyName ?? '')
    .trim()
    .toLowerCase()
  if (!cacheKey) return { results: [], cacheHit: false, error: 'get_stock_ticker failed: companyName is required' }
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  try {
    const ttl = (config.query.tickerCacheTtlDays ?? 30) * 24 * 3600 * 1000
    let normalized = null
    if (!options.forceRefresh) normalized = store.readTickerCache(cacheKey, ttl)
    let cacheHit = normalized !== null
    if (normalized === null) {
      const rawList = await doSearch(companyName, cfg)
      normalized = []
      for (const raw of rawList) {
        const info = parseTickerResult(raw, cfg)
        if (info) normalized.push(info)
      }
      try {
        store.cacheTicker(cacheKey, JSON.stringify(normalized))
      } catch {
        // Cache write failure never blocks the search.
      }
    }
    if (normalized.length === 0) return { results: [], cacheHit, error: null }
    const scored = normalized.map((x) => ({ ...x }))
    scoreByRank(scored, cfg)
    sortByPreferred(scored, preferred)
    const results = scored.slice(0, Math.min(limit, scored.length)).map((info) => {
      const out = { ...info }
      fillStockDetail(out, cfg)
      return out
    })
    return { results, cacheHit, error: null }
  } finally {
    if (ownStore) await closeStore(store)
  }
}

function normalizePreferred(value, cfg) {
  if (Array.isArray(value))
    return value
      .map(String)
      .map((s) => s.trim())
      .filter(Boolean)
  if (typeof value === 'string')
    return value
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
  return cfg.preferredExchanges?.default ?? []
}

async function doSearch(companyName, cfg) {
  const s = cfg.search
  const url = new URL(s.url)
  url.searchParams.set('input', companyName)
  url.searchParams.set('type', String(s.type ?? 14))
  url.searchParams.set('token', s.token)
  url.searchParams.set('count', String(s.defaultSearchLimit ?? 20))
  const res = await fetchText(url, {
    timeoutMs: (s.requestTimeoutSeconds ?? 10) * 1000,
    headers: { 'user-agent': s.userAgent, referer: s.referer }
  })
  const payload = JSON.parse(res.text)
  return payload?.QuotationCodeTable?.Data ?? []
}

/** Convert one raw Eastmoney suggestion into StockInfo, or null when filtered. */
export function parseTickerResult(raw, cfg) {
  const securityType = raw?.SecurityTypeName ?? ''
  const name = raw?.Name ?? ''
  const filters = cfg.filters ?? {}
  if (!(filters.securityTypeTokens ?? []).some((token) => securityType.includes(token))) return null
  if ((filters.derivativeKeywords ?? []).some((token) => name.includes(token))) return null
  let marketCode = 0
  try {
    marketCode = Number.parseInt(String(raw?.MktNum ?? 0), 10) || 0
  } catch {
    marketCode = 0
  }
  const exchangeName = cfg.marketMap?.[String(marketCode)] ?? 'OTHER'
  return {
    symbol: raw?.Code ?? '',
    name,
    exchange: marketCode,
    exchangeName,
    marketRegion: null,
    securityType,
    companyType: null,
    annualReportType: null,
    quarterlyReportType: null,
    semiAnnualReportType: null,
    filingAuthority: null,
    matchScore: 1.0
  }
}

export function sortByPreferred(results, preferred) {
  const rank = (info) => {
    const i = preferred.indexOf(info.exchangeName)
    return i === -1 ? Number.MAX_SAFE_INTEGER : i
  }
  // Array.prototype.sort is stable in modern V8; preserve source order on ties.
  results.sort((a, b) => rank(a) - rank(b))
}

export function scoreByRank(results, cfg) {
  const s = cfg.scoring ?? {}
  const base = s.baseScore ?? 1.0
  const decay = s.decayPerRank ?? 0.05
  const digits = s.roundDigits ?? 4
  results.forEach((info, i) => {
    info.matchScore = Number((base - i * decay).toFixed(digits))
  })
}

export function fillStockDetail(info, cfg) {
  const exchangeName = info.exchangeName ?? ''
  const group = resolveExchangeGroup(exchangeName, cfg.exchangeGroups ?? {})
  const profiles = cfg.profiles ?? {}
  if (group === 'CN') applyProfile(info, profiles.CN)
  else if (group === 'HK') applyProfile(info, profiles.HK)
  else if (group === 'US') {
    const adrTokens = cfg.filters?.chineseAdrTokens ?? []
    const isAdr = adrTokens.some((token) => String(info.symbol ?? '').includes(token))
    applyProfile(info, profiles[isAdr ? 'US_ADR' : 'US_DOMESTIC'])
  } else applyProfile(info, profiles.OTHER)
}

function resolveExchangeGroup(exchangeName, groups) {
  for (const [key, names] of Object.entries(groups)) {
    if (key.startsWith('_')) continue
    if (Array.isArray(names) && names.includes(exchangeName)) return key
  }
  return null
}

function applyProfile(info, profile) {
  for (const [key, value] of Object.entries(profile ?? {})) {
    if (key.startsWith('_')) continue
    info[key] = value
  }
}

/** Render a ticker search result list as Markdown (get_stock_ticker). */
export function renderTickerResults(results) {
  if (!results?.length) return '未找到匹配的股票。'
  const lines = [
    '| 代码 | 名称 | 交易所 | 大区 | 公司类型 | 年报 | 季报 | 半年报 | 监管 | 匹配分 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'
  ]
  for (const r of results) {
    lines.push(
      `| ${r.symbol} | ${r.name} | ${r.exchangeName} | ${r.marketRegion ?? '—'} | ${r.companyType ?? '—'} | ${r.annualReportType ?? '—'} | ${r.quarterlyReportType ?? '—'} | ${r.semiAnnualReportType ?? '—'} | ${r.filingAuthority ?? '—'} | ${r.matchScore} |`
    )
  }
  return lines.join('\n')
}
