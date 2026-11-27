/**
 * Optional Python sidecar bootstrap (Futu OpenD bridge + PDF tooling).
 *
 * The plugin ships its own Python scripts under `scripts/`, so the only
 * external requirements are a Python 3 interpreter and — for live market data —
 * the `futu` SDK plus a running OpenD client. Nothing is assumed about the
 * user's machine: interpreters are discovered (config → env → managed venv →
 * PATH), probed with a real import, and a private virtualenv with `futu-api`
 * can be created on demand.
 * @module lib/acquisition/futuEnv
 */
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { PACKAGE_ROOT, isFile } from '../core/util.js'

const execFileAsync = promisify(execFile)

/** Bundled OpenD bridge script (no external skills tree required). */
export const FUTU_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'fetch_statements_json.py')
/** Minimum futu SDK version the bundled script is validated against. */
export const FUTU_SDK_MIN = '10.4.6408'

const PROBE_TIMEOUT_MS = 20000
// The bundled script imports the futu SDK, which pulls in pandas; a cold
// first import in a fresh virtualenv can take ~1 minute.
const CHECK_TIMEOUT_MS = 90000
const INSTALL_TIMEOUT_MS = 300000
const CACHE_TTL_MS = 60000

/** @type {Map<string, {at:number, report:any}>} */
const probeCache = new Map()

const MODULE_PROBE = [
  'import importlib, json, sys',
  'name = sys.argv[1]',
  'info = {"ok": False, "module": name, "python": "%d.%d.%d" % sys.version_info[:3], "executable": sys.executable}',
  'try:',
  '    module = importlib.import_module(name)',
  'except BaseException as exc:',
  '    info["error"] = str(exc)',
  '    info["errorType"] = type(exc).__name__',
  'else:',
  '    info["ok"] = True',
  '    info["version"] = getattr(module, "__version__", None)',
  'print(json.dumps(info))',
].join('\n')

/** @param {any} config @param {'futu'|'pdf'} kind */
export function managedVenvDir(config, kind = 'futu') {
  const base =
    config?.home ||
    process.env.INVEST_ASSISTANT_HOME ||
    path.join(os.homedir(), '.dsh', 'invest-assistant', 'workspace')
  return path.join(base, kind === 'pdf' ? '.filing-venv' : '.futu-venv')
}

/** @param {string} dir */
export function venvPython(dir) {
  return process.platform === 'win32' ? path.join(dir, 'Scripts', 'python.exe') : path.join(dir, 'bin', 'python')
}

/**
 * Interpreter search order, most specific first. Relative names ('python3') are
 * resolved through PATH by the child process; absolute paths must exist.
 * @param {{config?:any, kind?:'futu'|'pdf'}} [options]
 */
export function interpreterCandidates({ config, kind = 'futu' } = {}) {
  /** @type {{python:string, source:string}[]} */
  const list = []
  const add = (python, source) => {
    if (!python) return
    const value = String(python)
    if (list.some((item) => item.python === value)) return
    if (value.includes(path.sep) && !isFile(value)) return
    list.push({ python: value, source })
  }
  if (kind === 'futu') {
    add(process.env.FUTU_PYTHON, 'env:FUTU_PYTHON')
    add(config?.sources?.futu?.python, 'config:sources.futu.python')
  } else {
    add(process.env.INVEST_PDF_PYTHON, 'env:INVEST_PDF_PYTHON')
    add(config?.download?.python, 'config:download.python')
  }
  add(venvPython(managedVenvDir(config, kind)), 'managed-venv')
  add(process.env.PYTHON, 'env:PYTHON')
  add('python3', 'path')
  add('python', 'path')
  return list
}

/** Parse the last JSON object printed on its own line (script summaries). */
export function parseLastJson(text) {
  const lines = String(text ?? '').trim().split(/\r?\n/).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line.startsWith('{')) continue
    try {
      return JSON.parse(line)
    } catch {
      /* keep scanning upwards */
    }
  }
  return null
}

/** True when version tuple `a` is strictly older than `b`. */
export function versionLess(a, b) {
  if (!String(a ?? '').trim() || !String(b ?? '').trim()) return false
  const parse = (value) =>
    String(value ?? '')
      .trim()
      .split('.')
      .map((part) => Number.parseInt(part.replace(/[^0-9]/g, ''), 10) || 0)
  const left = parse(a)
  const right = parse(b)
  if (!left.length || !right.length) return false
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i] ?? 0
    const y = right[i] ?? 0
    if (x !== y) return x < y
  }
  return false
}

/** Env handed to the bundled Python scripts (OpenD endpoint + workspace). */
export function futuChildEnv(config) {
  const futu = config?.sources?.futu ?? {}
  /** @type {Record<string,string>} */
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  env.PYTHONIOENCODING = 'utf-8'
  if (futu.openDHost) env.FUTU_OPEND_HOST = String(futu.openDHost)
  if (futu.openDPort) env.FUTU_OPEND_PORT = String(futu.openDPort)
  env.FUTU_SDK_MIN = futu.sdkMin || env.FUTU_SDK_MIN || FUTU_SDK_MIN
  if (config?.home) env.INVEST_ASSISTANT_WORKSPACE = config.home
  return env
}

/**
 * Import-probe an interpreter: `python -c <probe> <module>`.
 * @param {{python:string, module:string, env?:Record<string,string>, timeoutMs?:number}} options
 */
export async function probePython({ python, module, env, timeoutMs = PROBE_TIMEOUT_MS }) {
  if (String(python).includes(path.sep) && !isFile(python)) {
    return { ok: false, python, errorCode: 'INTERPRETER_MISSING', error: `interpreter not found: ${python}` }
  }
  const childEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', ...(env ?? {}) }
  try {
    const { stdout } = await execFileAsync(python, ['-c', MODULE_PROBE, module], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: childEnv })
    const parsed = parseLastJson(stdout)
    if (parsed) return { ...parsed, python }
    return { ok: false, python, errorCode: 'PROBE_UNPARSEABLE', error: String(stdout).slice(0, 300) }
  } catch (err) {
    const parsed = parseLastJson(String(err?.stdout ?? ''))
    if (parsed) return { ...parsed, python }
    return { ok: false, python, errorCode: 'PROBE_FAILED', error: String(err?.stderr || err?.message || err).slice(0, 400) }
  }
}

/**
 * First interpreter that can import one of `modules`.
 * @param {{config?:any, modules:string[], kind?:'futu'|'pdf', timeoutMs?:number}} options
 */
export async function resolvePythonWithModules({ config, modules, kind = 'pdf', timeoutMs = PROBE_TIMEOUT_MS }) {
  for (const candidate of interpreterCandidates({ config, kind })) {
    for (const module of modules) {
      const probe = await probePython({ python: candidate.python, module, env: futuChildEnv(config), timeoutMs })
      if (probe.ok) return { python: candidate.python, module, version: probe.version ?? null, source: candidate.source }
    }
  }
  return null
}

/** Run the bundled script's `--check` probe with one interpreter. */
async function runFutuCheck({ python, config, timeoutMs = CHECK_TIMEOUT_MS }) {
  if (String(python).includes(path.sep) && !isFile(python)) {
    return { ok: false, python, errorCode: 'INTERPRETER_MISSING', error: `interpreter not found: ${python}` }
  }
  if (!isFile(FUTU_SCRIPT)) {
    return { ok: false, python, errorCode: 'FUTU_SCRIPT_MISSING', error: `bundled script missing: ${FUTU_SCRIPT}` }
  }
  const options = { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: futuChildEnv(config) }
  try {
    const { stdout } = await execFileAsync(python, [FUTU_SCRIPT, '--check'], options)
    const parsed = parseLastJson(stdout)
    return parsed ? { ...parsed, python } : { ok: false, python, errorCode: 'PROBE_UNPARSEABLE', error: String(stdout).slice(0, 300) }
  } catch (err) {
    // A non-zero exit still carries the machine-readable JSON payload.
    const parsed = parseLastJson(String(err?.stdout ?? ''))
    if (parsed) return { ...parsed, python, exitCode: err?.code ?? null }
    return { ok: false, python, errorCode: 'PROBE_FAILED', error: String(err?.stderr || err?.message || err).slice(0, 400) }
  }
}

function attemptScore(attempt) {
  if (attempt.sdkVersion) return 3
  if (attempt.errorCode === 'FUTU_OPEND_UNREACHABLE') return 2
  if (attempt.errorCode === 'FUTU_SDK_BROKEN' || attempt.errorCode === 'FUTU_HOME_UNWRITABLE') return 1
  return 0
}

/**
 * Probe every candidate interpreter and report the best futu/OpenD state.
 * Results are cached briefly so repeated builds do not respawn Python.
 * @param {{config?:any, timeoutMs?:number, refresh?:boolean, maxAttempts?:number}} [options]
 */
export async function checkFutuEnv({ config, timeoutMs = CHECK_TIMEOUT_MS, refresh = false, maxAttempts = 6 } = {}) {
  const candidates = interpreterCandidates({ config, kind: 'futu' }).slice(0, maxAttempts)
  const cacheKey = candidates.map((candidate) => candidate.python).join('|')
  const cached = probeCache.get(cacheKey)
  if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.report

  /** @type {any[]} */
  const attempts = []
  let best = null
  for (const candidate of candidates) {
    const probe = await runFutuCheck({ python: candidate.python, config, timeoutMs })
    const attempt = {
      python: candidate.python,
      source: candidate.source,
      ok: Boolean(probe.ok),
      sdkVersion: probe.futu ?? null,
      pythonVersion: probe.python ?? null,
      errorCode: probe.errorCode ?? null,
      error: probe.error ?? null,
      hint: probe.hint ?? null,
      openD: probe.opend ?? null,
    }
    attempts.push(attempt)
    if (!best || attemptScore(attempt) > attemptScore(best) || (attempt.ok && !best.ok)) best = attempt
    if (attempt.ok) break
  }

  const chosen = best ?? { python: null, source: null, ok: false, sdkVersion: null, errorCode: 'PYTHON_MISSING', error: null, openD: null }
  const openD = chosen.openD ?? defaultOpenD(config)
  const sdkInstalled = attempts.some((attempt) => attempt.sdkVersion)
  /** @type {any} */
  const report = {
    ok: Boolean(chosen.ok),
    python: chosen.python,
    source: chosen.source,
    sdkInstalled,
    sdkVersion: chosen.sdkVersion ?? attempts.find((a) => a.sdkVersion)?.sdkVersion ?? null,
    pythonVersion: chosen.pythonVersion ?? null,
    openD,
    errorCode: chosen.errorCode ?? null,
    error: chosen.error ?? null,
    hint: chosen.hint ?? null,
    script: FUTU_SCRIPT,
    attempts,
  }
  probeCache.set(cacheKey, { at: Date.now(), report })
  return report
}

function defaultOpenD(config) {
  const futu = config?.sources?.futu ?? {}
  return {
    host: futu.openDHost || process.env.FUTU_OPEND_HOST || '127.0.0.1',
    port: Number(futu.openDPort || process.env.FUTU_OPEND_PORT || 11111),
    reachable: null,
  }
}

/**
 * Resolve the command used to fetch statements. An explicit
 * `sources.futu.command` always wins (no probing); otherwise the bundled script
 * is run with the first interpreter that has the futu SDK and can reach OpenD.
 * The returned `report` explains any failure to the user.
 * @param {{config:any, timeoutMs?:number}} options
 */
export async function resolveFutuCommand({ config, timeoutMs } = {}) {
  const futu = config?.sources?.futu ?? {}
  if (futu.command) {
    return {
      command: String(futu.command),
      args: futu.args ?? ['{code}', '{num}'],
      source: 'config:sources.futu.command',
      python: String(futu.command),
      sdkVersion: null,
      openD: defaultOpenD(config),
      report: null,
    }
  }
  const report = await checkFutuEnv({ config, timeoutMs })
  if (!report.ok || !report.python) {
    return { command: null, args: futu.args ?? null, source: null, python: report.python, sdkVersion: report.sdkVersion, openD: report.openD, report }
  }
  return {
    command: report.python,
    args: [FUTU_SCRIPT, '{code}', '--num', '{num}'],
    source: report.source,
    python: report.python,
    sdkVersion: report.sdkVersion,
    openD: report.openD,
    report,
  }
}

/** Human-readable, copy-pasteable explanation of a futu environment report. */
export function futuStatusText(report) {
  if (!report) return 'futu environment unknown'
  if (report.ok) {
    const host = report.openD?.host ?? '127.0.0.1'
    const port = report.openD?.port ?? 11111
    return `futu OpenD ready: python ${report.python} (futu ${report.sdkVersion ?? '?'}), OpenD ${host}:${port}`
  }
  const tried = (report.attempts ?? []).filter((attempt) => attempt.python).map((attempt) => `${attempt.python} [${attempt.errorCode ?? 'unknown'}]`)
  const lines = ['futu OpenD 环境不可用，已检查的解释器：' + (tried.length ? tried.join(', ') : '（无）')]
  if (report.errorCode === 'FUTU_OPEND_UNREACHABLE') {
    lines.push('futu SDK 已安装，但连不上 OpenD。请启动并登录富途 OpenD 客户端，确认监听 ' + `${report.openD?.host ?? '127.0.0.1'}:${report.openD?.port ?? 11111}` + '（可用 FUTU_OPEND_HOST / FUTU_OPEND_PORT 覆盖）。')
  } else if (report.errorCode === 'FUTU_SDK_MISSING' || report.errorCode === 'FUTU_SDK_OUTDATED') {
    lines.push('futu SDK 未安装：运行 invest_env_check 工具并传 install: true，插件会在工作区创建私有 venv 并安装 futu-api。')
  } else if (report.errorCode === 'PYTHON_MISSING') {
    lines.push('没有找到可用的 Python 3 解释器：请安装 python3，或用 sources.futu.python / FUTU_PYTHON 指定解释器路径。')
  } else if (report.errorCode === 'FUTU_HOME_UNWRITABLE') {
    lines.push('futu SDK 无法写入日志目录（HOME 不可写）：请把 HOME 指向可写目录后重试。')
  } else if (report.errorCode === 'FUTU_SCRIPT_MISSING') {
    lines.push('插件内的 scripts/fetch_statements_json.py 缺失，请重新安装插件。')
  } else {
    lines.push('运行 invest_env_check 工具可查看完整诊断；如需自动安装 futu-api，传 install: true。')
  }
  return lines.join('\n')
}

/** Create the managed virtualenv if needed and return its python path. */
export async function ensureVenvPython({ config, kind = 'futu', python, log = () => {}, timeoutMs = INSTALL_TIMEOUT_MS }) {
  const dir = managedVenvDir(config, kind)
  const target = venvPython(dir)
  if (isFile(target)) return target
  const bases = [python, process.env.FUTU_PYTHON, 'python3', 'python'].filter(Boolean)
  for (const base of bases) {
    if (String(base).includes(path.sep) && !isFile(base)) continue
    try {
      await execFileAsync(base, ['-m', 'venv', dir], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })
      if (isFile(target)) {
        log(`created virtualenv ${dir} with ${base}`)
        return target
      }
    } catch (err) {
      log(`could not create a virtualenv with ${base}: ${String(err?.message ?? err)}`)
    }
  }
  return null
}

/** `pip install` into a specific interpreter. */
export async function pipInstall({ python, packages, timeoutMs = INSTALL_TIMEOUT_MS }) {
  const args = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', ...packages]
  try {
    const { stdout, stderr } = await execFileAsync(python, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 })
    return { ok: true, output: `${stdout || ''}${stderr || ''}`.trim() }
  } catch (err) {
    return { ok: false, error: String(err?.stderr || err?.message || err).slice(0, 800) }
  }
}

/**
 * Check — and optionally repair — the futu OpenD environment.
 * Repair creates `<workspace>/.futu-venv` and installs `futu-api` when needed.
 * @param {{config?:any, install?:boolean, timeoutMs?:number, log?:(line:string)=>void}} [options]
 */
export async function ensureFutuEnv({ config, install = false, timeoutMs, log = () => {} } = {}) {
  const first = await checkFutuEnv({ config, timeoutMs, refresh: true })
  if (first.ok || !install) return first
  /** @type {string[]} */
  const actions = []
  if (!first.sdkInstalled) {
    const venv = await ensureVenvPython({ config, kind: 'futu', python: first.python, log, timeoutMs: timeoutMs ?? INSTALL_TIMEOUT_MS })
    if (!venv) {
      return {
        ...first,
        actions,
        errorCode: first.errorCode === 'FUTU_SCRIPT_MISSING' ? first.errorCode : 'PYTHON_MISSING',
        hint: 'need python3 (with the venv module) on PATH, or point sources.futu.python / FUTU_PYTHON at an interpreter',
      }
    }
    const result = await pipInstall({ python: venv, packages: ['futu-api'], timeoutMs: timeoutMs ?? INSTALL_TIMEOUT_MS })
    actions.push(result.ok ? `installed futu-api into ${venv}` : `pip install futu-api failed: ${result.error}`)
  }
  const next = await checkFutuEnv({ config, timeoutMs, refresh: true })
  return { ...next, actions: [...actions, ...(next.actions ?? [])] }
}

