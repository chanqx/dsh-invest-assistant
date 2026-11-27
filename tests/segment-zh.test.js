import test from 'node:test'
import assert from 'node:assert/strict'
import { extractSegmentZh, segmentRowsFromZh } from '../lib/domain/segment/segmentZh.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('Chinese segment parser extracts Meituan subsegment matrix', () => {
  const sample = [
    '下表載列2026年及2025年第二季度按分部及類型劃分的收入：',
    '核心本地商業 新業務 總計',
    '截至2026年6月30日止三個月',
    '  配送服務   26,781,224  1,049,197  27,830,421',
    '  商家服務   39,630,201  2,753,081  42,383,282',
    '截至2025年6月30日止三個月',
    '  配送服務   23,682,754  –  23,682,754',
  ].join('\n')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'segzh-'))
  const file = path.join(dir, 'EM_test.txt')
  fs.writeFileSync(file, sample)
  const recs = extractSegmentZh(file)
  assert.ok(recs.length >= 2)
  const q2 = recs.find((r) => r.period === '2026Q2')
  assert.ok(q2)
  assert.equal(q2.revenue.DELIVERY, 26781.224)
  assert.equal(q2.revenue.NEW_DELIVERY, 1049.197)
  assert.equal(q2.revenue.MERCHANT_SERVICE, 39630.201)
  const rows = segmentRowsFromZh(recs, '83690')
  assert.ok(rows.some((r) => r.segment_code === 'DELIVERY' && r.metric_code === 'REVENUE'))
  assert.ok(rows.every((r) => r.unit === 'million'))
  fs.rmSync(dir, { recursive: true, force: true })
})
