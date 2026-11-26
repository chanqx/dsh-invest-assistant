/**
 * Derived-metric persistence (review principle 2: reusable fixed data lives in fin.db).
 * Turns values computed from raw filings (shareholder returns, CAPEX proxy) into
 * fin_metric_value rows carrying source / document_id for traceability.
 * @module lib/store/derivePersist
 */
import { round } from '../core/util.js'

/** Metric codes owned by this module (kept out of full statement refreshes). */
export const DERIVED_CODES = ['SHARE_BUYBACK', 'DIVIDENDS_PAID', 'CAPEX']

/**
 * Build SHARE_BUYBACK / DIVIDENDS_PAID rows from annual return series.
 * @param {{rows:Array<{period:string,buyback:number|null,dividend:number|null,buybackYoy:number|null,dividendYoy:number|null}>, source:string|null}} series
 * @param {{ticker:string, currency?:string|null}} meta
 */
export function returnRowsFromSeries(series, meta) {
  const out = []
  const doc = series?.source ? String(series.source).split(/[\\/]/).pop() : null
  for (const row of series?.rows || []) {
    if (row.buyback != null) {
      out.push({
        ticker: meta.ticker,
        fiscal_period: row.period,
        period_type: 'FY',
        metric_code: 'SHARE_BUYBACK',
        value: round(row.buyback, 2),
        yoy: row.buybackYoy ?? null,
        currency: meta.currency ?? null,
        unit: 'million',
        source: 'KEYWORD',
        confidence: 90,
        document_id: doc,
      })
    }
    if (row.dividend != null) {
      out.push({
        ticker: meta.ticker,
        fiscal_period: row.period,
        period_type: 'FY',
        metric_code: 'DIVIDENDS_PAID',
        value: round(row.dividend, 2),
        yoy: row.dividendYoy ?? null,
        currency: meta.currency ?? null,
        unit: 'million',
        source: 'KEYWORD',
        confidence: 90,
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
 * Read persisted SHARE_BUYBACK / DIVIDENDS_PAID rows back as an annual series.
 * @returns {Array<{period:string, buyback:number|null, dividend:number|null}>}
 */
export function returnsFromStore(store, ticker) {
  const rows = store.listMetricValues(ticker, { metricCodes: ['SHARE_BUYBACK', 'DIVIDENDS_PAID'] })
  const by = new Map()
  for (const row of rows) {
    if (!row.fiscal_period?.startsWith('FY')) continue
    if (!by.has(row.fiscal_period)) by.set(row.fiscal_period, { period: row.fiscal_period, buyback: null, dividend: null, buybackYoy: null, dividendYoy: null })
    const entry = by.get(row.fiscal_period)
    if (row.metric_code === 'SHARE_BUYBACK') { entry.buyback = row.value; entry.buybackYoy = row.yoy }
    if (row.metric_code === 'DIVIDENDS_PAID') { entry.dividend = row.value; entry.dividendYoy = row.yoy }
  }
  return [...by.values()].sort((a, b) => Number(b.period.slice(2)) - Number(a.period.slice(2)))
}
