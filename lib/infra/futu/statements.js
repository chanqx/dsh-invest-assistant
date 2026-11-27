/**
 * Futu statements fetcher — the futu-only statements source for the L3
 * statement domain service. Runs scripts/fetch_statements_json.py through the
 * interpreter resolved by env.js and returns the mapper-ready document.
 * @module lib/infra/futu/statements
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normalizeTicker, toDataSourceCode } from '../../core/util.js'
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
    String(a).replaceAll('{code}', code).replaceAll('{num}', String(num)),
  )
  const { stdout, stderr } = await execFileAsync(resolved.command, args, {
    timeout: template.timeoutMs ?? 180000,
    maxBuffer: 64 * 1024 * 1024,
    env: futuChildEnv(config),
  })
  const result = readScriptOutput(stdout, stderr)
  if (!result?.data?.statements) {
    throw new Error(`futu command produced no statements JSON (stderr: ${String(stderr).slice(0, 300)})`)
  }
  return result
}

/**
 * Merge a market's cumulative (11) and single-quarter (9) responses, de-duplicating
 * by statement + period end while preferring reports with more items.
 * iagent does this inside its fetcher; exposed here for custom providers.
 * @param {any} cumulative
 * @param {any} single
 */
export function mergeMarketProfiles(cumulative, single) {
  const out = structuredClone(cumulative)
  out.statements ??= {}
  for (const statement of ['income', 'balance', 'cashflow']) {
    const a = out.statements[statement] ?? { fields: [], reports: [] }
    const b = single?.statements?.[statement] ?? { fields: [], reports: [] }
    /** @type {Map<string, any>} */
    const byPeriod = new Map()
    for (const report of [...(a.reports ?? []), ...(b.reports ?? [])]) {
      const key = `${report.periodEnd ?? report.period}|${report.ftype ?? ''}`
      const existing = byPeriod.get(key)
      if (!existing || (report.items?.length ?? 0) > (existing.items?.length ?? 0)) byPeriod.set(key, report)
    }
    out.statements[statement] = { ...a, reports: [...byPeriod.values()].sort((x, y) => String(x.periodEnd).localeCompare(String(y.periodEnd))) }
  }
  return out
}
