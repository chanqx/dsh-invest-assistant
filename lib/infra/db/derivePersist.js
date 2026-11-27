/**
 * Derived-metric persistence (review principle 2: reusable fixed data lives in fin.db).
 * Turns values computed from raw filings or corporate actions (shareholder returns,
 * CAPEX proxy) into fin_metric_value rows carrying source / document_id for
 * traceability.
 * @module lib/infra/db/derivePersist
 */
import { parsePeriod, periodSortKey, round } from '../../core/util.js'

/** Metric codes owned by this module (kept out of full statement refreshes). */
export const DERIVED_CODES = ['SHARE_BUYBACK', 'DIVIDENDS_PAID', 'CAPEX']

/**
 * Build SHARE_BUYBACK / DIVIDENDS_PAID rows from a return series.
 * The period granularity is caller-controlled: shareholder returns are stored
 * per quarter (periodType 'SINGLE_Q') because dividends and buy-backs are
 * resolved from Futu corporate actions, one accumulated value per quarter.
 * @param {{rows:Array<{period:string,buyback:number|null,dividend:number|null,buybackYoy?:number|null,dividendYoy?:number|null}>, source:string|null}} series
 * @param {{ticker:string, currency?:string|null, periodType?:string, source?:string, confidence?:number}} meta
 */
export function returnRowsFromSeries(series, meta) {
  const out = []
  const doc = series?.source ? String(series.source).split(/[\\/]/).pop() : null
  const periodType = meta.periodType || 'FY'
  const source = meta.source || 'KEYWORD'
  const confidence = meta.confidence ?? 90
  for (const row of series?.rows || []) {
    if (row.buyback != null) {
      out.push({
        ticker: meta.ticker,
        fiscal_period: row.period,
        period_type: periodType,
        metric_code: 'SHARE_BUYBACK',
        value: round(row.buyback, 2),
        yoy: row.buybackYoy ?? null,
        currency: row.currency ?? meta.currency ?? null,
        unit: 'million',
        source,
        confidence,
        document_id: doc,
      })
    }
    if (row.dividend != null) {
      out.push({
        ticker: meta.ticker,
        fiscal_period: row.period,
        period_type: periodType,
        metric_code: 'DIVIDENDS_PAID',
        value: round(row.dividend, 2),
        yoy: row.dividendYoy ?? null,
        currency: row.currency ?? meta.currency ?? null,
        unit: 'million',
        source,
        confidence,
        document_id: doc,
      })
    }
  }
  return out
}

/**
 * Build CAPEX-proxy rows from a balance-derived series.
 * @param {{series:Array<{period:string,value:number}>, source:string|null, note?:string}} proxy
 * @param {{ticker:string, currency?:string|null, periodType?:string}} meta
 */
export function capexRowsFromProxy(proxy, meta) {
  const doc = proxy?.source ? String(proxy.source).split(/[\\/]/).pop() : null
  return (proxy?.series || []).filter((p) => p.value != null).map((p) => ({
    ticker: meta.ticker,
    fiscal_period: p.period,
    period_type: meta.periodType || 'SINGLE_Q',
    metric_code: 'CAPEX',
    value: round(p.value, 2),
    yoy: null,
    currency: meta.currency ?? null,
    unit: 'million',
    source: 'DERIVED',
    confidence: 60,
    document_id: doc,
  }))
}

/** Persist derived rows idempotently (upsert on the store unique key). */
export function persistDerived(store, rows) {
  if (!rows?.length) return 0
  for (const row of rows) store.upsertMetricValue(row.ticker, row)
  return rows.length
}

/**
 * Read persisted SHARE_BUYBACK / DIVIDENDS_PAID rows back as a return series.
 * Every granularity is returned (quarterly rows from Futu corporate actions and
 * legacy annual rows alike); ordering is newest-quarter first.
 * @returns {Array<{period:string, buyback:number|null, dividend:number|null, buybackYoy:number|null, dividendYoy:number|null}>}
 */
export function returnsFromStore(store, ticker) {
  const rows = store.listMetricValues(ticker, { metricCodes: ['SHARE_BUYBACK', 'DIVIDENDS_PAID'] })
  const by = new Map()
  for (const row of rows) {
    if (!row.fiscal_period) continue
    if (!by.has(row.fiscal_period)) by.set(row.fiscal_period, { period: row.fiscal_period, buyback: null, dividend: null, buybackYoy: null, dividendYoy: null })
    const entry = by.get(row.fiscal_period)
    if (row.metric_code === 'SHARE_BUYBACK') { entry.buyback = row.value; entry.buybackYoy = row.yoy }
    if (row.metric_code === 'DIVIDENDS_PAID') { entry.dividend = row.value; entry.dividendYoy = row.yoy }
  }
  return [...by.values()].sort((a, b) => periodSortKey(b.period) - periodSortKey(a.period))
}

/**
 * Roll a return series up to fiscal years (the profile's 股东回报 section is
 * annual). Quarterly rows are summed per fiscal year; a year that already holds
 * an annual (FY) row keeps that row, so legacy annual data is never re-summed.
 * @param {Array<{period:string, buyback:number|null, dividend:number|null}>} rows
 * @param {number} [fyEndMonth=12]
 */
export function annualizeReturns(rows, fyEndMonth = 12) {
  const byYear = new Map()
  for (const row of rows || []) {
    const p = parsePeriod(row.period)
    if (!p) continue
    if (!byYear.has(p.year)) byYear.set(p.year, { fiscal: null, quarters: [] })
    const slot = byYear.get(p.year)
    if (p.fy) slot.fiscal = row
    else slot.quarters.push(row)
  }
  const out = []
  for (const [year, slot] of byYear) {
    if (slot.fiscal) {
      out.push({ period: slot.fiscal.period, buyback: slot.fiscal.buyback, dividend: slot.fiscal.dividend })
      continue
    }
    const sum = (key) => {
      const values = slot.quarters.map((r) => r[key]).filter((v) => v != null)
      return values.length ? round(values.reduce((a, b) => a + Number(b), 0), 2) : null
    }
    out.push({ period: 'FY' + year, buyback: sum('buyback'), dividend: sum('dividend') })
  }
  out.sort((a, b) => periodSortKey(b.period, fyEndMonth) - periodSortKey(a.period, fyEndMonth))
  for (let i = 0; i < out.length; i++) {
    const prior = out[i + 1]
    for (const key of ['buyback', 'dividend']) {
      const v = out[i][key]
      const base = prior?.[key]
      out[i][key + 'Yoy'] = (v == null || base == null || base === 0) ? null : round(((v - base) / Math.abs(base)) * 100, 1)
    }
  }
  return out
}
