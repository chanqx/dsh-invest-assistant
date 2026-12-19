/**
 * Segment quarter derivation, ported from the reference segment skill and extended
 * to fiscal years that do not start in January.
 * YTD rules: Q2 = QTD6 - Q1, Q3 = QTD9 - QTD6, Q4 = FY - QTD9.
 * Annual-total rule: one missing quarter = FY - the other three matching natural quarters.
 * Never overwrites directly extracted values; derived rows carry source=DERIVED.
 * @module lib/domain/segment/segmentDerive
 */
import { fyeEndQuarter } from '../../infra/base/util.js'

const RULES = [
  ['Q2', 'QTD6', 'Q1'],
  ['Q3', 'QTD9', 'QTD6'],
  ['Q4', 'FY', 'QTD9']
]

/**
 * The four natural calendar quarters that add up to fiscal year `fyYear`, oldest first.
 *
 * The store labels periods by natural calendar quarter (2025Q1 = Jan..Mar 2025), while
 * an annual total covers whichever four consecutive calendar quarters end at the fiscal
 * year end. A June year end therefore has FY2026 = 2025Q3 + 2025Q4 + 2026Q1 + 2026Q2.
 * @param {number|string} fyYear fiscal year label year (2025 for FY2025)
 * @param {number} [fyeMonth] fiscal year end month (1-12)
 * @returns {string[]} four period labels, oldest first
 */
export function fiscalYearQuarters(fyYear, fyeMonth = 12) {
  const endQuarter = fyeEndQuarter(fyeMonth)
  const quarters = []
  for (let offset = 3; offset >= 0; offset--) {
    let quarter = endQuarter - offset
    let year = Number(fyYear)
    while (quarter <= 0) {
      quarter += 4
      year -= 1
    }
    quarters.push(year + 'Q' + quarter)
  }
  return quarters
}

const rowKey = (metric, segment, period) => metric + '|' + (segment ?? '') + '|' + period

/**
 * Recover the one quarter of a fiscal year that has no standalone disclosure, from the
 * annual total. It is pure arithmetic, so it must not assume a December year end:
 *
 *   missing = FY(year) - sum(the other three quarters of fiscalYearQuarters(year))
 *
 * Shapes this covers: Alphabet never reports Q4 (it lives in the 10-K, whose segment
 * table the engine labels FY); Apple's Q1-Q3 detail only appears inside the Q4 10-K;
 * Tencent 00700 and other HK issuers publish no Q1 announcement; a June year end
 * (MSFT) has its last quarter in calendar Q2, i.e. Q2 = FY - 2025Q3 - 2025Q4 - 2026Q1.
 *
 * Only fires when exactly one of the four quarters is absent, so a run of missing
 * quarters is skipped rather than guessed. A "quarter" whose value is a verbatim copy of
 * the annual total (the same table ingested under two period labels) counts as missing
 * and is replaced by the derived value, flagged `duplicateOfFY`; when it cannot be
 * re-derived the row is dropped, because showing the annual total as a quarter is worse
 * than showing nothing. Reported quarters are never overwritten. Derived rows carry
 * source=DERIVED and confidence 60.
 * @param {Array<object>} values segment value rows (fin_segment_value shape)
 * @param {number} [fyeMonth] fiscal year end month (1-12)
 * @returns {number} number of derived rows added or replaced
 */
export function deriveQuarterFromAnnual(values, fyeMonth = 12) {
  const idx = new Map()
  for (const row of values) {
    if (!row.metric_code || !row.fiscal_period) continue
    idx.set(rowKey(row.metric_code, row.segment_code, row.fiscal_period), row)
  }
  const annualRows = values.filter((row) => /^FY\d{4}$/.test(row.fiscal_period || ''))
  // Periods whose bogus quarter could not be replaced and must not be persisted.
  const drop = new Set()
  const seen = new Set()
  let added = 0
  for (const fy of annualRows) {
    const year = Number(String(fy.fiscal_period).slice(2))
    const marker = rowKey(fy.metric_code, fy.segment_code, '') + year
    if (seen.has(marker)) continue
    seen.add(marker)
    if (fy.value == null) continue
    const quarters = fiscalYearQuarters(year, fyeMonth)
    const present = []
    const candidates = []
    for (const period of quarters) {
      const row = idx.get(rowKey(fy.metric_code, fy.segment_code, period))
      if (!row || row.value == null) {
        candidates.push({ period, row: row ?? null, duplicateOfFY: false })
        continue
      }
      // Same table ingested twice under two period labels: not a real quarter.
      if (Number(row.value) === Number(fy.value)) candidates.push({ period, row, duplicateOfFY: true })
      else present.push(row)
    }
    if (candidates.length === 0) continue
    if (candidates.length > 1) {
      for (const candidate of candidates) {
        if (candidate.duplicateOfFY) drop.add(rowKey(fy.metric_code, fy.segment_code, candidate.period))
      }
      continue
    }
    const target = candidates[0]
    const missing = quarters.filter((period) => period !== target.period)
    const value = Number(fy.value) - present.reduce((acc, row) => acc + Number(row.value), 0)
    const documentId = 'derived:FY' + year + '-' + missing.map((period) => period.slice(4)).join('-') + ':' +
      (fy.document_id || '')
    if (target.row) {
      target.row.value = value
      target.row.source = 'DERIVED'
      target.row.confidence = 60
      target.row.document_id = target.duplicateOfFY ? documentId + ':duplicateOfFY' : documentId
    } else {
      const derived = {
        ticker: fy.ticker,
        fiscal_period: target.period,
        segment_code: fy.segment_code,
        metric_code: fy.metric_code,
        value,
        currency: fy.currency ?? null,
        unit: 'million',
        source: 'DERIVED',
        confidence: 60,
        document_id: documentId
      }
      values.push(derived)
      idx.set(rowKey(fy.metric_code, fy.segment_code, target.period), derived)
    }
    added++
  }
  if (drop.size > 0) {
    for (let i = values.length - 1; i >= 0; i--) {
      const row = values[i]
      if (row && drop.has(rowKey(row.metric_code, row.segment_code, row.fiscal_period))) values.splice(i, 1)
    }
  }
  return added
}

/** Derive missing single-quarter segment values from YTD values in-place. */
export function deriveSegmentQuarters(values) {
  const idx = new Map()
  for (const row of values) {
    if (!row.metric_code || !row.fiscal_period) continue
    idx.set(row.metric_code + '|' + row.fiscal_period, row)
  }
  let added = 0
  for (const [targetSuffix, baseSuffix, subSuffix] of RULES) {
    for (const [, base] of [...idx]) {
      if (!base.fiscal_period.endsWith(baseSuffix)) continue
      const year = base.fiscal_period.slice(0, -baseSuffix.length)
      if (!/^\d{4}$/.test(year)) continue
      const targetPeriod = year + targetSuffix
      if (idx.has(base.metric_code + '|' + targetPeriod)) continue
      const sub = idx.get(base.metric_code + '|' + year + subSuffix)
      if (!sub || base.value == null || sub.value == null) continue
      const derived = {
        ticker: base.ticker,
        fiscal_period: targetPeriod,
        segment_code: base.segment_code,
        metric_code: base.metric_code,
        value: Number(base.value) - Number(sub.value),
        currency: base.currency ?? null,
        unit: 'million',
        source: 'DERIVED',
        confidence: 60,
        document_id: 'derived:' + (base.document_id || '') + ':' + base.fiscal_period + '-' + sub.fiscal_period
      }
      values.push(derived)
      idx.set(base.metric_code + '|' + targetPeriod, derived)
      added++
    }
  }
  return added
}

/**
 * Aggregate child metrics into a parent segment, per metric and per period.
 *
 * A parent may report some metrics directly (e.g. AMD discloses "Total Client
 * and Gaming" operating income and cost) while lacking others (revenue is only
 * present in the Client/Gaming child rows). Only the missing (metric, period)
 * cells are filled from children; direct values are never overwritten. This is
 * also the layout the Python engine's _aggregate_from_children uses, so both
 * extraction pipelines stay consistent.
 */
export function aggregateChildMetrics(segments, values) {
  const bySegment = new Map()
  const codeOf = (s) => s.segmentCode ?? s.segment_code ?? null
  for (const row of values) {
    if (!bySegment.has(row.segment_code)) bySegment.set(row.segment_code, [])
    bySegment.get(row.segment_code).push(row)
  }
  const parentOf = (s) => s.parentCode ?? s.parent_code ?? null
  let added = 0
  for (const seg of segments) {
    const segCode = codeOf(seg)
    if (!segCode) continue
    const children = segments.filter((s) => parentOf(s) === segCode)
    if (!children.length) continue
    // Keys the parent already reports directly (aggregated rows don't count) are
    // left untouched; only missing cells are summed from children.
    const ownKeys = new Set(
      (bySegment.get(segCode) || [])
        .filter((r) => r.source !== 'AGGREGATED')
        .map((r) => r.metric_code + '|' + r.fiscal_period)
    )
    const sums = new Map()
    for (const child of children) {
      const childCode = codeOf(child)
      if (!childCode) continue
      for (const row of bySegment.get(childCode) || []) {
        const key = row.metric_code + '|' + row.fiscal_period
        if (ownKeys.has(key)) continue
        const prev = sums.get(key)
        if (!prev) sums.set(key, { ...row, segment_code: segCode, value: Number(row.value || 0) })
        else if (prev.value != null && row.value != null) prev.value += Number(row.value)
      }
    }
    for (const row of sums.values()) {
      row.source = 'AGGREGATED'
      row.confidence = 70
      row.document_id = 'aggregated from children'
      values.push(row)
      added++
    }
  }
  return added
}

/**
 * Derive GROSS_PROFIT = REVENUE - |COST_OF_REVENUE| for segments whose filings disclose
 * revenue and cost of revenue but no segment-level gross profit (e.g. LI's 20-F shows
 * only one consolidated "Gross profit" line). The cost row's sign is whatever the filing
 * used — some issuers print costs positive, others in parentheses — so the absolute
 * value is subtracted; only rows with both inputs present are derived, and explicitly
 * reported gross profit is never overwritten.
 * @param {Array<object>} values segment value rows (fin_segment_value shape)
 * @returns {number} number of derived rows added
 */
export function deriveGrossProfit(values) {
  const revenue = new Map()
  const cost = new Map()
  const existing = new Set()
  for (const row of values) {
    if (!row.segment_code || !row.fiscal_period || row.value == null) continue
    const key = rowKey(row.segment_code, '', row.fiscal_period)
    if (row.metric_code === 'REVENUE') revenue.set(key, row)
    else if (row.metric_code === 'COST_OF_REVENUE') cost.set(key, row)
    else if (row.metric_code === 'GROSS_PROFIT') existing.add(key)
  }
  let added = 0
  for (const [key, rev] of revenue) {
    if (existing.has(key)) continue
    const cst = cost.get(key)
    if (!cst || cst.value == null) continue
    const value = Number(rev.value) - Math.abs(Number(cst.value))
    values.push({
      ticker: rev.ticker,
      fiscal_period: rev.fiscal_period,
      segment_code: rev.segment_code,
      metric_code: 'GROSS_PROFIT',
      value,
      currency: rev.currency ?? null,
      unit: 'million',
      source: 'DERIVED',
      confidence: 60,
      document_id: 'derived:REVENUE-|COST_OF_REVENUE|:' + (rev.document_id || '')
    })
    added++
  }
  return added
}

/**
 * Derive the second half of a fiscal year from the annual total and the first
 * half: H2(year) = FY(year) - H1(year). Issuers that only publish an interim
 * report and an annual report (most HKEX companies) never disclose H2 as a
 * standalone column, but it is the only way to cover the two most recent
 * quarters when no quarterly reports exist.
 *
 * Only fires when both inputs exist and H2 is absent, so an explicitly reported
 * half is never overwritten. Derived rows carry source=DERIVED and confidence 60.
 * @param {Array<object>} values segment value rows (fin_segment_value shape)
 * @returns {number} number of derived rows added
 */
export function deriveSegmentHalves(values) {
  const idx = new Map()
  for (const row of values) {
    if (!row.segment_code || !row.fiscal_period || row.value == null) continue
    idx.set(rowKey(row.metric_code, row.segment_code, row.fiscal_period), row)
  }
  let added = 0
  for (const [key, fy] of idx) {
    const period = fy.fiscal_period
    if (!/^FY\d{4}$/.test(period)) continue
    const year = period.slice(2)
    const h1 = idx.get(rowKey(fy.metric_code, fy.segment_code, year + 'H1'))
    if (!h1 || h1.value == null) continue
    const target = year + 'H2'
    if (idx.has(rowKey(fy.metric_code, fy.segment_code, target))) continue
    values.push({
      ticker: fy.ticker,
      fiscal_period: target,
      segment_code: fy.segment_code,
      metric_code: fy.metric_code,
      value: Number(fy.value) - Number(h1.value),
      currency: fy.currency ?? null,
      unit: 'million',
      source: 'DERIVED',
      confidence: 60,
      document_id: 'derived:FY-' + year + 'H1|:' + (fy.document_id || '')
    })
    added++
  }
  return added
}

/** Filter segment values by allowed period types (FY/Q1..Q4/H1/H2). */
export function filterSegmentPeriodTypes(values, allowed) {
  if (!allowed || allowed.length === 0) return values
  const ok = new Set(allowed.map((p) => String(p).toUpperCase()))
  return values.filter((row) => {
    const p = String(row.fiscal_period || '')
    // Reference format: 2025Q1 / 2025FY; store canonical format: FY2025 / 2025Q1.
    let suffix = null
    const m = /(FY|Q[1-4]|H[12])$/.exec(p)
    if (m) suffix = m[1]
    else {
      const fy = /^FY(\d{4})$/.exec(p)
      if (fy) suffix = 'FY'
    }
    return !suffix || ok.has(suffix)
  })
}

export const SEGMENT_RULES = RULES
