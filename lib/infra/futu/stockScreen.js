/**
 * Stock-screen infrastructure (L4) — bridge to the bundled Python sidecar plus
 * an on-disk cache of the factor catalog produced by `scripts/fetch_stock_screen_json.py`.
 *
 * The sidecar owns all futu SDK interaction; this module only:
 *   - writes the normalized DSL to a temp request file and runs the sidecar,
 *   - loads the result document (final-JSON-line protocol via client.js),
 *   - manages `<workspace>/stock-screen/catalog.json` with `catalog.cacheDays`.
 * @module lib/infra/futu/stockScreen
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PACKAGE_ROOT, resolveHome, pathsFor, isFile, readJson, writeJsonAtomic } from '../base/util.js'
import { runFutuScript, readScriptOutput } from './client.js'

/** Bundled stock-screen sidecar. */
export const STOCK_SCREEN_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'fetch_stock_screen_json.py')

/** Order of pages/errors for a fetchStockScreen run. */
function throwForDocument(doc, stdout, stderr) {
  if (!doc) throw new Error('stock-screen sidecar produced no document (stderr: ' + String(stderr).slice(0, 300) + ')')
  if (doc.error) {
    const err = new Error(doc.error)
    err.errorCode = doc.errorCode
    err.hint = doc.hint
    throw err
  }
  return doc
}

/**
 * Execute one page of a stock-screen query. Returns the raw sidecar document:
 * `{ request, pageFrom, pageCount, lastPage, allCount, items, errors }`.
 * `request` must already be a normalized DSL object (domain layer validates it).
 * @param {any} config
 * @param {{request:any, pageFrom?:number, pageCount?:number, timeoutMs?:number}} options
 */
export async function fetchStockScreenPage(config, { request, pageFrom = 0, pageCount = 50, timeoutMs } = {}) {
  const workspace = resolveHome(config)
  const tempDir = path.join(workspace, 'temp')
  fs.mkdirSync(tempDir, { recursive: true })
  const requestFile = path.join(tempDir, `stock-screen-request-${process.pid}-${Date.now()}.json`)
  const outputFile = path.join(tempDir, `stock-screen-result-${process.pid}-${Date.now()}.json`)
  fs.writeFileSync(requestFile, JSON.stringify(request ?? {}, null, 2), 'utf8')
  try {
    const { stdout, stderr } = await runFutuScript(config, {
      script: STOCK_SCREEN_SCRIPT,
      args: ['--request', '@' + requestFile, '--output', outputFile],
      timeoutMs
    })
    const parsed = readScriptOutput(stdout, stderr)
    // The sidecar writes the document to --output; readScriptOutput finds the
    // path in the last summary line. Fall back to our known path when needed.
    let data = parsed?.data ?? null
    if (!data && isFile(outputFile)) data = JSON.parse(fs.readFileSync(outputFile, 'utf8'))
    return throwForDocument(data, stdout, stderr)
  } finally {
    for (const file of [requestFile, outputFile]) {
      try { fs.unlinkSync(file) } catch { /* best effort */ }
    }
  }
}

/**
 * Run a query, optionally walking every page until `lastPage` or the configured
 * `maxPages`/`maxRecords` caps. Returns `{ pages, lastPage, allCount, items, errors, warnings }`.
 * @param {any} config
 * @param {{request:any, pageFrom?:number, pageCount?:number, allPages?:boolean}} options
 */
export async function fetchStockScreen(config, options = {}) {
  const query = config?.stockScreen?.query ?? {}
  const pageFrom = Number.isInteger(options.pageFrom) ? options.pageFrom : 0
  const pageCount = Number(options.pageCount || query.pageSize || 50)
  const maxPages = Number(query.maxPages || 10)
  const maxRecords = Number(query.maxRecords || 1000)
  const timeoutMs = Number(query.timeoutMs || 120000)
  const allPages = Boolean(options.allPages)

  const items = []
  const errors = []
  const warnings = []
  let lastPage = true
  let allCount = 0
  let page = pageFrom
  let fetched = 0
  const capPages = allPages ? maxPages : 1

  while (fetched < capPages) {
    const doc = await fetchStockScreenPage(config, {
      request: options.request,
      pageFrom: page,
      pageCount,
      timeoutMs
    })
    lastPage = Boolean(doc.lastPage)
    allCount = Number(doc.allCount || 0)
    if (Array.isArray(doc.errors)) errors.push(...doc.errors)
    const pageItems = Array.isArray(doc.items) ? doc.items : []
    items.push(...pageItems)
    page += pageItems.length || pageCount
    fetched += 1
    if (!allPages || lastPage || pageItems.length === 0 || items.length >= maxRecords) break
  }
  if (items.length >= maxRecords) {
    warnings.push(`reached maxRecords=${maxRecords}; result truncated`)
  } else if (allPages && fetched >= capPages && !lastPage) {
    warnings.push(`reached maxPages=${maxPages}; more pages available`)
  }
  return { pages: fetched, lastPage, allCount, items, errors, warnings }
}

/**
 * Load the cached factor catalog. Returns `null` when missing/expired/unparseable.
 * @param {any} config
 */
export function loadCatalog(config) {
  const file = pathsFor(resolveHome(config)).stockScreenCatalog
  if (!isFile(file)) return null
  const doc = readJson(file)
  if (!doc || typeof doc !== 'object' || !doc.catalog || typeof doc.catalog !== 'object') return null
  const cacheDays = Number(config?.stockScreen?.catalog?.cacheDays ?? 7)
  if (Number.isFinite(cacheDays) && cacheDays > 0 && doc.generatedAt) {
    const age = Date.now() - Date.parse(doc.generatedAt)
    if (Number.isFinite(age) && age > cacheDays * 24 * 3600 * 1000) return null
  }
  return doc
}

/** Persist a catalog document to the workspace cache. */
export function saveCatalog(config, doc) {
  const file = pathsFor(resolveHome(config)).stockScreenCatalog
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const stored = { ...doc, generatedAt: new Date().toISOString() }
  writeJsonAtomic(file, stored)
  return stored
}

/**
 * Fetch the factor catalog from the sidecar (offline: no OpenD needed) and cache it.
 * @param {any} config
 * @param {{categories?:string[], refresh?:boolean, timeoutMs?:number}} [options]
 */
export async function buildCatalog(config, options = {}) {
  if (!options.refresh) {
    const cached = loadCatalog(config)
    if (cached) return { ...cached, cached: true }
  }
  const args = ['--list-catalog']
  if (options.categories?.length) args.push('--categories', options.categories.join(','))
  const { stdout, stderr } = await runFutuScript(config, {
    script: STOCK_SCREEN_SCRIPT,
    args,
    timeoutMs: options.timeoutMs ?? Number(config?.stockScreen?.query?.timeoutMs || 120000),
    sdkOnly: true
  })
  const parsed = readScriptOutput(stdout, stderr)
  const doc = throwForDocument(parsed?.data, stdout, stderr)
  if (!doc.catalog) throw new Error('stock-screen catalog sidecar returned no catalog')
  const stored = saveCatalog(config, doc)
  return { ...stored, cached: false }
}
