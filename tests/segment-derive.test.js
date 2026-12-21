import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  deriveSegmentQuarters,
  deriveQuarterFromAnnual,
  fiscalYearQuarters,
  aggregateChildMetrics,
  deriveGrossProfit,
  filterSegmentPeriodTypes,
  SEGMENT_RULES
} from '../lib/domain/segment/segmentDerive.js'
import { normalizeFyeMonth } from '../lib/infra/base/util.js'
import { canonicalPeriod, reportNaturalPeriod } from '../lib/domain/segment/service.js'
import { canonicalFileName, dateFromFileName, stageFilings } from '../lib/infra/segment/engine.js'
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

test('fiscalYearQuarters: the four natural quarters of a fiscal year', () => {
  assert.deepEqual(fiscalYearQuarters(2025, 12), ['2025Q1', '2025Q2', '2025Q3', '2025Q4'])
  assert.deepEqual(fiscalYearQuarters(2025, 9), ['2024Q4', '2025Q1', '2025Q2', '2025Q3'])
  assert.deepEqual(fiscalYearQuarters(2026, 6), ['2025Q3', '2025Q4', '2026Q1', '2026Q2'])
  assert.deepEqual(fiscalYearQuarters(2026, 3), ['2025Q2', '2025Q3', '2025Q4', '2026Q1'])
  assert.deepEqual(fiscalYearQuarters(2026, 1), ['2025Q2', '2025Q3', '2025Q4', '2026Q1'])
})

test('deriveQuarterFromAnnual: December year end, Q4 = FY - Q1 - Q2 - Q3', () => {
  // GOOG shape: the 10-K segment table is labelled FY, Q4 never has its own filing.
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 77264, ticker: 'GOOG', segment_code: 'GOOGLE_SERVICES' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q2', value: 82543, ticker: 'GOOG', segment_code: 'GOOGLE_SERVICES' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q3', value: 87052, ticker: 'GOOG', segment_code: 'GOOGLE_SERVICES' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2025', value: 342721, ticker: 'GOOG', segment_code: 'GOOGLE_SERVICES' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 12), 1)
  const q4 = values.find((r) => r.fiscal_period === '2025Q4')
  assert.equal(q4.value, 95862)
  assert.equal(q4.source, 'DERIVED')
  assert.equal(q4.confidence, 60)
  assert.equal(q4.segment_code, 'GOOGLE_SERVICES')
})

test('deriveQuarterFromAnnual: June year end, Q2 = FY - Q3(prev) - Q4(prev) - Q1', () => {
  // MSFT shape: FY2026 = 2025Q3 + 2025Q4 + 2026Q1 + 2026Q2; the last quarter of the
  // fiscal year is calendar Q2, so same-year subtraction would be wrong.
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025Q3', value: 300, ticker: 'MSFT', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q4', value: 320, ticker: 'MSFT', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2026Q1', value: 340, ticker: 'MSFT', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2026', value: 1200, ticker: 'MSFT', segment_code: 'S' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 6), 1)
  const q2 = values.find((r) => r.fiscal_period === '2026Q2')
  assert.equal(q2.value, 240)
  assert.equal(q2.source, 'DERIVED')
})

test('deriveQuarterFromAnnual: September year end, Q3 = FY - Q4(prev) - Q1 - Q2', () => {
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2024Q4', value: 300, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 200, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q2', value: 210, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2025', value: 900, ticker: 'T', segment_code: 'S' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 9), 1)
  const q3 = values.find((r) => r.fiscal_period === '2025Q3')
  assert.equal(q3.value, 190)
  assert.equal(q3.source, 'DERIVED')
  assert.equal(q3.confidence, 60)
})

test('deriveQuarterFromAnnual: recovers a missing Q1 from the other three quarters', () => {
  // Tencent 00700 publishes no standalone Q1 announcement.
  const values = [
    { metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 100, ticker: '00700', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2024Q2', value: 30, ticker: '00700', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2024Q3', value: 20, ticker: '00700', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2024Q4', value: 30, ticker: '00700', segment_code: 'S' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 12), 1)
  const q1 = values.find((r) => r.fiscal_period === '2024Q1')
  assert.equal(q1.value, 20)
  assert.equal(q1.source, 'DERIVED')
})

test('deriveQuarterFromAnnual: never overwrites a reported quarter', () => {
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 200, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q2', value: 210, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q3', value: 220, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q4', value: 230, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2025', value: 860, ticker: 'T', segment_code: 'S' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 12), 0)
  assert.equal(values.find((r) => r.fiscal_period === '2025Q4').value, 230)
})

test('deriveQuarterFromAnnual: skips when more than one quarter is missing', () => {
  // Guessing an allocation is worse than leaving the gap visible.
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 200, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q3', value: 220, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2025', value: 860, ticker: 'T', segment_code: 'S' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 12), 0)
  assert.equal(values.find((r) => r.fiscal_period === '2025Q2'), undefined)
  assert.equal(values.find((r) => r.fiscal_period === '2025Q4'), undefined)
})

test('deriveQuarterFromAnnual: skips when a reported quarter of the fiscal year is missing', () => {
  // FY(y) = Q4(y-1) + Q1 + Q2 + Q3 for a September end: without Q4(y-1) the sum is short.
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 200, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q2', value: 210, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2025', value: 900, ticker: 'T', segment_code: 'S' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 9), 0)
})

test('deriveQuarterFromAnnual: replaces a quarter that is a verbatim copy of the annual total', () => {
  // AAPL shape: the 10-K segment table is labelled FY *and* Q3, so Q3 == FY.
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2024Q4', value: 26340, ticker: 'AAPL', segment_code: 'Services' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 26645, ticker: 'AAPL', segment_code: 'Services' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q2', value: 27423, ticker: 'AAPL', segment_code: 'Services' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q3', value: 109158, ticker: 'AAPL', segment_code: 'Services' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2025', value: 109158, ticker: 'AAPL', segment_code: 'Services' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 9), 1)
  const q3 = values.find((r) => r.fiscal_period === '2025Q3')
  assert.equal(q3.value, 28750)
  assert.equal(q3.source, 'DERIVED')
  assert.ok(q3.document_id.includes('duplicateOfFY'))
  assert.equal(values.find((r) => r.fiscal_period === 'FY2025').value, 109158) // FY untouched
})

test('deriveQuarterFromAnnual: drops an unre-derivable duplicate instead of the annual total', () => {
  // Earliest 10-Q: prior-year Q4 is not on file, so the bogus Q3 cannot be fixed.
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2024Q1', value: 100, ticker: 'AAPL', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2024Q2', value: 110, ticker: 'AAPL', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2024Q3', value: 900, ticker: 'AAPL', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 900, ticker: 'AAPL', segment_code: 'S' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 9), 0)
  assert.equal(values.find((r) => r.fiscal_period === '2024Q3'), undefined)
  assert.equal(values.length, 3)
})

test('deriveQuarterFromAnnual: never substitutes a same-year quarter for the prior-year one', () => {
  // With a September FY end, FY(y) = Q4(y-1) + Q1(y) + Q2(y) + Q3(y); using Q4(y)
  // instead would silently produce a wrong quarter.
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 200, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q2', value: 210, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q4', value: 280, ticker: 'T', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2025', value: 900, ticker: 'T', segment_code: 'S' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, 9), 0)
  assert.equal(values.find((r) => r.fiscal_period === '2025Q3'), undefined)
})


test('aggregateChildMetrics: parent missing metric is filled from children', () => {
  const segments = [
    { segment_code: 'P', parentCode: null },
    { segment_code: 'C1', parentCode: 'P' },
    { segment_code: 'C2', parentCode: 'P' }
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

test('aggregateChildMetrics: never overwrites a metric the parent reports directly', () => {
  const segments = [
    { segment_code: 'P', parentCode: null },
    { segment_code: 'C1', parentCode: 'P' },
    { segment_code: 'C2', parentCode: 'P' }
  ]
  const values = [
    // Parent directly reports OPERATING_INCOME but has no REVENUE row.
    { segment_code: 'P', metric_code: 'OPERATING_INCOME', fiscal_period: '2025Q1', value: 99, ticker: 'T' },
    { segment_code: 'C1', metric_code: 'OPERATING_INCOME', fiscal_period: '2025Q1', value: 10, ticker: 'T' },
    { segment_code: 'C2', metric_code: 'OPERATING_INCOME', fiscal_period: '2025Q1', value: 20, ticker: 'T' },
    { segment_code: 'C1', metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 40, ticker: 'T' },
    { segment_code: 'C2', metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 60, ticker: 'T' }
  ]
  assert.equal(aggregateChildMetrics(segments, values), 1)
  assert.equal(values.find((r) => r.segment_code === 'P' && r.metric_code === 'OPERATING_INCOME').value, 99)
  const revenue = values.find((r) => r.segment_code === 'P' && r.metric_code === 'REVENUE')
  assert.equal(revenue.value, 100)
  assert.equal(revenue.source, 'AGGREGATED')
})

test('aggregateChildMetrics: accepts snake_case parent_code from raw callers', () => {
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
  assert.equal(values.find((r) => r.segment_code === 'P').value, 30)
})

test('aggregateChildMetrics: camelCase segmentCode/parentCode from resolveHierarchy', () => {
  // The real pipeline passes segment objects shaped by resolveHierarchy (camelCase),
  // while value rows use snake_case segment_code. The parent must still be found.
  const segments = [
    { segmentCode: 'P', parentCode: null },
    { segmentCode: 'C1', parentCode: 'P' },
    { segmentCode: 'C2', parentCode: 'P' }
  ]
  const values = [
    { segment_code: 'P', metric_code: 'OPERATING_INCOME', fiscal_period: '2025Q1', value: 99, ticker: 'T' },
    { segment_code: 'C1', metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 40, ticker: 'T' },
    { segment_code: 'C2', metric_code: 'REVENUE', fiscal_period: '2025Q1', value: 60, ticker: 'T' }
  ]
  assert.equal(aggregateChildMetrics(segments, values), 1)
  assert.equal(values.find((r) => r.segment_code === 'P' && r.metric_code === 'OPERATING_INCOME').value, 99)
  const revenue = values.find((r) => r.segment_code === 'P' && r.metric_code === 'REVENUE')
  assert.equal(revenue.value, 100)
  assert.equal(revenue.source, 'AGGREGATED')
})

test('deriveGrossProfit: REVENUE - |COST_OF_REVENUE|, never overwrites reported gross profit', () => {
  const values = [
    { segment_code: 'Vehicle', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 138538, ticker: 'LI' },
    { segment_code: 'Vehicle', metric_code: 'COST_OF_REVENUE', fiscal_period: 'FY2024', value: -111121, ticker: 'LI' },
    // Cost printed positive by the issuer must give the same gross profit.
    { segment_code: 'Other', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 5921, ticker: 'LI' },
    { segment_code: 'Other', metric_code: 'COST_OF_REVENUE', fiscal_period: 'FY2024', value: 3682, ticker: 'LI' },
    // A segment with only revenue cannot produce gross profit.
    { segment_code: 'Lonely', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 10, ticker: 'LI' },
    // Reported gross profit wins over derivation.
    { segment_code: 'Reported', metric_code: 'REVENUE', fiscal_period: 'FY2024', value: 100, ticker: 'LI' },
    { segment_code: 'Reported', metric_code: 'COST_OF_REVENUE', fiscal_period: 'FY2024', value: -40, ticker: 'LI' },
    { segment_code: 'Reported', metric_code: 'GROSS_PROFIT', fiscal_period: 'FY2024', value: 61, ticker: 'LI' }
  ]
  assert.equal(deriveGrossProfit(values), 2)
  const gp = values.filter((r) => r.metric_code === 'GROSS_PROFIT')
  assert.equal(gp.length, 3)
  assert.equal(gp.find((r) => r.segment_code === 'Vehicle').value, 27417)
  assert.equal(gp.find((r) => r.segment_code === 'Other').value, 2239)
  assert.equal(gp.find((r) => r.segment_code === 'Lonely'), undefined)
  assert.equal(gp.find((r) => r.segment_code === 'Reported').value, 61)
  const derived = gp.find((r) => r.segment_code === 'Vehicle')
  assert.equal(derived.source, 'DERIVED')
  assert.equal(derived.confidence, 60)
  assert.equal(derived.unit, 'million')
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
  assert.equal(canonicalFileName('600938', '/x/CN_600938_2022-04-28_Q1_1213224983.pdf'), '600938_2022-04-28_QUARTERLY.pdf')
  // Already canonical names pass through untouched.
  assert.equal(canonicalFileName('BABA', '/x/BABA_2026-09-22_10-Q.html'), 'BABA_2026-09-22_10-Q.html')
})

test('segment engine: staging keeps the largest copy of a duplicate canonical filing', () => {
  const home = tempHome()
  const dir = path.join(home, 'filings')
  fs.mkdirSync(dir, { recursive: true })
  const small = path.join(dir, 'CN_600938_2026-03-26_ANNUAL_1.pdf')
  const large = path.join(dir, 'CN_600938_2026-03-26_ANNUAL_2.pdf')
  fs.writeFileSync(small, 'small report')
  fs.writeFileSync(large, 'complete annual report content')
  const out = stageFilings('600938', [small, large])
  try {
    assert.equal(out.staged.length, 1)
    assert.equal(out.staged[0].original, large)
    assert.equal(path.basename(out.staged[0].staged), '600938_2026-03-26_ANNUAL.pdf')
  } finally {
    fs.rmSync(out.root, { recursive: true, force: true })
  }
})

test('config: BABA / 00700 / 03690 extraction configs load with segments', () => {
  const cfg = loadConfig({ home: tempHome() })
  for (const t of ['BABA', '00700', '03690']) {
    const c = loadExtractionConfig(cfg, t)
    assert.ok(c, t + ' config missing')
    assert.ok(c.segments.length > 0, t + ' has no segments')
  }
})

test('fyeMonth fallback: empty means December, string months behave like numbers', () => {
  for (const blank of [undefined, null, '', '   ', 0, NaN]) {
    assert.equal(normalizeFyeMonth(blank), 12, 'expected 12 for ' + JSON.stringify(blank))
    // The annual rule must treat a blank year end exactly like a December one.
    assert.deepEqual(fiscalYearQuarters(2025, blank), ['2025Q1', '2025Q2', '2025Q3', '2025Q4'])
  }
  // Config values arrive as JSON strings; '6' must not leak a string concatenation.
  assert.deepEqual(fiscalYearQuarters(2026, '6'), fiscalYearQuarters(2026, 6))
  const values = [
    { metric_code: 'REVENUE', fiscal_period: '2025Q3', value: 300, ticker: 'MSFT', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2025Q4', value: 320, ticker: 'MSFT', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: '2026Q1', value: 340, ticker: 'MSFT', segment_code: 'S' },
    { metric_code: 'REVENUE', fiscal_period: 'FY2026', value: 1200, ticker: 'MSFT', segment_code: 'S' }
  ]
  assert.equal(deriveQuarterFromAnnual(values, '6'), 1)
  assert.equal(values.find((r) => r.fiscal_period === '2026Q2').value, 240)
  // Regression: '6' used to reach the month arithmetic as text and yield "2025Q18".
  assert.equal(canonicalPeriod('2025Q2', '6'), '2024Q4')
  assert.equal(canonicalPeriod('2026Q1', '6'), '2025Q3')
  assert.equal(canonicalPeriod('2025Q2', null), '2025Q2')
  assert.equal(canonicalPeriod('2025Q2', ''), '2025Q2')
})
