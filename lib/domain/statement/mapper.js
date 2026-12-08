/**
 * Deterministic mapping layer: source statements JSON -> standard
 * metric rows. Pure functions only; no IO.
 *
 * Steps: field mapping (multi-field sum) -> natural-year period labels ->
 * period-type classification -> cumulative differencing -> derived metrics ->
 * YoY/QoQ.
 * @module lib/domain/statement/mapper
 */
import {
  DEFAULT_CURRENCY,
  fiscalSlot,
  naturalLabel,
  parsePeriod,
  percentChange,
  quarterOfDate,
  round,
  yearAgo,
  previousQuarter
} from '../../infra/base/util.js'

const STATEMENTS = ['income', 'balance', 'cashflow']

/**
 * Exchange-level market codes (SH/SZ/BJ) are what the futu sidecar reports for
 * A-shares, while field mappings and the store are keyed by region (US/HK/CN).
 * Collapse the exchange level onto the region so a CN ticker never loses its
 * field mapping just because the provider named the listing venue.
 * @param {string} value
 * @returns {string}
 */
function marketRegion(value) {
  const upper = String(value ?? '').toUpperCase()
  return upper === 'SH' || upper === 'SZ' || upper === 'BJ' ? 'CN' : upper
}

/**
 * Capital-expenditure metrics are stored as positive magnitudes so that
 * 'bigger cash outlay = bigger number' holds at every level of the tree.
 * @type {Set<string>}
 */
const CAPEX_CODES = new Set(['CAPEX', 'ICS_CAPEX', 'CAPEX_PPE', 'CAPEX_INTANGIBLE'])

/** Operating-cashflow blocks used to back out the unlisted adjustment plug. */
const OCF_PARTS = ['OCF_NET_PROFIT', 'OCF_NONCASH', 'OCF_WORKING_CAPITAL']

/**
 * Stock (point-in-time) metrics. They are reported as a balance at the period
 * end, so a cumulative-to-single-quarter difference would be meaningless --
 * and would even flip the sign of a large cash balance.
 * @type {Set<string>}
 */
const STOCK_CODES = new Set(['CASH_BEGIN', 'CASH_END'])

/**
 * @param {any} statements raw statements JSON from a provider (futu sidecar or
 *   the East Money datacenter), both already normalized to field ids
 * @param {{fieldMapping: any, market?: string, ticker?: string, fyEndMonth?: number, applyDerived?: boolean, source?: string}} options
 */
export function mapStatements(statements, options) {
  const market = marketRegion(options.market ?? statements.market ?? 'US')
  const profile = options.fieldMapping?.markets?.[market.toLowerCase()]
  if (!profile) throw new Error(`no field mapping for market ${market}`)
  const warnings = []
  const raw = statements.statements ?? statements
  const currency = statements.currency ?? DEFAULT_CURRENCY[market] ?? null

  // Pass 1: normalize report metadata and infer the fiscal-year-end month.
  const reports = []
  for (const statement of STATEMENTS) {
    const block = raw[statement]
    if (!block) {
      warnings.push(`source has no ${statement} block`)
      continue
    }
    for (const report of block.reports ?? block ?? []) {
      const meta = normalizeReport(report, market, profile)
      if (!meta) {
        warnings.push(`${statement}: report without a usable period end skipped`)
        continue
      }
      reports.push({ statement, report, meta })
    }
  }
  let fyEndMonth = Number(options.fyEndMonth) || 0
  if (!fyEndMonth) {
    fyEndMonth = inferFyEndMonth(reports) || 12
  }

  // Pass 2: map each report to standard metric rows.
  const baseRows = []
  for (const entry of reports) {
    const rows = mapReport(entry, {
      statement: entry.statement,
      market,
      profile,
      currency,
      fyEndMonth,
      warnings,
      source: options.source ?? 'FUTU_API'
    })
    baseRows.push(...rows)
  }

  // Pass 3: differencing of cumulative flows into single quarters.
  const diffRows = profile.cumulative === true ? differenceCumulative(baseRows, fyEndMonth, warnings) : []

  // Deduplicate: direct rows win over diffed ones for the same period/metric/type.
  const byKey = new Map()
  for (const row of [...baseRows, ...diffRows]) {
    const key = `${row.fiscal_period}|${row.period_type}|${row.metric_code}`
    const existing = byKey.get(key)
    if (!existing || (existing.diffed && !row.diffed)) {
      byKey.set(key, row)
    }
  }
  let rows = [...byKey.values()].filter((r) => r.value !== null && r.value !== undefined)

  // Pass 4: derived metrics that can be computed without extra sources.
  if (options.applyDerived !== false) {
    rows = applyDerivedMetrics(rows)
  }

  // Pass 5: YoY / QoQ on the final grid.
  computeChangeRates(rows)

  // Normalize the public row shape and sort deterministically.
  rows = rows
    .map((r) => ({
      fiscal_period: r.fiscal_period,
      period_type: r.period_type,
      metric_code: r.metric_code,
      value: round(r.value, 4),
      yoy: r.yoy === null || r.yoy === undefined ? null : round(r.yoy, 2),
      qoq: r.qoq === null || r.qoq === undefined ? null : round(r.qoq, 2),
      currency: r.currency ?? currency,
      unit: r.unit ?? 'million',
      source: r.source,
      confidence: r.confidence ?? null,
      document_id: r.document_id ?? null
    }))
    .sort(
      (a, b) =>
        periodSort(a.fiscal_period) - periodSort(b.fiscal_period) ||
        a.metric_code.localeCompare(b.metric_code) ||
        a.period_type.localeCompare(b.period_type)
    )

  const periods = [...new Set(rows.map((r) => r.fiscal_period))].sort(periodSort)
  return { rows, periods, fyEndMonth, currency, market, warnings }
}

/** Natural sort key without fiscal alignment (FY after all quarters). */
function periodSort(period) {
  const p = parsePeriod(period)
  if (!p) return 0
  return p.fy ? p.year * 10 + 9 : p.year * 10 + p.quarter
}

/**
 * @param {any} report
 * @param {string} market
 * @param {any} profile
 */
function normalizeReport(report, market, profile) {
  let periodEnd = report.periodEnd ?? report.period_end ?? report.reportDate ?? report.REPORT_DATE ?? null
  let year
  let month
  let quarter
  if (periodEnd) {
    const q = quarterOfDate(periodEnd)
    if (!q) return null
    year = q.year
    month = q.month
    quarter = q.quarter
  } else {
    const parsed = parsePeriod(report.period ?? report.fiscal_period ?? '')
    if (!parsed) return null
    year = parsed.year
    quarter = parsed.quarter || 4
    month = quarter * 3
  }
  const ftypeRaw = report.ftype ?? report.financialType ?? report.reportType ?? null
  const ftype = ftypeRaw === null || ftypeRaw === undefined || ftypeRaw === '' ? null : Number(ftypeRaw)
  const periodText = String(report.period ?? '')
  const annual =
    ftype === 7 ||
    /(^|\/)FY$|^FY\d{4}$/i.test(periodText) ||
    /\b(annual|年报|年度报告)\b/i.test(String(report.reportTypeName ?? report.report_type ?? ''))
  const directSingle = !annual && ftype !== null && ftype >= 1 && ftype <= 4
  return { periodEnd, year, month, quarter, ftype, annual, directSingle }
}

/** @param {Array<{statement:string, meta:any}>} reports */
function inferFyEndMonth(reports) {
  for (const statement of ['income', 'balance', 'cashflow']) {
    for (const r of reports) {
      if (r.statement === statement && r.meta.annual) return r.meta.month
    }
  }
  return null
}

/**
 * @param {{statement:string, report:any, meta:any}} entry
 * @param {{statement:string, market:string, profile:any, currency:string|null, fyEndMonth:number, warnings:string[], source:string}} ctx
 */
function mapReport(entry, ctx) {
  const { report, meta } = entry
  const { statement, market, profile, currency, fyEndMonth, warnings, source } = ctx
  const mapping = profile[statement] ?? {}
  const label = naturalLabel(meta.periodEnd) ?? `${meta.year}Q${meta.quarter}`

  let periodType
  let fiscalPeriod
  if (statement === 'balance') {
    periodType = 'SINGLE_Q'
    fiscalPeriod = label
  } else if (meta.annual) {
    periodType = 'FY'
    fiscalPeriod = 'FY' + meta.year
  } else if (meta.ftype !== null && meta.ftype >= 5 && meta.ftype <= 6) {
    periodType = 'CUMULATIVE'
    fiscalPeriod = label
  } else if (meta.directSingle) {
    periodType = 'SINGLE_Q'
    fiscalPeriod = label
  } else {
    periodType = profile.cumulative ? 'CUMULATIVE' : 'SINGLE_Q'
    fiscalPeriod = label
  }

  const items = new Map()
  for (const item of report.items ?? []) {
    const id = Number(item.fieldId ?? item.field_id ?? item.id)
    if (!Number.isFinite(id)) continue
    const value = item.value === null || item.value === undefined ? null : Number(item.value)
    const existing = items.get(id)
    if (!existing || (existing.value === null && value !== null)) {
      items.set(id, { value, yoy: item.yoy ?? null, qoq: item.qoq ?? null })
    }
  }

  const reportCurrency = report.currency ?? currency
  const slot = fiscalSlot(meta.periodEnd, fyEndMonth)
  const rows = []
  for (const [metricCode, fieldIds] of Object.entries(mapping)) {
    const ids = Array.isArray(fieldIds) ? fieldIds : [fieldIds]
    let sum = null
    let yoy = null
    for (const id of ids) {
      // A negative field id inverts the reported sign: some providers store a
      // deduction line (e.g. CN 营业外支出) as a positive amount, while the tree
      // needs it negative so that parent = sum of children still holds.
      const fieldId = Number(id)
      const item = items.get(Math.abs(fieldId))
      if (!item || item.value === null) continue
      sum = (sum ?? 0) + Math.sign(fieldId) * Number(item.value)
      if (yoy === null && item.yoy !== null && item.yoy !== undefined) yoy = Number(item.yoy)
    }
    if (sum === null) continue
    if (CAPEX_CODES.has(metricCode)) sum = Math.abs(sum)
    rows.push({
      fiscal_period: fiscalPeriod,
      period_type: periodType,
      metric_code: metricCode,
      value: sum,
      yoy,
      qoq: null,
      currency: reportCurrency,
      unit: 'million',
      source,
      confidence: null,
      document_id: null,
      _slot: slot,
      _naturalPeriod: label,
      _statement: statement,
      _annual: meta.annual,
      _direct: true,
      diffed: false
    })
  }
  // Some issuers file a stripped-down report whose 'other' catch-all lines are
  // placeholders repeated from the section total (HK 11-field filings: the other
  // operating / investing / financing bucket equals the section net figure). Keep
  // the total and drop the echo so a thin report reads as 'not disclosed'.
  const kept = rows.filter((row) => !isSectionEcho(row, rows))
  if (kept.length < rows.length) {
    warnings.push(
      `${statement} ${fiscalPeriod}: dropped ${rows.length - kept.length} placeholder line(s) echoing the section total`
    )
  }
  if (kept.length === 0) warnings.push(`${statement} ${fiscalPeriod}: no mapped fields present`)
  return kept
}

/** Suffix that marks a catch-all bucket, which is what issuers echo as a placeholder. */
const CATCH_ALL_SUFFIX = '_OTHER'

/** Section net totals a placeholder line may echo. */
const SECTION_TOTALS = ['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF']

/**
 * True when a catch-all row just repeats one of the section net totals, which
 * means the report did not actually disclose a separate 'other' amount.
 * @param {any} row
 * @param {any[]} rows
 * @returns {boolean}
 */
function isSectionEcho(row, rows) {
  if (!String(row.metric_code).endsWith(CATCH_ALL_SUFFIX)) return false
  if (!row.value) return false
  return SECTION_TOTALS.some((code) => {
    const total = rows.find((r) => r.metric_code === code)
    return total !== undefined && total.value !== null && Number(total.value) === Number(row.value)
  })
}

/**
 * Difference cumulative flows into single quarters.
 * Chain rules: Q1 direct; Q2 = H1 - Q1; Q3 = 9M - H1; Q4 = FY - 9M.
 * Only adjacent anchors in the same fiscal year chain; direct single-quarter
 * rows always win; a half-year-only issuer never gets a diffed quarter.
 * @param {any[]} baseRows
 * @param {number} fyEndMonth
 * @param {string[]} warnings
 */
export function differenceCumulative(baseRows, fyEndMonth, warnings = []) {
  // Balance-sheet rows are point-in-time values: differencing them would
  // fabricate flow-like numbers. Stock metrics inside the cash-flow statement
  // are carried over unchanged below instead of being diffed.
  const flows = baseRows.filter((r) => r._statement !== 'balance')
  // Cumulative anchors per metric: qIndex 1..4, keyed by fiscal year.
  /** @type {Map<string, Map<string, any>>} */
  const anchorsByMetric = new Map()
  const directSingles = new Set()
  for (const row of flows) {
    if (row.period_type === 'SINGLE_Q') {
      directSingles.add(`${row.metric_code}|${row.fiscal_period}`)
    }
    const slot = row._slot
    if (!slot) continue
    if (!(
      row.period_type === 'CUMULATIVE' ||
      row.period_type === 'FY' ||
      (row.period_type === 'SINGLE_Q' && slot.qIndex === 1)
    ))
      continue
    const key = `${slot.fiscalYear}|${slot.qIndex}`
    if (!anchorsByMetric.has(row.metric_code)) anchorsByMetric.set(row.metric_code, new Map())
    const anchors = anchorsByMetric.get(row.metric_code)
    // FY rows are the q4 anchor; keep the first non-null.
    if (!anchors.has(key) || anchors.get(key).value === null) anchors.set(key, row)
  }

  // Stock metrics never get a diffed value; reuse the cumulative reading so a
  // single-quarter view still shows the closing balance at that period end.
  const out = []
  for (const row of flows) {
    if (!STOCK_CODES.has(row.metric_code)) continue
    if (row.period_type === 'SINGLE_Q') continue
    if (row.value === null || row.value === undefined) continue
    out.push({ ...row, period_type: 'SINGLE_Q', source: 'DERIVED', diffed: false, _direct: false })
  }
  for (const [metricCode, anchors] of anchorsByMetric) {
    // Stock metrics were copied verbatim; differencing them is meaningless.
    if (STOCK_CODES.has(metricCode)) continue
    for (const [key, anchor] of anchors) {
      const [fiscalYearText, qIndexText] = key.split('|')
      const fiscalYear = Number(fiscalYearText)
      const qIndex = Number(qIndexText)
      if (qIndex < 2) continue
      const naturalPeriod = anchor._naturalPeriod
      if (!naturalPeriod) continue
      if (directSingles.has(`${metricCode}|${naturalPeriod}`)) continue
      const prevKey = qIndex === 4 ? `${fiscalYear}|3` : `${fiscalYear}|${qIndex - 1}`
      const prev = anchors.get(prevKey)
      if (!prev || prev.value === null) {
        // Broken cumulative chain: skip this quarter rather than invent values.
        continue
      }
      const value = Number(anchor.value) - Number(prev.value)
      out.push({
        fiscal_period: naturalPeriod,
        period_type: 'SINGLE_Q',
        metric_code: metricCode,
        value,
        yoy: null,
        qoq: null,
        currency: anchor.currency,
        unit: 'million',
        source: 'DERIVED',
        confidence: null,
        document_id: null,
        _slot: anchor._slot,
        _naturalPeriod: naturalPeriod,
        _statement: anchor._statement,
        _annual: false,
        _direct: false,
        diffed: true
      })
    }
  }
  return out
}

/**
 * Storage-time derived metrics: GROSS_PROFIT when the API lacks it, and FCF.
 * @param {any[]} rows
 */
export function applyDerivedMetrics(rows) {
  const groups = new Map()
  for (const row of rows) {
    const key = `${row.fiscal_period}|${row.period_type}`
    if (!groups.has(key)) groups.set(key, new Map())
    groups.get(key).set(row.metric_code, row)
  }
  const extra = []
  for (const [, metrics] of groups) {
    const revenue = metrics.get('REVENUE')
    const cost = metrics.get('COST_OF_REVENUE')
    if (
      !metrics.has('GROSS_PROFIT') &&
      revenue?.value !== null &&
      revenue?.value !== undefined &&
      cost?.value !== null &&
      cost?.value !== undefined
    ) {
      extra.push(makeDerived(revenue, 'GROSS_PROFIT', Number(revenue.value) - Number(cost.value)))
    }
    const ocf = metrics.get('OPERATING_CF')
    const capex = metrics.get('ICS_CAPEX') ?? metrics.get('CAPEX')
    if (
      !metrics.has('FREE_CASH_FLOW') &&
      ocf?.value !== null &&
      ocf?.value !== undefined &&
      capex?.value !== null &&
      capex?.value !== undefined
    ) {
      extra.push(makeDerived(ocf, 'FREE_CASH_FLOW', Number(ocf.value) - Math.abs(Number(capex.value))))
    }
    // Some issuers never disclose an 'other operating adjustments' line: the
    // operating block then stops short of the reported net figure. Back it out
    // as a residual so that NET_PROFIT + NONCASH + WORKING_CAPITAL + OTHER ties
    // back to OPERATING_CF at every level of the tree.
    const residual = ocfOtherResidual(ocf, metrics)
    if (residual !== null) {
      extra.push(makeDerived(ocf, 'OCF_OTHER', residual))
    }
  }
  return [...rows, ...extra]
}

/**
 * Residual operating adjustment: OCF - (net profit + non-cash + working capital).
 * Returns null unless the reported OCF and all three blocks are present, and the
 * source did not already disclose its own 'other' line.
 * @param {any} ocf
 * @param {Map<string, any>} metrics
 * @returns {number|null}
 */
function ocfOtherResidual(ocf, metrics) {
  if (!ocf || ocf.value === null || ocf.value === undefined) return null
  if (metrics.has('OCF_OTHER')) return null
  let sum = 0
  for (const code of OCF_PARTS) {
    const row = metrics.get(code)
    if (!row || row.value === null || row.value === undefined) return null
    sum += Number(row.value)
  }
  return round(Number(ocf.value) - sum, 2)
}

function makeDerived(base, code, value) {
  return {
    fiscal_period: base.fiscal_period,
    period_type: base.period_type,
    metric_code: code,
    value,
    yoy: null,
    qoq: null,
    currency: base.currency,
    unit: 'million',
    source: 'DERIVED',
    confidence: null,
    document_id: null,
    _slot: base._slot,
    _naturalPeriod: base._naturalPeriod,
    _statement: base._statement,
    _annual: base._annual,
    _direct: true,
    diffed: false
  }
}

/**
 * Fill YoY and QoQ from the row grid. Diffed single quarters always get a
 * computed YoY; other rows keep the source YoY and fall back to computation.
 * @param {any[]} rows
 */
export function computeChangeRates(rows) {
  const index = new Map()
  for (const row of rows) index.set(`${row.metric_code}|${row.period_type}|${row.fiscal_period}`, row)
  // YoY
  for (const row of rows) {
    const prior = index.get(`${row.metric_code}|${row.period_type}|${yearAgo(row.fiscal_period)}`)
    if (prior && prior.value !== null && row.value !== null) {
      const computed = percentChange(row.value, prior.value)
      if (computed !== null && (row.diffed || row.yoy === null || row.yoy === undefined)) {
        row.yoy = round(computed, 2)
      }
    }
  }
  // QoQ (single quarters only)
  for (const row of rows) {
    if (row.period_type !== 'SINGLE_Q') continue
    const prev = previousQuarter(row.fiscal_period)
    const prior = prev ? index.get(`${row.metric_code}|SINGLE_Q|${prev}`) : null
    if (prior && prior.value !== null && row.value !== null) row.qoq = round(percentChange(row.value, prior.value), 2)
  }
}
