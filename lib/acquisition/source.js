/**
 * Data-source adapters (design.md M2 fetch layer).
 *
 * The mapper consumes the futu-shaped statements JSON from schema.md §6.1.
 * A provider only has to produce that document:
 * - fixture: recorded JSON shipped for offline demos and tests
 * - futu:    an external command (futu OpenD bridge, e.g. the iagent Python script)
 * - http:    a JSON endpoint
 * @module lib/acquisition/source
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fetchText, isFile, toDataSourceCode, normalizeTicker } from '../core/util.js'

const execFileAsync = promisify(execFile)

/**
 * @param {{ticker:string, periods?:number, config:import('../core/config.js').InvestConfig, force?:boolean, signal?:AbortSignal}} options
 * @returns {Promise<{data:any, provider:string, path?:string}>}
 */
export async function fetchStatements(options) {
  const { ticker: input, config, force } = options
  const { ticker, market } = normalizeTicker(input)
  const code = toDataSourceCode(ticker)
  const periods = options.periods ?? 16
  const provider = config.sources.provider || 'auto'
  const errors = []

  if (provider === 'fixture' || provider === 'auto') {
    const file = fixturePath(config, ticker)
    if (file) {
      return { data: readFixture(file), provider: 'fixture', path: file }
    }
    if (provider === 'fixture') throw new Error(`no recorded statements fixture for ${ticker} (looked in ${config.sources.fixtureDir})`)
  }

  if (provider === 'futu' || provider === 'http' || (provider === 'auto' && config.sources.futu.command)) {
    try {
      if (provider === 'http' || (provider === 'auto' && !config.sources.futu.command && config.sources.http.urlTemplate)) {
        const url = config.sources.http.urlTemplate.replaceAll('{code}', code).replaceAll('{num}', String(periods)).replaceAll('{ticker}', ticker)
        const res = await fetchText(url, { headers: config.sources.http.headers, timeoutMs: 60000 })
        return { data: JSON.parse(res.text), provider: 'http' }
      }
      if (config.sources.futu.command) {
        const data = await runFutuCommand(config, code, periods)
        return { data, provider: 'futu' }
      }
      throw new Error('futu provider selected but sources.futu.command is empty')
    } catch (err) {
      errors.push(String(err?.message ?? err))
    }
  }

  // SEC EDGAR XBRL as a last resort for US issuers: it needs no local fixture or
  // gateway and covers every filer with machine-readable XBRL.
  // The normalized document is persisted as a recorded fixture so a normal build
  // reuses it (SEC rate-limits aggressive polling); a force build refetches, and
  // any network failure still falls back to the last good snapshot.
  if (market === 'US' && (provider === 'sec' || provider === 'auto')) {
    const cacheFile = path.join(config.paths.statements, `${ticker}_sec_xbrl.json`)
    const cachedOk = isFile(cacheFile)
    const MAX_AGE_MS = 24 * 60 * 60 * 1000
    let fresh = false
    if (cachedOk) {
      try { fresh = Date.now() - fs.statSync(cacheFile).mtimeMs < MAX_AGE_MS } catch { fresh = false }
    }
    if (!force && cachedOk && fresh) {
      try { return { data: readFixture(cacheFile), provider: 'sec-cache', path: cacheFile } } catch { /* corrupt, refetch */ }
    }
    try {
      const { fetchSecStatements } = await import('./secXbrl.js')
      const sec = await fetchSecStatements({ ticker })
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
        fs.writeFileSync(cacheFile, JSON.stringify(sec.data, null, 2) + '\n')
      } catch {
        // cache is best-effort; a read-only fixture directory must not fail the build
      }
      return { data: sec.data, provider: 'sec', path: cacheFile }
    } catch (err) {
      errors.push(`sec: ${String(err?.message ?? err)}`)
      // Fallback: reuse the last recorded SEC snapshot even if stale.
      if (cachedOk) {
        try { return { data: readFixture(cacheFile), provider: 'sec-cache', path: cacheFile } } catch { /* ignore corrupt cache */ }
      }
    }
  }

  if (provider === 'auto') {
    throw new Error(
      `no statements source for ${ticker}: no fixture at ${config.sources.fixtureDir}, ` +
        `no sources.futu.command / sources.http.urlTemplate configured, and SEC XBRL unusable` +
        (errors.length ? ` (provider errors: ${errors.join('; ')})` : ''),
    )
  }
  throw new Error(`statements provider "${provider}" failed for ${ticker}: ${errors.join('; ') || 'unknown error'}`)
}

/** @param {any} config @param {string} ticker */
export function fixturePath(config, ticker) {
  const candidates = [
    path.join(config.sources.fixtureDir, `${ticker}_statements.json`),
    path.join(config.paths.statements, `${ticker}_statements.json`),
    path.join(config.paths.fixturesLegacy || config.paths.reports, 'statements', `${ticker}_statements.json`),
  ]
  return candidates.find((p) => isFile(p)) ?? null
}

function readFixture(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!data?.statements) throw new Error(`invalid statements fixture (missing statements): ${file}`)
  return data
}

async function runFutuCommand(config, code, num) {
  const template = config.sources.futu
  const args = (template.args ?? ['{code}', '{num}']).map((a) => String(a).replaceAll('{code}', code).replaceAll('{num}', String(num)))
  const { stdout, stderr } = await execFileAsync(template.command, args, {
    timeout: template.timeoutMs ?? 180000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env },
  })
  const lines = String(stdout).trim().split(/\r?\n/).filter(Boolean)
  const last = lines.at(-1) ?? ''
  let file = null
  if (isFile(last)) file = last
  else {
    const match = String(stdout).match(/([/\\][^\s"']+\.json)\s*$/m)
    if (match && isFile(match[1])) file = match[1]
  }
  if (file) return readFixture(file)
  // iagent's fetch_statements_json.py prints a JSON *summary* to stdout whose
  // `output` field is the absolute path of the statements file it wrote.
  try {
    const parsed = JSON.parse(String(stdout).trim())
    const outPath = parsed?.output ?? parsed?.path
    if (outPath && isFile(outPath)) return readFixture(outPath)
    if (parsed?.statements) return parsed
    throw new Error('summary JSON without statements or an output file')
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Error(`futu command produced no statements JSON (stderr: ${String(stderr).slice(0, 300)})`)
    }
    throw err
  }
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
