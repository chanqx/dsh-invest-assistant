#!/usr/bin/env node
/**
 * CLI entry (design.md §4): build / query / segment / qa / download / ticker / sql / metrics.
 * Every command writes a single JSON result to stdout; exit codes follow schema.md §5
 * (0 success, 1 failure, 2 not found/bad input).
 */
import { loadConfig } from '../core/config.js'
import { Store } from '../store/db.js'
import { build } from '../processing/ingest.js'
import { financialDataQuery } from '../services/query.js'
import { financialSegmentQuery } from '../segment/segment.js'
import { getStockTicker, renderTickerResults } from '../acquisition/ticker.js'
import { download, downloadAndBuild } from '../acquisition/download.js'
import { filingQa } from '../services/qa.js'
import { runDcfWithLiveFx, fetchFxRate } from '../services/dcf.js'
import { companyProfile } from '../services/companyProfile.js'
import { cleanupTemp } from '../core/util.js'

const commands = {
  async build(args, config) {
    if (!args.ticker) return fail(2, 'build failed: ticker is required')
    const result = await build(config, args.ticker, { periods: num(args.periods), withSegments: args.segments !== false, withKeyword: args.keyword === true })
    return out(result, result.success ? 0 : 1)
  },
  async query(args, config) {
    if (!args.ticker) return fail(2, 'query failed: ticker is required')
    const result = await financialDataQuery(config, args.ticker, { metrics: args.metrics, periods: args.periods, period_type: args.type, limit: num(args.limit) })
    if (result.error) return fail(1, result.error)
    return out(result, 0)
  },
  async segment(args, config) {
    if (!args.ticker) return fail(2, 'segment failed: ticker is required')
    const result = await financialSegmentQuery(config, args.ticker, { periods: args.periods, limit: num(args.limit) })
    return out(result, result.empty && args.strict ? 2 : 0)
  },
  async qa(args, config) {
    if (!args.question) return fail(2, 'qa failed: question is required')
    const result = await filingQa(config, args.question, { ticker: args.ticker, period: args.period, top_k: num(args.top_k) })
    return out(result, result.found ? 0 : 2)
  },
  async download(args, config) {
    if (!args.ticker) return fail(2, 'download failed: ticker is required')
    const result = args.build
      ? await downloadAndBuild(config, args.ticker, { types: args.types, startYear: num(args.start), endYear: num(args.end) })
      : await download(config, args.ticker, { types: args.types, startYear: num(args.start), endYear: num(args.end) })
    return out(result, result.success ? 0 : 1)
  },
  async ticker(args, config) {
    if (!args.company) return fail(2, 'ticker failed: company is required')
    const result = await getStockTicker(config, args.company, { limit: num(args.limit) ?? 1, preferredExchanges: args.preferred, forceRefresh: args.refresh })
    if (result.error) return fail(1, result.error)
    return out({ ...result, markdown: renderTickerResults(result.results) }, result.results.length ? 0 : 2)
  },
  async metrics(args, config) {
    const catalog = config.catalog
    const text = catalog.render(args.statement)
    return out({ statement: args.statement ?? null, text }, 0)
  },
  async profile(args, config) {
    if (!args.ticker) return fail(2, 'profile failed: ticker is required')
    const result = await companyProfile(config, args.ticker, { quarter: args.quarter, quarters: num(args.quarters), years: num(args.years), year: args.year, fcfAnalysis: args.fcf !== false && args.fcf !== 'false', html: args.html === true || args.html === 'true' })
    return result.ok ? out(result, 0) : fail(1, result.error)
  },
  async dcf(args, config) {
    if (!args.ticker) return fail(2, 'dcf failed: ticker is required')
    const p = { ...args }
    if (args.interestRate !== undefined) { p.preTaxKd = args.interestRate; delete p.interestRate }
    if (args.sensitivity !== undefined) p.sensitivity = args.sensitivity !== false && args.sensitivity !== 'false'
    try {
      const result = await runDcfWithLiveFx(config, args.ticker, p)
      return out({ markdown: result.markdown, impliedPrice: result.impliedPrice, impliedPriceTrading: result.impliedPriceTrading, fxRate: result.fxRate, fxSource: result.fxSource, enterpriseValue: result.enterpriseValue, wacc: result.wacc.waccUsed, upside: result.upside }, 0)
    } catch (err) {
      return fail(1, 'dcf failed: ' + String(err?.message ?? err))
    }
  },
  async fx(args, config) {
    const r = await fetchFxRate(args.from || 'USD', args.to || 'CNY')
    return out(r ? { ...r } : { error: 'FX unavailable' }, r ? 0 : 1)
  },
  async sql(args, config) {
    if (!args.sql) return fail(2, 'sql failed: sql is required')
    const store = new Store(config.paths.db)
    try {
      const rows = store.raw(args.sql)
      return out({ rows }, 0)
    } catch (err) {
      return fail(1, 'sql failed: ' + String(err?.message ?? err))
    } finally {
      store.close()
    }
  },
}

function num(v) {
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function out(value, code) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
  return code
}

function fail(code, message) {
  process.stdout.write(JSON.stringify({ error: message }) + '\n')
  return code
}

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next
        i++
      } else args[key] = true
    } else args._.push(token)
  }
  return args
}

function help() {
  return [
    'Usage: node lib/api/cli.js <command> [options]',
    '',
    'Commands: build, query, segment, qa, download, ticker, metrics, sql',
    '',
    'Options (common): --home <workspace>, --ticker, --company, --question, --metrics, --periods, --type,',
    '  --top-k, --types, --start, --end, --limit, --preferred, --statement, --sql',
    '',
    'Examples:',
    '  node lib/api/cli.js build --ticker BABA',
    '  node lib/api/cli.js query --ticker AAPL --metrics 毛利率 --periods 2025Q1,2025Q2',
    '  node lib/api/cli.js qa --question "腾讯2025财年回购了多少？" --ticker 00700',
    '  node lib/api/cli.js build --ticker BABA --home /path/to/workspace',
    'Workspace default: ${DSH_HOME}/invest-assistant/workspace (or ~/.dsh/invest-assistant/workspace).',
  ].join('\n')
}

async function main() {
  const argv = parseArgs(process.argv.slice(2))
  const command = argv._[0]
  if (!command || command === '--help' || command === '-h' || argv.help) {
    process.stdout.write(help() + '\n')
    return 0
  }
  if (!commands[command]) {
    process.stdout.write(JSON.stringify({ error: `unknown command: ${command}` }) + '\n')
    return 2
  }
  const config = loadConfig({ home: argv.home })
  try {
    return await commands[command](argv, config)
  } finally {
    // Every CLI invocation is one task; its scratch files never persist.
    cleanupTemp(config.paths)
  }
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch((err) => {
    process.stdout.write(JSON.stringify({ error: String(err?.stack ?? err) }) + '\n')
    process.exit(1)
  })