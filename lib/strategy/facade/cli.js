/**
 * Trading-strategy facade (RANK 1): CLI command specs.
 *
 * Spread into the interaction CLI's `commands` table so the strategy domain owns
 * its flags and payloads while `cli.js` keeps argv parsing and exit codes.
 * @module lib/strategy/facade/cli
 */
import { listStrategies } from '../engine/registry.js'
import { listStrategiesPayload, queryStrategies, runStrategy, strategyDetailPayload } from './routes.js'

const out = (value) => ({ value, code: 0 })

// Keep the usage text in step with the registry instead of hand-listing ids.
const STRATEGY_IDS = listStrategies()
  .map((strategy) => strategy.id)
  .join('|')

export const STRATEGY_CLI_COMMANDS = {
  'strategy-list': {
    usage: 'strategy-list — 列出可回测策略与可调参数',
    run: async () => out(listStrategiesPayload())
  },
  'strategy-detail': {
    usage: `strategy-detail [--strategy ${STRATEGY_IDS}] — 查看单个策略的参数说明`,
    run: async (args) => out(strategyDetailPayload(args.strategy ?? 'turtle'))
  },
  'strategy-run': {
    usage:
      'strategy-run --ticker AAPL --start 2022-01-01 --end 2024-12-31 [--capital 100000] ' +
      `[--strategy ${STRATEGY_IDS}] [--params '{"entryPeriod":20}'] [--force]`,
    run: async (args, config) =>
      out(
        await runStrategy(config, {
          ticker: args.ticker,
          start: args.start,
          end: args.end,
          capital: args.capital,
          strategy: args.strategy,
          params: args.params,
          force: args.force === true || args.force === 'true',
          runId: args.runId
        })
      )
  },
  'strategy-query': {
    usage: 'strategy-query [--ticker AAPL] [--runId bt_0123456789abcdef] [--limit 20]',
    run: async (args, config) =>
      out(await queryStrategies(config, { ticker: args.ticker, runId: args.runId, limit: args.limit }))
  }
}
