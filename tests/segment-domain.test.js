import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { createStore } from '../lib/infra/db/store.js'
import { query, build, forceBuild } from '../lib/domain/segment/service.js'

function seed(config) {
  const store = createStore(config)
  store.upsertCompany({ ticker: 'TEST', market: 'US', name: 'Test', currency: 'USD', fy_end_month: 12 })
  store.upsertSegment({ ticker: 'TEST', segmentCode: 'SEG1', segmentName: 'Segment One', parentCode: null, level: 1 })
  store.upsertSegmentValues('TEST', [
    {
      ticker: 'TEST',
      fiscal_period: '2025Q1',
      segment_code: 'SEG1',
      metric_code: 'REVENUE',
      value: 100,
      currency: 'USD',
      unit: 'million',
      source: 'SEGMENT_PARSE',
      confidence: 90
    },
    {
      ticker: 'TEST',
      fiscal_period: '2025Q2',
      segment_code: 'SEG1',
      metric_code: 'REVENUE',
      value: 110,
      currency: 'USD',
      unit: 'million',
      source: 'SEGMENT_PARSE',
      confidence: 90
    }
  ])
  store.close()
}

test('segment query reads the DB only and never extracts or downloads', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seg-q-'))
  const config = loadConfig({ home })
  seed(config)
  const result = query(config, 'TEST', { periods: '2025Q1,2025Q2' })
  assert.equal(result.ticker, 'TEST')
  assert.equal(result.empty, false)
  assert.equal(result.values.length, 2)
  assert.deepEqual(result.periods, ['2025Q1', '2025Q2'])
  assert.ok(result.message.includes('1 个分部'))
  // No filing directory exists: a query must never create one.
  assert.equal(fs.existsSync(path.join(config.paths.reports, 'TEST')), false)
})

test('segment build reuses stored segments and skips extraction', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seg-b-'))
  const config = loadConfig({ home })
  seed(config)
  const result = await build(config, 'TEST', {})
  assert.equal(result.success, true)
  assert.equal(result.skipped, true)
  assert.ok(result.message.includes('跳过构建'))
})

test('segment build without filings fails cleanly instead of throwing', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seg-b2-'))
  const config = loadConfig({ home })
  const store = createStore(config)
  store.upsertCompany({ ticker: 'NONE', market: 'US', name: 'None', currency: 'USD', fy_end_month: 12 })
  const result = await build(config, 'NONE', { store, download: false })
  store.close()
  assert.equal(result.success, false)
  assert.equal(result.values, 0)
  assert.ok(result.message.includes('分部构建失败'))
})

test('segment forceBuild bypasses the stored-data shortcut', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seg-f-'))
  const config = loadConfig({ home })
  seed(config)
  const result = await forceBuild(config, 'TEST', { download: false })
  assert.equal(result.skipped, undefined)
  assert.equal(result.success, false)
  assert.ok(result.message.includes('分部构建失败'))
})
