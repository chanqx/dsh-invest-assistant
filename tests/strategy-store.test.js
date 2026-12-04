/**
 * P0 storage contract: fin_kline upsert/window reads and fin_backtest_run lifecycle
 * rows. Both dialects are generated from schema.js; these tests exercise SQLite.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { createStore, closeStore } from '../lib/infra/db/store.js'

function makeConfig() {
  return loadConfig({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-store-')) })
}

function bar(date, close) {
  return {
    timeKey: `${date} 00:00:00`,
    date,
    open: close - 0.5,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1000,
    turnover: 100000,
    changeRate: 0.5,
    lastClose: close - 0.5
  }
}

test('kline: upsert is idempotent on (ticker, ktype, autype, time_key) and updates in place', async () => {
  const config = makeConfig()
  const store = createStore(config)
  try {
    store.upsertKlines('AAPL', 'US', 'K_DAY', 'QFQ', [bar('2025-01-02', 100), bar('2025-01-03', 101)])
    store.upsertKlines('AAPL', 'US', 'K_DAY', 'QFQ', [bar('2025-01-03', 105), bar('2025-01-06', 106)])

    const rows = store.listKlines('AAPL', { ktype: 'K_DAY', autype: 'QFQ' })
    assert.equal(rows.length, 3)
    assert.deepEqual(
      rows.map((r) => r.trade_date),
      ['2025-01-02', '2025-01-03', '2025-01-06']
    )
    assert.equal(rows[1].close, 105, 'overlapping bar is updated, not duplicated')
  } finally {
    await closeStore(store)
  }
})

test('kline: window query reads only the requested dates', async () => {
  const config = makeConfig()
  const store = createStore(config)
  try {
    store.upsertKlines('600519', 'CN', 'K_DAY', 'QFQ', [
      bar('2025-01-02', 10),
      bar('2025-01-03', 11),
      bar('2025-01-06', 12)
    ])
    const rows = store.listKlines('600519', { start: '2025-01-03', end: '2025-01-03' })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].trade_date, '2025-01-03')
  } finally {
    await closeStore(store)
  }
})

test('kline: stats report count and date span for cache decisions', async () => {
  const config = makeConfig()
  const store = createStore(config)
  try {
    assert.deepEqual(store.klineStats('0700.HK'), {
      count: 0,
      firstDate: null,
      lastDate: null,
      updatedAt: null
    })
    store.upsertKlines('0700.HK', 'HK', 'K_DAY', 'QFQ', [bar('2025-01-02', 300), bar('2025-01-03', 310)])
    const stats = store.klineStats('0700.HK', { ktype: 'K_DAY', autype: 'QFQ' })
    assert.equal(stats.count, 2)
    assert.equal(stats.firstDate, '2025-01-02')
    assert.equal(stats.lastDate, '2025-01-03')
    assert.ok(stats.updatedAt, 'updated_at is stamped on write')
  } finally {
    await closeStore(store)
  }
})

function run(runId, overrides = {}) {
  return {
    runId,
    ticker: 'AAPL',
    market: 'US',
    strategy: 'turtle',
    ktype: 'K_DAY',
    autype: 'QFQ',
    startDate: '2025-01-02',
    endDate: '2025-01-06',
    capital: 1000000,
    paramsJson: '{"entryPeriod":20}',
    paramsHash: 'p1',
    dataHash: 'd1',
    engineVersion: 1,
    status: 'ok',
    metricsJson: '{"totalReturnPct":1.2}',
    equityJson: '[]',
    tradesJson: '[]',
    warningsJson: '[]',
    ...overrides
  }
}

test('backtest run: upsert by run_id, read back and list newest first', async () => {
  const config = makeConfig()
  const store = createStore(config)
  try {
    store.upsertBacktestRun(run('bt_1'))
    store.upsertBacktestRun(run('bt_2'))
    // Same run id replaces the stored row (params/data unchanged by construction).
    store.upsertBacktestRun(run('bt_1', { metricsJson: '{"totalReturnPct":9.9}' }))

    const stored = store.getBacktestRun('bt_1')
    assert.equal(stored.metrics_json, '{"totalReturnPct":9.9}')
    assert.equal(stored.start_date, '2025-01-02')

    const runs = store.listBacktestRuns({ ticker: 'AAPL' })
    assert.equal(runs.length, 2)
    assert.deepEqual(
      runs.map((r) => r.run_id),
      ['bt_2', 'bt_1'],
      'newest run first'
    )
    assert.equal(store.listBacktestRuns({ ticker: 'MSFT' }).length, 0)
    assert.equal(store.getBacktestRun('missing'), null)
  } finally {
    await closeStore(store)
  }
})
