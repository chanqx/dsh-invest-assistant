/**
 * Company profile service (view.md): financial dossier with three sections.
 *
 * The service is rendering-agnostic: it returns the structured profile plus the
 * flat `view` model that the interaction layer feeds into its Markdown/HTML
 * renderers (lib/interaction/api/profileView.js).
 * @module lib/application/companyProfile
 */
import { createStore } from '../infra/db/store.js'
import { ensureData } from './orchestrator.js'
import { financialSegmentQuery } from '../domain/segment/service.js'
import { fcfAnalysis } from './fcfAnalysis.js'
import { normalizeTicker, parsePeriod, periodSortKey, round, yearAgo } from '../core/util.js'
import { capexProxyFromBalance } from '../infra/rawReports.js'
import { annualizeReturns, capexRowsFromProxy, persistDerived, returnsFromStore } from '../infra/db/derivePersist.js'
import { build as buildShareholderReturns } from '../domain/shareholderReturn/service.js'

const SOURCE_PRIORITY = { FUTU_API: 0, DERIVED: 1, KEYWORD: 2, RAG: 3, SEGMENT_PARSE: 4 }
const RATIO_DEFS = {
  GROSS_MARGIN: { num: 'GROSS_PROFIT', den: 'REVENUE' },
  OPERATING_MARGIN: { num: 'OPERATING_INCOME', den: 'REVENUE' },
  NET_MARGIN: { num: 'NET_INCOME', den: 'REVENUE' },
}
const RP_KEYS = ['REVENUE', 'OPERATING_INCOME', 'NET_INCOME', 'GROSS_MARGIN', 'OPERATING_MARGIN', 'NET_MARGIN']
const RP_TREND = ['REVENUE', 'OPERATING_INCOME', 'GROSS_MARGIN', 'OPERATING_MARGIN']
const RETURN_NAMES = {
  US: { buyback: ['回购股份', 'REPURCHASE', 'SHARE_BUYBACK'], dividend: ['股息支付', 'DIVIDEND', 'DIVIDENDS_PAID'] },
  HK: { buyback: ['回购股份', 'REPURCHASE', 'SHARE_BUYBACK'], dividend: ['已付股息(融资)', 'DIVIDEND', 'DIVIDENDS_PAID'] },
  CN: { buyback: ['REPURCHASE', 'BUYBACK', '回购股份'], dividend: ['ASSIGN_DIVIDEND_PORFIT', 'DIVIDEND', '股息支付'] },
}

function buildIndex(rows) {
  const index = new Map()
  for (const row of rows) {
    const key = row.metric_code + '|' + row.fiscal_period
    if (!index.has(key)) index.set(key, [])
    index.get(key).push(row)
  }
  for (const list of index.values()) list.sort((a, b) => (SOURCE_PRIORITY[a.source] ?? 9) - (SOURCE_PRIORITY[b.source] ?? 9))
  return index
}
function pick(index, code, period, periodType) {
  const list = index.get(code + '|' + period) ?? []
  if (!list.length) return null
  if (periodType) {
    const typed = list.filter((r) => r.period_type === periodType)
    if (typed.length) return typed[0]
  }
  return list[0]
}
function availablePeriods(rows, periodType, limit) {
  // FY periods are named FY<year>; every other granularity uses <year>Q<n>.
  const keep = (p) => (periodType === 'FY' ? p.startsWith('FY') : !p.startsWith('FY'))
  const set = new Set(rows.filter((r) => r.period_type === periodType && keep(r.fiscal_period)).map((r) => r.fiscal_period))
  return [...set].sort((a, b) => periodSortKey(b) - periodSortKey(a)).slice(0, limit)
}
function ratioValue(index, code, period, periodType) {
  const rule = RATIO_DEFS[code]
  if (!rule) return null
  const num = pick(index, rule.num, period, periodType)?.value
  const den = pick(index, rule.den, period, periodType)?.value
  if (num == null || den == null || Number(den) === 0) return null
  return round((Number(num) / Number(den)) * 100, 2)
}
function fcfValue(index, period, periodType) {
  const ocf = pick(index, 'OPERATING_CF', period, periodType)?.value
  const capex = (pick(index, 'ICS_CAPEX', period, periodType) ?? pick(index, 'CAPEX', period, periodType))?.value
  // FCF needs BOTH legs. Treating a missing CAPEX as 0 would report FCF = OCF,
  // silently overstating free cash flow, so leave it empty instead.
  if (ocf == null || capex == null) return null
  return round(Number(ocf) - Math.abs(Number(capex)), 2)
}
function valueAt(index, code, period, periodType) {
  if (RATIO_DEFS[code]) return ratioValue(index, code, period, periodType)
  if (code === 'FREE_CASH_FLOW') return fcfValue(index, period, periodType)
  return pick(index, code, period, periodType)?.value ?? null
}
function yoyAt(index, code, period, periodType) {
  const base = yearAgo(period)
  if (!base) return null
  const cur = valueAt(index, code, period, periodType)
  const prior = valueAt(index, code, base, periodType)
  if (cur == null || prior == null || Number(prior) === 0) return null
  return round(((Number(cur) - Number(prior)) / Math.abs(Number(prior))) * 100, 1)
}

/**
 * Percentage-point change for ratio metrics (毛利率/营业利润率/净利率).
 * A margin is already expressed in percent, so its year-on-year movement is
 * measured in percentage points rather than a relative percentage. Keeping the
 * unrounded values avoids the "0%" artefact seen when two rounded margins are
 * compared.
 */
function ppYoyAt(index, code, period, periodType) {
  if (!RATIO_DEFS[code]) return null
  const base = yearAgo(period)
  if (!base) return null
  const cur = valueAt(index, code, period, periodType)
  const prior = valueAt(index, code, base, periodType)
  if (cur == null || prior == null) return null
  return round(Number(cur) - Number(prior), 2)
}
/**
 * Trend series in the same order as the period list (newest first). Chart
 * consumers reverse it so the x-axis reads left-to-right chronologically.
 */
function seriesFor(index, code, periods, periodType) {
  return periods.map((period) => ({
    period,
    value: valueAt(index, code, period, periodType),
    yoy: yoyAt(index, code, period, periodType),
    yoyPp: ppYoyAt(index, code, period, periodType),
  }))
}
function metricLabel(config, code) {
  const def = config.catalog.get(code)
  return def ? def.name_cn : code
}


/** CAPEX proxy from the unified raw-report layer (PPE + CIP delta). */
function injectCapexProxy(index, config, ticker, market, periods, precomputed) {
  const missing = periods.filter((p) => !index.has('CAPEX|' + p) && !index.has('ICS_CAPEX|' + p))
  if (!missing.length) return 0
  const all = precomputed ?? capexProxyFromBalance(config, ticker, market, missing)
  const series = (all.series || []).filter((p) => missing.includes(p.period))
  let injected = 0
  for (const point of series) {
    if (!index.has('CAPEX|' + point.period)) index.set('CAPEX|' + point.period, [])
    index.get('CAPEX|' + point.period).push({ metric_code: 'CAPEX', fiscal_period: point.period, period_type: 'SINGLE_Q', value: point.value, source: 'DERIVED', unit: 'million' })
    injected++
  }
  return injected
}

/**
 * Empty dossier for a ticker with no local data yet.
 *
 * It keeps the exact same section shapes as a real profile (identity / 收入和利润 /
 * 现金及债务 / 股东回报 / notes), with every value null, so both renderers can
 * draw the full dossier — every panel keeps its own build button — instead of a
 * single "query failed" panel. Only enabled through options.emptyOnMissing, which
 * the HTTP read path sets; callers that need a hard failure keep getting it.
 */
function emptyDossier(config, ticker, market, options, notes, message) {
  const quarters = Math.max(1, Number(options.quarters) || 16)
  const years = Math.max(1, Number(options.years) || 8)
  if (message && !notes.includes(message)) notes.unshift(message)
  const company = { ticker, market, currency: null, fy_end_month: 12 }
  const mapKeys = (codes, withPp) => codes.map((code) => ({ code, label: metricLabel(config, code), value: null, yoy: null, ...(withPp ? { yoyPp: null } : {}) }))
  const rpKey = mapKeys(RP_KEYS, true)
  const cdKey = mapKeys(['OPERATING_CF', 'FREE_CASH_FLOW', 'CAPEX'], false)
  const segments = { available: false, markdown: '', periods: [] }
  const view = {
    ticker, market, company, fyEndMonth: 12, periodType: 'SINGLE_Q',
    periodList: [], latest: '', quarters, years,
    rpKey, rpTrend: [], segments, cdKey, cdTrend: [],
    fcfChange: null, retRows: [], retLatest: null, retSource: null, notes,
  }
  const profile = {
    identity: { ticker, market, currency: null, fyEndMonth: 12 },
    revenueProfit: { latestPeriod: null, keyMetrics: rpKey, trend: { periods: [], metrics: [] }, segments },
    cashDebt: { latestPeriod: null, keyMetrics: cdKey, trend: { periods: [], metrics: [] }, fcfChange: null },
    shareholderReturns: { baseYear: null, keyMetrics: null, trend: [], source: null },
    notes,
  }
  return { ok: true, empty: true, ticker, market, currency: null, profile, view }
}

export async function companyProfile(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const notes = []
  const emptyOnMissing = options.emptyOnMissing === true
  try {
    // A plain page query only reads what is already in fin.db. With
    // emptyOnMissing we never call ensureData (which would acquire upstream
    // data for a ticker the user merely typed), so an unknown ticker renders
    // an empty dossier instantly and offline.
    const backfill = emptyOnMissing ? { backfilled: false } : await ensureData(config, ticker, store)
    if (backfill.backfilled) notes.push('本地期间数不足，已自动补采一次')
    const company = store.getCompany(ticker)
    if (!company) {
      if (emptyOnMissing) return emptyDossier(config, ticker, market, options, notes, '本地无该公司财务报表数据，请点击各板块「构建」采集')
      return failed(ticker, '无本地数据，请先执行 invest_build')
    }
    const rows = store.listMetricValues(ticker)
    if (!rows.length) {
      if (emptyOnMissing) return emptyDossier(config, ticker, market, options, notes, '库中无指标值，请点击各板块「构建」采集')
      return failed(ticker, '库中无指标值')
    }
    const index = buildIndex(rows)
    const fyEndMonth = company.fy_end_month ?? 12
    const quarters = Math.max(1, Number(options.quarters) || 16)
    const years = Math.max(1, Number(options.years) || 8)
    const types = [...new Set(rows.map((r) => r.period_type))]
    // Pick the granularity that actually carries revenue. A US filer whose XBRL
    // only exposes annual flows (e.g. LI) has SINGLE_Q balance-sheet dates but no
    // quarterly income, so falling back to FY is what makes the profile readable.
    const hasRevenue = (type) => rows.some((r) => r.period_type === type && r.metric_code === 'REVENUE' && r.value != null)
    const candidates = ['SINGLE_Q', 'CUMULATIVE', 'FY'].filter((t) => types.includes(t))
    const periodType = candidates.find(hasRevenue) ?? (candidates.includes('SINGLE_Q') ? 'SINGLE_Q' : (candidates[0] ?? 'FY'))
    let periodList = availablePeriods(rows, periodType, quarters)
    if (!periodList.length) periodList = [...new Set(rows.map((r) => r.fiscal_period))].sort((a, b) => periodSortKey(b) - periodSortKey(a)).slice(0, quarters)
    const latest = parsePeriod(options.quarter ?? '')?.label ?? periodList[0]
    if (!latest) {
      if (emptyOnMissing) return emptyDossier(config, ticker, market, options, notes, '无可用季度期间，请点击各板块「构建」采集')
      return failed(ticker, '无可用季度期间')
    }
    const capexProxy = capexProxyFromBalance(config, ticker, market, periodList)
    const capexInjected = injectCapexProxy(index, config, ticker, market, periodList, capexProxy)
    if (capexInjected) notes.push('部分季度资本开支由固定资产+在建工程增量代理（见 FCF 分析）')

    const rpKey = RP_KEYS.map((code) => ({ code, label: metricLabel(config, code), value: valueAt(index, code, latest, periodType), yoy: yoyAt(index, code, latest, periodType), yoyPp: ppYoyAt(index, code, latest, periodType) }))
    const rpTrendCodes = RP_TREND.filter((code) => periodList.some((p) => valueAt(index, code, p, periodType) != null))
    const rpTrend = rpTrendCodes.map((code) => ({
      code, label: metricLabel(config, code), unit: RATIO_DEFS[code] ? 'percent' : 'million',
      series: seriesFor(index, code, periodList, periodType),
    }))
    let segments = { available: false, markdown: '', periods: [] }
    try {
      const seg = await financialSegmentQuery(config, ticker, { limit: quarters })
      segments = { available: !seg.empty, markdown: seg.markdown ?? '', periods: seg.periods ?? [] }
    } catch (err) { notes.push('分部数据查询失败：' + String(err?.message ?? err)) }

    // Derived rows must be written after any acquisition step, because a rebuild
    // clears DERIVED rows. Persisting here keeps them reusable (principle 2).
    if (capexInjected) persistDerived(store, capexRowsFromProxy(capexProxy, { ticker, currency: company.currency, periodType }))

    const balanceCodes = config.catalog.byStatement('balance').map((d) => d.code).filter((c) => periodList.some((p) => pick(index, c, p, periodType)?.value != null))
    const cashKeyCodes = ['OPERATING_CF', 'FREE_CASH_FLOW', ...balanceCodes]
    const cdKey = cashKeyCodes.map((code) => ({ code, label: metricLabel(config, code), value: valueAt(index, code, latest, periodType), yoy: yoyAt(index, code, latest, periodType) }))
    const cdTrend = cashKeyCodes.map((code) => ({ code, label: metricLabel(config, code), unit: RATIO_DEFS[code] ? 'percent' : 'million', series: seriesFor(index, code, periodList, periodType) }))
    let fcfChange = null
    if (options.fcfAnalysis !== false) {
      try {
        const fcf = await fcfAnalysis(config, ticker, options.quarter ? { period: latest } : {})
        fcfChange = fcf.ok ? { period: fcf.period, basePeriod: fcf.basePeriod, markdown: fcf.report } : { period: null, basePeriod: null, markdown: fcf.error }
      } catch (err) { fcfChange = { markdown: 'FCF 变化分析失败：' + String(err?.message ?? err) } }
    }

    const targetYear = parsePeriod(options.year ?? '')?.label ?? null
    // Shareholder returns are owned by the L3 shareholderReturn domain service:
    // it reads stored rows first and only calls the Futu corporate-actions API
    // when nothing is persisted. Rows are quarterly, so the annual view used by
    // view.md is produced by annualizeReturns (a year with an FY row keeps it).
    const ret = await buildShareholderReturns(config, ticker, { store, years, fetcher: options.returnsFetcher })
    const storedReturns = ret.rows?.length ? ret.rows : returnsFromStore(store, ticker)
    const retAll = annualizeReturns(storedReturns, fyEndMonth)
    const retRows = targetYear ? retAll.filter((r) => r.period === targetYear) : retAll
    const retLatest = retRows[0] ?? null
    const retSource = ret.source ?? null
    if (!retAll.length) notes.push('暂无股东回报数据（需富途企业行动接口）')

    // Render input for the view layer: plain data only, no formatting decisions.
    const view = { ticker, market, company, fyEndMonth, periodType, periodList, latest, quarters, years, rpKey, rpTrend, segments, cdKey, cdTrend, fcfChange, retRows, retLatest, retSource, notes }
    const profile = {
      identity: { ticker, market, currency: company.currency ?? null, fyEndMonth },
      revenueProfit: { latestPeriod: latest, keyMetrics: rpKey, trend: { periods: periodList, metrics: rpTrend }, segments },
      cashDebt: { latestPeriod: latest, keyMetrics: cdKey, trend: { periods: periodList, metrics: cdTrend }, fcfChange },
      shareholderReturns: { baseYear: retLatest?.period ?? null, keyMetrics: retLatest, trend: retRows, source: retSource },
      notes,
    }
    return { ok: true, ticker, market, currency: company.currency ?? null, profile, view }
  } finally {
    if (ownStore) store.close()
  }
}

function failed(ticker, message) {
  return { ok: false, ticker, error: ticker + ' 公司档案生成失败：' + message }
}