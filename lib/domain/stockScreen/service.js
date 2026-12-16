/**
 * Stock-screen application service (L2) — orchestrates catalog, request build,
 * futu sidecar, normalization, Markdown rendering and durable run storage.
 * @module lib/domain/stockScreen/service
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathsFor, resolveHome, writeJsonAtomic, readJson, isFile } from '../../infra/base/util.js'
import { buildCatalog, fetchStockScreen, loadCatalog } from '../../infra/futu/stockScreen.js'
import { buildStockScreenRequest } from './buildRequest.js'
import { fieldLabel, normalizeResult } from './normalize.js'
import { planScreen } from './planner.js'

function safeName(name) {
  return String(name || '').replace(/[^\w\u4e00-\u9fa5-]/g, '_').slice(0, 80) || 'all'
}

function runId(prefix = 'ss') {
  return `${prefix}_${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`.slice(0, prefix.length + 1 + 16)
}

/** Compact display of a decoded value. */
function displayValue(decoded) {
  if (!decoded) return '—'
  if (decoded.missing || decoded.value == null) return '—'
  const v = decoded.value
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(4)))
  if (Array.isArray(v)) return v.join(',')
  return String(v)
}

/** Render a normalized result set as a Markdown table. */
export function renderScreenMarkdown(result, title = '条件选股结果') {
  const lines = [`# ${title}`, '', `- 返回: ${result.count} 条 / 总计 ${result.allCount} 条`, `- 分页: ${result.pages ?? 1} 页`, '']
  const items = result.items ?? []
  if (!items.length) {
    lines.push('未找到符合条件的标的。')
  } else {
    const keys = []
    for (const item of items) {
      for (const key of Object.keys(item.values ?? {})) {
        // CODE/NAME already occupy the first two columns; avoid duplicate columns.
        if (key === 'basic.CODE' || key === 'basic.NAME') continue
        if (!keys.includes(key)) keys.push(key)
      }
    }
    const headers = ['股票代码', '名字', ...keys.map(fieldLabel)]
    lines.push('| ' + headers.join(' | ') + ' |')
    lines.push('| ' + headers.map(() => '---').join(' | ') + ' |')
    for (const item of items.slice(0, Number(result.renderRows ?? 100))) {
      lines.push('| ' + [item.prefixedCode || item.ticker || '—', item.name || '—', ...keys.map(k => displayValue(item.values[k]))].join(' | ') + ' |')
    }
  }
  if (result.warnings?.length) lines.push('', '## 提示', ...result.warnings.map(w => `- ${w}`))
  if (result.errors?.length) lines.push('', '## 部分错误', ...result.errors.map(e => `- ${JSON.stringify(e)}`))
  return lines.join('\n')
}

/**
 * Persist one query run as `<workspace>/stock-screen/runs/<runId>.json`.
 * Result data is never reused as a future data source — every screen re-queries.
 */
export function saveRun(config, run) {
  const dir = pathsFor(resolveHome(config)).stockScreenRuns
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, run.id + '.json')
  writeJsonAtomic(file, run)
  const keep = Number(config?.stockScreen?.query?.keepRuns ?? 50)
  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t)
    for (const old of files.slice(Math.max(0, keep))) fs.unlinkSync(path.join(dir, old.f))
  } catch { /* best effort */ }
  return file
}

/** List stored screen runs, newest first. */
export function listRuns(config, limit = 20) {
  const dir = pathsFor(resolveHome(config)).stockScreenRuns
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const doc = readJson(path.join(dir, f))
    if (doc) out.push({ id: doc.id, createdAt: doc.createdAt, market: doc.request?.market, count: doc.result?.count, allCount: doc.result?.allCount, query: doc.query })
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit)
}

/** Read one stored run by id. */
export function getRun(config, id) {
  const dir = pathsFor(resolveHome(config)).stockScreenRuns
  const file = path.join(path.resolve(dir), safeName(id) + '.json')
  if (!isFile(file)) return null
  return readJson(file)
}

/**
 * Ensure a factor catalog is available.
 * @param {any} config
 * @param {{refresh?:boolean, categories?:string[]}} [options]
 */
export async function ensureCatalog(config, options = {}) {
  return buildCatalog(config, options)
}

/**
 * Execute a full screen query. Returns a document ready for rendering/storage.
 * @param {any} config
 * @param {{plan?:any, request?:any, description?:string, queryId?:string, title?:string}} options
 */
export async function runScreen(config, options = {}) {
  const stockCfg = config?.stockScreen ?? {}
  const queryCfg = stockCfg.query ?? {}
  let catalog = options.catalog ?? null
  const retrieval = stockCfg.output?.defaultRetrieve ?? ['basic.CODE', 'basic.NAME']

  let request = options.request ?? null
  let plan = options.plan ?? null
  let plannerNotes = []
  let unresolved = []
  if (!request) {
    if (!plan && options.description) {
      // Planning is a pure text operation; load the catalog only to enrich the
      // ambiguity hint, and tolerate its absence (e.g. no futu SDK installed).
      if (!catalog) {
        try { catalog = await ensureCatalog(config) } catch { /* catalog optional for planning */ }
      }
      const planned = planScreen(catalog, options.description, { defaultMarket: queryCfg.defaultMarket })
      plan = planned.plan
      plannerNotes = planned.notes
      unresolved = planned.unresolved
      if (unresolved.length) return { status: 'needs_input', notes: plannerNotes, unresolved, catalogHint: catalogFieldHint(catalog) }
    }
    if (!plan) throw new Error('缺少筛选计划：请提供 plan / description 或 request')
    catalog ??= await ensureCatalog(config)
    request = buildStockScreenRequest(catalog, plan, {
      pageSize: queryCfg.pageSize, maxPages: queryCfg.maxPages, maxRecords: queryCfg.maxRecords,
      defaultRetrieve: retrieval
    })
  }

  const normalizedRequest = { ...request }
  if (!Array.isArray(normalizedRequest.retrieve) || !normalizedRequest.retrieve.length) {
    normalizedRequest.retrieve = retrieval.map(f => {
      const [type, name] = String(f).split('.')
      return { type, name: name?.toUpperCase() ?? name }
    })
  }

  if (!catalog) {
    // Best-effort catalog load for the advanced `request` path so numeric enum
    // property keys can be mapped to readable names. Never spawns the sidecar.
    try { catalog = loadCatalog(config) } catch { /* fall back to numeric keys */ }
  }
  const raw = await fetchStockScreen(config, {
    request: normalizedRequest,
    pageFrom: Number(normalizedRequest.pageFrom || 0),
    pageCount: Number(normalizedRequest.pageCount || queryCfg.pageSize || 50),
    allPages: Boolean(normalizedRequest.fetchAll)
  })
  const result = normalizeResult(raw, {
    market: plan?.market ?? queryCfg.defaultMarket ?? 'HK',
    warnings: [...plannerNotes, ...(raw.warnings ?? [])],
    catalog
  })
  result.pages = raw.pages
  result.errors = raw.errors
  result.renderRows = Number(stockCfg.output?.markdownRows ?? 100)
  const markdown = renderScreenMarkdown(result, options.title ?? '条件选股结果')
  const doc = {
    id: options.queryId ?? runId(),
    createdAt: new Date().toISOString(),
    status: 'ok',
    description: options.description ?? null,
    plan,
    request: normalizedRequest,
    result: {
      count: result.count, allCount: result.allCount, pages: result.pages,
      warnings: result.warnings, errors: result.errors,
      items: result.items.map(item => ({
        ticker: item.prefixedCode || item.ticker,
        code: item.code, market: item.market, name: item.name,
        // Keep decoded `{type,value,raw,missing}` objects so UI/Markdown renderers
        // can distinguish a missing value from a real zero (design §2.2).
        values: item.values ?? {},
        missing: item.missing
      }))
    },
    markdown
  }
  return doc
}

/** Small field hint for unresolved natural-language queries. */
export function catalogFieldHint(catalog) {
  const classes = catalog?.catalog ?? catalog?.classes ?? {}
  const pick = (name, n = 12) => (classes[name]?.enums ?? classes[name] ?? []).slice(0, n).map(e => `${name}.${e.name}`).join(', ')
  const hints = ['SimpleProperty', 'CumulativeProperty', 'Indicator', 'BasicProperty'].map(name => pick(name)).filter(Boolean)
  if (hints.length) return hints.join('\n')
  // No cached catalog (e.g. SDK not installed): still guide the caller.
  return '可用字段示例: simple.MARKET_CAP / simple.PE_TTM / cumulative.TURNOVER_RATIO / indicator.MACD；完整目录请用 invest_stock_screen_fields 查询。'
}
