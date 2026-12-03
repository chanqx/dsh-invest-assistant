#!/usr/bin/env node
/**
 * CLI entry: build / query / segment / qa / keymetrics / download / call / ticker / sql / metrics.
 * Every command writes a single JSON result to stdout; exit codes follow the CLI contract
 * (0 success, 1 failure, 2 not found/bad input).
 * @module lib/interaction/api/cli
 */
import { loadConfig } from '../../infra/base/config.js'
import { createStore, closeStore } from '../../infra/db/store.js'
import { build, downloadFilings, forceBuildStatements } from '../../application/orchestrator.js'
import { financialDataQuery } from '../../application/query.js'
import { financialSegmentQuery } from '../../domain/segment/service.js'
import { getStockTicker, renderTickerResults } from '../../infra/eastmoney/ticker.js'
import { filingQa } from '../../domain/filingQa/service.js'
import { keyMetrics } from '../../application/keyMetrics.js'
import { runDcfWithLiveFx, fetchFxRate } from '../../application/dcf.js'
import { buildEarningsCall, forceBuildEarningsCall, queryEarningsCall } from '../../application/earningsCall.js'
import {
  get as getConfig,
  reset as resetConfig,
  set as setConfig,
  summary as configSummary
} from '../config/userConfig.js'
import { cleanupTemp } from '../../infra/base/util.js'

const commands = {
  async build(args, config) {
    if (!args.ticker) return fail(2, 'build failed: ticker is required')
    const options = {
      periods: num(args.periods),
      startPeriod: args.start,
      endPeriod: args.end,
      withSegments: args.segments !== false,
      force: args.force === true || args.force === 'true'
    }
    try {
      const result = options.force
        ? await forceBuildStatements(config, args.ticker, options)
        : await build(config, args.ticker, options)
      return out(result, result.success ? 0 : 1)
    } catch (err) {
      return fail(1, 'build failed: ' + String(err?.message ?? err))
    }
  },
  async query(args, config) {
    if (!args.ticker) return fail(2, 'query failed: ticker is required')
    const result = await financialDataQuery(config, args.ticker, {
      metrics: args.metrics,
      periods: args.periods,
      period_type: args.type,
      limit: num(args.limit)
    })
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
    const result = await filingQa(config, args.question, {
      ticker: args.ticker,
      period: args.period,
      top_k: num(args.top_k)
    })
    return out(result, result.found ? 0 : 2)
  },

  async keymetrics(args, config) {
    if (!args.ticker) return fail(2, 'keymetrics failed: ticker is required')
    try {
      const result = await keyMetrics(config, args.ticker, {
        codes: args.codes
          ? String(args.codes)
              .split(',')
              .map((code) => code.trim())
              .filter(Boolean)
          : undefined,
        build: args.build === true || args.build === 'true',
        force: args.force === true || args.force === 'true',
        download: args.download !== false && args.download !== 'false'
      })
      if (!result.ok) return fail(1, result.error)
      return out(result.data, 0)
    } catch (err) {
      return fail(1, 'keymetrics failed: ' + String(err?.message ?? err))
    }
  },
  async download(args, config) {
    if (!args.ticker) return fail(2, 'download failed: ticker is required')
    const result = await downloadFilings(config, args.ticker, {
      types: args.types,
      startYear: num(args.start),
      endYear: num(args.end),
      source: args.source,
      build: args.build === true || args.build === 'true'
    })
    return out(result, result.success ? 0 : 1)
  },
  async call(args, config) {
    if (!args.ticker) return fail(2, 'call failed: ticker is required')
    const mode = String(args.mode ?? (args.force === true || args.force === 'true' ? 'force' : 'build')).toLowerCase()
    const options = { periods: args.periods, startPeriod: args.start, endPeriod: args.end }
    if (mode === 'query') return out(queryEarningsCall(config, args.ticker, { period: args.periods }), 0)
    try {
      const result =
        mode === 'force'
          ? await forceBuildEarningsCall(config, args.ticker, options)
          : await buildEarningsCall(config, args.ticker, options)
      return out(result, result.success ? 0 : 1)
    } catch (err) {
      return fail(1, 'call failed: ' + String(err?.message ?? err))
    }
  },
  async ticker(args, config) {
    if (!args.company) return fail(2, 'ticker failed: company is required')
    const result = await getStockTicker(config, args.company, {
      limit: num(args.limit) ?? 1,
      preferredExchanges: args.preferred,
      forceRefresh: args.refresh
    })
    if (result.error) return fail(1, result.error)
    return out({ ...result, markdown: renderTickerResults(result.results) }, result.results.length ? 0 : 2)
  },
  async metrics(args, config) {
    const catalog = config.catalog
    const text = catalog.render(args.statement)
    return out({ statement: args.statement ?? null, text }, 0)
  },
  async dcf(args, config) {
    if (!args.ticker) return fail(2, 'dcf failed: ticker is required')
    const p = { ...args }
    if (args.interestRate !== undefined) {
      p.preTaxKd = args.interestRate
      delete p.interestRate
    }
    if (args.sensitivity !== undefined) p.sensitivity = args.sensitivity !== false && args.sensitivity !== 'false'
    try {
      const result = await runDcfWithLiveFx(config, args.ticker, p)
      return out(
        {
          markdown: result.markdown,
          impliedPrice: result.impliedPrice,
          impliedPriceTrading: result.impliedPriceTrading,
          fxRate: result.fxRate,
          fxSource: result.fxSource,
          enterpriseValue: result.enterpriseValue,
          wacc: result.wacc.waccUsed,
          upside: result.upside
        },
        0
      )
    } catch (err) {
      return fail(1, 'dcf failed: ' + String(err?.message ?? err))
    }
  },
  async fx(args, config) {
    const r = await fetchFxRate(args.from || 'USD', args.to || 'CNY')
    return out(r ? { ...r } : { error: 'FX unavailable' }, r ? 0 : 1)
  },
  async config(args, config) {
    const section = args.section
    if (args.reset === true || args.reset === 'true') {
      if (!section) return fail(2, 'config failed: --section is required with --reset')
      return out(resetConfig(config, { section, ticker: args.ticker }), 0)
    }
    if (!section) return out(configSummary(config, { ticker: args.ticker }), 0)
    if (args.value === undefined) {
      return out(getConfig(config, { section, ticker: args.ticker }), 0)
    }
    const payload = parseJson(args.value)
    if (payload === undefined) return fail(2, 'config failed: --value must be valid JSON')
    const info = setConfig(config, {
      section,
      ticker: args.ticker,
      value: payload,
      mode: args.mode === 'replace' ? 'replace' : 'merge'
    })
    return out(info, info.ok ? 0 : 1)
  },
  async sql(args, config) {
    if (!args.sql) return fail(2, 'sql failed: sql is required')
    const store = createStore(config)
    try {
      const rows = await store.raw(args.sql)
      return out({ rows }, 0)
    } catch (err) {
      return fail(1, 'sql failed: ' + String(err?.message ?? err))
    } finally {
      await closeStore(store)
    }
  }
}

/** Parse a --value payload; a bare string is accepted as a JSON string. */
function parseJson(text) {
  if (typeof text !== 'string') return text
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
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
    'Usage: node lib/interaction/api/cli.js <command> [options]',
    '',
    'Commands: build, query, segment, qa, keymetrics, download, call, ticker, metrics, dcf, fx, config, sql',
    '',
    'Options (common): --home <workspace>, --ticker, --company, --question, --metrics, --periods, --type,',
    '  --top-k, --types, --start, --end, --limit, --preferred, --statement, --sql,',
    '  --section, --value, --mode, --reset (config)',
    '  --codes, --build, --force, --download (keymetrics)',
    '  --mode query|build|force (call)',
    '',
    'Examples:',
    '  node lib/interaction/api/cli.js build --ticker BABA',
    '  node lib/interaction/api/cli.js query --ticker AAPL --metrics 毛利率 --periods 2025Q1,2025Q2',
    '  node lib/interaction/api/cli.js qa --question "腾讯2025财年回购了多少？" --ticker 00700',
    '  node lib/interaction/api/cli.js keymetrics --ticker BABA --build',
    '  node lib/interaction/api/cli.js call --ticker TCOM --periods 2026Q3',
    '  node lib/interaction/api/cli.js call --ticker TCOM --mode force --start 2026Q3 --end 2026Q3',
    '  node lib/interaction/api/cli.js build --ticker BABA --home /path/to/workspace',
    '  node lib/interaction/api/cli.js config --section segment-extraction --ticker 00700',
    'Workspace default: ${DSH_HOME}/invest-assistant/workspace (or ~/.dsh/invest-assistant/workspace).'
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
