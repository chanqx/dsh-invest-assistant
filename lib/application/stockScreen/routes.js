/**
 * Stock-screen facade (L2): argument parsing + stable transport envelopes.
 * Shared by tools, CLI and Web JSON routes. Domain/business lives in
 * lib/domain/stockScreen/service.js.
 * @module lib/application/stockScreen/routes
 */
import { runScreen, ensureCatalog, listRuns, getRun, saveRun } from '../../domain/stockScreen/service.js'

function parseMaybeJson(value) {
  if (value == null || value === '') return null
  if (typeof value === 'object') return value
  try { return JSON.parse(String(value)) } catch { return String(value) }
}

/** Shorthand DSL type → sidecar catalog enum class. */
const CATEGORY_ALIASES = {
  simple: 'SimpleProperty', cumulative: 'CumulativeProperty', financial: 'FinancialProperty',
  indicator: 'Indicator', featured: 'FeaturedProperty', broker: 'BrokerProperty',
  option: 'OptionProperty', klineshape: 'KlineShapeProperty', basic: 'BasicProperty',
  market: 'ScrMarket', period: 'Period', term: 'Term', pattern: 'Pattern'
}

export function resolveCategory(category) {
  if (!category) return null
  const text = String(category)
  return CATEGORY_ALIASES[text.toLowerCase()] ?? text
}

function fail(error) {
  return {
    ok: false,
    error: String(error?.message ?? error),
    hint: '确认富途 OpenD 已启动并登录；如环境异常可先运行 invest_env_check。'
  }
}

/** Compact catalog payload grouped by category, optionally keyword-filtered. */
export function catalogPayload(catalog, category, query) {
  const classes = catalog?.catalog ?? catalog?.classes ?? {}
  const out = {}
  const needle = String(query ?? '').toLowerCase()
  const resolved = resolveCategory(category)
  const rawKeys = catalog?.categories ?? classes
  const keys = resolved ? [resolved] : (Array.isArray(rawKeys) ? rawKeys : Object.keys(rawKeys))
  for (const key of keys) {
    const enums = classes[key]?.enums ?? classes[key] ?? []
    if (!Array.isArray(enums)) continue
    const filtered = needle ? enums.filter(e => String(e.name).toLowerCase().includes(needle) || String(e.comment ?? '').toLowerCase().includes(needle)) : enums
    if (filtered.length) out[key] = filtered
  }
  return {
    ok: true, sdkVersion: catalog?.sdkVersion ?? null, generatedAt: catalog?.generatedAt ?? null,
    categories: out, total: Object.values(out).reduce((n, list) => n + list.length, 0)
  }
}

/**
 * `invest_stock_screen_fields`: list the factor catalog.
 */
export async function fieldsPayload(config, args = {}) {
  try {
    const category = resolveCategory(args.category)
    const catalog = await ensureCatalog(config, {
      refresh: Boolean(args.refresh),
      categories: category ? [category] : null
    })
    return catalogPayload(catalog, category, args.query)
  } catch (err) { return fail(err) }
}

/**
 * `invest_stock_screen`: run a query.
 */
export async function screenPayload(config, args = {}) {
  try {
    const options = {
      description: args.description ?? args.query ?? null,
      plan: parseMaybeJson(args.plan) ?? undefined,
      request: parseMaybeJson(args.request) ?? undefined,
      title: args.title,
      queryId: args.queryId
    }
    if (args.market || args.filters || args.sort || args.retrieve) {
      options.plan = options.plan ?? {
        market: args.market,
        filters: parseMaybeJson(args.filters) ?? [],
        retrieve: parseMaybeJson(args.retrieve) ?? [],
        sort: parseMaybeJson(args.sort) ?? null,
        fetchAll: Boolean(args.allPages),
        pageFrom: Number(args.pageFrom || 0),
        pageSize: Number(args.pageCount || 0) || undefined
      }
    }
    const result = await runScreen(config, options)
    if (result.status === 'needs_input') {
      return { ok: false, status: 'needs_input', notes: result.notes, unresolved: result.unresolved, hint: result.catalogHint, error: '筛选条件不明确，请补充阈值或使用结构化 filters' }
    }
    const file = saveRun(config, result)
    return {
      ok: true, runId: result.id, createdAt: result.createdAt, status: result.status,
      market: result.request?.market ?? null,
      lastPage: result.result?.lastPage ?? true,
      allCount: result.result?.allCount ?? 0,
      count: result.result?.count ?? 0,
      pages: result.result?.pages ?? 1,
      warnings: result.result?.warnings ?? [],
      errors: result.result?.errors ?? [],
      items: result.result?.items ?? [],
      plan: result.plan ?? null,
      request: result.request ?? null,
      markdown: result.markdown,
      storedAt: file
    }
  } catch (err) { return fail(err) }
}

/**
 * `invest_stock_screen_runs`: list or read stored runs.
 */
export async function runsPayload(config, args = {}) {
  try {
    if (args.runId) {
      const run = getRun(config, args.runId)
      if (!run) return { ok: false, error: `run 不存在: ${args.runId}` }
      return { ok: true, run }
    }
    const runs = listRuns(config, Number(args.limit || 20))
    return { ok: true, count: runs.length, runs }
  } catch (err) { return fail(err) }
}
