/**
 * Futu OpenD client — the L4 gateway to the official Futu OpenD API through the
 * bundled Python sidecar scripts. Interpreter discovery, the OpenD endpoint and
 * SDK probing all live in env.js; this module only resolves an interpreter and
 * runs a script, then reads the document it wrote (final-JSON-line protocol).
 * @module lib/infra/futu/client
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { PACKAGE_ROOT, isFile } from '../base/util.js'
import { parseLastJson } from '../base/python.js'
import { checkFutuEnv, futuChildEnv, futuStatusText } from './env.js'

const execFileAsync = promisify(execFile)

/** Bundled OpenD bridge script for corporate actions (dividends / buybacks). */
export const CORPORATE_ACTIONS_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'fetch_corporate_actions_json.py')

/** True when the user opted into live futu access via config or $FUTU_PYTHON. */
export function futuRequested(config) {
  const futu = config?.sources?.futu ?? {}
  return Boolean(futu.command || futu.python || futu.enabled || process.env.FUTU_PYTHON)
}

/**
 * Resolve the interpreter able to serve live futu data, independent of the
 * bundled script it will run. An explicit `sources.futu.command` wins without
 * probing; otherwise the first SDK-capable interpreter that reaches OpenD.
 * @param {{config:any, timeoutMs?:number}} [options]
 */
export async function resolveFutuInterpreter({ config, timeoutMs, sdkOnly = false } = {}) {
  const futu = config?.sources?.futu ?? {}
  if (futu.command) {
    return { command: String(futu.command), source: 'config:sources.futu.command', report: null }
  }
  const report = await checkFutuEnv({ config, timeoutMs })
  // Catalog-only sidecar modes (e.g. stock-screen --list-catalog) import the SDK
  // but never touch OpenD, so an offline-but-SDK-capable interpreter is enough.
  if (sdkOnly && report.sdkInstalled && report.python) {
    return { command: report.python, source: report.source, report }
  }
  if (!report.ok || !report.python) {
    return { command: null, source: null, report }
  }
  return { command: report.python, source: report.source, report }
}

/**
 * Run a bundled futu bridge script with the auto-detected interpreter and
 * return its stdout/stderr. The final JSON line / output file is parsed by
 * {@link readScriptOutput}.
 * @param {any} config
 * @param {{script:string, args?:string[], timeoutMs?:number}} options
 */
export async function runFutuScript(config, { script, args = [], timeoutMs, sdkOnly = false } = {}) {
  const template = config?.sources?.futu ?? {}
  const resolved = await resolveFutuInterpreter({ config, timeoutMs, sdkOnly })
  if (!resolved.command) {
    throw new Error('futu provider unavailable: ' + futuStatusText(resolved.report))
  }
  try {
    const { stdout, stderr } = await execFileAsync(resolved.command, [script, ...args], {
      timeout: timeoutMs ?? template.timeoutMs ?? 180000,
      maxBuffer: 64 * 1024 * 1024,
      env: futuChildEnv(config)
    })
    return { stdout: String(stdout), stderr: String(stderr), resolved }
  } catch (err) {
    // The sidecar scripts exit non-zero when ANY sub-section failed, yet they
    // still write the document with the sections that did succeed. Keep that
    // stdout so one failing section (e.g. buy-backs) cannot discard the rest
    // (e.g. dividends); callers decide whether the partial document is usable.
    const stdout = String(err?.stdout ?? '')
    if (!stdout.trim()) throw err
    return { stdout, stderr: String(err?.stderr ?? err?.message ?? ''), resolved, exitCode: err?.code ?? 1 }
  }
}

/**
 * Read the document a futu script produced: a file path on the last line, a
 * `.json` path anywhere in stdout, or the summary's output/path field. Returns
 * `null` when stdout carries no usable document (callers throw their own
 * domain-specific error).
 *
 * The summary is the LAST JSON line, not necessarily the whole of stdout: the
 * SDK prints its own connection log on stdout, so a strict whole-stdout parse
 * would reject a perfectly good run. Scanning upwards from the end keeps the
 * final-JSON-line protocol intact.
 * @param {string} stdout
 * @param {string} stderr
 * @returns {{data:any, path?:string}|null}
 */
export function readScriptOutput(stdout, stderr) {
  const lines = String(stdout).trim().split(/\r?\n/).filter(Boolean)
  const last = lines.at(-1) ?? ''
  let file = null
  if (isFile(last)) file = last
  else {
    const match = String(stdout).match(/([/\\][^\s"']+\.json)\s*$/m)
    if (match && isFile(match[1])) file = match[1]
  }
  if (file) return { data: JSON.parse(fs.readFileSync(file, 'utf8')), path: file }
  const parsed = parseLastJson(String(stdout))
  if (!parsed) {
    if (!String(stdout).trim()) return null
    throw new Error(`futu command produced no JSON (stderr: ${String(stderr).slice(0, 300)})`)
  }
  const outPath = parsed.output ?? parsed.path
  if (outPath && isFile(outPath)) return { data: JSON.parse(fs.readFileSync(outPath, 'utf8')), path: outPath }
  if (
    parsed.statements ||
    parsed.snapshot ||
    Array.isArray(parsed.dividends) ||
    Array.isArray(parsed.buybacks) ||
    Array.isArray(parsed.bars) ||
    parsed.catalog
  )
    return { data: parsed }
  return null
}
