/**
 * L4 PDF table extraction, reusing the table extractor already proven by the
 * segment engine (`scripts/segments/extract_pdf_tables.py` via
 * `scripts/pdf_tables.py`). Chinese-language HK/A-share filings are laid out as
 * tables whose cells the plain-text extractor mangles; reading the table grid
 * keeps the row label and its columns aligned.
 *
 * The segment code itself is untouched: `scripts/pdf_tables.py` imports the
 * extractor as a module and only serialises its result to JSON.
 * @module lib/infra/pdf/tables
 */
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { PACKAGE_ROOT, isFile } from '../base/util.js'
import { PDF_TABLE_MODULES, futuChildEnv, resolvePythonWithModules } from '../futu/env.js'

const execFileAsync = promisify(execFile)
const SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'pdf_tables.py')

/** Libraries the table extractor needs (shared with the environment probe). */
export const TABLE_MODULES = PDF_TABLE_MODULES

/** file -> {mtimeMs, size, value} so one build pass extracts each PDF once. */
const tableCache = new Map()

/**
 * Extract the table grid from a PDF filing.
 *
 * @param {{config?:any, file:string, maxPages?:number, timeoutMs?:number}} options
 * @returns {Promise<{tables:any[], engines:string[], python?:string, error?:string}>}
 */
export async function extractPdfTables({ config, file, maxPages = 100, timeoutMs = 600000 } = {}) {
  if (!isFile(file)) return { tables: [], engines: [], error: 'PDF file not found: ' + file }
  const cached = tableCache.get(file)
  if (cached) return cached.value
  let resolved = null
  try {
    resolved = await resolvePythonWithModules({ config, modules: TABLE_MODULES, kind: 'pdf' })
  } catch (err) {
    return { tables: [], engines: [], error: String(err?.message ?? err) }
  }
  if (!resolved) return { tables: [], engines: [], error: 'no Python interpreter with pdfplumber found' }
  let value
  try {
    const { stdout } = await execFileAsync(
      resolved.python,
      [SCRIPT, '--file', file, '--max-pages', String(maxPages)],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 128 * 1024 * 1024, env: futuChildEnv(config) },
    )
    const payload = JSON.parse(String(stdout).trim().split(/\r?\n/).filter(Boolean).pop() ?? '{}')
    if (payload.ok === false) {
      value = { tables: [], engines: [], python: resolved.python, error: String(payload.error ?? 'table extraction failed') }
    } else {
      value = { tables: payload.tables ?? [], engines: payload.engines ?? [], python: resolved.python }
    }
  } catch (err) {
    value = {
      tables: [],
      engines: [],
      python: resolved.python,
      error: String(err?.stderr || err?.message || err).slice(0, 800),
    }
  }
  tableCache.set(file, { value })
  return value
}

/** Drop cached tables (tests swap workspaces). */
export function clearTableCache() {
  tableCache.clear()
}
