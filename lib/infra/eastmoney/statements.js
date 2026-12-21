/**
 * East Money (东方财富) datacenter statements fetcher — a dependency-free
 * statements source for the L3 statement domain service (no OpenD client, no
 * Python sidecar; plain HTTP against the public F10 datacenter API).
 *
 * The API returns one row per (report, standard item). This module pivots those
 * rows into the exact document shape the futu sidecar produces, so the mapper
 * needs no changes: `{ticker, code, market, currency, unit, financialType,
 * cumulative, statements:{income|balance|cashflow:{fields,reports}}, errors}`.
 *
 * Item codes differ per market, so the translation table lives in
 * `config/infra/eastmoney-statements.json` (Chinese item code -> target marker):
 *   'METRIC'   store the amount under the first from-field-mapping.json field id
 *   '!METRIC'  same, negated (sources that report deductions as positives)
 *   '=5013'    store the amount under an explicit field id
 *   '!=5013'   store the negated amount under an explicit field id
 * @module lib/infra/eastmoney/statements
 */
import { fetchText, normalizeTicker, toDataSourceCode } from '../base/util.js'

const STATEMENTS = ['income', 'balance', 'cashflow']

/** East Money DATE_TYPE_CODE -> futu ftype. */
const FTYPE_BY_CN = { '001': 7, '002': 5, '003': 1, '004': 6 }
/** US filings distinguish every single quarter as well as the accumulations. */
const FTYPE_BY_US = { '001': 7, '002': 5, '003': 1, '004': 6, '006': 3, '007': 4, '008': 2 }
/** A-share REPORT_TYPE text -> futu ftype. */
const FTYPE_BY_CN_TEXT = { 年报: 7, 中报: 5, 一季报: 1, 三季报: 6 }

/**
 * @param {{ticker:string, periods?:number, config:any, force?:boolean}} options
 * @returns {Promise<{data:any, provider:string, path?:string}>}
 */
export async function fetchStatements(options) {
  const { config } = options
  const { ticker, market } = normalizeTicker(options.ticker)
  const settings = config?.eastmoneyStatements
  if (!settings?.items) throw new Error('eastmoney statements unavailable: config/infra/eastmoney-statements.json not loaded')
  const marketKey = market.toLowerCase()
  const profile = settings.items[marketKey]
  if (!profile) throw new Error(`eastmoney statements: no item mapping for market ${market}`)

  const secucode = toEastMoneyCode(ticker, market)
  const wanted = Math.max(1, Number(options.periods) || 16)
  const errors = {}
  const data = {
    ticker,
    code: toDataSourceCode(ticker),
    market,
    currency: null,
    unit: 'million',
    financialType: Number(config?.fieldMapping?.markets?.[marketKey]?.financial_type) || 0,
    cumulative: config?.fieldMapping?.markets?.[marketKey]?.cumulative === true,
    statements: {},
    errors
  }

  for (const statement of STATEMENTS) {
    const itemMap = profile[statement] ?? {}
    const reports = settings.reportNames?.[marketKey]?.[statement] ?? []
    if (!reports.length) {
      errors[statement] = 'no report configured'
      continue
    }
    let rows = []
    let usedReport = null
    for (const reportName of reports) {
      rows = await fetchReportRows({ settings, reportName, secucode, market, limit: wanted + 6 })
      if (rows.length) {
        usedReport = reportName
        break
      }
    }
    if (!rows.length) {
      errors[statement] = 'no rows from any configured report'
      continue
    }
    const block = pivotRows(rows, { statement, market, itemMap, settings, fieldMapping: config?.fieldMapping })
    data.statements[statement] = block
    if (!data.currency && block.currency) data.currency = block.currency
    if (!data.name) data.name = rows[0]?.SECURITY_NAME_ABBR ?? null
    if (usedReport) data.sourceReports = { ...(data.sourceReports ?? {}), [statement]: usedReport }
  }

  if (!data.statements.income && !data.statements.balance && !data.statements.cashflow) {
    const detail = [...new Set(Object.values(errors))].join('; ') || 'empty response'
    throw new Error(`eastmoney statements: no data for ${secucode} (${detail})`)
  }
  return { data, provider: 'eastmoney' }
}

/** Bare ticker + market -> East Money SECUCODE (`600519.SH`, `00700.HK`, `BABA.N`). */
function toEastMoneyCode(ticker, market) {
  const code = toDataSourceCode(ticker)
  const [prefix, rest] = code.split('.')
  if (!rest) return code
  if (market === 'HK') return `${rest}.HK`
  if (market === 'CN') return `${rest}.${prefix}`
  // US listings carry an exchange letter that the F10 API does not require:
  // filtering on SECURITY_CODE alone resolves the issuer.
  return rest
}

/** Page through one report until enough distinct periods are collected. */
async function fetchReportRows({ settings, reportName, secucode, market, limit }) {
  const endpoint = settings.endpoints?.[market.toLowerCase()]
  if (!endpoint) throw new Error(`eastmoney statements: no endpoint for market ${market}`)
  const collected = []
  const seen = new Set()
  const maxPages = 8
  for (let page = 1; page <= maxPages; page++) {
    const params = new URLSearchParams({
      reportName,
      columns: 'ALL',
      filter: usFilter(secucode),
      pageNumber: String(page),
      pageSize: String(settings.pageSize ?? 1000),
      sortTypes: '-1',
      sortColumns: 'REPORT_DATE',
      source: market === 'CN' ? 'HSF10' : 'F10',
      client: 'PC'
    })
    const { text } = await fetchText(`${endpoint}?${params}`, {
      timeoutMs: settings.timeoutMs ?? 20000,
      headers: { referer: 'https://emweb.securities.eastmoney.com/' }
    })
    const payload = JSON.parse(text)
    const rows = payload?.result?.data ?? []
    for (const row of rows) {
      const date = dateOnly(row.REPORT_DATE)
      if (!date) continue
      collected.push(row)
      seen.add(date)
    }
    const pages = Number(payload?.result?.pages) || 1
    if (page >= pages || seen.size >= limit || !rows.length) break
  }
  return collected
}

/** US issuers are filtered by bare code; other markets by full SECUCODE. */
function usFilter(secucode) {
  return secucode.includes('.') ? `(SECUCODE="${secucode}")` : `(SECURITY_CODE="${secucode}")`
}

/** `2026-09-30 00:00:00` -> `2026-09-30`. */
function dateOnly(value) {
  const text = String(value ?? '').slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null
}

/**
 * Pivot long rows into `{fields, reports}`: one report per REPORT_DATE with
 * every mapped field id, values converted to millions.
 *
 * Item keys are East Money standard item codes for HK/US and F10 field names
 * for A-share reports; the table in `eastmoney-statements.json` lists them in
 * priority order, and a `?` prefix marks an alias that only fills a field the
 * earlier entries left empty (A-share tables carry both 营业总收入 and 营业收入).
 * @param {any[]} rows
 * @param {{statement:string, market:string, itemMap:any, settings:any, fieldMapping:any}} ctx
 */
function pivotRows(rows, ctx) {
  const { statement, market, itemMap, settings, fieldMapping } = ctx
  const ftypeByCode = market === 'US' ? FTYPE_BY_US : FTYPE_BY_CN
  // A US filing date carries both the single quarter and the year-to-date
  // figures under different REPORT values, so the accumulation depth is part of
  // the group key; HK and A-share dates hold exactly one report each.
  const byKey = new Map()
  for (const row of rows) {
    const date = dateOnly(row.REPORT_DATE)
    if (!date) continue
    const key = `${date}|${accumulationSuffix(row)}`
    if (!byKey.has(key)) byKey.set(key, { date, group: [] })
    byKey.get(key).group.push(row)
  }

  const fields = new Map()
  const reports = []
  for (const { date, group } of byKey.values()) {
    const sample = group[0]
    const ftype = resolveFtype(sample, ftypeByCode)
    const amounts = indexAmounts(group, market)
    const items = new Map()
    for (const [key, marker] of Object.entries(itemMap)) {
      const amount = amounts.get(key)
      if (amount === undefined) continue
      const resolved = resolveTarget(String(marker), { market, statement, fieldMapping })
      if (!resolved) continue
      for (const fieldId of resolved.fieldIds) {
        if (resolved.fallback && items.has(fieldId)) continue
        items.set(fieldId, (items.get(fieldId) ?? 0) + (amount / 1e6) * resolved.sign)
        if (!fields.has(fieldId)) fields.set(fieldId, fieldIdName(fieldMapping, market, statement, fieldId))
      }
    }
    if (!items.size) continue
    reports.push({
      period: periodText(sample, date, ftype),
      periodEnd: date,
      fiscalYear: Number(String(sample.ORIG_FISCAL_YEAR ?? date).slice(0, 4)),
      ftype,
      currency: currencyOf(sample, settings),
      items: [...items.entries()].map(([fieldId, value]) => ({ fieldId, value, yoy: null, qoq: null }))
    })
  }
  reports.sort((a, b) => (a.periodEnd < b.periodEnd ? 1 : a.periodEnd > b.periodEnd ? -1 : 0))
  const currency = reports.find((r) => r.currency)?.currency ?? null
  return {
    fields: [...fields.entries()].map(([fieldId, name]) => ({ fieldId, name })),
    reports,
    currency
  }
}

/**
 * Amounts of one reporting date keyed by item code (HK/US) or field name
 * (A-share), summing duplicates so a repeated line never silently wins.
 * @param {any[]} group
 * @param {string} market
 */
function indexAmounts(group, market) {
  const amounts = new Map()
  for (const row of group) {
    if (market === 'CN') {
      // Wide table: one row carries every item of the period.
      for (const [key, raw] of Object.entries(row)) {
        if (!isCnItemField(key)) continue
        const amount = Number(raw)
        if (!Number.isFinite(amount)) continue
        amounts.set(key, amount)
      }
      continue
    }
    const key = String(row.STD_ITEM_CODE ?? '').trim()
    const amount = Number(row.AMOUNT)
    if (!key || !Number.isFinite(amount)) continue
    amounts.set(key, (amounts.get(key) ?? 0) + amount)
  }
  return amounts
}

/** A-share reports expose items as upper-case F10 column names. */
function isCnItemField(key) {
  return /^[A-Z][A-Z0-9_]{2,}$/.test(key) && !RESERVED_CN_FIELDS.has(key)
}

/** Columns of an A-share row that describe the report rather than an item. */
const RESERVED_CN_FIELDS = new Set([
  'SECUCODE',
  'SECURITY_CODE',
  'SECURITY_NAME_ABBR',
  'ORG_CODE',
  'ORG_TYPE',
  'REPORT_DATE',
  'REPORT_TYPE',
  'REPORT_DATE_NAME',
  'SECURITY_TYPE_CODE',
  'NOTICE_DATE',
  'UPDATE_DATE',
  'CURRENCY',
  'OPINION_TYPE',
  'OSOPINION_TYPE'
])

/** Accumulation suffix of a report: `/FY`, `/Q9`, `/Q6` or the single quarter. */
function accumulationSuffix(row) {
  const report = String(row.REPORT ?? '')
  const match = /\/(FY|Q9|Q6)$/.exec(report)
  return match ? match[1] : 'Q'
}

/** `2027/Q2`, `2026/FY` … used by the mapper for annual detection only. */
function periodText(sample, date, ftype) {
  const report = String(sample.REPORT ?? '').trim()
  if (report) return report
  const year = date.slice(0, 4)
  if (ftype === 7) return `${year}/FY`
  if (ftype === 5) return `${year}/Q6`
  if (ftype === 6) return `${year}/Q9`
  return `${year}/Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`
}

function resolveFtype(sample, ftypeByCode) {
  const code = String(sample.DATE_TYPE_CODE ?? '').trim()
  if (ftypeByCode[code]) return ftypeByCode[code]
  const text = String(sample.REPORT_TYPE ?? '').trim()
  if (FTYPE_BY_CN_TEXT[text]) return FTYPE_BY_CN_TEXT[text]
  const report = String(sample.REPORT ?? '')
  if (report.endsWith('/FY')) return 7
  if (report.endsWith('/Q6')) return 5
  if (report.endsWith('/Q9')) return 6
  return 1
}

/** Currency: A-share already gives an ISO code, HK/US give a Chinese name. */
function currencyOf(sample, settings) {
  const iso = String(sample.CURRENCY_CODE ?? '').trim()
  if (/^[A-Z]{3}$/.test(iso)) return iso
  const raw = String(sample.CURRENCY ?? '').trim()
  if (/^[A-Z]{3}$/.test(raw)) return raw
  return settings.currencies?.[raw] ?? null
}

/**
 * Turn a translation marker into concrete field ids and a sign.
 * @param {string} marker
 * @param {{market:string, statement:string, fieldMapping:any}} ctx
 * @returns {{fieldIds:number[], sign:number, name?:string}|null}
 */
function resolveTarget(marker, ctx) {
  const fallback = marker.startsWith('?')
  const body0 = fallback ? marker.slice(1) : marker
  const negate = body0.startsWith('!')
  const body = negate ? body0.slice(1) : body0
  const sign = negate ? -1 : 1
  if (body.startsWith('=')) {
    const id = Number(body.slice(1))
    return Number.isFinite(id) ? { fieldIds: [id], sign, fallback } : null
  }
  const ids = fieldIdsForMetric(ctx, body)
  return ids.length ? { fieldIds: [ids[0]], sign, fallback } : null
}

/** Resolve a metric name to the field ids from field-mapping.json. */
function fieldIdsForMetric({ market, statement, fieldMapping }, metric) {
  const entry = fieldMapping?.markets?.[String(market).toLowerCase()]?.[statement]?.[metric]
  if (!entry) return []
  // A leading minus in field-mapping.json is the mapper's sign convention for
  // deduction lines, not part of the provider's field id: the datacenter still
  // keys the amount by the bare id, and the mapper applies the sign itself.
  return (Array.isArray(entry) ? entry : [entry])
    .map(Number)
    .filter(Number.isFinite)
    .map(Math.abs)
}

function fieldIdName(fieldMapping, market, statement, fieldId) {
  const table = fieldMapping?.markets?.[String(market).toLowerCase()]?.[statement] ?? {}
  for (const [metric, entry] of Object.entries(table)) {
    const ids = (Array.isArray(entry) ? entry : [entry]).map(Number).map(Math.abs)
    if (ids.includes(Math.abs(Number(fieldId)))) return metric
  }
  return String(fieldId)
}
