#!/usr/bin/env node
/**
 * CLI entry: build / query / segment / qa / keymetrics / download / call / ticker / sql / metrics.
 * `call` also serves the translated sibling: --translate creates it, --retranslate rebuilds it.
 * Every command writes a single JSON result to stdout; exit codes follow the CLI contract
 * (0 success, 1 failure, 2 not found/bad input).
 * @module lib/interaction/api/cli
 */
import { pathToFileURL } from 'node:url'
import { loadConfig } from '../../infra/base/config.js'
import { createStore, closeStore } from '../../infra/db/store.js'
import { build, downloadFilings, forceBuildStatements } from '../../application/orchestrator.js'
import { financialDataQuery } from '../../application/query.js'
import { financialSegmentQuery } from '../../domain/segment/service.js'
import { getStockTicker, renderTickerResults } from '../../infra/eastmoney/ticker.js'
import { filingQa } from '../../domain/filingQa/service.js'
import { keyMetrics } from '../../application/keyMetrics.js'
import { fetchFxRate } from '../../infra/fx/rate.js'
import { buildEarningsCall, forceBuildEarningsCall, queryEarningsCall } from '../../application/earningsCall.js'
import {
  get as getConfig,
  reset as resetConfig,
  set as setConfig,
  summary as configSummary
} from '../config/userConfig.js'
import { listStrategies } from '../../domain/strategy/registry.js'
import {
  listStrategiesPayload,
  queryStrategies,
  runStrategy,
  strategyDetailPayload
} from '../../application/strategy/routes.js'
import { explainStrategy } from '../../application/strategy/explain.js'
import {
  chainPayload as optionChainPayload,
  runRecommendation as runOptionRecommendation,
  runsPayload as optionRunsPayload,
  strategyCatalogPayload
} from '../../application/option/routes.js'
import {
  fieldsPayload as stockScreenFields,
  runsPayload as stockScreenRuns,
  screenPayload as stockScreenRun
} from '../../application/stockScreen/routes.js'
import { cleanupTemp } from '../../infra/base/util.js'

/**
 * Wrap a strategy facade command in the CLI's stdout/exit-code contract.
 * @param {string} name command name
 * @param {any} spec {usage, run}
 */
function strategyCommand(name, spec) {
  return async (args, config) => {
    try {
      const result = await spec.run(args, config)
      return out(result.value, result.code ?? 0)
    } catch (err) {
      return fail(1, `${name} failed: ` + String(err?.message ?? err))
    }
  }
}

// Keep the usage text in step with the registry instead of hand-listing ids.
const STRATEGY_IDS = listStrategies()
  .map((strategy) => strategy.id)
  .join('|')

/**
 * Trading-strategy commands. Flags and payloads stay with the strategy domain
 * (routes/params); this table only maps argv to the shared run envelope.
 */
export const STRATEGY_CLI_COMMANDS = {
  'strategy-list': {
    usage: 'strategy-list — 列出可回测策略与可调参数',
    run: async () => ({ value: listStrategiesPayload(), code: 0 })
  },
  'strategy-detail': {
    usage: `strategy-detail [--strategy ${STRATEGY_IDS}] — 查看单个策略的参数说明`,
    run: async (args) => ({ value: strategyDetailPayload(args.strategy ?? 'turtle'), code: 0 })
  },
  'strategy-run': {
    usage:
      'strategy-run --ticker AAPL --start 2022-01-01 --end 2024-12-31 [--capital 100000] ' +
      `[--strategy ${STRATEGY_IDS}] [--params '{"entryPeriod":20}'] [--force]`,
    run: async (args, config) => ({
      value: await runStrategy(config, {
        ticker: args.ticker,
        start: args.start,
        end: args.end,
        capital: args.capital,
        strategy: args.strategy,
        params: args.params,
        force: args.force === true || args.force === 'true',
        runId: args.runId
      }),
      code: 0
    })
  },
  'strategy-explain': {
    usage:
      'strategy-explain --ticker AAPL --date 2024-06-28 ' +
      `[--action buy|add|exit|hold] [--strategy ${STRATEGY_IDS}] [--params '{"entryPeriod":20}'] [--capital 100000] [--lookbackYears 2]`,
    run: async (args, config) => ({
      value: await explainStrategy(config, {
        ticker: args.ticker,
        date: args.date,
        action: args.action,
        strategy: args.strategy,
        params: args.params,
        capital: args.capital,
        lookbackYears: args.lookbackYears
      }),
      code: 0
    })
  },
  'strategy-query': {
    usage: 'strategy-query [--ticker AAPL] [--runId bt_0123456789abcdef] [--limit 20]',
    run: async (args, config) => ({
      value: await queryStrategies(config, { ticker: args.ticker, runId: args.runId, limit: args.limit }),
      code: 0
    })
  }
}

/**
 * Option recommendation commands. Same envelope as the strategy table: argv in,
 * one JSON object on stdout, exit code 0 on success and 1 on failure.
 */
export const OPTION_CLI_COMMANDS = {
  'option-strategies': {
    usage: 'option-strategies — 列出期权推荐策略族与参数',
    run: async (args, config) => ({ value: strategyCatalogPayload(config), code: 0 })
  },
  'option-chain': {
    usage:
      'option-chain --ticker AAPL [--expiry 2027-01-15] [--date 2026-12-31] ' +
      '[--build] [--force] [--contracts] [--quotes]',
    run: async (args, config) => ({
      value: await optionChainPayload(config, {
        ticker: args.ticker,
        expiry: args.expiry,
        date: args.date,
        build: args.build === true || args.build === 'true',
        force: args.force === true || args.force === 'true',
        contracts: args.contracts === true || args.contracts === 'true',
        quotes: args.quotes === true || args.quotes === 'true'
      }),
      code: 0
    })
  },
  'option-recommend': {
    usage:
      'option-recommend --ticker AAPL [--date 2026-12-31 --price 220 --confidence 80] ' +
      '[--capital 100000] [--strategy input|classic|all|vertical|straddle|strangle|iron_condor|butterfly] [--expiry 2027-01-15] [--force]',
    run: async (args, config) => ({
      value: await runOptionRecommendation(config, {
        ticker: args.ticker,
        date: args.date,
        price: args.price,
        confidence: args.confidence,
        capital: args.capital,
        strategy: args.strategy,
        expiry: args.expiry,
        force: args.force === true || args.force === 'true'
      }),
      code: 0
    })
  },
  'option-runs': {
    usage: 'option-runs [--ticker AAPL] [--runId opt_0123456789abcdef] [--limit 20]',
    run: async (args, config) => ({
      value: optionRunsPayload(config, { ticker: args.ticker, runId: args.runId, limit: args.limit }),
      code: 0
    })
  }
}

/**
 * Stock-screen commands. Query facade is shared with the tools/Web API; argv
 * strings for filters/sort/plan/request are parsed by `parseMaybeJson` in the
 * application layer.
 */
export const STOCK_SCREEN_CLI_COMMANDS = {
  'stock-screen': {
    usage:
      'stock-screen [--description "港股市值大于100亿"] [--market HK|US|CN] [--filters \'[...]\'] ' +
      '[--retrieve \'["simple.PE_TTM"]\'] [--sort \'[...]\'] [--plan \'{...}\'] [--request \'{...}\'] ' +
      '[--pageFrom 0] [--pageCount 50] [--all-pages] [--title "..."]',
    run: async (args, config) => {
      const value = await stockScreenRun(config, {
        description: args.description,
        market: args.market,
        filters: args.filters,
        retrieve: args.retrieve,
        sort: args.sort,
        plan: args.plan,
        request: args.request,
        pageFrom: args.pageFrom,
        pageCount: args.pageCount,
        allPages: args.allPages === true || args.allPages === 'true',
        title: args.title
      })
      return { value, code: value.ok === false ? 1 : 0 }
    }
  },
  'stock-screen-fields': {
    usage: 'stock-screen-fields [--category SimpleProperty] [--query PE] [--refresh]',
    run: async (args, config) => ({
      value: await stockScreenFields(config, {
        category: args.category,
        query: args.query,
        refresh: args.refresh === true || args.refresh === 'true'
      }),
      code: 0
    })
  },
  'stock-screen-runs': {
    usage: 'stock-screen-runs [--runId ss_0123456789abcdef] [--limit 20]',
    run: async (args, config) => ({
      value: await stockScreenRuns(config, { runId: args.runId, limit: args.limit }),
      code: 0
    })
  }
}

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
    // `--translate` / `--no-translate` override <earningsCall.translate.enabled>
    // for this run only; absent keeps the config default (off).
    const flag = (name) => args[name] === true || args[name] === 'true'
    const translate = flag('no-translate') ? false : args.translate === undefined ? undefined : args.translate !== 'false'
    const options = {
      periods: args.periods,
      startPeriod: args.start,
      endPeriod: args.end,
      translate,
      forceTranslate: args.retranslate === true || args.retranslate === 'true'
    }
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
      preferredExchanges: args.preferred
    })
    if (result.error) return fail(1, result.error)
    return out({ ...result, markdown: renderTickerResults(result.results) }, result.results.length ? 0 : 2)
  },
  async metrics(args, config) {
    const catalog = config.catalog
    const text = catalog.render(args.statement)
    return out({ statement: args.statement ?? null, text }, 0)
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
  },
  // Trading-strategy commands (list/detail/run/query): the specs above own their
  // flags and payloads; this table only adds exit-code handling.
  ...Object.fromEntries(
    Object.entries(STRATEGY_CLI_COMMANDS).map(([name, spec]) => [name, strategyCommand(name, spec)])
  ),
  // Option recommendation commands: same wrapper, same envelope.
  ...Object.fromEntries(
    Object.entries(OPTION_CLI_COMMANDS).map(([name, spec]) => [name, strategyCommand(name, spec)])
  ),
  // Stock-screen commands: same wrapper as strategy/option facades.
  ...Object.fromEntries(
    Object.entries(STOCK_SCREEN_CLI_COMMANDS).map(([name, spec]) => [name, strategyCommand(name, spec)])
  )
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
    'Commands: build, query, segment, qa, keymetrics, download, call, ticker, metrics, fx, config, sql,',
    '  strategy-list, strategy-detail, strategy-run, strategy-query, strategy-explain',
    '  option-strategies, option-chain, option-recommend, option-runs',
    '  stock-screen, stock-screen-fields, stock-screen-runs',
    '',
    'Options (common): --home <workspace>, --ticker, --company, --question, --metrics, --periods, --type,',
    '  --top-k, --types, --start, --end, --limit, --preferred, --statement, --sql,',
    '  --section, --value, --mode, --reset (config)',
    '  --codes, --build, --force, --download (keymetrics)',
    '  --mode query|build|force (call), --translate/--no-translate, --retranslate',
    '  --capital, --strategy, --params JSON, --runId, --force (strategy-run/strategy-query)',
    '  --date YYYY-MM-DD (strategy-explain, required), --action buy|add|exit|hold, --lookbackYears N',
    '  --date/--price/--confidence/--expiry (option-recommend), --contracts/--quotes (option-chain)',
    '',
    'Examples:',
    '  node lib/interaction/api/cli.js build --ticker BABA',
    '  node lib/interaction/api/cli.js query --ticker AAPL --metrics 毛利率 --periods 2025Q1,2025Q2',
    '  node lib/interaction/api/cli.js qa --question "腾讯2025财年回购了多少？" --ticker 00700',
    '  node lib/interaction/api/cli.js keymetrics --ticker BABA --build',
    '  node lib/interaction/api/cli.js call --ticker TCOM --periods 2026Q3',
    '  node lib/interaction/api/cli.js call --ticker TCOM --mode force --start 2026Q3 --end 2026Q3',
    '  node lib/interaction/api/cli.js call --ticker TCOM --periods 2026Q3 --translate',
    '  node lib/interaction/api/cli.js build --ticker BABA --home /path/to/workspace',
    '  node lib/interaction/api/cli.js config --section segment-extraction --ticker 00700',
    '  node lib/interaction/api/cli.js strategy-list',
    '  node lib/interaction/api/cli.js strategy-run --ticker AAPL --start 2022-01-01 --end 2024-12-31 --capital 100000',
    '  node lib/interaction/api/cli.js strategy-run --ticker 00700 --start 2022-01-01 --end 2024-12-31 --params \'{"entryPeriod":55}\'',
    '  node lib/interaction/api/cli.js strategy-explain --ticker AAPL --date 2023-06-15 --action buy',
    '  node lib/interaction/api/cli.js strategy-explain --ticker 00700 --date 2024-06-28 --action exit --lookbackYears 3',
    '  node lib/interaction/api/cli.js strategy-query --ticker AAPL --limit 5',
    '  node lib/interaction/api/cli.js strategy-query --runId bt_0123456789abcdef',
    '  node lib/interaction/api/cli.js option-chain --ticker AAPL --build',
    '  node lib/interaction/api/cli.js option-recommend --ticker AAPL --date 2026-12-31 --price 220 --confidence 80',
    '  node lib/interaction/api/cli.js option-recommend --ticker AAPL --strategy classic --capital 50000',
    '  node lib/interaction/api/cli.js stock-screen --description "港股市值大于100亿"',
    '  node lib/interaction/api/cli.js stock-screen --market HK --filters \'[{"type":"simple","property":"simple.PE_TTM","upper":20}]\'',
    '  node lib/interaction/api/cli.js stock-screen-fields --category SimpleProperty',
    '  node lib/interaction/api/cli.js stock-screen-runs --limit 5',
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

// Only run when invoked as a script: the module is also imported by tests (for
// STRATEGY_CLI_COMMANDS), and that must never execute a command or exit the
// host process.
const invokedAsScript = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedAsScript) {
  main()
    .then((code) => process.exit(code ?? 0))
    .catch((err) => {
      process.stdout.write(JSON.stringify({ error: String(err?.stack ?? err) }) + '\n')
      process.exit(1)
    })
}
