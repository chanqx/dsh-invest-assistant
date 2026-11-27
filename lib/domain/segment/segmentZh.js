/**
 * Chinese (Traditional) segment-table extractor for Eastmoney announcement TXT.
 * Handles HKEX-style SUBSEGMENT_MATRIX tables: rows are business types, columns
 * are L1 segments (核心本地商業 / 新業務) followed by a 總計 column.
 * Values are RMB thousand -> converted to million.
 * @module lib/domain/segment/segmentZh
 */
import fs from 'node:fs'
import path from 'node:path'

const ROW_SEG = [
  [/配送服務|配送服务/, ['DELIVERY', 'NEW_DELIVERY']],
  [/商家服務|商家服务/, ['MERCHANT_SERVICE', 'NEW_MERCHANT_SERVICE']],
  [/商品銷售|商品销售/, ['PRODUCT_SALES', 'NEW_PRODUCT_SALES']],
  [/其他（包括利息收入）|^其他\s/, ['OTHER', 'NEW_OTHER']],
  [/在線營銷|在线营销/, ['MARKETING', 'NEW_MARKETING']],
  [/佣金/, ['COMMISSION', 'NEW_COMMISSION']],
]

function num(text) {
  const s = String(text ?? '').trim()
  if (!/[\d]/.test(s)) return null
  const neg = /^\(.*\)$/.test(s) || s.startsWith('-')
  const m = s.replace(/[()\s,]/g, '').replace(/^-/, '')
  const v = Number(m)
  if (!Number.isFinite(v)) return null
  return (neg ? -v : v) / 1000
}

function periodOf(line) {
  let m = /截至(\d{4})年(\d{1,2})月\d{1,2}日止三個月/.exec(String(line ?? ''))
  if (m) return +m[1] + 'Q' + Math.ceil(+m[2] / 3)
  m = /截至(\d{4})年\d{1,2}月\d{1,2}日止六個月/.exec(String(line ?? ''))
  if (m) return +m[1] + 'H1'
  m = /截至(\d{4})年\d{1,2}月\d{1,2}日止年度/.exec(String(line ?? ''))
  if (m) return 'FY' + m[1]
  return null
}

function rowCodes(label) {
  for (const [re, codes] of ROW_SEG) if (re.test(label)) return codes
  return null
}

/** Merge lines that were split mid-number in the PDF text layer. */
function joinWrapped(lines) {
  const out = []
  for (const line of lines) {
    const t = String(line ?? '')
    const prev = out[out.length - 1]
    if (prev && /\d[,]$/.test(prev.trim()) && /^[\d,)]/.test(t.trim())) {
      out[out.length - 1] = prev + t.trim()
    } else {
      out.push(t)
    }
  }
  return out
}

/** Extract Chinese segment tables from one filing TXT. */
export function extractSegmentZh(file) {
  const text = fs.readFileSync(file, 'utf8')
  const lines = joinWrapped(text.split(/\r?\n/))
  const fileName = path.basename(file)
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (!/按分部及類型劃分的收入/.test(lines[i])) continue
    let columnsOk = false
    for (let k = i + 1; k < Math.min(lines.length, i + 9); k++) {
      if (/新業務|新业务/.test(lines[k])) { columnsOk = true; break }
    }
    if (!columnsOk) continue
    const byPeriod = new Map()
    let period = null
    for (let k = i + 1; k < Math.min(lines.length, i + 90); k++) {
      const line = lines[k]
      const p = periodOf(line)
      if (p) { period = p; if (!byPeriod.has(period)) byPeriod.set(period, {}); continue }
      if (!period) continue
      if (/按分部|下表載列/.test(line) && k > i + 2) break
      const trimmed = line.trim()
      const codes = rowCodes(trimmed)
      if (!codes) continue
      // Extract number tokens with their text; the LAST token is the grand total.
      const tokens = trimmed.match(/\(?-?[\d,]+\)?|–|—|-/g) ?? []
      const nums = tokens.map(num).filter((v) => v !== null)
      if (nums.length < 2) continue
      const total = nums[nums.length - 1]
      const vals = nums.slice(0, -1) // [core, new] (new may be absent)
      const bucket = byPeriod.get(period)
      const core = vals[0]
      const fresh = vals.length >= 2 ? vals[1] : (Math.abs(total - core) < 0.01 ? null : null)
      if (core != null && bucket[codes[0]] === undefined) bucket[codes[0]] = core
      if (fresh != null && bucket[codes[1]] === undefined) bucket[codes[1]] = fresh
    }
    for (const [p, revenue] of byPeriod) {
      if (Object.keys(revenue).length) out.push({ file: fileName, period: p, revenue, grossProfit: {}, operatingIncome: {} })
    }
  }
  // De-duplicate same period across YoY/QoQ tables: keep the record with more segments.
  const byKey = new Map()
  for (const rec of out) {
    const k = rec.period
    if (!byKey.has(k) || Object.keys(rec.revenue).length > Object.keys(byKey.get(k).revenue).length) byKey.set(k, rec)
  }
  return [...byKey.values()]
}

export function segmentRowsFromZh(records, ticker) {
  const rows = []
  for (const rec of records) {
    for (const [metric, map] of [['REVENUE', rec.revenue], ['GROSS_PROFIT', rec.grossProfit], ['OPERATING_INCOME', rec.operatingIncome]]) {
      for (const [seg, value] of Object.entries(map ?? {})) {
        rows.push({ fiscal_period: rec.period, segment_code: seg, metric_code: metric, value, currency: 'CNY', unit: 'million', source: 'SEGMENT_PARSE', confidence: 80, document_id: rec.file })
      }
    }
  }
  return rows
}
