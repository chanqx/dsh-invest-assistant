/**
 * Shareholder-return domain service (L3): dividends paid and share buybacks.
 *
 * Three operations with strict, distinct contracts:
 *   query()      read-only against the store; never touches the network.
 *   build()      inspect the store first and fetch only when a half is missing.
 *   forceBuild() fetch and overwrite unconditionally.
 *
 * The data source is corporate actions — East Money's datacenter by default,
 * or Futu OpenD's announcement API when `sources.shareholderReturns.provider`
 * is set to `futu` (see lib/infra/shareholderReturns.js) — NOT the keyword
 * extraction of a filing. Each announcement is
 * converted into a total amount (per-share dividend x issued shares, or the
 * reported buy-back money) and accumulated into the quarter it belongs to, so a
 * quarter with several announcements ends up in ONE metric row. Both halves are
 * resolved per quarter ('SINGLE_Q'); the window is a number of QUARTERS.
 * @module lib/domain/shareholderReturn
 */
import { createStore, closeStore } from '../../infra/db/store.js'
import { fetchShareholderReturns } from '../../infra/shareholderReturns.js'
import { parseDividendPerShare } from '../../infra/futu/corporateActions.js'
import { sharesAtDate } from '../shareCount/service.js'
import { naturalLabel, normalizeFyeMonth, normalizeTicker, periodSortKey, round } from '../../infra/base/util.js'
import { persistDerived, returnRowsFromSeries, returnsFromStore } from '../../infra/db/derivePersist.js'

/** Read persisted shareholder-return rows. Pure read: no build, no network. */
export function query(config, inputTicker, options = {}) {
  const { ticker } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  try {
    const all = returnsFromStore(store, ticker)
    // Quarter-driven window; no year input (see windowOf in the callers).
    const limit = Number(options.quarters) > 0 ? Number(options.quarters) : all.length
    const rows = all.slice(0, limit)
    // Provenance for the read path: which source stamped the rows on display.
    // A query never fetches, so the answer comes from the `source` column alone.
    const source = storedSource(store, ticker, new Set(rows.map((row) => row.period)))
    return { ticker, rows, source, stored: rows.length > 0, periodCount: rows.length }
  } finally {
    if (ownStore) closeStore(store)
  }
}

/** Source precedence when several providers stamped rows of the same window. */
const SOURCE_RANK = { FUTU_API: 0, EASTMONEY: 1, DERIVED: 2, KEYWORD: 3, RAG: 4, SEGMENT_PARSE: 5 }

/**
 * The source label of the rows a read returned, highest-precedence first. Null
 * when nothing is stored, so callers can drop the provenance line entirely.
 */
function storedSource(store, ticker, periods) {
  if (!periods.size || typeof store.listMetricValues !== 'function') return null
  const rows = store.listMetricValues(ticker, { metricCodes: RETURN_CODES })
  let best = null
  for (const row of rows) {
    if (!row.source || !periods.has(row.fiscal_period)) continue
    if (best === null || (SOURCE_RANK[row.source] ?? 9) < (SOURCE_RANK[best] ?? 9)) best = row.source
  }
  return best
}

/** Metric codes this service produces, one row per quarter and code. */
export const RETURN_CODES = ['DIVIDENDS_PAID', 'SHARE_BUYBACK']

/** Provider id -> user-facing label used in result messages. */
const SOURCE_LABEL = { futu: '富途企业行动', eastmoney: '东方财富' }

/** Newest-first quarterly window: keep the rows of the newest `quarters` periods. */
function limitQuarters(rows, quarters) {
  const n = Math.max(0, Number(quarters) || 0)
  if (!n) return rows
  const periods = [...new Set(rows.map((row) => row.period))]
    .sort((a, b) => periodSortKey(b) - periodSortKey(a))
    .slice(0, n)
  const keep = new Set(periods)
  return rows.filter((row) => keep.has(row.period))
}

/** Which halves this call is responsible for. */
function wantedCodes(options) {
  const requested = Array.isArray(options.codes) && options.codes.length > 0 ? options.codes : RETURN_CODES
  const list = RETURN_CODES.filter((code) => requested.includes(code))
  return list.length > 0 ? list : RETURN_CODES
}

/**
 * Build shareholder returns. Local data short-circuits; otherwise the
 * corporate-actions API of the configured provider is queried ONCE and the
 * results are accumulated per quarter.
 *
 * Dividends and buy-backs are independent halves: each one is skipped when it
 * already has stored rows (unless `force`), and a half that the source cannot
 * fill (Futu returns no buy-back records for some markets) is reported as empty
 * instead of taking the other half down with it.
 *
 * The window is expressed in QUARTERS (`options.quarters`, the panel's 季度数)
 * only. The sidecar's `--years` history hint is derived from that quarter count
 * inside the futu bridge, so no caller has to pass a year count.
 */
export async function build(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const warnings = []
  const force = options.force === true
  const codes = wantedCodes(options)
  const quarters = Math.max(1, Number(options.quarters) || 32)
  try {
    const storedByCode = (code) => store.listMetricValues(ticker, { metricCodes: [code] })
    const need = {}
    const parts = {}
    for (const code of codes) {
      const stored = storedByCode(code)
      const half = code === 'DIVIDENDS_PAID' ? 'dividends' : 'buybacks'
      need[half] = force || stored.length === 0
      if (!need[half]) {
        parts[half] = {
          code,
          success: true,
          skipped: true,
          rows: 0,
          message: `${ticker}：本地已有 ${stored.length} 条${code === 'DIVIDENDS_PAID' ? '股息' : '回购'}数据，跳过构建`
        }
      }
    }
    if (!Object.values(need).some(Boolean)) {
      const series = limitQuarters(returnsFromStore(store, ticker), quarters)
      return {
        ticker,
        market: store.getCompany(ticker)?.market ?? market,
        success: true,
        skipped: true,
        rows: series,
        source: 'fin.db',
        quarters,
        periodCount: series.length,
        parts,
        message: Object.values(parts)
          .map((part) => part.message)
          .join('；'),
        warnings
      }
    }

    // OpenD announcements first; the dispatcher degrades to East Money when the
    // OpenD client is not running (`sources.shareholderReturns`).
    const company = store.getCompany(ticker)
    const fyEndMonth = normalizeFyeMonth(company?.fy_end_month)
    const fetcher = options.fetcher ?? ((args) => fetchShareholderReturns(args))
    // Period labels are NATURAL quarters, so fyEndMonth is no longer part of the
    // slotting contract; it is still forwarded for provider compatibility.
    const fetched = await fetcher({ ticker, config, quarters, fyEndMonth })
    // A custom fetcher (tests) returns the bare payload; the dispatcher wraps it.
    const payload = fetched?.data ?? fetched
    if (Array.isArray(fetched?.warnings)) warnings.push(...fetched.warnings)
    const provider = fetched?.provider ?? payload?.provider ?? 'eastmoney'
    const derived = rowsFromCorporateActions(payload, {
      currency: company?.currency ?? null
    })
    warnings.push(...derived.warnings)
    const allRows = returnRowsFromSeries(
      { rows: derived.rows, source: payload?.path ?? null },
      {
        ticker,
        currency: company?.currency ?? null,
        periodType: 'SINGLE_Q',
        source: provider === 'eastmoney' ? 'EASTMONEY' : 'FUTU_API',
        confidence: provider === 'eastmoney' ? 75 : 80
      }
    )
    const builtCodes = Object.entries(need)
      .filter(([, yes]) => yes)
      .map(([half]) => (half === 'dividends' ? 'DIVIDENDS_PAID' : 'SHARE_BUYBACK'))
    const rows = allRows.filter((row) => builtCodes.includes(row.metric_code))

    // Retire only the rows the fresh fetch supersedes, for the codes actually
    // rebuilt: legacy annual rows from filing cash-flow statements (KEYWORD) AND
    // rows left by the other provider (switching futu <-> eastmoney must not
    // leave two values for the same quarter). A half with no fresh data keeps
    // whatever is stored — a missing buy-back series must never delete stored
    // dividends, and vice versa.
    const keepSource = provider === 'eastmoney' ? 'EASTMONEY' : 'FUTU_API'
    const superseded = builtCodes.filter((code) => rows.some((row) => row.metric_code === code))
    for (const code of superseded) {
      const stale = ['KEYWORD', keepSource === 'EASTMONEY' ? 'FUTU_API' : 'EASTMONEY']
      const retired = store.deleteMetricValues
        ? store.deleteMetricValues(ticker, { metricCodes: [code], sources: stale })
        : 0
      if (retired)
        warnings.push(
          `已清理 ${retired} 条旧的${code === 'DIVIDENDS_PAID' ? '股息' : '回购'}指标值（改用${SOURCE_LABEL[provider] ?? provider}季度数据）`
        )
      // Period labels moved from fiscal quarters to natural quarters, so rows of
      // the SAME source can carry the old (fiscal) label. Retire the same-source
      // rows inside the freshly covered span that the rebuild did not reproduce;
      // anything older than the oldest fresh period is history and stays.
      const fresh = rows.filter((row) => row.metric_code === code).map((row) => row.fiscal_period)
      const freshSet = new Set(fresh)
      if (freshSet.size && store.listMetricValues) {
        const oldest = [...freshSet].sort((a, b) => periodSortKey(a) - periodSortKey(b))[0]
        const remapped = store
          .listMetricValues(ticker, { metricCodes: [code], source: keepSource })
          .filter((row) => !freshSet.has(row.fiscal_period) && periodSortKey(row.fiscal_period) > periodSortKey(oldest))
          .map((row) => row.fiscal_period)
        const cleaned = remapped.length
          ? store.deleteMetricValues(ticker, { metricCodes: [code], sources: [keepSource], periods: remapped })
          : 0
        if (cleaned)
          warnings.push(
            `已清理 ${cleaned} 条期标签不正确的旧${code === 'DIVIDENDS_PAID' ? '股息' : '回购'}数据（已改为自然年季度）`
          )
      }
    }
    persistDerived(store, rows)

    const builtOf = (code) => rows.filter((row) => row.metric_code === code).length
    const periodsOf = (code) =>
      new Set(rows.filter((row) => row.metric_code === code).map((row) => row.fiscal_period)).size
    if (need.dividends) {
      const count = builtOf('DIVIDENDS_PAID')
      parts.dividends = {
        code: 'DIVIDENDS_PAID',
        success: count > 0,
        skipped: false,
        rows: count,
        message:
          count > 0
            ? `${ticker}：${periodsOf('DIVIDENDS_PAID')} 个季度，${count} 个股息指标值（${SOURCE_LABEL[provider] ?? provider}）`
            : `${ticker}：${SOURCE_LABEL[provider] ?? provider}未返回股息记录`
      }
    }
    if (need.buybacks) {
      const count = builtOf('SHARE_BUYBACK')
      parts.buybacks = {
        code: 'SHARE_BUYBACK',
        success: count > 0,
        skipped: false,
        rows: count,
        message:
          count > 0
            ? `${ticker}：${periodsOf('SHARE_BUYBACK')} 个季度，${count} 个回购指标值（${SOURCE_LABEL[provider] ?? provider}）`
            : `${ticker}：${SOURCE_LABEL[provider] ?? provider}未返回回购记录`
      }
    }

    const series = limitQuarters(returnsFromStore(store, ticker), quarters)
    const success = Object.values(parts).some((part) => part.success === true)
    return {
      ticker,
      market: market ?? payload?.market ?? null,
      success,
      skipped: false,
      rows: series,
      source: payload?.path ?? null,
      provider,
      quarters,
      periodCount: series.length,
      metricCount: rows.length,
      parts,
      message: Object.values(parts)
        .map((part) => part.message)
        .filter(Boolean)
        .join('；'),
      warnings
    }
  } catch (err) {
    const msg = String(err?.message ?? err)
    warnings.push(msg)
    return {
      ticker,
      market,
      success: false,
      skipped: false,
      rows: limitQuarters(returnsFromStore(store, ticker), quarters),
      source: null,
      quarters,
      periodCount: 0,
      parts: {},
      message: `${ticker} 股东回报构建失败: ${msg}`,
      warnings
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
 * Convert raw corporate-action records into quarterly rows.
 * Several announcements inside one quarter are summed into a single value.
 *
 * Two upstream layouts are accepted: announcements (futu, A-share plans) that
 * carry a per-share amount needing a share count, and period totals (the HK/US
 * cash-flow fallback) that already state the money paid out.
 * @param {{dividends?:any[], buybacks?:any[], totals?:any[], issuedShares?:number|null, splits?:any[]}} payload
 * @param {{currency?:string|null}} [options]
 * @returns {{rows:Array<{period:string,buyback:number|null,dividend:number|null}>, warnings:string[]}}
 */
export function rowsFromCorporateActions(payload, options = {}) {
  const warnings = []
  const buckets = new Map()
  const bucket = (period, currency) => {
    if (!buckets.has(period))
      buckets.set(period, { period, buyback: null, dividend: null, currency: currency ?? options.currency ?? null })
    const entry = buckets.get(period)
    if (!entry.currency && currency) entry.currency = currency
    return entry
  }

  // Period totals: no share count involved, amounts are already in millions.
  for (const item of Array.isArray(payload?.totals) ? payload.totals : []) {
    if (!item?.period) continue
    const entry = bucket(item.period, options.currency)
    if (Number.isFinite(Number(item.dividend))) entry.dividend = round((entry.dividend ?? 0) + Number(item.dividend), 2)
    if (Number.isFinite(Number(item.buyback))) entry.buyback = round((entry.buyback ?? 0) + Number(item.buyback), 2)
  }

  const shares = Number(payload?.issuedShares)
  const dividends = Array.isArray(payload?.dividends) ? payload.dividends : []
  if (dividends.length && !(Number.isFinite(shares) && shares > 0) && !dividends.some((d) => Number(d?.shares) > 0)) {
    warnings.push('数据源未返回总股本，股息无法折算为金额，已跳过')
  }
  for (const item of dividends) {
    const per = parseDividendPerShare(item?.statement)
    if (!per || !Number.isFinite(per.perShare) || per.perShare <= 0) continue
    const date = normalizeActionDate(
      item?.ex_date ?? item?.record_date ?? item?.dividend_payable_date ?? item?.pub_date
    )
    // An announcement may carry the share count in force at that time; otherwise
    // the payload-wide figure applies — and it is TODAY's count, so every split
    // after the dividend date has to be unwound before multiplying a pre-split
    // per-share amount.
    const count =
      Number(item?.shares) > 0 ? Number(item.shares) : sharesAtDate(shares, payload?.splits, date)
    if (!(Number.isFinite(count) && count > 0)) continue
    // The period is the NATURAL quarter of the action date: a fiscal label
    // (fyEndMonth=3 would turn 2026-09 into "2027Q2") reads as a future quarter.
    const period = date ? naturalLabel(date) : null
    if (!period) continue
    const entry = bucket(period, per.currency)
    const amount = round((per.perShare * count) / 1e6, 2)
    entry.dividend = round((entry.dividend ?? 0) + amount, 2)
  }

  for (const item of Array.isArray(payload?.buybacks) ? payload.buybacks : []) {
    const money = Number(item?.buy_back_money)
    if (!Number.isFinite(money) || money <= 0) continue
    const date = normalizeActionDate(
      item?.end_date_str ?? item?.publ_date_str ?? item?.publ_date ?? item?.end_reg_date_str ?? item?.change_date_str
    )
    const period = date ? naturalLabel(date) : null
    if (!period) continue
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
