/**
 * L4 gateway to the vendored Python segment engine (scripts/segments/).
 *
 * The engine (ported verbatim from the segment-financial-report skill) parses
 * PDF/HTML filings with pdfplumber and maps rows through the per-ticker config
 * in config/segment/extraction/<TICKER>.json — no segment name is hardcoded in JS.
 *
 * Two responsibilities live here:
 *   1. interpreter discovery (reuses the PDF venv resolution from pdf/env.js)
 *   2. filename staging — the engine derives the filing period from the file
 *      name (`<TICKER>_<date>_<TYPE>.<ext>`), while files on disk are named
 *      `EM_20260929_AN...pdf` or `2023_0322_...pdf`. Staged copies get a
 *      canonical name, each in its own subdirectory so two filings sharing a
 *      date+type never collide.
 * @module lib/infra/segment/engine
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { PACKAGE_ROOT } from '../base/util.js'
import { probePython } from '../base/python.js'
import { pdfChildEnv, pdfInterpreterCandidates } from '../pdf/env.js'

const execFileAsync = promisify(execFile)

export const SEGMENT_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'segments', 'extract_segments.py')
const ENGINE_TIMEOUT_MS = 600000
/** Report types the engine understands in a file name. */
const REPORT_TYPE_TOKENS = ['ANNUAL', 'INTERIM', 'QUARTERLY', '10-K', '10-Q', '6-K', '8-K', '20-F']
/** Engine-side filing name contract (mirrors engine/filing_context.py). */
const REPORT_FILE_RE =
  /^[^_]+_(\d{4}-\d{2}-\d{2}|\d{8})_(ANNUAL|INTERIM|QUARTERLY|10-K|10-Q|6-K|8-K|20-F)\.(pdf|html?)$/i

/**
 * Type for a filing whose name carries no explicit report type, inferred from
 * the announcement month the way HKEX issuers publish (annual results in
 * Mar/Apr, interim in Aug, quarterly otherwise). Must stay consistent with
 * engine/filing_context.py's period derivation.
 */
function inferReportType(month) {
  if (month === 3 || month === 4) return 'ANNUAL'
  if (month === 8) return 'INTERIM'
  return 'QUARTERLY'
}

/** Pull a YYYY-MM-DD announcement date out of a file name, if any. */
export function dateFromFileName(name) {
  const iso = String(name).match(/(\d{4})-(\d{2})-(\d{2})/)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  // Legacy HKEX: 2023_0322_2023032200281.pdf -> 2023-03-22
  const legacy = String(name).match(/^(\d{4})_(\d{2})(\d{2})_/)
  if (legacy) return `${legacy[1]}-${legacy[2]}-${legacy[3]}`
  const compact = String(name).match(/(?:^|[^0-9])(\d{4})(\d{2})(\d{2})(?:[^0-9]|$)/)
  if (compact) {
    const month = Number(compact[2])
    const day = Number(compact[3])
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return `${compact[1]}-${compact[2]}-${compact[3]}`
  }
  return null
}

/**
 * Canonical engine file name for a filing, or null when no date is decodable.
 * @param {string} ticker
 * @param {string} file original absolute path
 */
export function canonicalFileName(ticker, file) {
  const base = path.basename(file)
  const ext = path.extname(base).toLowerCase()
  if (REPORT_FILE_RE.test(base)) return base
  const date = dateFromFileName(base)
  if (!date) return null
  const upper = base.toUpperCase()
  // Eastmoney's A-share downloads use Q1/Q2/Q3 for quarterly/interim filings.
  const periodToken = upper.match(/(?:^|_)(Q[1-4]|H[12])(?:_|\.|$)/)
  const token = REPORT_TYPE_TOKENS.find((t) => upper.includes(t)) ??
    (periodToken ? 'QUARTERLY' : undefined)
  const month = Number(date.slice(5, 7))
  const type = token ?? inferReportType(month)
  return `${ticker}_${date}_${type}${ext}`
}

/**
 * Copy filings into a scratch tree with engine-compatible names.
 * @param {string} ticker
 * @param {string[]} files
 * @param {{warnings?:string[]}} [options]
 * @returns {{root:string, staged:{staged:string, original:string}[], skipped:string[]}}
 */
export function stageFilings(ticker, files, options = {}) {
  const warnings = options.warnings ?? []
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-segment-${ticker}-`))
  const staged = []
  const skipped = []
  // The same announcement is often published twice (full report + short digest).
  // Stage only the largest copy per canonical filing: notes live in the full report.
  const unique = new Map()
  for (const file of files) {
    const name = canonicalFileName(ticker, file)
    if (!name) {
      skipped.push(file)
      warnings.push(`无法从文件名推断财报日期，已跳过 ${path.basename(file)}`)
      continue
    }
    const previous = unique.get(name)
    if (!previous || fs.statSync(file).size > fs.statSync(previous).size) unique.set(name, file)
  }
  let index = 0
  for (const [name, file] of unique) {
    const dir = path.join(root, String(index))
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, name)
    fs.copyFileSync(file, target)
    staged.push({ staged: target, original: file })
    index += 1
  }
  return { root, staged, skipped }
}

/**
 * Locate the extraction config directory that actually holds <TICKER>.json.
 * The workspace may override the bundled config, so the engine must be pointed
 * at the same directory the JS side resolved.
 * @param {any} config
 * @param {string} ticker
 */
export function configDirFor(config, ticker) {
  const candidates = [
    config?.paths?.userConfig && path.join(config.paths.userConfig, 'segment', 'extraction'),
    path.join(PACKAGE_ROOT, 'config', 'segment', 'extraction')
  ].filter(Boolean)
  for (const dir of candidates) {
    for (const name of [ticker, ticker.toLowerCase(), ticker.toUpperCase()]) {
      if (fs.existsSync(path.join(dir, `${name}.json`))) return dir
    }
  }
  return candidates[candidates.length - 1] ?? null
}

/** True when the engine can read this extension (pdf and html both supported). */
export function engineSupports(file) {
  return /\.(pdf|html?)$/i.test(file)
}

/** Modules the engine imports for each document family. */
const PDF_MODULES = ['pdfplumber']
/**
 * The engine's `extraction_service` imports its HTML parser eagerly (to build
 * the parser registry), so `bs4` + `lxml` are required even for a PDF-only run
 * — missing them surfaces as `ModuleNotFoundError: No module named 'bs4'`.
 */
const HTML_MODULES = ['bs4', 'lxml']

/**
 * Pick an interpreter that can import everything the engine needs for the
 * document families actually being parsed. HTML needs BeautifulSoup + lxml,
 * PDF needs pdfplumber; an interpreter is accepted only when it satisfies
 * *every* required module (resolvePdfPython would accept any one).
 * Those HTML modules are demanded unconditionally: the import happens at
 * module load, before the engine looks at a single file extension.
 * @param {any} config
 * @param {{needsHtml:boolean, needsPdf:boolean}} options
 */
async function resolveSegmentPython(config, { needsHtml, needsPdf }) {
  const required = [...(needsPdf ? PDF_MODULES : []), ...(needsHtml || needsPdf ? HTML_MODULES : [])]
  if (required.length === 0) return null
  for (const candidate of pdfInterpreterCandidates({ config })) {
    let ok = true
    for (const module of required) {
      const probe = await probePython({ python: candidate.python, module, env: pdfChildEnv(config) })
      if (!probe.ok) {
        ok = false
        break
      }
    }
    if (ok) return candidate
  }
  return null
}

/** Map one flat engine payload row into the domain record shape. */
function toRecord(row, documentId) {
  const period = row.period ? String(row.period).trim() : null
  if (!period || !row.segmentCode || !row.metricCode) return null
  return {
    period,
    segmentCode: row.segmentCode,
    segmentName: row.segmentName ?? null,
    metricCode: row.metricCode,
    value: row.value ?? null,
    currency: row.currency ?? null,
    confidenceScore: row.confidenceScore ?? null,
    level: row.level ?? 1,
    parentSegmentCode: row.parentSegmentCode ?? null,
    documentId
  }
}

/**
 * Run the Python engine over the given filings.
 * @param {any} config
 * @param {{ticker:string, files:string[], timeoutMs?:number}} options
 * @returns {Promise<{records:any[], warnings:string[], extracted:boolean, fiscalYearEndMonth?:number}>}
 */
export async function extractWithEngine(config, options) {
  const ticker = options.ticker
  const warnings = []
  const files = (options.files ?? []).filter(engineSupports)
  if (files.length === 0) return { records: [], warnings, extracted: false }
  if (!fs.existsSync(SEGMENT_SCRIPT)) {
    warnings.push(`分部解析脚本缺失: ${SEGMENT_SCRIPT}`)
    return { records: [], warnings, extracted: false }
  }
  const needsHtml = files.some((file) => /\.html?$/i.test(file))
  const needsPdf = files.some((file) => /\.pdf$/i.test(file))
  const resolved = await resolveSegmentPython(config, { needsHtml, needsPdf })
  if (!resolved) {
    const required = [...(needsPdf ? PDF_MODULES : []), ...(needsHtml || needsPdf ? HTML_MODULES : [])]
    warnings.push(
      `分部引擎依赖缺失：没有解释器同时具备 ${required.join(' / ')}（运行 invest_env_check 并传 install: true 可自动补装到 .filing-venv）`
    )
  }
  // Falling back to a partial interpreter is a best effort only: the caller
  // already has the warning above, so the failure is never silent.
  const interpreter = resolved?.python ?? pdfInterpreterCandidates({ config })[0]?.python ?? 'python3'
  const stage = stageFilings(ticker, files, { warnings })
  const output = path.join(stage.root, 'segments.json')
  const configDir = configDirFor(config, ticker)
  const args = [SEGMENT_SCRIPT, '--ticker', ticker, '--workspace', config.paths.home, '--output', output, '--flat']
  if (configDir) args.push('--config-dir', configDir)
  args.push('--files', ...stage.staged.map((s) => s.staged))
  try {
    if (stage.staged.length === 0) return { records: [], warnings, extracted: false }
    let stdout = ''
    try {
      const result = await execFileAsync(interpreter, args, {
        timeout: options.timeoutMs ?? ENGINE_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        env: pdfChildEnv(config)
      })
      stdout = result.stdout ?? ''
    } catch (err) {
      // Exit code 2 = engine ran fine but found no segment table; not an error.
      if (err?.code === 2) return { records: [], warnings, extracted: false }
      const detail = String(err?.stderr || err?.message || err)
        .trim()
        .slice(0, 500)
      // The engine imports bs4/lxml at module load; name the repair path instead
      // of leaving a bare Python traceback as the only clue.
      const hint = /No module named ['"]?(bs4|lxml)/.test(detail)
        ? '（分部引擎导入期需要 bs4/lxml：运行 invest_env_check 并传 install: true）'
        : ''
      warnings.push(`分部引擎执行失败: ${detail}${hint}`)
      return { records: [], warnings, extracted: false }
    }
    if (!fs.existsSync(output)) {
      warnings.push(`分部引擎未生成结果文件（stdout: ${String(stdout).trim().slice(0, 200)}）`)
      return { records: [], warnings, extracted: false }
    }
    const payload = JSON.parse(fs.readFileSync(output, 'utf8'))
    const rows = Array.isArray(payload) ? payload : (payload?.segments ?? [])
    const meta = rows.find((r) => r && r.__meta__) ?? {}
    const records = []
    for (const row of rows) {
      if (!row || row.__meta__) continue
      const documentId = stage.staged.length === 1 ? path.basename(stage.staged[0].original) : null
      const rec = toRecord(row, documentId)
      if (rec) records.push(rec)
    }
    return { records, warnings, extracted: records.length > 0, fiscalYearEndMonth: meta.fiscalYearEndMonth }
  } catch (err) {
    warnings.push(`分部引擎解析失败: ${String(err?.message ?? err)}`)
    return { records: [], warnings, extracted: false }
  } finally {
    try {
      fs.rmSync(stage.root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}
