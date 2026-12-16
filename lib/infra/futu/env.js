/**
 * Futu OpenD sidecar bootstrap.
 *
 * The plugin ships its own Python script under `scripts/`, so the only external
 * requirements are a Python 3 interpreter and — for live market data — the
 * `futu` SDK plus a running OpenD client. Interpreter discovery, import probing
 * and virtualenv management live in `lib/infra/base/python.js`; this module only
 * knows about the futu SDK and the OpenD endpoint. PDF/filing tooling has its
 * own environment in `lib/infra/pdf/env.js`.
 * @module lib/infra/futu/env
 */
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { PACKAGE_ROOT, isFile } from '../base/util.js'
import {
  INSTALL_TIMEOUT_MS,
  ensureVenvPython,
  interpreterCandidates as baseInterpreterCandidates,
  parseLastJson,
  pipInstall as basePipInstall,
  pythonChildEnv,
  venvDir
} from '../base/python.js'

const execFileAsync = promisify(execFile)

/** Bundled OpenD bridge script (no external skills tree required). */
export const FUTU_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'fetch_statements_json.py')
/** Minimum futu SDK version the bundled script is validated against. */
export const FUTU_SDK_MIN = '10.4.6408'

/** Private virtualenv holding the futu SDK. */
const FUTU_VENV = '.futu-venv'

// The bundled script imports the futu SDK, which pulls in pandas; a cold
// first import in a fresh virtualenv can take ~1 minute.
const CHECK_TIMEOUT_MS = 90000
const CACHE_TTL_MS = 60000

/** Re-exported for backward compatibility (the helpers now live in base). */
export { parseLastJson, venvPython } from '../base/python.js'

/** @type {Map<string, {at:number, report:any}>} */
const probeCache = new Map()

/** Workspace directory of the futu virtualenv. */
export function futuVenvDir(config) {
  return venvDir(config, FUTU_VENV)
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

/**
 * Interpreter search order for the futu bridge, most specific first.
 * @param {{config?:any}} [options]
 */
export function interpreterCandidates({ config } = {}) {
  return baseInterpreterCandidates({
    config,
    venvName: FUTU_VENV,
    pins: [
      { python: process.env.FUTU_PYTHON, source: 'env:FUTU_PYTHON' },
      { python: config?.sources?.futu?.python, source: 'config:sources.futu.python' }
    ]
  })
}

/** Env handed to the bundled futu script (OpenD endpoint + workspace). */
export function futuChildEnv(config) {
  const futu = config?.sources?.futu ?? {}
  const env = pythonChildEnv(config)
  env.FUTU_SDK_MIN = futu.sdkMin || env.FUTU_SDK_MIN || FUTU_SDK_MIN
  if (futu.openDHost) env.FUTU_OPEND_HOST = String(futu.openDHost)
  if (futu.openDPort) env.FUTU_OPEND_PORT = String(futu.openDPort)
  return env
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
    return parsed
      ? { ...parsed, python, pythonVersion: parsed.python ?? null }
      : { ok: false, python, errorCode: 'PROBE_UNPARSEABLE', error: String(stdout).slice(0, 300) }
  } catch (err) {
    // A non-zero exit still carries the machine-readable JSON payload.
    const parsed = parseLastJson(String(err?.stdout ?? ''))
    if (parsed) return { ...parsed, python, pythonVersion: parsed.python ?? null, exitCode: err?.code ?? null }
    return {
      ok: false,
      python,
      errorCode: 'PROBE_FAILED',
      error: String(err?.stderr || err?.message || err).slice(0, 400)
    }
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
  const candidates = interpreterCandidates({ config }).slice(0, maxAttempts)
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
      pythonVersion: probe.pythonVersion ?? null,
      errorCode: probe.errorCode ?? null,
      error: probe.error ?? null,
      hint: probe.hint ?? null,
      openD: probe.opend ?? null
    }
    attempts.push(attempt)
    if (!best || attemptScore(attempt) > attemptScore(best) || (attempt.ok && !best.ok)) best = attempt
    if (attempt.ok) break
  }

  const chosen = best ?? {
    python: null,
    source: null,
    ok: false,
    sdkVersion: null,
    errorCode: 'PYTHON_MISSING',
    error: null,
    openD: null
  }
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
    attempts
  }
  probeCache.set(cacheKey, { at: Date.now(), report })
  return report
}

function defaultOpenD(config) {
  const futu = config?.sources?.futu ?? {}
  return {
    host: futu.openDHost || process.env.FUTU_OPEND_HOST || '127.0.0.1',
    port: Number(futu.openDPort || process.env.FUTU_OPEND_PORT || 11111),
    reachable: null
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
      report: null
    }
  }
  const report = await checkFutuEnv({ config, timeoutMs })
  if (!report.ok || !report.python) {
    return {
      command: null,
      args: futu.args ?? null,
      source: null,
      python: report.python,
      sdkVersion: report.sdkVersion,
      openD: report.openD,
      report
    }
  }
  return {
    command: report.python,
    args: [FUTU_SCRIPT, '{code}', '--num', '{num}'],
    source: report.source,
    python: report.python,
    sdkVersion: report.sdkVersion,
    openD: report.openD,
    report
  }
}

/** Chinese label of a statements / shareholder-return provider. */
const PROVIDER_LABEL = { futu: '富途 OpenD', eastmoney: '东方财富' }

/**
 * Whether the configured data sources still need the OpenD client.
 *
 * Statements and shareholder returns default to the East Money datacenter, which
 * needs neither OpenD nor the futu SDK. Only an explicit `provider: 'futu'` makes
 * those two subsystems depend on the sidecar, so probing it unconditionally would
 * spawn a Python child (and report a scary warning) for a dependency the user has
 * deliberately switched away from.
 * @param {any} config
 * @returns {{statements:boolean, shareholderReturns:boolean, needed:boolean}}
 */
export function futuRequired(config) {
  const statements = config?.sources?.statements?.provider === 'futu'
  const shareholderReturns = config?.sources?.shareholderReturns?.provider === 'futu'
  return { statements, shareholderReturns, needed: statements || shareholderReturns }
}

/**
 * Copy explaining that OpenD / futu-api are optional under the current sources.
 * @param {any} config
 */
export function futuOptionalText(config) {
  const statements = config?.sources?.statements?.provider ?? 'eastmoney'
  const returns = config?.sources?.shareholderReturns?.provider ?? 'eastmoney'
  const label = (provider) => PROVIDER_LABEL[provider] ?? String(provider)
  return (
    `当前未使用富途接口（三大表：${label(statements)}；股东回报：${label(returns)}），` +
    'OpenD 客户端与 futu-api SDK 不是必需依赖，无需安装。' +
    '如需改用富途取数，把 sources.statements.provider / sources.shareholderReturns.provider 设为 futu 后重新运行本检查。'
  )
}

/**
 * Copy explaining which configured subsystems make OpenD / futu-api mandatory.
 * @param {any} config
 */
export function futuRequiredText(config) {
  const need = futuRequired(config)
  const names = []
  if (need.statements) names.push('三大表')
  if (need.shareholderReturns) names.push('股东回报')
  const who = names.length ? names.join('与') : '三大表'
  return (
    `当前${who}配置为富途接口（provider: futu），所以 OpenD 客户端与 futu-api SDK 是必需依赖。` +
    '修好环境后才能取数；也可以把 sources.statements.provider / sources.shareholderReturns.provider 改回 eastmoney，改用东方财富接口取数。'
  )
}

/** Human-readable, copy-pasteable explanation of a futu environment report. */
export function futuStatusText(report) {
  if (!report) return 'futu environment unknown'
  if (report.ok) {
    const host = report.openD?.host ?? '127.0.0.1'
    const port = report.openD?.port ?? 11111
    return `futu OpenD ready: python ${report.python} (futu ${report.sdkVersion ?? '?'}), OpenD ${host}:${port}`
  }
  const tried = (report.attempts ?? [])
    .filter((attempt) => attempt.python)
    .map((attempt) => `${attempt.python} [${attempt.errorCode ?? 'unknown'}]`)
  const lines = ['futu OpenD 环境不可用，已检查的解释器：' + (tried.length ? tried.join(', ') : '（无）')]
  if (report.errorCode === 'FUTU_OPEND_UNREACHABLE') {
    lines.push(
      'futu SDK 已安装，但连不上 OpenD。请启动并登录富途 OpenD 客户端，确认监听 ' +
        `${report.openD?.host ?? '127.0.0.1'}:${report.openD?.port ?? 11111}` +
        '（可用 FUTU_OPEND_HOST / FUTU_OPEND_PORT 覆盖）。'
    )
  } else if (report.errorCode === 'FUTU_SDK_MISSING' || report.errorCode === 'FUTU_SDK_OUTDATED') {
    lines.push(
      'futu SDK 未安装：运行 invest_env_check 工具并传 install: true，插件会在工作区创建私有 venv 并安装 futu-api。'
    )
  } else if (report.errorCode === 'PYTHON_MISSING') {
    lines.push(
      '没有找到可用的 Python 3 解释器：请安装 python3，或用 sources.futu.python / FUTU_PYTHON 指定解释器路径。'
    )
  } else if (report.errorCode === 'FUTU_HOME_UNWRITABLE') {
    lines.push('futu SDK 无法写入日志目录（HOME 不可写）：请把 HOME 指向可写目录后重试。')
  } else if (report.errorCode === 'FUTU_SCRIPT_MISSING') {
    lines.push('插件内的 scripts/fetch_statements_json.py 缺失，请重新安装插件。')
  } else {
    lines.push('运行 invest_env_check 工具可查看完整诊断；如需自动安装 futu-api，传 install: true。')
  }
  return lines.join('\n')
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
    const venv = await ensureVenvPython({
      config,
      venvName: FUTU_VENV,
      python: first.python,
      log,
      timeoutMs: timeoutMs ?? INSTALL_TIMEOUT_MS
    })
    if (!venv) {
      return {
        ...first,
        actions,
        errorCode: first.errorCode === 'FUTU_SCRIPT_MISSING' ? first.errorCode : 'PYTHON_MISSING',
        hint: 'need python3 (with the venv module) on PATH, or point sources.futu.python / FUTU_PYTHON at an interpreter'
      }
    }
    // futu-api 10.x uses the legacy protobuf `FieldDescriptor.label` API in its
    // pbjson helper. protobuf 7.x (upb) removed that attribute, which breaks every
    // proto query (including get_stock_screen) with:
    //   'google._upb._message.FieldDescriptor' object has no attribute 'label'
    // futu-api declares `protobuf>=3.20.0` with no upper bound, so pip picks 7.x.
    // Pin <6 here so a repaired venv stays usable for all futu proto endpoints.
    const result = await basePipInstall({
      python: venv,
      packages: ['futu-api', 'protobuf<6'],
      timeoutMs: timeoutMs ?? INSTALL_TIMEOUT_MS
    })
    actions.push(
      result.ok
        ? `installed futu-api and protobuf<6 into ${venv}`
        : `pip install futu-api/protobuf<6 failed: ${result.error}`
    )
  }
  const next = await checkFutuEnv({ config, timeoutMs, refresh: true })
  return { ...next, actions: [...actions, ...(next.actions ?? [])] }
}
