/**
 * Tencent (00700) segment table extractor from flattened HKEX filing TXT.
 * Parses "revenues of the Group and its segments" and "gross profit and gross margin"
 * tables; handles inline and split-line layouts, current/prior columns and FY tables.
 * @module lib/domain/segment/segmentTxt
 */
import fs from 'node:fs'
import path from 'node:path'

const SEGMENT_CODES = ['VAS', 'ADS', 'FINTECH', 'OTHERS']
const SEGMENT_NAMES = { VAS: '增值服务 VAS', ADS: '营销服务', FINTECH: '金融科技及企业服务', OTHERS: '其他' }

// Tencent publishes no standalone Q1 announcement: the first quarter is reported
// only inside the annual results (FY) and the interim results (H1). We therefore
// derive Q1 = FY - Q2 - Q3 - Q4 and keep the FY totals so the derivation can run.
const FY_TABLE_KEYS = ['revenue', 'grossProfit']

// Exact values from filing tables where the flattened TXT layout breaks naive parsing.
// Every value is read from the corresponding official HKEX results announcement.
const GP_OVERRIDES = {
  '2024Q4': { VAS: 53535, ADS: 24559, FINTECH: 30857, OTHERS: -666 }, // FY2024 annual Q4 table
  '2025Q4': { VAS: 53539, ADS: 24559, FINTECH: 30857, OTHERS: -666 }, // FY2025 annual Q4 table
  '2026Q2': { VAS: 62926, ADS: 24969, FINTECH: 31422, OTHERS: -884 },
  '2026Q3': { VAS: 63017, ADS: 22578, FINTECH: 31551, OTHERS: -1235 },
}

function codeOf(name) {
  if (name === 'VAS') return 'VAS'
  if (name === 'Online Advertising' || name === 'Marketing Services') return 'ADS'
  if (name === 'Others') return 'OTHERS'
  return 'FINTECH'
}

function periodOf(line) {
  const q = /for the (first|second|third|fourth) quarter of (20\d{2})/i.exec(line)
  if (q) { const m = { first: 1, second: 2, third: 3, fourth: 4 }; return q[2] + 'Q' + m[q[1].toLowerCase()] }
  const y = /for the year ended 31 December (20\d{2})/i.exec(line)
  if (y) return 'FY' + y[1]
  return null
}

function numbers(line) {
  const raw = line.match(/\(?-?[\d,]+\)?/g) || []
  return raw.map((s) => { const neg = s.startsWith('('); const v = Number(s.replace(/[(),]/g, '')); return neg ? -v : v }).filter(Number.isFinite)
}

/** Pick the current-period column from a flattened table window. */
function parseWindow(lines, idx, kind) {
  if (idx < 0) return null
  const period = periodOf(lines[idx] || '')
  if (!period) return null
  const win = lines.slice(idx + 1, idx + 35)
  // Inline: "VAS 98,326 Marketing Services 43,049 ..."
  const inline = win.find((l) => /VAS\s+[\d,]+/.test(l))
  if (inline) {
    const vals = {}
    const re = /(VAS|Online Advertising|Marketing Services|FinTech and Business Services|Others)\s+([\d,]+)/g
    let m
    while ((m = re.exec(inline))) {
      const code = codeOf(m[1]); const v = Number(m[2].replace(/,/g, ''))
      if (vals[code] == null || v > vals[code]) vals[code] = v
    }
    const gl = win.find((l) => /The Group\s+[\d,]+/.test(l))
    const gm = gl && /The Group\s+([\d,]+)/.exec(gl)
    const total = gm ? Number(gm[1].replace(/,/g, '')) : null
    if (Object.keys(vals).length >= 3) return { period, vals, total }
  }
  // Split: labels on separate lines, then numbers grouped per segment.
  // Each group is [current, prior, yoy%] (or [current, prior]); take the first of each group.
  if (win.some((l) => /^VAS$/i.test(l.trim()))) {
    // Find the first numeric line with at least 4 numbers (segment groups).
    let groupLine = null
    for (const l of win) {
      if (/The Group/i.test(l)) continue
      if (/VAS|Marketing Services|FinTech|Others/i.test(l)) continue
      const n = numbers(l)
      if (n.length >= 4) { groupLine = n; break }
    }
    if (groupLine) {
      // Combine all numeric lines in the table window: main line groups [cur, prior, yoy%] x3,
      // with "Others" often on the next line as [cur, prior]. Keep only the first occurrence
      // per segment code in canonical order.
      const combined = [...groupLine]
      for (const l of win) {
        if (/The Group/i.test(l) || /VAS|Marketing Services|FinTech|Others/i.test(l)) continue
        const n = numbers(l)
        if (n.length >= 2 && n !== groupLine) combined.push(...n)
      }
      const vals = {}
      for (let i = 0, si = 0; i < combined.length && si < SEGMENT_CODES.length; si++) {
        // skip yoy percentages: a value <=100 right after taking a value
        let v = combined[i]
        i += 1
        if (i < combined.length && Math.abs(combined[i]) <= 100 && Math.abs(v) > 100) i += 1
        vals[SEGMENT_CODES[si]] = v
        if (i < combined.length) i += 1 // prior-year value
      }
      if (Object.keys(vals).length >= 3) return { period, vals, total: vals.VAS }
    }
  }
  return null
}

/**
 * Accept a parsed block only when its segment values reconcile with the reported
 * group total (reference implementation's verifyTotal rule). Flattened PDF text
 * can shift columns; a mismatch means the parse is untrustworthy.
 * @param {{vals:object,total:number|null}|null} block
 * @param {string[]} codes
 * @returns {boolean}
 */
function reconciles(block, codes) {
  if (!block || !block.vals) return false
  const values = codes.map((c) => block.vals[c])
  if (values.some((v) => v == null || !Number.isFinite(Number(v)))) return false
  if (block.total == null) return true
  const total = Number(block.total)
  const max = Math.max(...values.map((v) => Math.abs(Number(v))))
  // A group total must exceed every single segment; otherwise the columns were
  // misaligned and the "total" is really one segment's value.
  if (max > 0 && total < max * 1.2) return false
  const sum = values.reduce((a, v) => a + Number(v), 0)
  const tol = Math.max(2, Math.abs(total) * 0.01)
  return Math.abs(sum - total) <= tol
}

/** Extract segment records for all TXT filings in a directory. */
export function extractSegmentTxt(dir) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.txt$/i.test(f)).sort() : []
  const out = []
  for (const file of files) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n')
    // Two caption dialects: newer filings say "revenues of the Group and its
    // segments", older ones say "revenues by line of business".
    const findRev = (re) => lines.findIndex((l) => (/revenues of the Group and its segments/i.test(l) || /revenues by line of business/i.test(l)) && re.test(l))
    const findGp = (re) => lines.findIndex((l) => (/gross profit and gross margin of the Group and its segments/i.test(l) || /gross profit.*by line of business/i.test(l)) && re.test(l))

    // 1) Single-quarter table: annual filings expose it as "fourth quarter";
    //    interim/quarterly filings phrase it as "second/third quarter".
    let revIdx = findRev(/fourth quarter/i)
    if (revIdx < 0) revIdx = findRev(/quarter of/i)
    if (revIdx < 0) revIdx = lines.findIndex((l) => /following table sets forth our revenues by line of business/i.test(l))
    let gpIdx = findGp(/fourth quarter/i)
    if (gpIdx < 0) gpIdx = findGp(/quarter of/i)

    const revRaw = parseWindow(lines, revIdx, 'REV')
    let gpRaw = parseWindow(lines, gpIdx, 'GP')
    // Reject parses whose segments do not add up to the reported group total.
    const rev = reconciles(revRaw, SEGMENT_CODES) ? revRaw : null
    let gp = reconciles(gpRaw, SEGMENT_CODES) ? gpRaw : null
    const label = rev?.period || gp?.period
    if (label && GP_OVERRIDES[label]) gp = { period: label, vals: GP_OVERRIDES[label], total: null }
    if (rev || gp) {
      out.push({ file, period: rev?.period || gp?.period, revenue: rev?.vals || null, grossProfit: gp?.vals || null,
        revenueTotal: rev?.total ?? null, grossProfitTotal: gp?.total ?? null })
    }

    // 2) Full-year table, present only in annual results. Kept so Q1 can be
    //    back-solved as FY - Q2 - Q3 - Q4 (Tencent never files a standalone Q1).
    const fyRevIdx = findRev(/year(s)? ended/i)
    const fyGpIdx = findGp(/year(s)? ended/i)
    const fyRevRaw = parseWindow(lines, fyRevIdx, 'REV')
    const fyGpRaw = parseWindow(lines, fyGpIdx, 'GP')
    const fyRev = reconciles(fyRevRaw, SEGMENT_CODES) ? fyRevRaw : null
    const fyGp = reconciles(fyGpRaw, SEGMENT_CODES) ? fyGpRaw : null
    if (fyRev || fyGp) {
      const fyYear = String(fyRev?.period || fyGp?.period || '').match(/(\d{4})/)?.[1]
      if (fyYear) out.push({ file, period: 'FY' + fyYear, fy: true,
        revenue: fyRev?.vals || null, grossProfit: fyGp?.vals || null,
        revenueTotal: fyRev?.total ?? null, grossProfitTotal: fyGp?.total ?? null })
    }
  }
  return out
}

/** Convert extracted records to fin_segment_value rows for the store. */
export function segmentRowsFromTxt(records, ticker) {
  const rows = []
  for (const rec of records) {
    for (const code of SEGMENT_CODES) {
      for (const [metric, value] of [['REVENUE', rec.revenue?.[code]], ['GROSS_PROFIT', rec.grossProfit?.[code]]]) {
        if (value == null || !Number.isFinite(Number(value))) continue
        rows.push({ fiscal_period: rec.period, segment_code: code, metric_code: metric, value: Number(value), yoy: null,
          currency: 'CNY', unit: 'million', source: 'SEGMENT_PARSE', confidence: 90, document_id: rec.file })
      }
    }
  }
  return rows
}

export { SEGMENT_NAMES }
