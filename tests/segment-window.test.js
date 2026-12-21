import test from 'node:test'
import assert from 'node:assert/strict'
import { segmentPeriodWindow, ingestSegments } from '../lib/domain/segment/service.js'

const rows = (...periods) => periods.map((fiscal_period) => ({ fiscal_period, value: 1 }))
const NOW = new Date(2026, 11, 21, 12)

test('segment window: trailing completed quarters include Q4 from the prior year', () => {
  const w = segmentPeriodWindow(rows('2026Q1', '2026Q2', '2026Q3'), { quarters: 4 }, 12, NOW)
  assert.deepEqual(w.required, ['2025Q4', '2026Q1', '2026Q2', '2026Q3'])
  assert.deepEqual(w.missing, ['2025Q4'])
})

test('segment window: an interior missing quarter triggers a targeted repair', () => {
  const w = segmentPeriodWindow(rows('2026Q1', '2026Q3'), { limit: 3 }, 12, NOW)
  assert.deepEqual(w.required, ['2026Q1', '2026Q2', '2026Q3'])
  assert.deepEqual(w.missing, ['2026Q2'])
})

test('segment window: explicit periods are exact; no option retains the old any-data rule', () => {
  assert.deepEqual(segmentPeriodWindow(rows('2026Q3'), { periods: '2026Q3,2026Q2' }, 12, NOW).missing, ['2026Q2'])
  assert.deepEqual(segmentPeriodWindow(rows('FY2025'), {}, 12, NOW), { required: [], missing: [], anchor: null })
})

test('segment window: H1/H2-only issuers are not forced into quarterly coverage', () => {
  const half = rows('2025H1', '2026H1')
  assert.deepEqual(segmentPeriodWindow(half, { quarters: 4 }, 12, NOW).missing, [])
  assert.deepEqual(segmentPeriodWindow(half, { periods: '2026H1,2026H2' }, 12, NOW).missing, ['2026H2'])
})

function fakeStore() {
  const calls = { deleted: 0, upserted: [], segments: [] }
  return {
    calls,
    getCompany: () => ({ fy_end_month: 12 }),
    transaction: (fn) => fn(),
    deleteSegmentsByTicker: () => { calls.deleted += 1 },
    upsertSegment: (seg) => calls.segments.push(seg),
    upsertSegmentValues: (_ticker, values) => calls.upserted.push(...values)
  }
}

test('ingest preserveExisting merges the repair without deleting correct stored quarters', async () => {
  const records = [{ period: '2026Q2', segmentCode: 'A', segmentName: 'A', metricCode: 'REVENUE', value: 42, currency: 'RMB' }]
  const mergeStore = fakeStore()
  const merged = await ingestSegments({ config: {}, ticker: 'LI', store: mergeStore, records, preserveExisting: true })
  assert.equal(merged.extracted, true)
  assert.equal(merged.merged, true)
  assert.equal(mergeStore.calls.deleted, 0)
  assert.equal(mergeStore.calls.upserted[0].fiscal_period, '2026Q2')
  assert.equal(mergeStore.calls.upserted[0].value, 42)
  const replaceStore = fakeStore()
  await ingestSegments({ config: {}, ticker: 'LI', store: replaceStore, records })
  assert.equal(replaceStore.calls.deleted, 1)
})
