/**
 * YTD -> single-quarter derivation, ported from the reference segment skill.
 * Rules: Q2 = QTD6 - Q1, Q3 = QTD9 - QTD6, Q4 = FY - QTD9.
 * Never overwrites directly extracted values; derived rows carry source=DERIVED.
 * @module lib/domain/segment/segmentDerive
 */

const RULES = [
  ['Q2', 'QTD6', 'Q1'],
  ['Q3', 'QTD9', 'QTD6'],
  ['Q4', 'FY', 'QTD9']
]

/**
 * Some issuers (Tencent 00700, HK annual/H1 reporting) never publish a standalone
 * Q1 announcement: the first quarter appears only inside the annual and interim
 * results. Those companies have all three later quarters plus a full-year total,
 * so Q1 is recovered as FY - Q2 - Q3 - Q4.
 *
 * Derived rows carry source=DERIVED and confidence 60, and never overwrite a
 * directly reported value.
 * @param {Array<object>} values segment value rows (fin_segment_value shape)
 * @returns {number} number of derived rows added
 */
export function deriveMissingFirstQuarter(values) {
  const idx = new Map()
  for (const row of values) {
    if (!row.metric_code || !row.fiscal_period) continue
    idx.set(row.metric_code + '|' + row.segment_code + '|' + row.fiscal_period, row)
  }
  const years = new Set()
  for (const row of values) {
    const m = /^FY(\d{4})$/.exec(row.fiscal_period || '')
    if (m) years.add(m[1])
  }
  let added = 0
  for (const year of years) {
    const q1 = year + 'Q1'
    const parts = [q1, year + 'Q2', year + 'Q3', year + 'Q4']
    // Collect every (metric, segment) pair that has an FY total.
    const keys = new Set()
    for (const row of values) {
      if (row.fiscal_period === 'FY' + year) keys.add(row.metric_code + '|' + row.segment_code)
    }
    for (const key of keys) {
      if (idx.has(key + '|' + q1)) continue // never overwrite a reported Q1
      const fy = idx.get(key + '|FY' + year)
      if (!fy || fy.value == null) continue
      const quarters = ['Q2', 'Q3', 'Q4'].map((q) => idx.get(key + '|' + year + q))
      if (quarters.some((r) => !r || r.value == null)) continue
      const sum = quarters.reduce((acc, r) => acc + Number(r.value), 0)
      const derived = {
        ticker: fy.ticker,
        fiscal_period: q1,
        segment_code: fy.segment_code,
        metric_code: fy.metric_code,
        value: Number(fy.value) - sum,
        currency: fy.currency ?? null,
        unit: 'million',
        source: 'DERIVED',
        confidence: 60,
        document_id: 'derived:FY' + year + '-Q234:' + (fy.document_id || '')
      }
      values.push(derived)
      idx.set(key + '|' + q1, derived)
      added++
    }
    void parts
  }
  return added
}

/**
 * Issuers whose third calendar quarter has no standalone quarterly filing (Apple
 * AAPL: the fiscal Q1-Q3 detail is only in the Q4 10-K, whose segment table the
 * engine labels FY) can still recover Q3 from the annual total:
 *
 *   Q3(y) = FY(y) - Q4(y-1) - Q1(y) - Q2(y)
 *
 * With a September fiscal year end, FY(y) spans Oct(y-1)..Sep(y), so calendar Q3
 * (Jul..Sep of y) is that fiscal year's last quarter and falls out of the total
 * once the three earlier calendar quarters are removed.
 *
 * Only fills a missing Q3. A reported Q3 is kept unless it is a verbatim copy of
 * the annual total (the same table ingested twice under two period labels) — that
 * duplicate is replaced by the derived value and marked with `duplicateOfFY`.
 * When the duplicate cannot be re-derived (the prior-year Q4 is not on file), the
 * row is dropped: showing the annual total as a quarter is worse than showing
 * nothing.
 * Derived rows carry source=DERIVED and confidence 60.
 * @param {Array<object>} values segment value rows (fin_segment_value shape)
 * @returns {number} number of derived rows added or replaced
 */
export function deriveAnnualClampedQuarter(values) {
  const idx = new Map()
  const keyOf = (metric, segment, period) => `${metric}|${segment ?? ''}|${period}`
  for (const row of values) {
    if (!row.metric_code || !row.fiscal_period) continue
    idx.set(keyOf(row.metric_code, row.segment_code, row.fiscal_period), row)
  }
  const annualRows = values.filter((row) => /^FY\d{4}$/.test(row.fiscal_period || ''))
  // Periods whose bogus Q3 could not be replaced and must not be persisted.
  const drop = new Set()
  let added = 0
  for (const fy of annualRows) {
    const year = Number(fy.fiscal_period.slice(2))
    if (fy.value == null) continue
    const targetPeriod = year + 'Q3'
    const existing = idx.get(keyOf(fy.metric_code, fy.segment_code, targetPeriod))
    const duplicated = existing != null && Number(existing.value) === Number(fy.value)
    // A reported Q3 that differs from the annual total is real data — keep it.
    if (existing && !duplicated) continue
    const parts = [(year - 1) + 'Q4', year + 'Q1', year + 'Q2'].map((p) =>
      idx.get(keyOf(fy.metric_code, fy.segment_code, p))
    )
    if (parts.some((r) => !r || r.value == null)) {
      if (duplicated) drop.add(keyOf(fy.metric_code, fy.segment_code, targetPeriod))
      continue
    }
    const value = Number(fy.value) - parts.reduce((acc, r) => acc + Number(r.value), 0)
    const documentId = 'derived:FY' + year + '-Q4prev-Q1-Q2:' + (fy.document_id || '')
    if (existing) {
      existing.value = value
      existing.source = 'DERIVED'
      existing.confidence = 60
      existing.document_id = documentId + ':duplicateOfFY'
    } else {
      const derived = {
        ticker: fy.ticker,
        fiscal_period: targetPeriod,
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
      idx.set(keyOf(fy.metric_code, fy.segment_code, targetPeriod), derived)
    }
    added++
  }
  if (drop.size > 0) {
    for (const key of drop) idx.delete(key)
    for (let i = values.length - 1; i >= 0; i--) {
      const row = values[i]
      if (row && drop.has(keyOf(row.metric_code, row.segment_code, row.fiscal_period))) values.splice(i, 1)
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

/** Aggregate L1 metrics from children only when the parent has no direct metric. */
export function aggregateChildMetrics(segments, values) {
  const bySegment = new Map()
  for (const row of values) {
    if (!bySegment.has(row.segment_code)) bySegment.set(row.segment_code, [])
    bySegment.get(row.segment_code).push(row)
  }
  let added = 0
  for (const seg of segments) {
    const own = (bySegment.get(seg.segment_code) || []).filter((r) => r.source !== 'AGGREGATED')
    if (own.length > 0) continue
    const children = segments.filter((s) => s.parent_code === seg.segment_code)
    if (!children.length) continue
    const sums = new Map()
    for (const child of children) {
      for (const row of bySegment.get(child.segment_code) || []) {
        const key = row.metric_code + '|' + row.fiscal_period
        const prev = sums.get(key)
        if (!prev) sums.set(key, { ...row, segment_code: seg.segment_code, value: Number(row.value || 0) })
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
