/**
 * Facade tests: argument assembly, tool/CLI catalogs and the route handlers that
 * the tool, HTTP and CLI entry points share. Offline against a seeded SQLite.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { closeStore, createStore } from '../lib/infra/db/store.js'
import { assembleQueryArgs, assembleRunArgs, parseParams } from '../lib/application/strategy/params.js'
import { listStrategiesPayload, queryStrategies, runStrategy, strategyDetailPayload } from '../lib/application/strategy/routes.js'
import { STRATEGY_TOOL_SPECS } from '../lib/application/strategy/tools.js'
import { STRATEGY_CLI_COMMANDS } from '../lib/interaction/api/cli.js'

let root
let config
let bars
let store

/** @param {Date} date */
function iso(date) {
  return date.toISOString().slice(0, 10)
}

/** @param {number} count */
function makeBars(count) {
  const out = []
  const cursor = new Date(Date.UTC(2023, 0, 2))
  while (out.length < count) {
    const day = cursor.getUTCDay()
    if (day !== 0 && day !== 6) {
      const i = out.length
      const base = 100 * 1.002 ** i
      const close = i === 25 ? base * 1.05 : base
      out.push({
        timeKey: iso(cursor),
        date: iso(cursor),
        open: close * 0.995,
        high: close * 1.01,
        low: close * 0.99,
        close,
        volume: 1000000
      })
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return out
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'invest-strategy-facade-'))
  config = {
    paths: { db: join(root, 'fin.db') },
    storage: { medium: 'sqlite' },
    sources: { futu: { enabled: false, openDHost: '127.0.0.1', openDPort: 11111 } },
    strategy: {
      kline: { ktype: 'K_DAY', autype: 'QFQ', maxCount: 1000, pageDelayMs: 0, maxAgeDays: 7, maxWindowYears: 20 },
      backtest: {
        defaultCapital: 1000000,
        fillModel: 'next_open',
        commissionBps: 3,
        minCommission: 0,
        slippageBps: 2,
        stampDutyBps: { CN: 5, HK: 0, US: 0 },
        riskFreeRatePct: 2,
        tradingDaysPerYear: 252,
        lotSize: { US: 1, HK: 100, CN: 100 }
      }
    }
  }
  bars = makeBars(40)
  store = createStore(config)
  store.upsertKlines('AAPL', 'US', 'K_DAY', 'QFQ', bars)
})

after(() => {
  closeStore(store)
  rmSync(root, { recursive: true, force: true })
})

const WINDOW = () => ({ start: bars[0].date, end: bars.at(-1).date })

test('argument assembly validates the run and query contracts', () => {
  const args = assembleRunArgs({ ticker: 'AAPL', start: '2022-01-01', end: '2024-12-31', capital: '100000' })
  assert.equal(args.ticker, 'AAPL')
  assert.equal(args.strategy, 'turtle')
  assert.equal(args.capital, 100000)
  assert.deepEqual(args.params, {})
  assert.throws(() => assembleRunArgs({ start: '2022-01-01', end: '2024-12-31' }), /ticker is required/)
  assert.throws(() => assembleRunArgs({ ticker: 'AAPL', start: '2022-01-01' }), /start and end are required/)
  assert.throws(() => assembleRunArgs({ ticker: 'AAPL', start: 'x', end: 'y', capital: 0 }), /capital must be a positive number/)
  assert.throws(() => parseParams('{bad json'), /params must be valid JSON/)
  assert.deepEqual(parseParams('{"entryPeriod":10}'), { entryPeriod: 10 })
  assert.throws(() => parseParams('"just a string"'), /params must be a JSON object/)
  assert.throws(() => assembleQueryArgs({}), /ticker or runId is required/)
  assert.equal(assembleQueryArgs({ ticker: 'AAPL', limit: '500' }).limit, 200)
})

test('tool and CLI catalogs expose the same four operations', () => {
  assert.deepEqual(
    STRATEGY_TOOL_SPECS.map((spec) => spec.name).sort(),
    ['invest_strategy_detail', 'invest_strategy_list', 'invest_strategy_query', 'invest_strategy_run']
  )
  assert.deepEqual(Object.keys(STRATEGY_CLI_COMMANDS).sort(), [
    'strategy-detail',
    'strategy-list',
    'strategy-query',
    'strategy-run'
  ])
  const catalog = listStrategiesPayload()
  assert.equal(catalog.ok, true)
  assert.equal(catalog.strategies[0].id, 'turtle')
  assert.ok(catalog.strategies[0].paramSpecs.length >= 10)
  assert.equal(strategyDetailPayload('turtle').strategy.name, '海龟交易法')
})

test('routes run, reuse and query through the experiment layer', async () => {
  const { start, end } = WINDOW()
  const first = await runStrategy(config, { ticker: 'AAPL', start, end, capital: 100000 })
  assert.equal(first.ok, true)
  assert.equal(first.cached, false)
  assert.equal(first.run.tradeCount, first.run.trades.roundTrips.length)
  assert.ok(first.run.metrics.totalReturnPct != null)

  const again = await runStrategy(config, { ticker: 'AAPL', start, end, capital: 100000 })
  assert.equal(again.cached, true)
  assert.equal(again.run.runId, first.run.runId)

  const byTicker = await queryStrategies(config, { ticker: 'AAPL', limit: '5' })
  assert.equal(byTicker.ok, true)
  assert.ok(byTicker.count >= 1)

  const byId = await queryStrategies(config, { runId: first.run.runId })
  assert.equal(byId.runs[0].runId, first.run.runId)
  assert.ok(Array.isArray(byId.runs[0].trades.fills))
})

test('routes accept JSON-string params and reject missing tickers', async () => {
  const { start, end } = WINDOW()
  const result = await runStrategy(config, {
    ticker: 'AAPL',
    start,
    end,
    params: '{"entryPeriod":30}',
    capital: 50000
  })
  assert.equal(result.run.params.entryPeriod, 30)
  await assert.rejects(() => runStrategy(config, {}), /ticker is required/)
  await assert.rejects(() => queryStrategies(config, {}), /ticker or runId is required/)
})
