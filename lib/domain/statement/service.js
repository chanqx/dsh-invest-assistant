/**
 * Statement domain service (L3): the three financial statements.
 *
 * Three operations with strict, distinct contracts:
 *   query()      read-only against the store; never touches the network.
 *   build()      inspect the store first and fetch only what is missing.
 *   forceBuild() fetch and overwrite, bounded by an explicit period range.
 *
 * Acquisition goes exclusively through the statements infrastructure wrapper,
 * which answers from East Money by default and from Futu OpenD when
 * `sources.statements.provider` says so. Segment extraction and keyword
 * supplement belong to other domains/services and are deliberately not
 * triggered here.
 * @module lib/domain/statement
 */
import { createStore, closeStore } from '../../infra/db/store.js'
import { fetchStatements } from '../../infra/statements.js'
import { mapStatements } from './mapper.js'
import { normalizeTicker, parsePeriod, periodSortKey } from '../../infra/base/util.js'

/**
 * Read stored statement rows. Pure read: no build, no download.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{periods?: string[]|string, periodType?: string, store?: any}} [options]
 * @returns {{ticker:string, company:any, rows:any[], periods:string[], stored:boolean}}
 */
export function query(config, inputTicker, options = {}) {
  const { ticker } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  try {
    const company = store.getCompany(ticker)
    const filter = options.periodType ? { periodType: options.periodType } : {}
    let rows = store.listMetricValues(ticker, filter)
    let periods = store.listPeriods(ticker, options.periodType)
    const wanted = normalizePeriodFilter(options.periods)
    if (wanted.length) {
      const keep = new Set(wanted)
      rows = rows.filter((r) => keep.has(r.fiscal_period))
      periods = periods.filter((p) => keep.has(p))
    }
    return { ticker, company, rows, periods, stored: rows.length > 0 }
  } finally {
    if (ownStore) closeStore(store)
  }
}

/**
 * Build statements. When a period range is supplied and every period in it is
 * already stored, nothing is fetched. Otherwise the provider is queried once
 * and only the missing range (or the whole requested window) is written.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{periods?: number, startPeriod?: string, endPeriod?: string, store?: any, force?: boolean, fetcher?: Function}} [options]
 */
export async function build(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const warnings = []
  try {
    const range = resolveRange(config, options)
    if (!options.force && !range.startPeriod && !range.endPeriod) {
      const stored = store.countDistinctPeriods(ticker)
      if (stored >= range.periods) {
        return {
          ticker,
          market: store.getCompany(ticker)?.market ?? market,
          success: true,
          skipped: true,
          message: `${ticker}：本地已有 ${stored} 期（不少于请求的 ${range.periods} 期），跳过构建`,
          periodCount: stored,
          metricCount: store.countMetricValues(ticker),
          warnings
        }
      }
    }
    if (!options.force && range.startPeriod && range.endPeriod) {
      const missing = missingPeriods(store, ticker, range)
      if (!missing.length) {
        const company = store.getCompany(ticker)
        return {
          ticker,
          market: company?.market ?? market,
          success: true,
          skipped: true,
          message: `${ticker}（${company?.market ?? market}）：${range.startPeriod}–${range.endPeriod} 本地数据已完整，跳过构建`,
          periodCount: missing.length ? 0 : store.countDistinctPeriods(ticker),
          metricCount: store.countMetricValues(ticker),
          warnings
        }
      }
    }
    return await fetchAndStore(config, ticker, market, store, range, warnings, options)
  } catch (err) {
    const msg = String(err?.message ?? err)
    warnings.push(msg)
    try {
      store.insertBatch({ ticker, source: 'BUILD', status: 'FAILED', report: JSON.stringify({ error: msg, warnings }) })
    } catch {
      /* batch logging is best effort */
    }
    return {
      ticker,
      market,
      success: false,
      skipped: false,
      message: `${ticker} 采集失败: ${msg}`,
      periodCount: 0,
      metricCount: 0,
      warnings
    }
  } finally {
    if (ownStore) await closeStore(store)
  }
}

/**
 * Force a fetch bounded by an explicit period range. A range is mandatory so a
 * caller cannot accidentally trigger a full-history rebuild.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{startPeriod?: string, endPeriod?: string, periods?: number, store?: any, fetcher?: Function}} [options]
 */
export async function forceBuild(config, inputTicker, options = {}) {
  if (!options.startPeriod && !options.endPeriod) {
    throw new Error('forceBuild requires an explicit period range (startPeriod / endPeriod)')
  }
  return build(config, inputTicker, { ...options, force: true })
}

/** Resolve the requested window into normalized labels. */
function resolveRange(config, options) {
  const startPeriod = parsePeriod(options.startPeriod)?.label ?? null
  const endPeriod = parsePeriod(options.endPeriod)?.label ?? null
  const periods = Number(options.periods) > 0 ? Number(options.periods) : (config?.query?.maxPeriods ?? 16)
  return { startPeriod, endPeriod, periods }
}

/** Normalize a period filter into a label array. */
function normalizePeriodFilter(periods) {
  if (!periods) return []
  const list = Array.isArray(periods) ? periods : String(periods).split(/[,，\s]+/)
  return list.map((p) => parsePeriod(p)?.label).filter(Boolean)
}

/**
 * Periods inside [startPeriod, endPeriod] that hold no stored rows at all.
 * @param {any} store
 * @param {string} ticker
 * @param {{startPeriod:string, endPeriod:string}} range
 */
function missingPeriods(store, ticker, range) {
  const stored = new Set(store.listPeriods(ticker))
  return periodsInRange(range).filter((p) => !stored.has(p))
}

/**
 * Total order for period labels, used by range filtering.
 *
 * periodSortKey() ties a fiscal year with the Q4 of the same calendar year, which
 * is fine for display sorting but wrong for a range: a FY2025 window would also
 * match 2025Q4. Here a fiscal year sorts strictly after Q4 and before the next Q1.
 * @param {string} period
 */
function orderOf(period) {
  const parsed = parsePeriod(period)
  if (!parsed) return Number.NaN
  return parsed.year * 100 + (parsed.fy ? 45 : parsed.quarter * 10)
}

/**
 * Enumerate quarter and fiscal-year labels between two period labels.
 * @param {{startPeriod:string, endPeriod:string}} range
 */
export function periodsInRange(range) {
  const start = parsePeriod(range.startPeriod)
  const end = parsePeriod(range.endPeriod ?? range.startPeriod)
  if (!start || !end) return []
  const startKey = orderOf(start.label)
  const endKey = orderOf(end.label)
  const out = []
  for (let year = start.year; year <= end.year; year++) {
    for (const quarter of [1, 2, 3, 4]) {
      const label = `${year}Q${quarter}`
      const key = orderOf(label)
      if (key >= startKey && key <= endKey) out.push(label)
    }
    const fy = `FY${year}`
    const fyKey = orderOf(fy)
    if (fyKey >= startKey && fyKey <= endKey) out.push(fy)
  }
  return out
}

/** Chinese label of a statements provider, for user-facing build messages. */
const SOURCE_LABEL = { futu: '富途 OpenD', eastmoney: '东方财富' }

/**
 * Persisted `source` marker of each provider. It must match the vocabulary the
 * store refreshes and the query layer prioritises, otherwise a rebuild leaves
 * stale rows of the other provider behind.
 * @param {string} [provider]
 */
function sourceCode(provider) {
  return provider === 'futu' ? 'FUTU_API' : 'EASTMONEY'
}

/** Fetch from the provider, map, then persist. */
async function fetchAndStore(config, ticker, market, store, range, warnings, options) {
  const fetcher = options.fetcher ?? fetchStatements
  const fetched = await fetcher({ ticker, periods: range.periods, config, force: options.force === true })
  const existing = store.getCompany(ticker)
  const mapped = mapStatements(fetched.data, {
    fieldMapping: config.fieldMapping,
    market: fetched.data?.market ?? market,
    ticker,
    fyEndMonth: existing?.fy_end_month ?? undefined,
    applyDerived: true,
    source: sourceCode(fetched.provider)
  })
  warnings.push(...(fetched.warnings ?? []))
  warnings.push(...(mapped.warnings ?? []))
  const ranged = Boolean(range.startPeriod || range.endPeriod)
  const rows = ranged ? mapped.rows.filter((r) => inRange(r.fiscal_period, range)) : mapped.rows
  store.upsertCompany({
    ticker,
    market: mapped.market ?? fetched.data?.market ?? market,
    name: fetched.data?.name ?? existing?.name ?? null,
    currency: mapped.currency ?? null,
    fy_end_month: mapped.fyEndMonth
  })
  if (ranged) {
    // Ranged builds must not wipe periods outside the window: upsert per row.
    for (const row of rows) store.upsertMetricValue(ticker, row)
  } else {
    store.replaceMetricValues(ticker, rows)
  }
  const periodLabels = [...new Set(rows.map((r) => r.fiscal_period))].sort(
    (a, b) => periodSortKey(a, mapped.fyEndMonth) - periodSortKey(b, mapped.fyEndMonth)
  )
  store.insertBatch({
    ticker,
    source: sourceCode(fetched.provider),
    status: 'SUCCESS',
    periods: periodLabels.join(','),
    report: JSON.stringify({
      provider: fetched.provider,
      path: fetched.path ?? null,
      warnings,
      periodCount: periodLabels.length,
      metricCount: rows.length
    })
  })
  return {
    ticker,
    market: mapped.market ?? market,
    success: true,
    skipped: false,
    provider: fetched.provider,
    message: `${ticker}（${mapped.market ?? market}）：${periodLabels.length} 期，${rows.length} 个指标值，币种 ${mapped.currency ?? '未知'}，财年结束月 ${mapped.fyEndMonth}（数据源 ${SOURCE_LABEL[String(fetched.provider ?? 'eastmoney')] ?? fetched.provider}）`,
    periodCount: periodLabels.length,
    metricCount: rows.length,
    warnings
  }
}

/** Whether a period label falls inside the requested window. */
function inRange(period, range) {
  if (!range.startPeriod && !range.endPeriod) return true
  const key = orderOf(period)
  if (!Number.isFinite(key)) return false
  if (range.startPeriod && key < orderOf(range.startPeriod)) return false
  if (range.endPeriod && key > orderOf(range.endPeriod)) return false
  return true
}

export { mapStatements }
