import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { SqliteStore } from '../lib/infra/db/store.js'
import {
  canonicalPeriod,
  toFiscalLabel,
  extractSegments,
  ingestSegments,
  resolveHierarchy,
  filterReportsByPeriods,
  reportNaturalPeriod,
  financialSegmentQuery
} from '../lib/domain/segment/service.js'

test('canonicalPeriod converts fiscal labels to natural-year labels', () => {
  assert.equal(canonicalPeriod('2027Q1', 3), '2026Q2')
  assert.equal(canonicalPeriod('2026Q4', 3), '2026Q1')
  assert.equal(canonicalPeriod('FY2026', 3), 'FY2026')
  assert.equal(canonicalPeriod('2025Q3', 12), '2025Q3')
  assert.equal(canonicalPeriod('2026H1', 12), '2026H1')
  assert.equal(canonicalPeriod('bogus', 12), null)
})

test('toFiscalLabel inverts canonicalPeriod for fye=3', () => {
  // fye=3: the quarter ending June 2026 is fiscal 2027 Q1 (BABA convention).
  assert.equal(toFiscalLabel('2026Q2', 3), '2027Q1')
  assert.equal(canonicalPeriod(toFiscalLabel('2026Q2', 3), 3), '2026Q2')
  assert.equal(toFiscalLabel('2026Q1', 3), '2026Q4')
  assert.equal(toFiscalLabel('2025Q2', 3), '2026Q1')
})

test('ingest canonicalizes periods, merges hierarchy and renders a segment table', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seg-'))
  const config = loadConfig({ home })
  const store = new SqliteStore(config.paths.db)
  const records = [
    {
      segmentCode: 'PARENT',
      segmentName: 'Parent',
      level: 1,
      parentSegmentCode: null,
      period: '2026Q1',
      metricCode: 'REVENUE',
      value: 1000,
      currency: 'RMB',
      confidenceScore: 80
    },
    {
      segmentCode: 'CHILD',
      segmentName: 'Child',
      level: 2,
      parentSegmentCode: 'PARENT',
      period: '2026Q1',
      metricCode: 'REVENUE',
      value: 600,
      currency: 'RMB',
      confidenceScore: 80
    },
    {
      segmentCode: 'CHILD',
      segmentName: 'Child',
      level: 2,
      parentSegmentCode: 'PARENT',
      period: '2026Q1',
      metricCode: 'OPERATING_INCOME',
      value: 120,
      currency: 'RMB',
      confidenceScore: 80
    },
    {
      segmentCode: 'CHILD',
      segmentName: 'Child',
      level: 2,
      parentSegmentCode: 'PARENT',
      period: '2025Q1',
      metricCode: 'REVENUE',
      value: 500,
      currency: 'RMB',
      confidenceScore: 80
    }
  ]
  store.upsertCompany({ ticker: 'BABA', market: 'US', currency: 'RMB', fy_end_month: 3 })
  const result = await ingestSegments({ config, ticker: 'BABA', store, records })
  assert.equal(result.extracted, true)
  assert.equal(result.segments, 2)
  const segments = store.listSegments('BABA')
  assert.deepEqual(
    segments.map((s) => s.segment_code),
    ['PARENT', 'CHILD']
  )
  assert.equal(segments[1].level, 2)
  const values = store.listSegmentValues('BABA')
  assert.ok(values.some((v) => v.fiscal_period === '2025Q2' && v.segment_code === 'CHILD'))
  const query = await financialSegmentQuery(config, 'BABA', { store })
  assert.ok(query.markdown.includes('2025Q2'), query.markdown)
  assert.ok(query.markdown.includes('营业利润率'), query.markdown)
  store.close()
})

test('resolveHierarchy adds missing parents and breaks cycles', () => {
  const map = new Map([
    ['A', { ticker: 'X', segmentCode: 'A', segmentName: 'A', parentCode: 'B', level: 2 }],
    ['B', { ticker: 'X', segmentCode: 'B', segmentName: 'B', parentCode: 'A', level: 1 }],
    ['C', { ticker: 'X', segmentCode: 'C', segmentName: 'C', parentCode: 'MISSING', level: 2 }]
  ])
  const warnings = []
  const ordered = resolveHierarchy(
    map,
    new Map([
      ['A', 0],
      ['B', 1],
      ['C', 2]
    ]),
    warnings
  )
  assert.ok(warnings.length >= 2)
  assert.ok(ordered.every((s) => s.parentCode !== s.segmentCode))
  assert.ok(ordered.some((s) => s.segmentCode === 'MISSING'))
})

test('report file period filtering honors comparisons and annual fallback', () => {
  assert.equal(reportNaturalPeriod('BABA_20250515_6-K.htm', 3), '2025Q1')
  assert.equal(reportNaturalPeriod('BABA_20240514_20-F.htm', 3), 'FY2024')
  const files = ['BABA_20240514_20-F.htm', 'BABA_20250515_6-K.htm']
  // Direct period matches
  assert.deepEqual(filterReportsByPeriods(files, ['FY2024'], 3), ['BABA_20240514_20-F.htm'])
  assert.deepEqual(filterReportsByPeriods(files, ['2025Q1'], 3), ['BABA_20250515_6-K.htm'])
  // 2024Q1 has no own filing: the 2025Q1 filing's prior-year comparison column
  // and the FY2024 annual (fiscal year-end quarter = Q1 for fye=3) both apply.
  assert.deepEqual(filterReportsByPeriods(files, ['2024Q1'], 3), files)
})
