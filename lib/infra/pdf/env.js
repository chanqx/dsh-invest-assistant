/**
 * PDF tooling environment (pdfplumber / pypdf / BeautifulSoup).
 *
 * Filing reads are Python sidecars: without `pdfplumber` a filing yields no
 * table grid, without a text library it yields no text, and the segment engine
 * imports bs4/lxml eagerly so every document family needs them. This module
 * owns that probe and its repair path; it knows nothing about futu/OpenD.
 * @module lib/infra/pdf/env
 */
import {
  INSTALL_TIMEOUT_MS,
  PROBE_TIMEOUT_MS,
  ensureVenvPython,
  interpreterCandidates,
  pipInstall,
  probePython,
  pythonChildEnv,
  venvDir
} from '../base/python.js'

/** PDF table grids (keyword metrics, segment engine) need pdfplumber. */
export const PDF_TABLE_MODULES = ['pdfplumber']
/** Flat-text PDF reads accept any of these, best CJK support first. */
export const PDF_TEXT_MODULES = ['fitz', 'pymupdf', 'pypdf', 'PyPDF2']
/**
 * HTML filings (US SEC 10-K/20-F segment extraction) need BeautifulSoup + lxml.
 * The segment engine imports its HTML parser eagerly, so a PDF-only run still
 * fails with `ModuleNotFoundError: No module named 'bs4'` when these are
 * missing — probe and install them together with the PDF libraries.
 */
export const PDF_HTML_MODULES = ['bs4', 'lxml']
/**
 * Packages installed by `ensurePdfEnv`. All ship binary wheels, so the
 * install never needs a Rust toolchain (maturin builds fail inside sandboxes).
 */
export const PDF_INSTALL_PACKAGES = ['pdfplumber', 'pypdf', 'beautifulsoup4', 'lxml']
/** Mirrors tried after the configured/default index fails (mainland networks). */
const PIP_FALLBACK_INDEXES = ['https://pypi.tuna.tsinghua.edu.cn/simple']

/** Private virtualenv holding the PDF libraries. */
const PDF_VENV = '.filing-venv'

const CACHE_TTL_MS = 60000

/** @type {Map<string, {at:number, report:any}>} */
const probeCache = new Map()

/** module-resolution key -> {at, value}; probing spawns Python, so cache briefly. */
const resolutionCache = new Map()

/** Workspace directory of the PDF virtualenv. */
export function pdfVenvDir(config) {
  return venvDir(config, PDF_VENV)
}

/**
 * PDF interpreter search order: explicit pins, then the managed venv, then PATH.
 * @param {{config?:any}} [options]
 */
export function pdfInterpreterCandidates({ config } = {}) {
  return interpreterCandidates({
    config,
    venvName: PDF_VENV,
    pins: [
      { python: process.env.INVEST_PDF_PYTHON, source: 'env:INVEST_PDF_PYTHON' },
      { python: config?.download?.python, source: 'config:download.python' }
    ]
  })
}

/** Env handed to the PDF sidecar scripts (UTF-8 stdio + workspace). */
export function pdfChildEnv(config) {
  return pythonChildEnv(config)
}

/**
 * First interpreter that can import one of `modules`.
 *
 * One build reads dozens of filings; every read would otherwise respawn Python
 * once per candidate, so both hits and misses are cached for `CACHE_TTL_MS`.
 * @param {{config?:any, modules:string[], timeoutMs?:number, refresh?:boolean}} options
 */
export async function resolvePdfPython({ config, modules, timeoutMs = PROBE_TIMEOUT_MS, refresh = false }) {
  const candidates = pdfInterpreterCandidates({ config })
  const key = [modules.join(','), candidates.map((candidate) => candidate.python).join('|')].join('::')
  const cached = resolutionCache.get(key)
  if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value
  let value = null
  for (const candidate of candidates) {
    for (const module of modules) {
      const probe = await probePython({ python: candidate.python, module, env: pdfChildEnv(config), timeoutMs })
      if (probe.ok) {
        value = { python: candidate.python, module, version: probe.version ?? null, source: candidate.source }
        break
      }
    }
    if (value) break
  }
  resolutionCache.set(key, { at: Date.now(), value })
  return value
}

/**
 * Probe the PDF tooling used by filing reads (table grids and flat text).
 *
 * This report makes a missing dependency explicit instead of surfacing as
 * "no value found".
 * @param {{config?:any, timeoutMs?:number, refresh?:boolean}} [options]
 */
export async function checkPdfEnv({ config, timeoutMs = PROBE_TIMEOUT_MS, refresh = true } = {}) {
  const candidates = pdfInterpreterCandidates({ config })
  const cacheKey = 'pdf::' + candidates.map((candidate) => candidate.python).join('|')
  const cached = probeCache.get(cacheKey)
  if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.report
  /** @type {any[]} */
  const attempts = []
  for (const candidate of candidates) {
    const row = {
      python: candidate.python,
      source: candidate.source,
      pythonVersion: null,
      table: null,
      text: null,
      html: null
    }
    const env = pdfChildEnv(config)
    const tableProbe = await probePython({ python: candidate.python, module: PDF_TABLE_MODULES[0], env, timeoutMs })
    row.pythonVersion = tableProbe.pythonVersion ?? null
    if (tableProbe.ok) row.table = tableProbe.version ?? 'ok'
    for (const module of PDF_TEXT_MODULES) {
      const probe = await probePython({ python: candidate.python, module, env, timeoutMs })
      if (probe.ok) {
        row.textModule = module
        row.textVersion = probe.version ?? null
        row.text = module + (probe.version ? ' ' + probe.version : '')
        break
      }
    }
    // The segment engine imports bs4/lxml eagerly, so every document family
    // needs them — not only the HTML filings themselves.
    const htmlVersions = []
    let htmlOk = true
    for (const module of PDF_HTML_MODULES) {
      const probe = await probePython({ python: candidate.python, module, env, timeoutMs })
      if (!probe.ok) {
        htmlOk = false
        break
      }
      htmlVersions.push(module + (probe.version ? ' ' + probe.version : ''))
    }
    if (htmlOk) row.html = htmlVersions.join(', ')
    // Accepted only when one interpreter satisfies *every* module: pdfplumber
    // from one python and bs4 from another still cannot run the engine.
    row.ok = Boolean(row.table && row.text && row.html)
    attempts.push(row)
    if (row.ok) break
  }
  const ready = attempts.find((row) => row.ok) ?? null
  const tableRow = ready ?? attempts.find((row) => row.table) ?? null
  const textRow = ready ?? attempts.find((row) => row.text) ?? null
  const htmlRow = ready ?? attempts.find((row) => row.html) ?? null
  const table = tableRow?.table ? { python: tableRow.python, source: tableRow.source, version: tableRow.table } : null
  const text = textRow?.text
    ? {
        python: textRow.python,
        source: textRow.source,
        module: textRow.textModule ?? null,
        version: textRow.textVersion ?? null
      }
    : null
  const html = htmlRow?.html ? { python: htmlRow.python, source: htmlRow.source, modules: htmlRow.html } : null
  const python = ready?.python ?? table?.python ?? text?.python ?? html?.python ?? null
  const report = {
    ok: Boolean(ready),
    python,
    source: ready?.source ?? table?.source ?? text?.source ?? html?.source ?? null,
    table,
    text,
    html,
    usable: { tables: Boolean(table), text: Boolean(text), html: Boolean(html) },
    venv: pdfVenvDir(config),
    attempts,
    errorCode: ready
      ? null
      : !table && !text
        ? 'PDF_DEPS_MISSING'
        : !table
          ? 'PDF_TABLE_DEPS_MISSING'
          : !text
            ? 'PDF_TEXT_DEPS_MISSING'
            : !html
              ? 'HTML_DEPS_MISSING'
              : 'PDF_MODULES_SPLIT'
  }
  probeCache.set(cacheKey, { at: Date.now(), report })
  return report
}

/** Human-readable, copy-pasteable explanation of a PDF environment report. */
export function pdfStatusText(report) {
  if (!report) return 'PDF 环境未知'
  if (report.ok) {
    return (
      'PDF 解析就绪：python ' +
      report.python +
      '（表格 ' +
      report.table.version +
      '，文本 ' +
      report.text.module +
      '，HTML ' +
      (report.html?.modules ?? '--') +
      '）'
    )
  }
  const tried = (report.attempts ?? []).map((row) => row.python + (row.source ? ' (' + row.source + ')' : ''))
  const lines = [
    'PDF 解析依赖缺失，财报文本/表格将提取不到内容（已知解释器：' + (tried.length ? tried.join(', ') : '（无）') + '）'
  ]
  const missing = []
  const split = report.errorCode === 'PDF_MODULES_SPLIT'
  // When every module exists somewhere the missing list is empty — naming the
  // split layout is the actionable part, not "缺少". The header above already
  // says dependencies are missing, so keep the wording accurate here.
  if (!report.usable?.tables && !split) missing.push('pdfplumber（表格抽取：资本开支/回购/分部）')
  if (!report.usable?.text && !split) missing.push('pypdf / fitz（纯文本抽取：财报问答/关键字兜底）')
  if (!report.usable?.html && !split) missing.push('beautifulsoup4 + lxml（分部引擎的 HTML 解析器，导入期即加载）')
  lines.push(missing.length ? '缺少：' + missing.join('、') : '缺少：无（依赖齐备，但不在同一个解释器内）')
  if (report.usable?.tables && report.usable?.text && !report.usable?.html) {
    lines.push(
      '注意：表格/文本库已就位，但分部提取仍会报 "No module named \'bs4\'" —— 分部引擎在导入期加载 HTML 解析器。'
    )
  }
  if (split) {
    lines.push('注意：各依赖散落在不同解释器里，没有单个解释器同时具备全部模块；分部引擎只能用其中一个，仍会失败。')
  }
  lines.push('运行 invest_env_check 并传 install: true，插件会在工作区创建 ' + report.venv + ' 并用 wheel 安装这些库。')
  return lines.join('\n')
}

/**
 * Check — and optionally repair — the PDF environment.
 * Repair creates `<workspace>/.filing-venv` and installs the PDF libraries.
 * @param {{config?:any, install?:boolean, timeoutMs?:number, log?:(line:string)=>void}} [options]
 */
export async function ensurePdfEnv({ config, install = false, timeoutMs, log = () => {} } = {}) {
  const first = await checkPdfEnv({ config, refresh: true })
  if (first.ok || !install) return first
  /** @type {string[]} */
  const actions = []
  const missing = []
  if (!first.usable?.tables) missing.push('pdfplumber')
  if (!first.usable?.text) missing.push('pypdf')
  if (!first.usable?.html) missing.push('beautifulsoup4', 'lxml')
  // Half-installed venv (either the text library or the HTML stack missing):
  // top the existing interpreter up instead of rebuilding a second venv, so
  // one python ends up holding every module the engine imports.
  if (first.usable?.tables && first.python && missing.length) {
    for (const index of [''].concat(PIP_FALLBACK_INDEXES)) {
      const label = index || 'default index'
      const result = await pipInstall({
        python: first.python,
        packages: missing,
        timeoutMs: timeoutMs ?? INSTALL_TIMEOUT_MS,
        onlyBinary: true,
        index
      })
      actions.push(
        result.ok
          ? 'installed ' + missing.join(' + ') + ' into ' + first.python + ' (' + label + ')'
          : 'pip install via ' + label + ' failed: ' + String(result.error).slice(0, 240)
      )
      if (result.ok) break
    }
    const next = await checkPdfEnv({ config, refresh: true })
    return { ...next, actions: [...actions, ...(next.actions ?? [])] }
  }
  const venv = await ensureVenvPython({
    config,
    venvName: PDF_VENV,
    python: first.python,
    // The futu pin is still a plain python3; keep it as a creation base too.
    extraBases: [process.env.FUTU_PYTHON],
    log,
    timeoutMs: timeoutMs ?? INSTALL_TIMEOUT_MS
  })
  if (!venv) {
    return {
      ...first,
      actions,
      errorCode: 'PYTHON_MISSING',
      hint: 'need python3 (with the venv module) on PATH, or point download.python / INVEST_PDF_PYTHON at an interpreter'
    }
  }
  // Wheels only: a source build of a dependency pulls in Rust (maturin) and
  // fails inside restricted environments; the mirrors cover blocked networks.
  const attempts = [''].concat(PIP_FALLBACK_INDEXES)
  let installed = null
  for (const index of attempts) {
    const label = index || 'default index'
    const result = await pipInstall({
      python: venv,
      packages: PDF_INSTALL_PACKAGES,
      timeoutMs: timeoutMs ?? INSTALL_TIMEOUT_MS,
      onlyBinary: true,
      index
    })
    if (result.ok) {
      installed = label
      actions.push('installed ' + PDF_INSTALL_PACKAGES.join(' + ') + ' into ' + venv + ' (' + label + ')')
      break
    }
    actions.push('pip install via ' + label + ' failed: ' + String(result.error).slice(0, 240))
  }
  const next = await checkPdfEnv({ config, refresh: true })
  return { ...next, installed, actions: [...actions, ...(next.actions ?? [])] }
}
