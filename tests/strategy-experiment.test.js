/**
 * Experiment tests: content-addressed run reuse, persistence and query, all
 * offline against a temp SQLite workspace with pre-seeded K-line bars.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { closeStore, createStore } from '../lib/infra/db/store.js'
import { build, forceBuild, query } from '../lib/domain/strategy/backtest.js'

let root
let config
let bars
let store

/** @param {Date} date */
function iso(date) {
  return date.toISOString().slice(0, 10)
}

/** Weekday daily bars with a steady uptrend. @param {number} count */
function makeBars(count) {
  const out = []
  const cursor = new Date(Date.UTC(2023, 0, 2))
  while (out.length < count) {
    const day = cursor.getUTCDay()
    if (day !== 0 && day !== 6) {
      const i = out.length
      const base = 100 * 1.002 ** i
      // A single gap-up bar gives the 20-day channel something to break, and it
      // trades 2x the volume baseline so the default 1.5x volume filter passes.
      const close = i === 25 ? base * 1.05 : base
      out.push({
        timeKey: iso(cursor),
        date: iso(cursor),
        open: close * 0.995,
        high: close * 1.01,
        low: close * 0.99,
        close,
        volume: i === 25 ? 2000000 : 1000000
      })
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return out
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'invest-strategy-'))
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

test('build runs the turtle strategy and persists a content-addressed run', async () => {
  const { start, end } = WINDOW()
  const result = await build({ ticker: 'AAPL', start, end, capital: 100000, config, store })
  assert.equal(result.cached, false)
  assert.equal(result.klineCache, 'hit')
  assert.match(result.run.runId, /^bt_[0-9a-f]{16}$/)
  assert.equal(result.run.ticker, 'AAPL')
  assert.equal(result.run.market, 'US')
  assert.equal(result.run.strategy, 'turtle')
  assert.equal(result.run.capital, 100000)
  assert.equal(result.run.bars, 40)
  assert.equal(result.run.params.entryPeriod, 20)
  assert.ok(result.run.metrics.totalReturnPct != null)
  assert.ok(result.run.equity.length === 40)
  assert.ok(Array.isArray(result.run.trades.fills))
  const stored = store.getBacktestRun(result.run.runId)
  assert.ok(stored, 'run persisted')
  assert.equal(stored.params_hash, result.run.paramsHash)
})

test('same inputs reuse the stored run; changed params create a new one', async () => {
  const { start, end } = WINDOW()
  const first = await build({ ticker: 'AAPL', start, end, capital: 100000, config, store })
  assert.equal(first.cached, true)
  const second = await build({
    ticker: 'AAPL',
    start,
    end,
    capital: 100000,
    params: { entryPeriod: 10 },
    config,
    store
  })
  assert.equal(second.cached, false)
  assert.notEqual(second.run.runId, first.run.runId)
  assert.equal(second.run.params.entryPeriod, 10)
  const listed = await query({ ticker: 'AAPL', config, store })
  assert.equal(listed.count, 2)
  assert.equal(listed.runs[0].equity, null, 'list view omits the curve')
})

test('query by runId returns the full detail and unknown ids fail', async () => {
  const { start, end } = WINDOW()
  const { run } = await build({ ticker: 'AAPL', start, end, capital: 250000, config, store })
  const detail = await query({ runId: run.runId, config, store })
  assert.equal(detail.count, 1)
  assert.equal(detail.runs[0].capital, 250000)
  assert.ok(detail.runs[0].equity.length > 0)
  assert.ok(detail.runs[0].trades.fills.length > 0)
  await assert.rejects(() => query({ runId: 'bt_missing', config, store }), /not found/)
})

test('forceBuild recomputes from a stored runId without refetching bars', async () => {
  const { start, end } = WINDOW()
  const { run } = await build({ ticker: 'AAPL', start, end, capital: 300000, config, store })
  const forced = await forceBuild({ runId: run.runId, config, store })
  assert.equal(forced.cached, false)
  assert.equal(forced.run.runId, run.runId)
  assert.equal(forced.run.capital, 300000)
  assert.deepEqual(forced.run.metrics, run.metrics)
})

test('build rejects bad windows, unknown strategies and short bar history', async () => {
  const { start, end } = WINDOW()
  await assert.rejects(() => build({ ticker: 'AAPL', strategy: 'nope', start, end, config, store }), /unknown strategy/)
  await assert.rejects(
    () => build({ ticker: 'AAPL', start: '2024-02-01', end: '2023-01-01', config, store }),
    /is after end/
  )
  // A placeholder ticker has no seeded bars, so the build must fail at the fetch.
  // Point the probe at a closed port: on a machine running OpenD the same call
  // would otherwise succeed and this assertion would depend on the host.
  const offline = {
    ...config,
    sources: { ...config.sources, futu: { ...config.sources.futu, openDPort: 1 } }
  }
  await assert.rejects(
    () => build({ ticker: 'MSFT', start, end, config: offline, store }),
    /futu|no bars|not enough bars/i
  )
  const shortWindow = { start: bars[0].date, end: bars[5].date }
  await assert.rejects(
    () => build({ ticker: 'AAPL', start: shortWindow.start, end: shortWindow.end, config, store }),
    /not enough bars/
  )
})
