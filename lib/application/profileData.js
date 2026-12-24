/**
 * Enriched profile-data assembler for the interactive page.
 * Adds segment cards (top-level only), return/cash series, and composition trees.
 * @module lib/application/profileData
 */
import fs from 'node:fs'
import path from 'node:path'
import { createStore, closeStore } from '../infra/db/store.js'
import { loadExtractionConfig } from '../infra/base/config.js'
import { filterReportsByPeriods, financialSegmentQuery, ingestSegments, segmentPeriodWindow } from '../domain/segment/service.js'
import { download as downloadFilings } from '../domain/filing/service.js'
import { query as queryShareholderReturns } from '../domain/shareholderReturn/service.js'
import { ensureData, ensureSegmentData } from './orchestrator.js'
import { returnsFromStore } from '../infra/db/derivePersist.js'
import {
  filingDir,
  normalizeFyeMonth,
  normalizeTicker,
  parsePeriod,
  periodSortKey,
  round,
  yearAgo
} from '../infra/base/util.js'

const PRI = { FUTU_API: 0, EASTMONEY: 1, DERIVED: 2, KEYWORD: 3, RAG: 4, SEGMENT_PARSE: 5 }
function buildIndex(rows, currency = null) {
  const m = new Map()
  for (const r of rows) {
    const k = r.metric_code + '|' + r.fiscal_period
    if (!m.has(k)) m.set(k, [])
    m.get(k).push(r)
  }
  // Rows for one period can carry two currencies (a filing quotes RMB and its
  // US$ convenience translation). `pick` takes the first entry, so the reporting
  // currency has to sort ahead of a translation, or FCF would subtract a dollar
  // figure from a yuan operating cash flow.
  const offCurrency = (r) => (currency && r.currency && r.currency !== currency ? 1 : 0)
  for (const a of m.values())
    a.sort((x, y) => offCurrency(x) - offCurrency(y) || (PRI[x.source] ?? 9) - (PRI[y.source] ?? 9))
  return m
}

/**
 * Canonical lookup key for a period label.
 *
 * The page shows a half-year reporter's interim column as '2026H1' while the
 * stored rows keep the natural label '2026Q2'; parsePeriod already knows that
 * alias, so every index read goes through it and both spellings resolve.
 */
function periodKey(period) {
  return parsePeriod(period)?.label ?? period
}
function pick(index, code, period, type) {
  const a = index.get(code + '|' + periodKey(period)) || []
  if (!a.length) return null
  const t = type ? a.filter((r) => r.period_type === type) : a
  return (t.length ? t : a)[0]
}

/**
 * Quarters that actually carry financial-statement data.
 *
 * Corporate actions (buybacks / dividends) are dated by their trade day and are
 * stored as SINGLE_Q rows as well, so a buyback settled in October creates a
 * '2026Q4' bucket before that quarter's financials are published. Such a bucket
 * holds no revenue and must never become the dossier's latest period, so only
 * periods carrying at least one filing metric stay eligible — the two
 * corporate-action codes live in the cash-flow catalog section but come from
 * announcements, not from a filing, so they are excluded here. Periods beyond
 * the current natural quarter are dropped too: they can only come from a
 * mis-dated upstream record.
 */
const ACTION_ONLY_CODES = new Set(['SHARE_BUYBACK', 'DIVIDENDS_PAID'])
function statementPeriods(rows, config) {
  const codes = new Set(
    ['income', 'balance', 'cashflow']
      .flatMap((s) => config.catalog.byStatement(s).map((d) => d.code))
      .filter((c) => !ACTION_ONLY_CODES.has(c))
  )
  const now = new Date()
  const cap = now.getUTCFullYear() * 10 + (Math.floor(now.getUTCMonth() / 3) + 1)
  const out = new Set()
  for (const r of rows) {
    if (r.value == null || !codes.has(r.metric_code)) continue
    if (periodSortKey(r.fiscal_period) > cap) continue
    out.add(r.fiscal_period)
  }
  return out
}
/**
 * Requested window in QUARTERS — the only unit this page accepts.
 *
 * Every panel is quarter driven, so `years` is gone from the contract; a
 * year count is derived inside the corporate-actions bridge when it needs one.
 * @param {{quarters?:number}} options
 * @param {number} [fallback=16]
 */
function quartersOf(options, fallback = 16) {
  return Math.max(1, Number(options.quarters) || fallback)
}
/** Periods ascending oldest -> newest (x-axis order for every trend chart). */
function periodsOf(rows, limit, periodType, statementSet) {
  const keep = periodType === 'FY' ? (p) => p.startsWith('FY') : (p) => !p.startsWith('FY')
  const all = [
    ...new Set(
      rows
        .filter((r) => keep(r.fiscal_period) && (!statementSet || statementSet.has(r.fiscal_period)))
        .map((r) => r.fiscal_period)
    )
  ]
  const asc = all.sort((a, b) => periodSortKey(a) - periodSortKey(b))
  return asc.slice(Math.max(0, asc.length - limit))
}
/** Granularity that actually carries revenue (annual-only filers fall back to FY). */
function pickPeriodType(rows, requested) {
  const types = [...new Set(rows.map((r) => r.period_type))]
  if (requested && types.includes(requested)) return requested
  const hasRevenue = (t) => rows.some((r) => r.period_type === t && r.metric_code === 'REVENUE' && r.value != null)
  const order = ['SINGLE_Q', 'CUMULATIVE', 'FY'].filter((t) => types.includes(t))
  return order.find(hasRevenue) ?? order[0] ?? 'FY'
}

/**
 * Does this issuer report half-yearly (interim + annual) instead of quarterly?
 *
 * Hong Kong and several other markets publish only an interim report and an
 * annual report, so the stored CUMULATIVE rows carry one label per year — the
 * natural 30 June quarter, i.e. 2026Q2. Read as a quarter that column looks
 * like a Q2 with every other quarter missing; read as a half-year it is simply
 * H1. Detected from the data rather than the market so a quarterly filer that
 * happens to be listed in Hong Kong is never relabelled:
 *  - flow rows exist for at least two distinct years,
 *  - every interim quarter seen is Q2 (never Q1 or Q3),
 *  - annual (FY) flow rows exist to pair with them.
 *
 * H1 is the calendar half-year, so a non-December fiscal year end (whose interim
 * closes in some other natural quarter) is deliberately NOT relabelled: it keeps
 * the existing quarterly view rather than printing an H1 column that would not
 * mean January–June.
 * @param {Array<any>} rows
 * @param {any} config
 */
function isHalfYearReporter(rows, config) {
  const flow = new Set(config.catalog.list.filter((d) => d.value_type === 'FLOW').map((d) => d.code))
  const quarters = new Set()
  const years = new Set()
  let hasAnnual = false
  for (const r of rows) {
    if (r.value == null || !flow.has(r.metric_code)) continue
    if (r.period_type === 'FY') {
      hasAnnual = true
      continue
    }
    if (r.period_type !== 'CUMULATIVE') continue
    const p = parsePeriod(r.fiscal_period)
    if (!p || p.fy) continue
    quarters.add(p.quarter)
    years.add(p.year)
  }
  if (!hasAnnual || years.size < 2) return false
  return quarters.size === 1 && quarters.has(2)
}

/** Interim column label: the 30 June cumulative period is H1, not Q2. @param {string} period */
function interimLabel(period) {
  const p = parsePeriod(period)
  if (!p || p.fy || p.quarter !== 2) return period
  return p.year + 'H1'
}

/**
 * Periods of one EXACT period_type, oldest -> newest.
 *
 * periodsOf() filters by label only, so the balance-sheet's SINGLE_Q 2025Q4 rows
 * would leak a Q4 column into a CUMULATIVE axis and leave it empty for every
 * income row. The 收入和利润 axis must list only periods that actually carry the
 * granularity it reads, hence this stricter variant.
 * @param {Array<any>} rows
 * @param {string} periodType
 * @param {number} limit
 * @param {Set<string>|null} statementSet
 */
function periodsByType(rows, periodType, limit, statementSet) {
  const set = new Set(
    rows
      .filter(
        (r) =>
          r.period_type === periodType &&
          r.value != null &&
          (!statementSet || statementSet.has(r.fiscal_period))
      )
      .map((r) => r.fiscal_period)
  )
  const asc = [...set].sort((a, b) => periodSortKey(a) - periodSortKey(b))
  return asc.slice(Math.max(0, asc.length - limit))
}

/**
 * Periods for the 收入和利润 panel: interim (H1) and annual (FY) columns on one
 * axis when the issuer is half-yearly, otherwise the granularity's own axis.
 * Ascending oldest -> newest, like every trend list.
 */
function revenueProfitPeriods(rows, limit, periodType, statementSet, halfYear) {
  // Quarterly reporters keep their existing axis untouched: only the half-yearly
  // case needs the stricter, period_type-scoped list.
  if (!halfYear) return periodsOf(rows, limit, periodType, statementSet)
  // Half-year issuers file interim results as CUMULATIVE H1 rows. A legacy
  // SINGLE_Q history (older quarters, or balance-sheet-only Q4 rows) must not
  // decide this axis: those columns hold no income value and would render empty.
  const interim = periodsByType(rows, 'CUMULATIVE', limit, statementSet).map(interimLabel)
  const annual = periodsByType(rows, 'FY', Math.max(4, limit * 2), statementSet)
  const all = [...new Set([...interim, ...annual])].sort((a, b) => periodSortKey(a) - periodSortKey(b))
  return all.slice(Math.max(0, all.length - limit))
}

/**
 * Period type a displayed period reads from: FY labels read the annual rows,
 * and a half-year interim column reads the cumulative H1 rows.
 */
function periodTypeOf(period, periodType) {
  const p = String(period)
  if (p.startsWith('FY')) return 'FY'
  if (/^\d{4}H1$/.test(p)) return 'CUMULATIVE'
  return periodType
}
/**
 * Annual (FY) period list for the cash-flow panel's first row.
 *
 * The three activity totals read as a statement of the fiscal year, so this row
 * uses FY rows only. The window derives from the page's quarter window (4 quarters
 * = 1 year) so both rows cover roughly the same horizon, and it is capped at the
 * configured max period count.
 */
function annualPeriodsOf(rows, quarters, statementSet) {
  const years = Math.max(1, Math.ceil((Number(quarters) || 16) / 4))
  const keep = (p) => p.startsWith('FY')
  const all = [
    ...new Set(
      rows
        .filter((r) => keep(r.fiscal_period) && (!statementSet || statementSet.has(r.fiscal_period)))
        .map((r) => r.fiscal_period)
    )
  ]
  const asc = all.sort((a, b) => periodSortKey(a) - periodSortKey(b))
  return asc.slice(Math.max(0, asc.length - Math.min(years, 10)))
}

// Shareholder returns (dividends / buybacks) are counted, stored and shown
// per quarter. The page plots the stored quarterly rows directly.
function quarterlyReturns(ticker, quarters, store) {
  const rows = store ? returnsFromStore(store, ticker) : []
  return [...rows].sort((a, b) => periodSortKey(a.period) - periodSortKey(b.period)).slice(-quarters)
}

/**
 * Ensure segment data exists; extract from local filings when missing.
 * `rebuilt` tells the caller whether this call really re-parsed the filings, so a
 * build route can report "本地已有数据，跳过" honestly instead of claiming a rebuild.
 */
export async function ensureSegments(config, ticker, store, options = {}) {
  let segments = store.listSegments(ticker)
  let values = store.listSegmentValues(ticker)
  // readOnly: only return what's persisted, never extract (FCF/segment builds are
  // triggered explicitly by their own section buttons).
  if (options.readOnly) return { segments, values, warnings: [], rebuilt: false }
  const window = segmentPeriodWindow(values, options)
  const incremental = !options.force && segments.length > 0 && values.length > 0
  if (incremental && window.missing.length === 0) return { segments, values, warnings: [], rebuilt: false }
  const warnings = []
  let { dir, files } = segmentFilingFiles(config, ticker)
  if (!loadExtractionConfig(config, ticker))
    return { segments, values, warnings: [`缺少分部提取配置：config/segment/extraction/${ticker}.json`], rebuilt: false }
  // A build button is an explicit request to produce segment data, so it must be
  // able to fetch the filings it needs: the segment-only path parses local files
  // and would otherwise stop at "no filings" instead of downloading them.
  if (!files.length || (incremental && window.missing.length > 0)) {
    const downloaded = await downloadFilings(config, ticker, {})
    warnings.push(...(downloaded.warnings ?? []))
    ;({ dir, files } = segmentFilingFiles(config, ticker))
  }
  if (!files.length)
    return { segments, values, warnings: [...warnings, `${dir} 下无财报文件，无法提取分部`], rebuilt: false }
  // Segment-only rebuild: ingest the parsed records directly without re-fetching
  // three-statement data (the profile page's 业务分部 build button).
  if (options.segmentOnly) {
    try {
      let parseFiles = files
      if (incremental) {
        const fyeMonth = normalizeFyeMonth(store.getCompany(ticker)?.fy_end_month)
        parseFiles = filterReportsByPeriods(files, window.missing, fyeMonth)
        if (!parseFiles.length) {
          warnings.push(`未找到可补齐 ${window.missing.join(' / ')} 的财报文件`)
          return { segments, values, warnings, rebuilt: false, missing: window.missing }
        }
      }
      const res = await ingestSegments({ config, ticker, files: parseFiles, store, preserveExisting: incremental })
      warnings.push(...(res.warnings ?? []))
      const latest = store.listSegmentValues(ticker)
      const remaining = segmentPeriodWindow(latest, options).missing
      if (remaining.length) warnings.push(`分部构建后仍缺少: ${remaining.join(' / ')}`)
      return {
        segments: store.listSegments(ticker),
        values: latest,
        warnings,
        // Only a run that actually produced records counts as a rebuild; a failed
        // parse must not be reported as 「已重建」.
        rebuilt: res.extracted === true && remaining.length === 0,
        missing: remaining
      }
    } catch (err) {
      warnings.push(`分部重建失败: ${String(err?.message ?? err)}`)
      return { segments, values, warnings, rebuilt: false, missing: window.missing }
    }
  }
  const ensured = await ensureSegmentData(config, ticker, store, {
    force: options.force === true,
    quarters: options.quarters,
    periods: options.periods,
    limit: options.limit
  })
  warnings.push(...(ensured.result?.warnings || []))
  segments = store.listSegments(ticker)
  values = store.listSegmentValues(ticker)
  return { segments, values, warnings, rebuilt: ensured.built === true, missing: ensured.result?.missing ?? window.missing }
}

/** Local filing files usable for segment extraction (one list for both build paths). */
function segmentFilingFiles(config, ticker) {
  const dir = filingDir(config.paths, ticker)
  if (!fs.existsSync(dir)) return { dir, files: [] }
  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.(pdf|html?)$/i.test(f))
    .sort()
    .map((f) => path.join(dir, f))
  return { dir, files }
}

/**
 * Rebuild ONLY segment data from local filings for a ticker (used by the 业务分部
 * section's build button). Extracts the full available quarterly range and ingests
 * it into fin_segment / fin_segment_value without touching three-statement rows.
 *
 * `options.force` must be forwarded: without it `ensureSegments` short-circuits on
 * "store already has rows" and the 强制构建 button silently returns cached data.
 * @param {{force?:boolean, quarters?:number}} [options]
 */
export async function rebuildSegmentsOnly(config, inputTicker, options = {}) {
  const { ticker } = normalizeTicker(inputTicker)
  const store = createStore(config)
  try {
    const { values, warnings, rebuilt, missing = [] } = await ensureSegments(config, ticker, store, {
      segmentOnly: true,
      force: options.force === true,
      quarters: options.quarters
    })
    if (!values.length)
      return { ok: false, rebuilt, values: 0, error: warnings[warnings.length - 1] ?? '分部脚本未解析出有效数据。', warnings }
    if (missing.length)
      return {
        ok: false,
        rebuilt: false,
        segments: store.listSegments(ticker).length,
        values: values.length,
        missing,
        error: `分部构建未覆盖请求窗口，仍缺少 ${missing.join(' / ')}`,
        warnings
      }
    const periods = [...new Set(values.map((v) => v.fiscal_period))].sort((a, b) => periodSortKey(a) - periodSortKey(b))
    return {
      ok: true,
      rebuilt,
      segments: store.listSegments(ticker).length,
      values: values.length,
      warnings,
      periods
    }
  } finally {
    await closeStore(store)
  }
}

/* ------------------------------------------------------------------ *
 * Dossier assembly (formerly the companyProfile application service)
 * ------------------------------------------------------------------ */

// Margin metrics are derived from two statement legs; everything else is read raw.
const RATIO_DEFS = {
  GROSS_MARGIN: { num: 'GROSS_PROFIT', den: 'REVENUE' },
  OPERATING_MARGIN: { num: 'OPERATING_INCOME', den: 'REVENUE' },
  NET_MARGIN: { num: 'NET_INCOME', den: 'REVENUE' }
}
const RP_KEYS = ['REVENUE', 'OPERATING_INCOME', 'NET_INCOME', 'GROSS_MARGIN', 'OPERATING_MARGIN', 'NET_MARGIN']
const RP_TREND = ['REVENUE', 'OPERATING_INCOME', 'GROSS_MARGIN', 'OPERATING_MARGIN']

/** Periods newest -> oldest, used for the 'latest' picks of a dossier. */
function availablePeriods(rows, periodType, limit, statementSet) {
  const keep = periodType === 'FY' ? (p) => p.startsWith('FY') : (p) => !p.startsWith('FY')
  const set = new Set(
    rows
      .filter(
        (r) =>
          r.period_type === periodType && keep(r.fiscal_period) && (!statementSet || statementSet.has(r.fiscal_period))
      )
      .map((r) => r.fiscal_period)
  )
  return [...set].sort((a, b) => periodSortKey(b) - periodSortKey(a)).slice(0, limit)
}
function ratioValue(index, code, period, periodType) {
  const rule = RATIO_DEFS[code]
  if (!rule) return null
  const num = pick(index, rule.num, period, periodType)?.value,
    den = pick(index, rule.den, period, periodType)?.value
  if (num == null || den == null || Number(den) === 0) return null
  return round((Number(num) / Number(den)) * 100, 2)
}
/**
 * Capital expenditure for one period: the filing-extracted ICS_CAPEX (KEYWORD
 * source) wins, the statement CAPEX row is the fallback. Every place that shows
 * capex — the 自由现金流 card, its trend, the 构成 tree and FCF — must call this
 * so the same quarter never shows two different amounts.
 */
function capexValue(index, period, periodType) {
  return (pick(index, 'ICS_CAPEX', period, periodType) ?? pick(index, 'CAPEX', period, periodType))?.value ?? null
}
function fcfValue(index, period, periodType) {
  const ocf = pick(index, 'OPERATING_CF', period, periodType)?.value
  const capex = capexValue(index, period, periodType)
  // FCF needs BOTH legs. Treating a missing CAPEX as 0 would report FCF = OCF,
  // silently overstating free cash flow, so leave it empty instead.
  if (ocf == null || capex == null) return null
  return round(Number(ocf) - Math.abs(Number(capex)), 2)
}
function valueAt(index, code, period, periodType) {
  if (RATIO_DEFS[code]) return ratioValue(index, code, period, periodType)
  if (code === 'FREE_CASH_FLOW') return fcfValue(index, period, periodType)
  if (code === 'CAPEX') return capexValue(index, period, periodType)
  return pick(index, code, period, periodType)?.value ?? null
}
function yoyAt(index, code, period, periodType) {
  const base = yearAgo(period)
  if (!base) return null
  const cur = valueAt(index, code, period, periodType),
    prior = valueAt(index, code, base, periodType)
  if (cur == null || prior == null || Number(prior) === 0) return null
  return round(((Number(cur) - Number(prior)) / Math.abs(Number(prior))) * 100, 1)
}
/**
 * Percentage-point change for ratio metrics (毛利率/营业利润率/净利率).
 * A margin is already expressed in percent, so its year-on-year movement is
 * measured in percentage points rather than a relative percentage.
 */
function ppYoyAt(index, code, period, periodType) {
  if (!RATIO_DEFS[code]) return null
  const base = yearAgo(period)
  if (!base) return null
  const cur = valueAt(index, code, period, periodType),
    prior = valueAt(index, code, base, periodType)
  if (cur == null || prior == null) return null
  return round(Number(cur) - Number(prior), 2)
}
/** Trend series in the same order as the period list (newest first). */
function seriesFor(index, code, periods, periodType) {
  return periods.map((period) => ({
    period,
    value: valueAt(index, code, period, periodType),
    yoy: yoyAt(index, code, period, periodType),
    yoyPp: ppYoyAt(index, code, period, periodType)
  }))
}
function metricLabel(config, code) {
  const def = config.catalog.get(code)
  return def ? def.name_cn : code
}

/**
 * Empty dossier for a ticker with no local data yet.
 *
 * It keeps the exact same section shapes as a real profile (identity / 收入和利润 /
 * 现金及债务 / 股东回报 / notes), with every value null, so the page can draw the
 * full dossier — every panel keeps its own build button — instead of a single
 * 'query failed' panel. Only enabled through options.emptyOnMissing, which the
 * HTTP read path sets; callers that need a hard failure keep getting it.
 */
function emptyDossier(config, ticker, market, options, notes, message) {
  const quarters = quartersOf(options)
  if (message && !notes.includes(message)) notes.unshift(message)
  const company = { ticker, market, currency: null, fy_end_month: 12 }
  const mapKeys = (codes, withPp) =>
    codes.map((code) => ({
      code,
      label: metricLabel(config, code),
      value: null,
      yoy: null,
      ...(withPp ? { yoyPp: null } : {})
    }))
  const rpKey = mapKeys(RP_KEYS, true),
    cdKey = mapKeys(['OPERATING_CF', 'FREE_CASH_FLOW', 'CAPEX'], false)
  const segments = { available: false, markdown: '', periods: [] }
  const view = {
    ticker,
    market,
    company,
    fyEndMonth: 12,
    periodType: 'SINGLE_Q',
    periodList: [],
    rpPeriods: [],
    rpLatest: null,
    latest: '',
    quarters,
    rpKey,
    rpTrend: [],
    segments,
    cdKey,
    cdTrend: [],
    retRows: [],
    retLatest: null,
    retSource: null,
    notes
  }
  const profile = {
    identity: { ticker, market, currency: null, fyEndMonth: 12 },
    revenueProfit: {
      latestPeriod: null,
      periods: [],
      basis: '最近季度',
      keyMetrics: rpKey,
      trend: { periods: [], metrics: [] },
      segments
    },
    cashDebt: { latestPeriod: null, keyMetrics: cdKey, trend: { periods: [], metrics: [] } },
    shareholderReturns: { basePeriod: null, keyMetrics: null, trend: [], source: null },
    notes
  }
  return { ok: true, empty: true, ticker, market, currency: null, profile, view }
}

/**
 * Assemble the three-section financial dossier (收入和利润 / 现金及债务 / 股东回报).
 * Rendering-agnostic: returns the structured `profile` plus the flat `view` input
 * that the view layer (profileMarkdown / interactiveHtml) renders.
 * @param {object} config
 * @param {string} inputTicker
 * @param {object} [options] quarters / quarter / targetQuarter / store / emptyOnMissing
 */
export async function assembleProfile(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config),
    ownStore = !options.store
  const notes = [],
    emptyOnMissing = options.emptyOnMissing === true
  try {
    // A plain page query only reads what is already in fin.db. With emptyOnMissing
    // we never call ensureData (which would acquire upstream data for a ticker the
    // user merely typed), so an unknown ticker renders an empty dossier instantly.
    const backfill = emptyOnMissing ? { backfilled: false } : await ensureData(config, ticker, store)
    if (backfill.backfilled) notes.push('本地期间数不足，已自动补采一次')
    const company = store.getCompany(ticker)
    if (!company) {
      if (emptyOnMissing)
        return emptyDossier(
          config,
          ticker,
          market,
          options,
          notes,
          '本地无该公司财务报表数据，请点击各板块「构建」采集'
        )
      return failedDossier(ticker, '无本地数据，请先执行 invest_build')
    }
    const rows = store.listMetricValues(ticker)
    if (!rows.length) {
      if (emptyOnMissing)
        return emptyDossier(config, ticker, market, options, notes, '库中无指标值，请点击各板块「构建」采集')
      return failedDossier(ticker, '库中无指标值')
    }
    const index = buildIndex(rows, company.currency ?? null)
    const fyEndMonth = normalizeFyeMonth(company.fy_end_month)
    const quarters = quartersOf(options)
    // Pick the granularity that actually carries revenue. A US filer whose XBRL
    // only exposes annual flows (e.g. LI) has SINGLE_Q balance-sheet dates but no
    // quarterly income, so falling back to FY is what makes the profile readable.
    const periodType = pickPeriodType(rows, options.periodType)
    const statementSet = statementPeriods(rows, config)
    let periodList = availablePeriods(rows, periodType, quarters, statementSet)
    // A dossier whose only rows are corporate actions still needs a period axis.
    if (!periodList.length) periodList = availablePeriods(rows, periodType, quarters)
    if (!periodList.length)
      periodList = [...statementSet]
        .filter((p) => (periodType === 'FY' ? p.startsWith('FY') : !p.startsWith('FY')))
        .sort((a, b) => periodSortKey(b) - periodSortKey(a))
        .slice(0, quarters)
    const latest = parsePeriod(options.quarter ?? '')?.label ?? periodList[0]
    if (!latest) {
      if (emptyOnMissing)
        return emptyDossier(config, ticker, market, options, notes, '无可用季度期间，请点击各板块「构建」采集')
      return failedDossier(ticker, '无可用季度期间')
    }
    // 收入和利润 另起一条期间轴：半年报发行人把中报列成 H1 并与 FY 交替，
    // 单纯按季度看会出现「只有 Q2、Q4 全空」的空列。其它面板不受影响。
    // periodList 本身就是最新在前的顺序，这里反转让两条分支的排列一致。
    const halfYear = isHalfYearReporter(rows, config)
    const rpPeriods = halfYear
      ? revenueProfitPeriods(rows, quarters, periodType, statementSet.size ? statementSet : null, true).reverse()
      : periodList
    const rpLatest = (halfYear ? rpPeriods[0] : latest) ?? latest
    const rpKey = RP_KEYS.map((code) => ({
      code,
      label: metricLabel(config, code),
      value: valueAt(index, code, rpLatest, periodTypeOf(rpLatest, periodType)),
      yoy: yoyAt(index, code, rpLatest, periodTypeOf(rpLatest, periodType)),
      yoyPp: ppYoyAt(index, code, rpLatest, periodTypeOf(rpLatest, periodType))
    }))
    const rpTrendCodes = RP_TREND.filter((code) =>
      rpPeriods.some((p) => valueAt(index, code, p, periodTypeOf(p, periodType)) != null)
    )
    const rpTrend = rpTrendCodes.map((code) => ({
      code,
      label: metricLabel(config, code),
      unit: RATIO_DEFS[code] ? 'percent' : 'million',
      series: rpPeriods.map((p) => {
        const type = periodTypeOf(p, periodType)
        return {
          period: p,
          value: valueAt(index, code, p, type),
          yoy: yoyAt(index, code, p, type),
          yoyPp: ppYoyAt(index, code, p, type)
        }
      })
    }))
    let segments = { available: false, markdown: '', periods: [] }
    try {
      // Read-only: segments are built by their own section button, so a profile
      // query must never auto-extract (that path downloads filings when none
      // exist, which turned an empty ticker's refresh into minutes).
      const seg = await financialSegmentQuery(config, ticker, { limit: quarters, autoBuild: false })
      segments = { available: !seg.empty, markdown: seg.markdown ?? '', periods: seg.periods ?? [] }
    } catch (err) {
      notes.push('分部数据查询失败：' + String(err?.message ?? err))
    }

    const balanceCodes = config.catalog
      .byStatement('balance')
      .map((d) => d.code)
      .filter((c) => periodList.some((p) => pick(index, c, p, periodType)?.value != null))
    const cashKeyCodes = ['OPERATING_CF', 'FREE_CASH_FLOW', ...balanceCodes]
    const cdKey = cashKeyCodes.map((code) => ({
      code,
      label: metricLabel(config, code),
      value: valueAt(index, code, latest, periodType),
      yoy: yoyAt(index, code, latest, periodType)
    }))
    const cdTrend = cashKeyCodes.map((code) => ({
      code,
      label: metricLabel(config, code),
      unit: RATIO_DEFS[code] ? 'percent' : 'million',
      series: seriesFor(index, code, periodList, periodType)
    }))

    const targetQuarter = parsePeriod(options.targetQuarter ?? options.quarter ?? '')?.label ?? null
    // Shareholder returns are owned by the L3 shareholderReturn domain service.
    // Every dividend / buyback row is quarterly; filter and display it as-is.
    // Read-only on purpose: the page's 查询 button must never fetch or write, so
    // this is the domain's `query()` (store reads only), never `build()`. Missing
    // halves are filled by the 股东回报 section's own build button.
    const ret = queryShareholderReturns(config, ticker, { store, quarters })
    const storedReturns = ret.rows?.length ? ret.rows : returnsFromStore(store, ticker)
    const retAll = [...storedReturns].sort((a, b) => periodSortKey(b.period) - periodSortKey(a.period))
    const retRows = targetQuarter ? retAll.filter((r) => r.period === targetQuarter) : retAll
    const retLatest = retRows[0] ?? null
    const retSource = ret.source ?? null
    if (!retAll.length) notes.push('暂无股东回报数据（需企业行动或东方财富接口）')

    // Render input for the view layer: plain data only, no formatting decisions.
    const view = {
      ticker,
      market,
      company,
      fyEndMonth,
      periodType,
      periodList,
      rpPeriods,
      rpLatest,
      rpBasis: halfYear ? '半年度（H1）/ 年度（FY）' : '最近季度',
      latest,
      quarters,
      rpKey,
      rpTrend,
      segments,
      cdKey,
      cdTrend,
      retRows,
      retLatest,
      retSource,
      notes
    }
    const profile = {
      identity: { ticker, market, currency: company.currency ?? null, fyEndMonth },
      revenueProfit: {
        latestPeriod: rpLatest,
        // Interim (H1) + annual (FY) columns for a half-yearly issuer; the plain
        // quarterly window otherwise.
        periods: rpPeriods,
        // 口径说明：半年报发行人列「半年度 H1 + 年度 FY」，其余按季度。
        basis: halfYear ? '半年度（H1）/ 年度（FY）' : '最近季度',
        keyMetrics: rpKey,
        trend: { periods: rpPeriods, metrics: rpTrend },
        segments
      },
      cashDebt: { latestPeriod: latest, keyMetrics: cdKey, trend: { periods: periodList, metrics: cdTrend } },
      shareholderReturns: {
        basePeriod: retLatest?.period ?? null,
        keyMetrics: retLatest,
        trend: retRows,
        source: retSource
      },
      notes
    }
    return { ok: true, ticker, market, currency: company.currency ?? null, profile, view }
  } finally {
    if (ownStore) await closeStore(store)
  }
}

function failedDossier(ticker, message) {
  return { ok: false, ticker, error: ticker + ' 公司档案生成失败：' + message }
}

const SEG_METRIC_ORDER = ['REVENUE', 'COST_OF_REVENUE', 'GROSS_PROFIT', 'OPERATING_INCOME', 'ADJUSTED_EBITA']
const SEG_METRIC_LABEL = {
  REVENUE: '收入',
  COST_OF_REVENUE: '成本',
  GROSS_PROFIT: '毛利',
  OPERATING_INCOME: '营业利润',
  ADJUSTED_EBITA: '调整后EBITA'
}
// Ratios are never reported by a filing; they are derived from two segment legs.
// Each margin is listed right after the amount it divides, so the flat 构成 table
// reads 收入 / 毛利 / 毛利率 / 营业利润 / 营业利润率 / 调整后EBITA / EBITA利润率.
// When the segment reports cost, 成本 stays between 收入 and 毛利.
// A rule only fires when both legs are reported for that segment and period.
const SEG_MARGIN_RULES = [
  { code: 'GROSS_MARGIN', name: '毛利率', num: 'GROSS_PROFIT', den: 'REVENUE' },
  { code: 'OPERATING_MARGIN', name: '营业利润率', num: 'OPERATING_INCOME', den: 'REVENUE' },
  { code: 'EBITA_MARGIN', name: 'EBITA利润率', num: 'ADJUSTED_EBITA', den: 'REVENUE' }
]
const SEG_METRIC_SEQUENCE = []
for (const code of SEG_METRIC_ORDER) {
  SEG_METRIC_SEQUENCE.push(code)
  for (const rule of SEG_MARGIN_RULES) if (rule.num === code) SEG_METRIC_SEQUENCE.push(rule.code)
}
for (const rule of SEG_MARGIN_RULES) SEG_METRIC_LABEL[rule.code] = rule.name

/**
 * Segment cards: TOP-LEVEL segments only (level 1 / no parent).
 * Segment trends run oldest -> newest.
 */
function segmentCards(segments, values, limit) {
  if (!segments.length) return []
  const byCode = new Map(segments.map((s) => [s.segment_code, s]))
  const isTop = (s) => !s.parent_code && Number(s.level ?? 1) <= 1
  const tops = segments.filter(isTop).filter((s) => s.segment_code !== 'TOTAL' && s.segment_code !== 'SKIP')
  const qPeriods = [...new Set(values.map((v) => v.fiscal_period))]
    .filter((p) => !p.startsWith('FY'))
    .sort((a, b) => periodSortKey(a) - periodSortKey(b))
  const use = qPeriods.slice(Math.max(0, qPeriods.length - limit))
  return tops
    .map((s) => {
      const points = []
      for (const code of SEG_METRIC_ORDER) {
        const rows = values
          .filter((v) => v.segment_code === s.segment_code && v.metric_code === code && use.includes(v.fiscal_period))
          .sort((a, b) => periodSortKey(a.fiscal_period) - periodSortKey(b.fiscal_period))
        if (!rows.length) continue
        const latest = rows[rows.length - 1],
          prior = rows.length > 1 ? rows[rows.length - 2] : null
        const yoy =
          latest.yoy != null
            ? latest.yoy
            : prior && prior.value
              ? round(((latest.value - prior.value) / Math.abs(prior.value)) * 100, 1)
              : null
        points.push({
          code,
          name: SEG_METRIC_LABEL[code],
          value: latest.value,
          yoy,
          unit: 'million',
          series: rows.map((r) => ({ period: r.fiscal_period, value: r.value, yoy: r.yoy }))
        })
      }
      return {
        segmentCode: s.segment_code,
        segmentName: s.segment_name || s.segment_code,
        level: s.level,
        period: use[use.length - 1] || null,
        points
      }
    })
    .filter((c) => c.points.length)
}

/**
 * Hierarchical segment composition: every segment with its parent/level,
 * periods ascending, values per metric. Used by the 业务分部 构成 modal.
 */
export function segmentComposition(segments, values, limit) {
  if (!segments.length) return null
  const qPeriods = [...new Set(values.map((v) => v.fiscal_period))]
    .filter((p) => !p.startsWith('FY'))
    .sort((a, b) => periodSortKey(a) - periodSortKey(b))
  // 构成 reads newest -> oldest; segment cards / trend charts stay oldest -> newest.
  const periods = qPeriods.slice(Math.max(0, qPeriods.length - limit)).reverse()
  const reported = SEG_METRIC_ORDER.filter((code) => values.some((v) => v.metric_code === code))
  // Each margin is derived per segment only when both of its legs are reported.
  const derived = SEG_MARGIN_RULES.filter((rule) => reported.includes(rule.num) && reported.includes(rule.den))
  const metrics = SEG_METRIC_SEQUENCE.filter((code) => reported.includes(code) || derived.some((r) => r.code === code))
  // Segment-metric periods differ (Q1 is derived, early years lack gross profit),
  // so expose the union of periods that actually carry data.
  const covered = [
    ...new Set(
      values.filter((v) => v.metric_code && SEG_METRIC_ORDER.includes(v.metric_code)).map((v) => v.fiscal_period)
    )
  ]
  const nodes = segments
    .filter((s) => s.segment_code !== 'TOTAL' && s.segment_code !== 'SKIP')
    .sort(
      (a, b) =>
        Number(a.level ?? 1) - Number(b.level ?? 1) || String(a.segment_code).localeCompare(String(b.segment_code))
    )
  // Raw amounts per segment/metric/period, extended in place with the derived ratios.
  const raw = new Map()
  for (const v of values)
    if (v.metric_code && SEG_METRIC_ORDER.includes(v.metric_code) && v.value != null)
      raw.set(v.segment_code + '|' + v.metric_code + '|' + v.fiscal_period, Number(v.value))
  // Derive over every in-range quarter (not only the displayed window) so each
  // column can still look up its year-ago margin for the pp YoY.
  for (const s of nodes)
    for (const rule of derived) {
      for (const p of qPeriods) {
        const num = raw.get(s.segment_code + '|' + rule.num + '|' + p),
          den = raw.get(s.segment_code + '|' + rule.den + '|' + p)
        if (num == null || den == null || !den) continue
        raw.set(s.segment_code + '|' + rule.code + '|' + p, round((num / den) * 100, 2))
      }
    }
  const valueOf = (seg, code, p) => (raw.has(seg + '|' + code + '|' + p) ? raw.get(seg + '|' + code + '|' + p) : null)
  return {
    periods,
    coveredPeriods: covered.sort((a, b) => periodSortKey(a) - periodSortKey(b)),
    metrics,
    metricLabels: SEG_METRIC_LABEL,
    marginCodes: derived.map((r) => r.code),
    segments: nodes.map((s) => ({
      code: s.segment_code,
      name: s.segment_name || s.segment_code,
      level: Number(s.level ?? 1),
      parent: s.parent_code ?? null,
      metrics: metrics.map((code) => {
        const ratio = derived.some((r) => r.code === code)
        // YoY of a margin is a percentage-point move; of an amount, a relative change.
        const yoys = periods.map((p) => {
          // Half-year segments use H1/H2 as their own annual bases. parsePeriod grows
          // H1/H2 into Q2/Q4 for alignment, so yearAgo would look for labels that do
          // not exist in fin_segment_value. Shift the year and keep the basis suffix.
          const base = /^(\d{4})(.+)$/.test(p) ? p.replace(/^(\d{4})/, (_, y) => String(Number(y) - 1)) : null
          if (!base) return null
          const cur = valueOf(s.segment_code, code, p),
            prior = valueOf(s.segment_code, code, base)
          if (cur == null || prior == null) return null
          return ratio ? round(cur - prior, 2) : prior === 0 ? null : round(((cur - prior) / Math.abs(prior)) * 100, 1)
        })
        return {
          code,
          unit: ratio ? 'percent' : 'million',
          values: periods.map((p) => valueOf(s.segment_code, code, p)),
          yoys
        }
      })
    }))
  }
}

export function compositionTree(config, index, periods, type, baseCode, statements) {
  // ROE/ROA mix in balance-sheet denominators, so the income panel keeps only
  // margins; ROE/ROA stay available in the balance-sheet view.
  const EXCLUDE_FOR_INCOME = ['ROE', 'ROA']
  // ICS_CAPEX is the same spend as CAPEX measured from the filing text, not a
  // separate component: CAPEX below already prefers it, so a row of its own
  // would print the identical figure twice in the investing section.
  // Cash-flow compositions contain the cash-flow statement only (balance-sheet
  // rows 资产 / 负债 / 股东权益 are excluded entirely); sub-indicators stay so
  // the panel can expand each activity into its detail lines.
  const EXCLUDE_FOR_CASHFLOW = ['ICS_CAPEX']
  const isCashflowScope = !!(statements && statements.includes('cashflow'))
  const defs = (
    statements ? config.catalog.list.filter((d) => statements.includes(d.statement)) : config.catalog.list
  ).filter((d) => {
    if (
      statements &&
      statements.includes('income') &&
      statements.includes('derived') &&
      EXCLUDE_FOR_INCOME.includes(d.code)
    )
      return false
    if (isCashflowScope && EXCLUDE_FOR_CASHFLOW.includes(d.code)) return false
    return true
  })
  // Balance-sheet facts are point-in-time; an annual profile lists FY labels, so
  // fall back to that fiscal year's year-end quarter when the FY label has no row.
  const aliasOf = (p) => {
    const m = /^FY(\d{4})$/.exec(p || '')
    return m ? m[1] + 'Q4' : null
  }
  // FREE_CASH_FLOW is DERIVED: compute it as OCF − |CAPEX| for the same period
  // instead of reading the stored row, whose collection-side value is a
  // CUMULATIVE/FY figure and would disagree with the quarterly cards.
  const val = (code, p) => {
    // A mixed H1+FY axis carries one column per granularity, so the row type
    // follows the column label instead of the tree-wide default.
    const t = periodTypeOf(p, type)
    if (code === 'FREE_CASH_FLOW') return fcfValue(index, p, t)
    // Cross-statement reference row: HK direct-method filings and A-share reports
    // carry no indirect-method block, so the operating section would show no profit
    // starting point at all. Borrow the income statement's net income for the same
    // period. Where the filing does disclose OCF_NET_PROFIT the row stays empty and
    // is hidden, so the tree never prints the same figure twice.
    if (code === 'OCF_PROFIT_REF')
      return pick(index, 'OCF_NET_PROFIT', p, t)?.value != null
        ? null
        : (pick(index, 'NET_INCOME', p, t)?.value ?? null)
    // Capital expenditure reads exactly like the 自由现金流 card: the
    // filing-extracted ICS_CAPEX wins, the statement CAPEX row is the fallback.
    if (code === 'CAPEX') return capexValue(index, p, t)
    const direct = pick(index, code, p, t)?.value
    if (direct != null) return direct
    const alias = aliasOf(p)
    return alias ? (pick(index, code, alias, t)?.value ?? null) : null
  }
  const rr = {
    GROSS_MARGIN: ['GROSS_PROFIT', 'REVENUE'],
    OPERATING_MARGIN: ['OPERATING_INCOME', 'REVENUE'],
    NET_MARGIN: ['NET_INCOME', 'REVENUE'],
    ROE: ['NET_INCOME', 'EQUITY_PARENT'],
    ROA: ['NET_INCOME', 'TOTAL_ASSETS']
  }
  // Parent hierarchy, needed both for the tree and for the child-sum fallback.
  const kidsOf = new Map()
  for (const d of defs) {
    const k = d.parent || null
    if (!kidsOf.has(k)) kidsOf.set(k, [])
    kidsOf.get(k).push(d)
  }
  const memo = new Map()
  /**
   * One cell value: reported amount -> derived ratio -> sum of the children.
   * A filing often reports only the breakdown (营业费用拆成销售/管理/研发，或
   * 流动+非流动资产) and omits the parent total; then the parent is the sum of
   * the children that do carry a value. Summing keeps every level consistent, and
   * memoisation keeps the recursion linear instead of exponential.
   */
  function valueOf(code, p) {
    const key = code + '|' + p
    if (memo.has(key)) return memo.get(key)
    memo.set(key, null) // guards against a malformed parent cycle
    let value = null
    if (rr[code]) {
      const [n, d] = rr[code],
        nv = valueOf(n, p),
        dv = valueOf(d, p)
      if (nv != null && dv != null && Number(dv) !== 0) value = round((Number(nv) / Number(dv)) * 100, 2)
    } else value = val(code, p)
    if (value == null) {
      // Memo rows are references, not components: they must never be summed into
      // their parent.
      const parts = (kidsOf.get(code) || [])
        .filter((k) => !k.memo)
        .map((k) => valueOf(k.code, p))
        .filter((v) => v != null)
      if (parts.length)
        value = round(
          parts.reduce((a, b) => a + Number(b), 0),
          2
        )
    }
    memo.set(key, value)
    return value
  }
  const base = (p) => {
    const c = baseCode === 'TOTAL_ASSETS' ? 'TOTAL_ASSETS' : 'REVENUE'
    const v = valueOf(c, p)
    return v == null || Number(v) === 0 ? null : Number(v)
  }
  /** Cell = value + its share of the section base + YoY (pp for ratios, % for amounts). */
  function cellOf(code, unit, p) {
    const value = valueOf(code, p)
    let ratio = null
    if (unit !== 'percent' && value != null && code !== baseCode) {
      const b = base(p)
      if (b != null) ratio = round((Number(value) / b) * 100, 2)
    }
    let yoy = null,
      yoyPp = null
    const ago = yearAgo(p)
    if (ago) {
      const prior = valueOf(code, ago)
      if (value != null && prior != null) {
        if (unit === 'percent') yoyPp = round(Number(value) - Number(prior), 2)
        else if (Number(prior) !== 0) yoy = round(((Number(value) - Number(prior)) / Math.abs(Number(prior))) * 100, 1)
      }
    }
    return { value, ratio, yoy, yoyPp }
  }
  function nodes(parent) {
    const out = []
    for (const def of kidsOf.get(parent) || []) {
      const unit = rr[def.code] ? 'percent' : def.unit
      const cells = periods.map((p) => cellOf(def.code, unit, p))
      const kids = nodes(def.code)
      if (!cells.some((c) => c.value != null) && !kids.length) continue
      out.push({ code: def.code, name: def.name_cn, unit, derived: !!def.derived, cells, children: kids })
    }
    return out
  }
  return (kidsOf.get(null) || [])
    .map((r) => {
      const unit = rr[r.code] ? 'percent' : r.unit
      const cells = periods.map((p) => cellOf(r.code, unit, p)),
        kids = nodes(r.code)
      if (!cells.some((c) => c.value != null) && !kids.length) return null
      return { code: r.code, name: r.name_cn, unit, derived: !!r.derived, cells, children: kids }
    })
    .filter(Boolean)
}

/**
 * Income-statement reading order: each margin immediately follows the amount it
 * is derived from. Applied server-side so both the API and the page agree.
 */
const MARGIN_ANCHOR = { GROSS_MARGIN: 'GROSS_PROFIT', OPERATING_MARGIN: 'OPERATING_INCOME', NET_MARGIN: 'NET_INCOME' }
function reorderIncome(nodes) {
  if (!Array.isArray(nodes)) return nodes
  const marginCodes = new Set(Object.keys(MARGIN_ANCHOR))
  const out = []
  for (const n of nodes) {
    if (marginCodes.has(n.code)) continue
    out.push(n)
    for (const [margin, anchor] of Object.entries(MARGIN_ANCHOR)) {
      if (anchor !== n.code) continue
      const m = nodes.find((x) => x.code === margin)
      if (m) out.push(m)
    }
  }
  for (const margin of marginCodes) {
    const m = nodes.find((x) => x.code === margin)
    if (m && !out.includes(m)) out.push(m)
  }
  return out
}
/** Full enriched profile. Window is in QUARTERS only (see quartersOf). */
export async function buildRichProfile(
  config,
  inputTicker,
  { quarters = 16, periodType, force = false, emptyOnMissing = false } = {}
) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = createStore(config)
  try {
    const pr = await assembleProfile(config, ticker, { quarters, periodType, emptyOnMissing })
    if (!pr.ok) return { ok: false, error: pr.error }
    const profile = pr.profile
    const rows = store.listMetricValues(ticker),
      index = buildIndex(rows, store.getCompany(ticker)?.currency ?? null)
    // No local data: return the full rich shape with every series empty, so the page
    // can still draw all panels (and their build buttons) above the empty states.
    if (pr.empty || !rows.length)
      return {
        ok: true,
        empty: true,
        ticker,
        market,
        currency: profile.identity?.currency ?? null,
        periodType: periodType || 'SINGLE_Q',
        periods: [],
        compositionPeriods: [],
        incomePeriods: [],
        incomeCompositionPeriods: [],
        profile,
        view: pr.view,
        segmentCards: [],
        segmentComposition: null,
        segmentMarkdown: '',
        segmentWarnings: [],
        compositions: { income: [], balance: [], cashflow: [], cashflowAnnual: [] },
        returns: [],
        cashMetrics: [],
        cashAnnual: [],
        annualPeriods: [],
        annualCompositionPeriods: []
      }
    const type = pickPeriodType(rows, periodType)
    const statementSet = statementPeriods(rows, config)
    const periods = periodsOf(rows, quarters, type, statementSet.size ? statementSet : null)
    // Segments are built by their own section button; here we only READ persisted
    // rows and never trigger extraction (except the pre-existing short-circuit path).
    const seg = await ensureSegments(config, ticker, store, { force: false, readOnly: true })
    const segCards = segmentCards(seg.segments, seg.values, quarters)
    const segmentComp = segmentComposition(seg.segments, seg.values, quarters)
    let segmentMarkdown = ''
    if (!segCards.length) {
      try {
        const q = await financialSegmentQuery(config, ticker, { limit: quarters, autoBuild: false })
        segmentMarkdown = q.markdown || ''
      } catch {}
    }
    // Composition sources per UI spec:
    //  收入和利润 -> income statement only (margins are derived from income items)
    //  自由现金流 -> balance sheet + cash-flow statement
    // 构成 tables read newest -> oldest (2026Q2 left of 2026Q1) while trend charts
    // keep the oldest -> newest order, so only the composition period list is reversed.
    const compPeriods = [...periods].reverse()
    // 收入和利润 的期间轴可能与其它面板不同（半年报发行人列 H1 + FY），
    // 因此它的构成列单独一套；其余板块仍用上面的季度列。
    const halfYear = isHalfYearReporter(rows, config)
    const incomePeriods = halfYear
      ? revenueProfitPeriods(rows, quarters, type, statementSet.size ? statementSet : null, true)
      : periods
    const incomeCompPeriods = [...incomePeriods].reverse()
    // 自由现金流板块第一排（经营/投资/融资）读的是年度（FY）现金流报表，
    // 因此另建一套年度期间与年度构成树；第二排（FCF/资本开支）仍走季度。
    const annualPeriods = annualPeriodsOf(rows, quarters, statementSet.size ? statementSet : null)
    const annualCompPeriods = [...annualPeriods].reverse()
    const compositions = {
      // API order is the income-statement reading order: every margin is emitted
      // right after the amount it divides (毛利率 after 毛利, 营业利润率 after 营业利润).
      income: reorderIncome(compositionTree(config, index, incomeCompPeriods, type, 'REVENUE', ['income', 'derived'])),
      balance: compositionTree(config, index, compPeriods, type, 'TOTAL_ASSETS', ['balance']),
      cashflow: compositionTree(config, index, compPeriods, type, 'REVENUE', ['cashflow']),
      cashflowAnnual: compositionTree(config, index, annualCompPeriods, 'FY', 'REVENUE', ['cashflow'])
    }
    const retRows = quarterlyReturns(ticker, quarters, store)
    // Each series carries the currency stamped on its own stored rows: dividends
    // and buy-backs may be reported in different currencies. Values stay raw; the
    // client converts them to the company's default currency for display.
    const returns = ['buyback', 'dividend']
      .map((k) => ({
        code: k,
        name: k === 'buyback' ? '回购' : '股息',
        unit: 'million',
        currency: retRows.find((r) => r[k + 'Currency']) ?.[k + 'Currency'] ?? null,
        series: retRows.map((r) => ({
          period: r.period,
          value: r[k],
          yoy: r[k + 'Yoy'] ?? null,
          currency: r[k + 'Currency'] ?? null
        }))
      }))
      .filter((s) => s.series.some((x) => x.value != null))
    // 现金流板块三张活动卡（经营净额 / 投资净额 / 融资净额）与自由现金流板块（自由现金流 / 资本开支）共用这份 cashMetrics。
    const cashCodes = ['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF', 'FREE_CASH_FLOW', 'CAPEX'],
      cname = {
        OPERATING_CF: '经营净额',
        INVESTING_CF: '投资净额',
        FINANCING_CF: '融资净额',
        FREE_CASH_FLOW: '自由现金流',
        CAPEX: '资本开支'
      }
    // Row 1 (三大活动净额) is the annual cash-flow statement: FY rows only, YoY against
    // the prior fiscal year. Row 2 (自由现金流/资本开支) stays quarterly.
    const annualSeries = (code, valueOfCode) =>
      annualPeriods.map((p) => {
        const value = valueOfCode(p),
          prior = valueOfCode(yearAgo(p) ?? '')
        const yoy =
          value != null && prior != null && Number(prior) !== 0
            ? round(((Number(value) - Number(prior)) / Math.abs(Number(prior))) * 100, 1)
            : null
        return { period: p, value: value ?? null, yoy }
      })
    const activityValue = (code) => (p) => pick(index, code, p, 'FY')?.value ?? null
    const cashMetrics = cashCodes.map((code) => {
      const annual = code === 'OPERATING_CF' || code === 'INVESTING_CF' || code === 'FINANCING_CF'
      if (annual)
        return {
          code,
          name: cname[code],
          unit: 'million',
          periodType: 'FY',
          series: annualSeries(code, activityValue(code))
        }
      const series = periods.map((p) => {
        const v =
          code === 'FREE_CASH_FLOW'
            ? fcfValue(index, p, type)
            : code === 'CAPEX'
              ? capexValue(index, p, type)
              : pick(index, code, p, type)?.value
        return { period: p, value: v ?? null, yoy: null }
      })
      return { code, name: cname[code], unit: 'million', periodType: type, series }
    })
    return {
      ok: true,
      ticker,
      market,
      currency: profile.currency,
      periodType: type,
      periods,
      compositionPeriods: compPeriods,
      // 收入和利润 自己的期间轴（半年报发行人：H1 + FY 交替）。
      incomePeriods,
      incomeCompositionPeriods: incomeCompPeriods,
      annualPeriods,
      annualCompositionPeriods: annualCompPeriods,
      profile,
      view: pr.view,
      segmentCards: segCards,
      segmentComposition: segmentComp,
      segmentMarkdown,
      segmentWarnings: seg.warnings,
      compositions,
      returns,
      cashMetrics
    }
  } finally {
    await closeStore(store)
  }
}
