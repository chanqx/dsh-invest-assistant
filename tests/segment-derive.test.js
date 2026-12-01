import test from 'node:test'
import assert from 'node:assert/strict'
import {
  deriveSegmentQuarters,
  aggregateChildMetrics,
  filterSegmentPeriodTypes,
  SEGMENT_RULES
} from '../lib/domain/segment/segmentDerive.js'
import { reportNaturalPeriod } from '../lib/domain/segment/service.js'
import { canonicalFileName, dateFromFileName } from '../lib/infra/segment/engine.js'
import { loadConfig, loadExtractionConfig } from '../lib/infra/base/config.js'
import { tempHome } from './helpers/workspace.js'

test('deriveSegmentQuarters: Q3 = QTD9 - QTD6, never overwrites direct values', () => {
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025QTD6', value: 100, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025QTD9', value: 160, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q3', value: 999, ticker: 'T', segment_code: 'S' }
  ]
  const n = deriveSegmentQuarters(values)
  assert.equal(n, 0) // direct Q3 exists -> no overwrite
})

test('deriveSegmentQuarters: derives Q3 when absent and marks DERIVED/60', () => {
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025QTD6', value: 100, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025QTD9', value: 160, ticker: 'T', segment_code: 'S' }
  ]
  assert.equal(deriveSegmentQuarters(values), 1)
  const d = values.find((r) => r.fiscal_period === '2025Q3')
  assert.equal(d.value, 60)
  assert.equal(d.source, 'DERIVED')
  assert.equal(d.confidence, 60)
})

test('deriveSegmentQuarters: chain Q2/Q3/Q4 rules in order', () => {
  assert.deepEqual(SEGMENT_RULES, [
    ['Q2', 'QTD6', 'Q1'],
    ['Q3', 'QTD9', 'QTD6'],
    ['Q4', 'FY', 'QTD9']
  ])
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 40, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025QTD6', value: 100, ticker: 'T', segment_code: 'S' }
  ]
  assert.equal(deriveSegmentQuarters(values), 1)
  assert.equal(values.find((r) => r.fiscal_period === '2025Q2').value, 60)
})

test('aggregateChildMetrics: parent only when it has no direct metrics', () => {
  const segments = [
    { segment_code: 'P', parent_code: null },
    { segment_code: 'C1', parent_code: 'P' },
    { segment_code: 'C2', parent_code: 'P' }
  ]
  const values = [
    { segment_code: 'C1', metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 10, ticker: 'T' },
    { segment_code: 'C2', metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 20, ticker: 'T' }
  ]
  assert.equal(aggregateChildMetrics(segments, values), 1)
  const parent = values.find((r) => r.segment_code === 'P')
  assert.equal(parent.value, 30)
  assert.equal(parent.source, 'AGGREGATED')
})

test('filterSegmentPeriodTypes keeps Q periods, drops QTD', () => {
  const values = [{ fiscal_period: '2025Q1' }, { fiscal_period: '2025QTD6' }, { fiscal_period: 'FY2025' }]
  const out = filterSegmentPeriodTypes(values, ['Q1', 'Q2', 'Q3', 'Q4'])
  assert.equal(out.length, 2)
})

test('reportNaturalPeriod: HKEX sidecar naming', () => {
  assert.equal(reportNaturalPeriod('2026_1118_2026111800448.txt', 12), '2026Q3')
  assert.equal(reportNaturalPeriod('2023_0322_2023032200281.txt', 12), 'FY2022')
})

test('segment engine: staging rewrites legacy/EM names into <TICKER>_<date>_<TYPE>', () => {
  assert.equal(dateFromFileName('2023_0322_2023032200281.pdf'), '2023-03-22')
  assert.equal(dateFromFileName('EM_20260929_AN202609291829976701.pdf'), '2026-09-29')
  assert.equal(canonicalFileName('00700', '/x/2023_0322_2023032200281.pdf'), '00700_2023-03-22_ANNUAL.pdf')
  assert.equal(canonicalFileName('00700', '/x/EM_20260929_AN202609291829976701.pdf'), '00700_2026-09-29_QUARTERLY.pdf')
  // Already canonical names pass through untouched.
  assert.equal(canonicalFileName('BABA', '/x/BABA_2026-09-22_10-Q.html'), 'BABA_2026-09-22_10-Q.html')
})

test('config: BABA / 00700 / 03690 extraction configs load with segments', () => {
  const cfg = loadConfig({ home: tempHome() })
  for (const t of ['BABA', '00700', '03690']) {
    const c = loadExtractionConfig(cfg, t)
    assert.ok(c, t + ' config missing')
    assert.ok(c.segments.length > 0, t + ' has no segments')
  }
})
