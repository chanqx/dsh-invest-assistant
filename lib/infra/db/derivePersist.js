/**
 * Derived-metric persistence (review principle 2: reusable fixed data lives in fin.db).
 * Turns values computed from corporate actions (shareholder returns) into
 * fin_metric_value rows carrying source / document_id for traceability.
 * @module lib/infra/db/derivePersist
 */
import { parsePeriod, periodSortKey, round } from '../base/util.js'

/**
 * Source precedence for the read path: a higher-priority provider wins when
 * several rows exist for the same fiscal period and metric code (the store's
 * unique key includes `source`, so EASTMONEY and KEYWORD rows can coexist).
 * Kept in sync with profileData.js / query.js / shareholderReturn service.
 */
const SOURCE_PRIORITY = { FUTU_API: 0, EASTMONEY: 1, DERIVED: 2, KEYWORD: 3, RAG: 4, SEGMENT_PARSE: 5 }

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
        document_id: doc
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
        document_id: doc
      })
    }
  }
  return out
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
 * The currency stamped on each stored row is carried through as `buybackCurrency`
 * / `dividendCurrency`: dividends and buy-backs can be reported in different
 * currencies, so each half keeps its own (the view converts them independently).
 * When both a high- and a low-priority source stamped the same (period, code),
 * only the higher-priority row is used — otherwise the stored row order would
 * decide (a late KEYWORD build could overwrite an EASTMONEY/FUTU_API figure).
 * @returns {Array<{period:string, buyback:number|null, dividend:number|null, buybackYoy:number|null, dividendYoy:number|null, buybackCurrency:string|null, dividendCurrency:string|null}>}
 */
export function returnsFromStore(store, ticker) {
  const rows = store.listMetricValues(ticker, { metricCodes: ['SHARE_BUYBACK', 'DIVIDENDS_PAID'] })
  // Pick the winning row per (period, code) by source precedence. A lower rank
  // number wins; a tie keeps the first row seen (deterministic for equal sources).
  const best = new Map()
  const rank = (row) => SOURCE_PRIORITY[row.source] ?? 9
  for (const row of rows) {
    if (!row.fiscal_period) continue
    const key = row.fiscal_period + '|' + row.metric_code
    const prev = best.get(key)
    if (!prev || rank(row) < rank(prev)) best.set(key, row)
  }
  const by = new Map()
  for (const row of best.values()) {
    if (!by.has(row.fiscal_period))
      by.set(row.fiscal_period, {
        period: row.fiscal_period,
        buyback: null,
        dividend: null,
        buybackYoy: null,
        dividendYoy: null,
        buybackCurrency: null,
        dividendCurrency: null
      })
    const entry = by.get(row.fiscal_period)
    if (row.metric_code === 'SHARE_BUYBACK') {
      entry.buyback = row.value
      entry.buybackYoy = row.yoy
      entry.buybackCurrency = row.currency ?? null
    }
    if (row.metric_code === 'DIVIDENDS_PAID') {
      entry.dividend = row.value
      entry.dividendYoy = row.yoy
      entry.dividendCurrency = row.currency ?? null
    }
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
      return values.length
        ? round(
            values.reduce((a, b) => a + Number(b), 0),
            2
          )
        : null
    }
    out.push({ period: 'FY' + year, buyback: sum('buyback'), dividend: sum('dividend') })
  }
  out.sort((a, b) => periodSortKey(b.period, fyEndMonth) - periodSortKey(a.period, fyEndMonth))
  for (let i = 0; i < out.length; i++) {
    const prior = out[i + 1]
    for (const key of ['buyback', 'dividend']) {
      const v = out[i][key]
      const base = prior?.[key]
      out[i][key + 'Yoy'] =
        v == null || base == null || base === 0 ? null : round(((v - base) / Math.abs(base)) * 100, 1)
    }
  }
  return out
}
