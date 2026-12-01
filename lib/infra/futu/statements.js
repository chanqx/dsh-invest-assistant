/**
 * Futu statements fetcher — the futu-only statements source for the L3
 * statement domain service. Runs scripts/fetch_statements_json.py through the
 * interpreter resolved by env.js and returns the mapper-ready document.
 * @module lib/infra/futu/statements
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normalizeTicker, toDataSourceCode } from '../base/util.js'
import { futuChildEnv, resolveFutuCommand, futuStatusText } from './env.js'
import { readScriptOutput } from './client.js'

const execFileAsync = promisify(execFile)

/**
 * @param {{ticker:string, periods?:number, config:any, force?:boolean}} options
 * @returns {Promise<{data:any, provider:string, path?:string}>}
 */
export async function fetchStatements(options) {
  const { ticker: input, config } = options
  const { ticker } = normalizeTicker(input)
  const code = toDataSourceCode(ticker)
  const periods = options.periods ?? 16
  const result = await runFutuCommand(config, code, periods)
  return { data: result.data, provider: 'futu', path: result.path }
}

async function runFutuCommand(config, code, num) {
  const template = config.sources.futu ?? {}
  const resolved = await resolveFutuCommand({ config })
  if (!resolved.command) {
    throw new Error('futu provider unavailable: ' + futuStatusText(resolved.report))
  }
  const args = (resolved.args ?? template.args ?? ['{code}', '{num}']).map((a) =>
    String(a).replaceAll('{code}', code).replaceAll('{num}', String(num))
  )
  const { stdout, stderr } = await execFileAsync(resolved.command, args, {
    timeout: template.timeoutMs ?? 180000,
    maxBuffer: 64 * 1024 * 1024,
    env: futuChildEnv(config)
  })
  const result = readScriptOutput(stdout, stderr)
  if (!result?.data?.statements) {
    throw new Error(`futu command produced no statements JSON (stderr: ${String(stderr).slice(0, 300)})`)
  }
  return result
}
