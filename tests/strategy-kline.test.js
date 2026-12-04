/**
 * P1 infra: K-line window validation, cache decision, bar normalization, and the
 * cached read path (no OpenD needed).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { createStore, closeStore } from '../lib/infra/db/store.js'
import { assertWindow, cacheUsable, normalizeBars, loadKline, klineSettings } from '../lib/strategy/infra/kline.js'

function makeConfig() {
  return loadConfig({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-kline-')) })
}

function bar(date, close = 100) {
  return { timeKey: `${date} 00:00:00`, date, open: close, high: close + 1, low: close - 1, close }
}

test('window: valid window passes and impossible dates are rejected', () => {
  assert.deepEqual(assertWindow('2025-01-02', '2025-03-31', 20), { start: '2025-01-02', end: '2025-03-31' })
  assert.throws(() => assertWindow('2025-01-05', '2025-01-02', 20), /after end/)
  assert.throws(() => assertWindow('2025-02-30', '2025-03-02', 20), /real date/)
  assert.throws(() => assertWindow('2025/01/02', '2025-01-03', 20), /YYYY-MM-DD/)
  assert.throws(() => assertWindow('2000-01-01', '2025-01-01', 20), /max 20/)
})

test('cache: fresh and covered is usable; gaps or staleness are not', () => {
  const fresh = { count: 300, firstDate: '2024-01-02', lastDate: '2025-01-10', updatedAt: new Date().toISOString() }
  assert.equal(cacheUsable(fresh, '2024-01-02', '2025-01-10', 7), true)
  // Window edge on a weekend/holiday: slack keeps the cache usable.
  assert.equal(cacheUsable(fresh, '2024-01-06', '2025-01-12', 7), true)
  assert.equal(cacheUsable(fresh, '2024-01-02', '2025-06-01', 7), false, 'end not covered')
  assert.equal(cacheUsable(fresh, '2023-06-01', '2025-01-10', 7), false, 'start not covered')
  assert.equal(cacheUsable({ ...fresh, updatedAt: '2020-01-01 00:00:00' }, '2024-01-02', '2025-01-10', 7), false)
  assert.equal(cacheUsable({ count: 0, firstDate: null, lastDate: null, updatedAt: null }, '2024-01-02', '2025-01-10', 7), false)
})

test('bars: normalization sorts, deduplicates and drops unusable rows', () => {
  const bars = normalizeBars([
    { timeKey: '2025-01-06 00:00:00', date: '2025-01-06', open: 10, high: 11, low: 9, close: 10 },
    { timeKey: '2025-01-02 00:00:00', date: '2025-01-02', open: 8, high: 9, low: 7, close: 8 },
    { timeKey: '2025-01-02 00:00:00', date: '2025-01-02', open: 8, high: 9, low: 7, close: 8.5 },
    { timeKey: '2025-01-03 00:00:00', date: '2025-01-03', open: 9, high: 10, low: 8, close: Number.NaN }
  ])
  assert.deepEqual(
    bars.map((b) => b.date),
    ['2025-01-02', '2025-01-06']
  )
  assert.equal(bars[0].close, 8.5, 'later duplicate wins')
})

test('loadKline: a fresh stored window is served from the database without OpenD', async () => {
  const config = makeConfig()
  const settings = klineSettings(config)
  const store = createStore(config)
  try {
    store.upsertKlines('AAPL', 'US', settings.ktype, settings.autype, [
      bar('2025-01-02', 100),
      bar('2025-01-03', 101),
      bar('2025-01-06', 102)
    ])
  } finally {
    await closeStore(store)
  }
  const result = await loadKline({ ticker: 'AAPL', start: '2025-01-02', end: '2025-01-06', config })
  assert.equal(result.cache, 'hit')
  assert.equal(result.market, 'US')
  assert.deepEqual(
    result.bars.map((b) => b.date),
    ['2025-01-02', '2025-01-03', '2025-01-06']
  )
  assert.equal(result.fetched, 0)
})
