/**
 * L2 industry-analysis: centralized web gap-fill.
 *
 * The council's inline executor is a plain single-turn LLM call with no tools,
 * so members cannot fetch the web themselves. This module does it once for the
 * whole run instead: it takes the industry config's `webQueries`, runs them
 * through the host `web.search` service concurrently and with a hard budget,
 * keeps only whitelisted sources, and renders one `【联网补齐证据】` block that
 * is frozen into the shared evidence pack. Every member then cites the same
 * pre-fetched sources; the auditor still verifies them against the whitelist.
 *
 * Results are cached per industry per day so repeated runs do not refetch. A
 * missing/unavailable web service or a failed query degrades to a warning, never
 * to a stalled run.
 * @module lib/application/industry/webEvidence
 */
import path from 'node:path'
import { isFile, readJson, writeJsonAtomic } from '../../infra/base/util.js'
import { classifySource, SOURCE_STATE, webWhitelist, whitelistEmpty } from '../whitelist.js'

/** Defaults; every tunable is overridable from config/industry/industry.json. */
const DEFAULTS = {
  maxQueries: 6,
  maxResults: 5,
  timeoutMs: 12000,
  maxSources: 20,
  maxSnippetChars: 400
}

function setting(settings, key) {
  const value = Number(settings?.[key])
  return Number.isFinite(value) && value > 0 ? value : DEFAULTS[key]
}

/** Cache path: one file per industry, invalidated by UTC day. */
function cacheFile(config, industryId) {
  return path.join(config.paths.industry, 'web-cache', String(industryId) + '.json')
}

function today() {
  return new Date().toISOString().slice(0, 10)
}

/** Read a same-day cache; anything else is a miss. */
function readCache(config, industryId) {
  const file = cacheFile(config, industryId)
  if (!isFile(file)) return null
  try {
    const data = readJson(file)
    if (data?.day !== today() || !Array.isArray(data.sources)) return null
    return data.sources
  } catch {
    return null
  }
}

function writeCache(config, industryId, sources, queries) {
  try {
    writeJsonAtomic(cacheFile(config, industryId), {
      day: today(),
      industryId,
      queries,
      gatheredAt: new Date().toISOString(),
      sources
    })
  } catch {
    /* cache is best-effort; a failed write must not fail the run */
  }
}

/** Trim a snippet to a bounded, single-line excerpt. */
function snippetOf(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * Gather web evidence for one industry run.
 * @param {any} config runtime config
 * @param {any} industryCfg loaded industry config
 * @param {{web?:any, signal?:AbortSignal, settings?:any}} options
 */
export async function gatherWebEvidence(config, industryCfg, options = {}) {
  const settings = options.settings ?? {}
  const web = options.web
  const queries = (Array.isArray(industryCfg?.webQueries) ? industryCfg.webQueries : [])
    .filter((q) => q && typeof q.query === 'string' && q.query.trim())
    .slice(0, setting(settings, 'maxQueries'))
  const warnings = []
  const list = webWhitelist(config)
  const cached = readCache(config, industryCfg?.id ?? 'unknown')
  if (cached) {
    return {
      available: cached.length > 0,
      note: cached.length > 0 ? '当日缓存' : '无白名单内可引用来源',
      sources: cached,
      cached: true,
      warnings
    }
  }
  if (!web || typeof web.search !== 'function') {
    return {
      available: false,
      note: '宿主未提供 web.search 服务；本次不联网补齐',
      sources: [],
      cached: false,
      warnings: ['联网补齐不可用：宿主未提供 web.search 服务']
    }
  }
  if (queries.length === 0) {
    return { available: false, note: '行业配置未声明 webQueries', sources: [], cached: false, warnings }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), setting(settings, 'timeoutMs'))
  const forward = () => controller.abort()
  options.signal?.addEventListener?.('abort', forward, { once: true })

  /** @type {Array<any>} */
  const hits = []
  const maxResults = setting(settings, 'maxResults')
  const maxSnippet = setting(settings, 'maxSnippetChars')
  try {
    const batches = await Promise.allSettled(queries.map(async (q) => {
      const result = await web.search(
        { query: String(q.query).trim(), maxResults, llmProvider: options.llmProvider },
        controller.signal
      )
      const sources = Array.isArray(result?.sources) ? result.sources : []
      const content = String(result?.content ?? '')
      return sources.map((source) => ({ query: q, source, content }))
    }))
    for (const batch of batches) {
      if (batch.status !== 'fulfilled') {
        warnings.push('联网检索失败：' + String(batch.reason?.message ?? batch.reason))
        continue
      }
      hits.push(...batch.value)
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener?.('abort', forward)
  }

  const seen = new Set()
  const sources = []
  const maxSources = setting(settings, 'maxSources')
  for (const hit of hits) {
    const raw = hit.source ?? {}
    const url = String(raw.url ?? '').trim()
    if (!url || seen.has(url)) continue
    seen.add(url)
    const verdict = whitelistEmpty(list)
      ? { state: SOURCE_STATE.ALLOWED, host: '', region: '' }
      : classifySource({ url }, list)
    if (verdict.state !== SOURCE_STATE.ALLOWED) continue
    sources.push({
      name: String(raw.title ?? '').trim() || url,
      url,
      date: String(raw.publishedAt ?? '').slice(0, 10),
      queryId: String(hit.query?.id ?? ''),
      snippet: snippetOf(raw.snippet ?? raw.summary ?? hit.content, maxSnippet),
      host: verdict.host,
      region: verdict.region
    })
    if (sources.length >= maxSources) break
  }

  if (sources.length) writeCache(config, industryCfg?.id ?? 'unknown', sources, queries.map((q) => q.id ?? ''))
  return {
    available: sources.length > 0,
    note: sources.length > 0 ? '协调器集中检索 ' + queries.length + ' 条查询' : '无白名单内可引用来源',
    sources,
    cached: false,
    warnings
  }
}

/** Render the web-evidence block embedded into every member prompt. */
export function webEvidenceText(block) {
  if (!block?.available) return '（联网补齐证据不可用：' + (block?.note ?? '无数据') + '）'
  const lines = ['来源 ' + (block.sources?.length ?? 0) + ' 条 · ' + (block.note ?? '')]
  for (const source of block.sources ?? []) {
    lines.push(
      '- [' + (source.queryId ? source.queryId + ' · ' : '') + (source.name || source.url) + '](' + source.url + ')' +
      (source.date ? '（' + source.date + '）' : '') +
      (source.snippet ? '：' + source.snippet : '')
    )
  }
  lines.push('注：以上为协调器预取并核验域名的公开来源，日期与数字以链接原文为准；引用时须写入 sources 数组。')
  return lines.join('\n')
}
