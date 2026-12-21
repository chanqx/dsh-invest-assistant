/**
 * East Money (东方财富) shareholder-return fetcher — the no-OpenD fallback for
 * dividends and share buy-backs.
 *
 * It returns the SAME payload shape the futu corporate-actions bridge produces
 * (`{issuedShares, dividends, buybacks}`, plus `totals`), so the L3
 * shareholder-return service converts both sources with one code path. Two
 * upstream layouts are needed:
 *
 *   A-share  RPT_SHAREBONUS_DET carries one row per distribution PLAN with the
 *            per-10-share cash amount and the share count in force, so a real
 *            per-announcement dividend is rebuilt (amount = perShare x shares)
 *            and bucketed by its ex-dividend date, exactly like a futu one.
 *   HK / US  no per-announcement cash amount is published, so the cash-flow
 *            statement is used instead: it reports the dividends actually paid
 *            and the money spent on buy-backs per REPORTING PERIOD. Those rows
 *            arrive as `totals` and need no share count.
 *
 * @module lib/infra/eastmoney/shareholderReturns
 */
import { fetchText, naturalLabel, normalizeTicker, toDataSourceCode } from '../base/util.js'

/** Datacenter host for the announcement-style reports (WEB client tables). */
const WEB_ENDPOINT = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
/** Datacenter host for the F10 statement tables (PC client tables). */
const F10_ENDPOINT = 'https://datacenter.eastmoney.com/securities/api/data/v1/get'

/**
 * @param {{ticker:string, config:any, quarters?:number}} options
 * @returns {Promise<{code:string, market:string, issuedShares:number|null,
 *   dividends:any[], buybacks:any[], totals:Array<{date:string,period:string,
 *   period_type:string,dividend:number|null,buyback:number|null}>,
 *   currency:string|null, provider:string, path:string, warnings:string[]}>}
 */
export async function fetchShareholderReturns({ ticker: input, config, quarters } = {}) {
  const { ticker, market } = normalizeTicker(input)
  const code = toDataSourceCode(ticker)
  const settings = config?.eastmoneyStatements ?? {}
  const warnings = []
  const payload = {
    code,
    market,
    issuedShares: null,
    dividends: [],
    buybacks: [],
    totals: [],
    currency: null,
    provider: 'eastmoney',
    path: 'eastmoney',
    warnings
  }
  // Report names / hosts / item codes all come from config — see
  // `config/infra/eastmoney-statements.json` (`shareholderReturns`).
  const spec = settings.shareholderReturns?.[String(market ?? '').toLowerCase()] ?? {}
  if (!spec.report) throw new Error(`eastmoney shareholder returns: no report configured for market ${market}`)
  if (market === 'CN') Object.assign(payload, await cnDividends({ ticker, spec, settings, warnings, quarters }))
  else Object.assign(payload, await cashTotals({ market, code, spec, settings, warnings }))

  if (!payload.dividends.length && !payload.buybacks.length && !payload.totals.length) {
    throw new Error(`eastmoney shareholder returns: no dividend or buy-back records for ${code}`)
  }
  return payload
}

/**
 * A-share plans: `10派256.00元(含税)` over the plan's share count.
 *
 * Only executed plans count — a board proposal or a pre-announcement carries no
 * cash amount yet, and including it would overstate the quarter.
 */
async function cnDividends({ ticker, spec, settings, warnings, quarters }) {
  const rows = await query({
    endpoint: endpointOf('web'),
    reportName: spec.report,
    filter: `(SECURITY_CODE="${bareCode(ticker)}")`,
    sortColumns: 'REPORT_DATE',
    source: spec.source,
    timeoutMs: settings.timeoutMs
  })
  const wanted = Number(quarters) > 0 ? Number(quarters) : 32
  const since = new Date(Date.now() - (Math.ceil(wanted / 4) + 1) * 365.25 * 24 * 3600 * 1000)
  const dividends = []
  for (const row of rows) {
    if (String(row.ASSIGN_PROGRESS ?? '').trim() !== spec.doneStatus) continue
    const exDate = dateOnly(row.EX_DIVIDEND_DATE)
    if (!exDate || new Date(exDate) < since) continue
    const statement = planStatement(row.IMPL_PLAN_PROFILE)
    if (!statement) continue
    const shares = Number(row.TOTAL_SHARES)
    dividends.push({
      statement,
      ex_date: exDate,
      // Per-announcement share count: buy-backs move it between plans.
      shares: Number.isFinite(shares) && shares > 0 ? shares : null
    })
  }
  if (!dividends.length) warnings.push('东方财富未返回已实施的 A 股分红方案')
  const issuedShares = dividends.find((d) => d.shares)?.shares ?? null
  return { issuedShares, dividends, currency: 'CNY' }
}

/**
 * HK / US: money actually paid out per reporting period, straight from the cash
 * flow statement. Needs no share count.
 */
async function cashTotals({ market, code, spec, settings, warnings }) {
  const rows = await query({
    endpoint: endpointOf(spec.endpoint),
    reportName: spec.report,
    filter: market === 'HK' ? `(SECUCODE="${bareCode(code)}.HK")` : `(SECURITY_CODE="${bareCode(code)}")`,
    sortColumns: 'REPORT_DATE',
    source: spec.source ?? 'F10',
    timeoutMs: settings.timeoutMs
  })
  const buckets = new Map()
  let currency = null
  // A period end can be published twice — as the standalone quarter and as the
  // year-to-date restatement. Keep the standalone one and drop the cumulative
  // duplicate, otherwise the same money lands in one quarter twice.
  const standalone = new Set()
  for (const row of rows) {
    if (!isSingleQuarterRow(row)) continue
    const date = dateOnly(row.REPORT_DATE)
    if (date) standalone.add(date + '|' + String(row.STD_ITEM_CODE ?? '').trim())
  }
  for (const row of rows) {
    const item = String(row.STD_ITEM_CODE ?? '').trim()
    if (item !== spec.dividend && item !== spec.buyback) continue
    // Take the currency from a matched row, not from an unrelated first row.
    currency ??= currencyOf(row, settings)
    const date = dateOnly(row.REPORT_DATE)
    const amount = Number(row.AMOUNT)
    if (!date || !Number.isFinite(amount)) continue
    // Superseded by a standalone quarter row of the same period end.
    if (!isSingleQuarterRow(row) && standalone.has(date + '|' + item)) continue
    // Period label = the NATURAL quarter of the reporting period end. The cash
    // flow table labels the row with the company's fiscal quarter (BABA's
    // 2026-09-30 is "2026/Q2"), which would surface as a future 2027Q2.
    if (!buckets.has(date)) {
      buckets.set(date, {
        date,
        period: naturalLabel(date),
        period_type: periodTypeOf(row),
        dividend: null,
        buyback: null
      })
    }
    const entry = buckets.get(date)
    // Cash-flow lines are outflows (negative); a shareholder return is an amount.
    const value = Math.round((Math.abs(amount) / 1e6) * 100) / 100
    if (item === spec.dividend) entry.dividend = add(entry.dividend, value)
    else entry.buyback = add(entry.buyback, value)
  }
  const totals = [...buckets.values()].filter((e) => e.dividend != null || e.buyback != null)
  if (!totals.length) warnings.push(`东方财富未返回${market === 'HK' ? '港股' : '美股'}股息/回购数据`)
  return { totals, currency }
}

function add(current, value) {
  return Math.round(((current ?? 0) + value) * 100) / 100
}

/** `001` is the annual report; every other type is a year-to-date interim. */
function periodTypeOf(row) {
  if (String(row.DATE_TYPE_CODE ?? '').trim() === '001') return 'FY'
  return String(row.REPORT ?? '').endsWith('/FY') ? 'FY' : 'CUMULATIVE'
}

/**
 * Whether a cash-flow row is a STANDALONE quarter, as opposed to the same money
 * restated year-to-date.
 *
 * The upstream table publishes both for one period end ('单季报' = the quarter,
 * '累计季报' = the months from fiscal-year start to that quarter), and summing
 * them double-counts: Alphabet's 2025Q3 buyback is $11.5bn, yet the quarter row
 * ($11.5bn) plus the nine-month row ($39.8bn) add up to $51.3bn. Only the
 * standalone figure is the quarter's spend.
 */
function isSingleQuarterRow(row) {
  const type = String(row.REPORT_TYPE ?? '').trim()
  return type === '单季报' || type === '單季報'
}

/**
 * Rewrite an A-share plan into the `每N股派X元` form the shared dividend parser
 * understands, so only ONE per-share parser exists in the codebase.
 * `10派256.00元(含税)` -> `每10股派256.00元`.
 * @param {string} text
 * @returns {string|null} null for plans with no cash amount
 */
export function planStatement(text) {
  const value = String(text ?? '').trim()
  // A plan qualifier may sit between the share count and 派
  // ('10特殊派191.06元(含税)'). Without allowing it the plan matched nothing and
  // was dropped silently, so the quarter lost a real dividend.
  const ten = value.match(/^(\d+)\s*(?:特殊|特别|中期|年末|年度|现金|分红|股息|股利|第[一二三四五六七八九十]+次)?\s*派\s*([0-9]+(?:\.[0-9]+)?)/)
  if (ten) return `每${ten[1]}股派${ten[2]}元`
  const per = value.match(/每股(?:派|派发|分配)\s*(?:现金)?\s*([0-9]+(?:\.[0-9]+)?)/)
  if (per) return `每股派${per[1]}元`
  return null
}

/** Datacenter host by logical endpoint name (`web` announcements / `f10` statements). */
function endpointOf(name) {
  return name === 'f10' ? F10_ENDPOINT : WEB_ENDPOINT
}

/** Bare code without the exchange suffix (`600519.SH` -> `600519`). */
function bareCode(code) {
  const parts = String(code).split('.')
  return parts.length > 1 ? parts[1] : parts[0]
}

/** One datacenter report, first page only (the windows are per-quarter). */
async function query({ endpoint, reportName, filter, sortColumns, source, timeoutMs }) {
  const params = new URLSearchParams({
    reportName,
    columns: 'ALL',
    filter,
    pageNumber: '1',
    pageSize: '500',
    sortTypes: '-1',
    sortColumns,
    source,
    client: source === 'WEB' ? 'WEB' : 'PC'
  })
  const { text } = await fetchText(`${endpoint}?${params}`, {
    timeoutMs: timeoutMs ?? 20000,
    headers: { referer: 'https://emweb.securities.eastmoney.com/' }
  })
  return JSON.parse(text)?.result?.data ?? []
}

/** `2026-09-30 00:00:00` -> `2026-09-30`. */
function dateOnly(value) {
  const text = String(value ?? '').slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null
}

/** Chinese currency name -> ISO code, through the shared statements config. */
function currencyOf(row, settings) {
  const raw = String(row?.CURRENCY ?? '').trim()
  if (/^[A-Z]{3}$/.test(raw)) return raw
  return settings.currencies?.[raw] ?? null
}
