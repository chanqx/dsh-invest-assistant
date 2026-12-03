/**
 * Python sidecar plumbing shared by every consumer (futu OpenD bridge, filing
 * PDF tooling, segment engine). Nothing here knows about a data source: it only
 * discovers interpreters, probes imports, and manages private virtualenvs.
 *
 * Interpreters are discovered (pins → managed venv → PATH), probed with a real
 * import, and a private venv can be created on demand.
 * @module lib/infra/base/python
 */
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isFile } from './util.js'

const execFileAsync = promisify(execFile)

export const PROBE_TIMEOUT_MS = 20000
export const INSTALL_TIMEOUT_MS = 300000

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
  'print(json.dumps(info))'
].join('\n')

/** Workspace directory that hosts private virtualenvs. */
export function pythonWorkspace(config) {
  return (
    config?.home ||
    process.env.INVEST_ASSISTANT_HOME ||
    path.join(os.homedir(), '.dsh', 'invest-assistant', 'workspace')
  )
}

/** Absolute path of a private virtualenv directory inside the workspace. */
export function venvDir(config, name) {
  return path.join(pythonWorkspace(config), name)
}

/** @param {string} dir */
export function venvPython(dir) {
  return process.platform === 'win32' ? path.join(dir, 'Scripts', 'python.exe') : path.join(dir, 'bin', 'python')
}

/**
 * Interpreter search order, most specific first. Relative names ('python3') are
 * resolved through PATH by the child process; absolute paths must exist.
 * @param {{config?:any, venvName:string, pins?:{python?:string, source:string}[]}} options
 */
export function interpreterCandidates({ config, venvName, pins = [] }) {
  /** @type {{python:string, source:string}[]} */
  const list = []
  const add = (python, source) => {
    if (!python) return
    const value = String(python)
    if (list.some((item) => item.python === value)) return
    if (value.includes(path.sep) && !isFile(value)) return
    list.push({ python: value, source })
  }
  for (const pin of pins) add(pin.python, pin.source)
  add(venvPython(venvDir(config, venvName)), 'managed-venv')
  add(process.env.PYTHON, 'env:PYTHON')
  add('python3', 'path')
  add('python', 'path')
  return list
}

/** Parse the last JSON object printed on its own line (script summaries). */
export function parseLastJson(text) {
  const lines = String(text ?? '')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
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

/** Env handed to bundled Python scripts: workspace + UTF-8 stdio. */
export function pythonChildEnv(config, extra = {}) {
  /** @type {Record<string,string>} */
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  env.PYTHONIOENCODING = 'utf-8'
  if (config?.home && !extra.INVEST_ASSISTANT_WORKSPACE) env.INVEST_ASSISTANT_WORKSPACE = config.home
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) env[key] = String(value)
  }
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
    const { stdout } = await execFileAsync(python, ['-c', MODULE_PROBE, module], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: childEnv
    })
    const parsed = parseLastJson(stdout)
    // The probe reports its own version under `python`; keep the interpreter
    // path in that field and expose the version separately.
    if (parsed) return { ...parsed, python, pythonVersion: parsed.python ?? null }
    return { ok: false, python, errorCode: 'PROBE_UNPARSEABLE', error: String(stdout).slice(0, 300) }
  } catch (err) {
    const parsed = parseLastJson(String(err?.stdout ?? ''))
    if (parsed) return { ...parsed, python, pythonVersion: parsed.python ?? null }
    return {
      ok: false,
      python,
      errorCode: 'PROBE_FAILED',
      error: String(err?.stderr || err?.message || err).slice(0, 400)
    }
  }
}

/** Create the managed virtualenv if needed and return its python path. */
export async function ensureVenvPython({
  config,
  venvName,
  python,
  extraBases = [],
  log = () => {},
  timeoutMs = INSTALL_TIMEOUT_MS
}) {
  const dir = venvDir(config, venvName)
  const target = venvPython(dir)
  if (isFile(target)) return target
  // A base interpreter already known to work for this kind is the best bet.
  const bases = [python, ...extraBases, process.env.PYTHON, 'python3', 'python'].filter(Boolean)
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

/**
 * `pip install` into a specific interpreter.
 * `onlyBinary` forces wheels, which keeps packages with Rust/C build steps
 * (maturin) from compiling — those builds fail in sandboxed environments.
 */
export async function pipInstall({ python, packages, timeoutMs = INSTALL_TIMEOUT_MS, onlyBinary = false, index = '' }) {
  const args = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input']
  if (onlyBinary) args.push('--only-binary', ':all:')
  if (index) args.push('--index-url', String(index))
  args.push(...packages)
  try {
    const { stdout, stderr } = await execFileAsync(python, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 })
    return { ok: true, output: `${stdout || ''}${stderr || ''}`.trim() }
  } catch (err) {
    return { ok: false, error: String(err?.stderr || err?.message || err).slice(0, 800) }
  }
}
