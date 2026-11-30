/**
 * Shareholder-return domain service (L3): dividends paid and share buybacks.
 *
 * Three operations with strict, distinct contracts:
 *   query()      read-only against the store; never touches the network.
 *   build()      inspect the store first and fetch only when nothing is stored.
 *   forceBuild() fetch and overwrite unconditionally.
 *
 * The data source is the Futu OpenD corporate-actions API (dividends /
 * buybacks), NOT the cash-flow statement of a filing. Each announcement is
 * converted into a total amount (per-share dividend x issued shares, or the
 * reported buy-back money) and accumulated into the quarter it belongs to, so a
 * quarter with several announcements ends up in ONE metric row.
 * @module lib/domain/shareholderReturn
 */
import { createStore, closeStore } from '../../infra/db/store.js'
import { fetchCorporateActions, parseDividendPerShare } from '../../infra/futu/corporateActions.js'
import { fiscalSlot, normalizeTicker, periodSortKey, round } from '../../infra/base/util.js'
import { persistDerived, returnRowsFromSeries, returnsFromStore } from '../../infra/db/derivePersist.js'

/** Read persisted shareholder-return rows. Pure read: no build, no network. */
export function query(config, inputTicker, options = {}) {
  const { ticker } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  try {
    const all = returnsFromStore(store, ticker)
    const limit = Number(options.years) > 0 ? Number(options.years) : all.length
    const rows = all.slice(0, limit)
    return { ticker, rows, stored: rows.length > 0, periodCount: rows.length }
  } finally {
    if (ownStore) closeStore(store)
  }
}

/**
 * Build shareholder returns. Local data short-circuits; otherwise the Futu
 * corporate-actions API is queried and the results are accumulated per quarter.
 */
export async function build(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const warnings = []
  const years = Math.max(1, Number(options.years) || 8)
  try {
    const stored = returnsFromStore(store, ticker)
    // This service owns the DIVIDEND half only: buy-back rows are written by the
    // keywordMetrics service, so their presence must not short-circuit the fetch.
    const storedDividends = store.listMetricValues(ticker, { metricCodes: ['DIVIDENDS_PAID'] })
    if (!options.force && storedDividends.length) {
      return {
        ticker,
        market: store.getCompany(ticker)?.market ?? market,
        success: true,
        skipped: true,
        rows: stored.slice(0, years),
        source: 'fin.db',
        periodCount: storedDividends.length,
        message: `${ticker}：本地已有 ${storedDividends.length} 条股息数据，跳过构建`,
        warnings,
      }
    }
    const fetcher = options.fetcher ?? fetchCorporateActions
    const payload = await fetcher({ ticker, config, years })
    const company = store.getCompany(ticker)
    const derived = rowsFromCorporateActions(payload, {
      fyEndMonth: company?.fy_end_month ?? 12,
      currency: company?.currency ?? null,
    })
    warnings.push(...derived.warnings)
    const rows = returnRowsFromSeries(
      { rows: derived.rows, source: payload?.path ?? null },
      {
        ticker,
        currency: company?.currency ?? null,
        periodType: 'SINGLE_Q',
        source: 'FUTU_API',
        confidence: 80,
      },
    )
    // Retire legacy annual DIVIDEND rows derived from filing cash-flow
    // statements: the corporate-actions data replaces them and keeping both
    // would double count. Buybacks are NOT touched here — they are owned by the
    // keywordMetrics domain service (Futu returns no buy-back records).
    const retired = store.deleteMetricValues
      ? store.deleteMetricValues(ticker, { metricCodes: ['DIVIDENDS_PAID'], sources: ['KEYWORD'] })
      : 0
    if (retired) warnings.push(`已清理 ${retired} 条旧的年度股息指标值（改用富途企业行动季度数据）`)
    persistDerived(store, rows)
    const series = returnsFromStore(store, ticker)
    return {
      ticker,
      market: market ?? payload?.market ?? null,
      success: true,
      skipped: false,
      rows: series.slice(0, years),
      source: payload?.path ?? null,
      periodCount: derived.rows.length,
      metricCount: rows.length,
      message: `${ticker}：${derived.rows.length} 个季度，${rows.length} 个股东回报指标值（富途企业行动）`,
      warnings,
    }
  } catch (err) {
    const msg = String(err?.message ?? err)
    warnings.push(msg)
    return {
      ticker,
      market,
      success: false,
      skipped: false,
      rows: returnsFromStore(store, ticker).slice(0, years),
      source: null,
      periodCount: 0,
      message: `${ticker} 股东回报构建失败: ${msg}`,
      warnings,
    }
  } finally {
    if (ownStore) await closeStore(store)
  }
}

/** Force a rebuild from the corporate-actions API, ignoring local rows. */
export async function forceBuild(config, inputTicker, options = {}) {
  return build(config, inputTicker, { ...options, force: true })
}

/**
 * Convert raw Futu corporate-action records into quarterly rows.
 * Several announcements inside one quarter are summed into a single value.
 * @param {{dividends?:any[], buybacks?:any[], issuedShares?:number|null}} payload
 * @param {{fyEndMonth?:number, currency?:string|null}} [options]
 * @returns {{rows:Array<{period:string,buyback:number|null,dividend:number|null}>, warnings:string[]}}
 */
export function rowsFromCorporateActions(payload, options = {}) {
  const fyEndMonth = Number(options.fyEndMonth) || 12
  const warnings = []
  const buckets = new Map()
  const bucket = (period, currency) => {
    if (!buckets.has(period)) buckets.set(period, { period, buyback: null, dividend: null, currency: currency ?? options.currency ?? null })
    const entry = buckets.get(period)
    if (!entry.currency && currency) entry.currency = currency
    return entry
  }

  const shares = Number(payload?.issuedShares)
  const dividends = Array.isArray(payload?.dividends) ? payload.dividends : []
  if (dividends.length && !(Number.isFinite(shares) && shares > 0)) {
    warnings.push('富途未返回总股本，股息无法折算为金额，已跳过')
  }
  for (const item of dividends) {
    const per = parseDividendPerShare(item?.statement)
    if (!per || !Number.isFinite(per.perShare) || per.perShare <= 0) continue
    if (!(Number.isFinite(shares) && shares > 0)) continue
    const date = normalizeActionDate(item?.ex_date ?? item?.record_date ?? item?.dividend_payable_date ?? item?.pub_date)
    const slot = date ? fiscalSlot(date, fyEndMonth) : null
    if (!slot) continue
    const period = `${slot.fiscalYear}Q${slot.qIndex}`
    const entry = bucket(period, per.currency)
    const amount = round((per.perShare * shares) / 1e6, 2)
    entry.dividend = round((entry.dividend ?? 0) + amount, 2)
  }

  for (const item of Array.isArray(payload?.buybacks) ? payload.buybacks : []) {
    const money = Number(item?.buy_back_money)
    if (!Number.isFinite(money) || money <= 0) continue
    const date = normalizeActionDate(item?.end_date_str ?? item?.publ_date_str ?? item?.publ_date ?? item?.end_reg_date_str ?? item?.change_date_str)
    const slot = date ? fiscalSlot(date, fyEndMonth) : null
    if (!slot) continue
    const period = `${slot.fiscalYear}Q${slot.qIndex}`
    const entry = bucket(period)
    entry.buyback = round((entry.buyback ?? 0) + money / 1e6, 2)
  }

  const rows = [...buckets.values()].sort((a, b) => periodSortKey(a.period) - periodSortKey(b.period))
  return { rows, warnings }
}

/** Normalize "YYYY/MM/DD" / "YYYY-MM-DD" into an ISO instant at UTC midnight. */
export function normalizeActionDate(text) {
  const m = String(text ?? '').match(/(\d{4})\D(\d{1,2})\D(\d{1,2})/)
  if (!m) return null
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}T00:00:00Z`
}

export { returnsFromStore }