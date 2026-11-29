/**
 * Keyword-driven extraction of key business metrics that are not part of the
 * three financial statements (CAPEX, share buybacks, dividends paid, ...).
 *
 * The metric set is configuration, not code: `config/keyword-dict.json` holds
 * the default target list plus the cn / tw / en keyword tables.
 *
 * Extraction is deliberately heuristic (grep + line scoring + unit scaling),
 * mirroring the filing QA service; every row is written with source KEYWORD and
 * a confidence score so richer sources (FUTU_API / DERIVED) always win.
 * @module lib/domain/keywordMetrics/service
 */
import path from 'node:path'

import {
  fiscalSlot,
  naturalLabel,
  normalizeTicker,
  parsePeriod,
  periodSortKey,
  round,
} from '../../infra/base/util.js'
import { createStore, closeStore } from '../../infra/db/store.js'
import { download as downloadFilings, query as queryFilings } from '../filing/service.js'
import { readTextLines } from '../filingQa/service.js'

/** Metrics extracted when the configuration declares no defaults. */
export const DEFAULT_CODES = ['ICS_CAPEX', 'SHARE_BUYBACK', 'DIVIDENDS_PAID']

/** Source tag written for every extracted row. */
export const KEYWORD_SOURCE = 'KEYWORD'

/**
 * Filing types that carry full-year figures; they win over interim reports when
 * the same metric is disclosed more than once.
 */
const ANNUAL_RE = /ANNUAL|10-K|20-F|年报|年度报告/i

/** Date embedded in a filing name: `TICKER_2025-03-31_10-K` or `EM_20250331_AN...`. */
function dateFromName(file) {
  const name = path.basename(file)
  const iso = name.match(/(\d{4})-(\d{2})-(\d{2})/)
  if (iso) return iso[1] + '-' + iso[2] + '-' + iso[3]
  const compact = name.match(/(?:^|[^0-9])(\d{4})(\d{2})(\d{2})(?:[^0-9]|$)/)
  if (compact) return compact[1] + '-' + compact[2] + '-' + compact[3]
  return null
}

/**
 * Fiscal year a filing belongs to. A dated filing is slotted through the
 * company fiscal calendar (fye month), so a March-2025 report of a March-FYE
 * company lands in FY2025 rather than FY2024.
 */
function fiscalYearOf(file, meta, fyEndMonth) {
  const annual = ANNUAL_RE.test(meta?.name ?? path.basename(file))
  const date = dateFromName(file)
  if (date) {
    const slot = fiscalSlot(date, fyEndMonth)
    // An annual report is filed after its fiscal year closed, so the filing date
    // sits in the *next* fiscal year; interim reports belong to the current one.
    if (slot) return { year: annual ? slot.fiscalYear - 1 : slot.fiscalYear, annual }
  }
  const p = parsePeriod(meta?.period)
  if (p) return { year: p.year, annual: p.fy || annual }
  return null
}

/**
 * Resolve the metric list: the configured defaults with their cn / tw / en
 * keywords merged in. The company argument only scopes the result; the metric
 * set itself comes from `keyword-dict.json`.
 * @returns {{code:string, keywords:string[], minConfidence:number}[]}
 */
export function resolveTargets(config, ticker, options = {}) {
  const dict = config.keywordDict?.keywords ?? []
  const configured = Array.isArray(config.keywordDict?.defaults) ? config.keywordDict.defaults : []
  const defaults = configured.length > 0 ? configured : DEFAULT_CODES
  const targets = new Map()
  for (const code of defaults) targets.set(code, { code, keywords: [], minConfidence: 60 })
  for (const target of targets.values()) {
    const def = dict.find((d) => d.code === target.code)
    target.keywords = [...new Set([...target.keywords, ...(def?.cn ?? []), ...(def?.tw ?? []), ...(def?.en ?? [])])].filter(Boolean)
  }
  let list = [...targets.values()].filter((target) => target.keywords.length > 0)
  if (Array.isArray(options.codes) && options.codes.length > 0) {
    list = list.filter((target) => options.codes.includes(target.code))
  }
  return list
}

/**
 * Keyword hit score for one text line; null means the line carries no keyword at
 * all. A matched line may legitimately score 0 (or below) once the penalties for
 * authorization ceilings and payables are applied, so 0 cannot be the sentinel.
 */
function scoreLine(line, keywords) {
  const lower = line.toLowerCase()
  let hits = 0
  for (const keyword of keywords) if (lower.includes(keyword.toLowerCase())) hits++
  if (hits === 0) return null
  let score = hits * 2
  if (/\d/.test(line)) score += 2
  // A line quoting a currency or a parenthesised table cell carries a figure.
  if (currencyOf(line) || /\(\s*[\d,]+\.?\d*\s*\)/.test(line)) score += 2
  if (/附注|notes? to the|详见/i.test(line)) score -= 1
  // Authorization ceilings ("up to US$6.0 billion", "authorised the program") are
  // budgets, not the amount actually spent, so they must never win.
  if (/up to|authori[sz]ed|approved a|the program|repurchase program|授权|上限|不超过/i.test(line)) score -= 6
  // "capital commitments contracted but not provided for" is a future obligation, never the spend.
  if (/commitment|not provided for|contract but not/i.test(line)) score -= 6
  // "gain on disposals", "disposals of" describe proceeds, not the outlay.
  if (/gain on disposals?|disposals? of/i.test(line)) score -= 4
  // Balance-sheet payables are not the period's spend either.
  if (/payables? and accruals/i.test(line)) score -= 6
  return score
}

/** Unit multiplier to millions, derived from the wording of the matched line. */
function unitScale(line) {
  if (/十亿|\bbillion\b|\bbn\b/i.test(line)) return 1000
  if (/亿元|亿港元|亿美元|亿/.test(line)) return 100
  if (/万元/.test(line)) return 0.01
  if (/千元|\bthousand\b/i.test(line)) return 0.001
  return 1
}

/** Reporting currency named on the matched line; null when the line is silent. */
function currencyOf(line) {
  if (/RMB|人民币|人民幣/i.test(line)) return 'CNY'
  if (/HK\$|港元|港币|港幣/i.test(line)) return 'HKD'
  if (/US\$|USD|美元|\$/.test(line)) return 'USD'
  return null
}

/** First plausible amount on the line, skipping year-like integers. */
function pickAmount(numbers) {
  const sane = numbers.filter((n) => !(Number.isInteger(n) && n >= 1900 && n <= 2100))
  const pool = sane.length > 0 ? sane : numbers
  return pool.find((n) => n >= 100) ?? pool[0]
}

/** True when line `index` falls under the nearest "cash flows from investing activities" heading. */
function inInvestingBlock(lines, index) {
  for (let i = index; i >= 0 && i > index - 200; i--) {
    if (/cash flows? from investing activities|投资活动产生的?现金流/i.test(lines[i])) return true
    if (/cash flows? from financing activities|cash flows? from operating activities/i.test(lines[i])) return false
  }
  return false
}

/** Scan one file and return the best line for a metric, or null. */
async function scanFile(config, file, target) {
  const lines = await readTextLines(config, file)
  let best = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const score = scoreLine(line, target.keywords)
    if (score === null) continue
    // A figure sitting inside the investing-activities block is the cash-flow
    // figure we want, not a note elsewhere in the document.
    if (inInvestingBlock(lines, i)) score += 3
    const numbers = [...line.matchAll(/[\d,]+\.?\d*/g)]
      .map((m) => Number(m[0].replaceAll(',', '')))
      .filter((n) => Number.isFinite(n) && n > 0)
    if (numbers.length === 0) continue
    if (!best || score > best.score) best = { score, line, index: i, value: pickAmount(numbers) }
  }
  if (!best) return null
  const scale = unitScale(best.line)
  return {
    value: round(best.value * scale, 2),
    currency: currencyOf(best.line),
    confidence: 60,
    document_id: path.basename(file),
    snippet: best.line.trim().slice(0, 300),
  }
}

/**
 * Extracted rows for the given filings, one best candidate per metric.
 * @param {string[]|null} [codes] restrict the extraction to these metric codes
 */
export async function extractFromFiles(config, ticker, files, fyEndMonth = 12, companyCurrency = null, codes = null) {
  const targets = resolveTargets(config, ticker, Array.isArray(codes) && codes.length > 0 ? { codes } : {})
  const rows = []
  const warnings = []
  for (const target of targets) {
    const candidates = []
    for (const meta of files) {
      const slot = fiscalYearOf(meta.file, meta, fyEndMonth)
      if (!slot) continue
      let hit = null
      try {
        hit = await scanFile(config, meta.file, target)
      } catch {
        continue
      }
      if (!hit) continue
      // Shareholder returns are counted, stored and displayed per quarter.
      // Reports carry a per-period figure, so slot the filing's own reporting
      // date into its fiscal quarter (never fabricate a cumulative annual total).
      const reportedAt = slot.periodDate ?? dateFromName(meta.file)
      const quarter = reportedAt ? naturalLabel(reportedAt) : null
      if (!quarter) continue
      candidates.push({
        ...hit,
        fiscal_period: quarter,
        annual: slot.annual,
        sortKey: periodSortKey(quarter),
      })
    }
    if (candidates.length === 0) {
      warnings.push('关键字 ' + target.code + ' 未在 ' + ticker + ' 财报中定位到数值')
      continue
    }
    candidates.sort((a, b) => (Number(b.annual) - Number(a.annual)) || (b.sortKey - a.sortKey) || (b.score - a.score))
    const best = candidates[0]
    rows.push({
      fiscal_period: best.fiscal_period,
      period_type: 'SINGLE_Q',
      metric_code: target.code,
      value: best.value,
      yoy: null,
      qoq: null,
      currency: best.currency ?? companyCurrency,
      unit: 'million',
      source: KEYWORD_SOURCE,
      confidence: best.confidence,
      document_id: best.document_id,
    })
  }
  return { rows, warnings, targets }
}

/** Stored keyword-metric rows for one company (read only, never fetches). */
export function query(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  try {
    const targets = resolveTargets(config, ticker, options)
    const codes = options.codes?.length > 0 ? options.codes : targets.map((t) => t.code)
    const rows = store.listMetricValues(ticker, { source: KEYWORD_SOURCE, metricCodes: codes })
    rows.sort((a, b) => periodSortKey(b.fiscal_period) - periodSortKey(a.fiscal_period) || String(a.metric_code).localeCompare(String(b.metric_code)))
    return {
      ticker,
      market,
      rows,
      stored: rows.length,
      targets,
      message: rows.length > 0
        ? ticker + '：本地已有 ' + rows.length + ' 条关键指标（' + codes.join(' / ') + '）'
        : ticker + '：本地暂无关键指标数据，可执行构建',
    }
  } finally {
    if (ownStore) closeStore(store)
  }
}

/**
 * Extract key metrics from the filings on disk.
 * Follows the segment domain contract: a plain build skips when every target is
 * already stored, `force` re-extracts, and a missing filing set is downloaded
 * first (the same sequencing the segment build does).
 */
export async function build(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const warnings = []
  try {
    const targets = resolveTargets(config, ticker, options)
    if (targets.length === 0) {
      return { ticker, market, success: true, skipped: true, rows: [], warnings, message: ticker + '：未配置可提取的关键指标' }
    }
    const codes = targets.map((t) => t.code)
    if (options.force !== true) {
      // Same short-circuit as the segment build: any stored extraction means the
      // local data is considered usable; force re-runs the full scan.
      const stored = store.listMetricValues(ticker, { source: KEYWORD_SOURCE, metricCodes: codes })
      if (stored.length > 0) {
        return {
          ticker,
          market,
          success: true,
          skipped: true,
          rows: stored,
          periodCount: new Set(stored.map((row) => row.fiscal_period)).size,
          metricCount: codes.length,
          warnings,
          message: ticker + '：本地已有 ' + stored.length + ' 条关键指标（' + [...new Set(stored.map((row) => row.metric_code))].join(' / ') + '），跳过构建；如需补齐缺失指标请执行强制构建',
        }
      }
    }

    let files = queryFilings(config, ticker).files
    if (files.length === 0 && options.download !== false) {
      const downloaded = await downloadFilings(config, ticker, {})
      warnings.push(...(downloaded.warnings ?? []))
      files = queryFilings(config, ticker).files
    }
    if (files.length === 0) {
      return { ticker, market, success: false, skipped: false, rows: [], warnings, message: ticker + ' 关键指标构建失败：没有可用的财报文件（可通过财报下载获取）' }
    }
    const company = store.getCompany(ticker)
    const fyEndMonth = Number(company?.fy_end_month) || 12
    const extracted = await extractFromFiles(config, ticker, files, fyEndMonth, company?.currency ?? null, codes)
    warnings.push(...extracted.warnings)
    if (options.force === true) store.deleteMetricValues(ticker, { metricCodes: codes, sources: [KEYWORD_SOURCE] })
    let persisted = 0
    for (const row of extracted.rows) {
      if (Number(row.confidence ?? 0) < minConfidenceOf(targets, row.metric_code)) continue
      store.upsertMetricValue(ticker, row)
      persisted++
    }
    const periodCount = new Set(extracted.rows.map((row) => row.fiscal_period)).size
    return {
      ticker,
      market,
      success: persisted > 0,
      skipped: false,
      rows: extracted.rows,
      periodCount,
      metricCount: extracted.rows.length,
      warnings,
      message: persisted > 0
        ? ticker + '：提取 ' + persisted + ' 项关键指标（' + extracted.rows.map((row) => row.metric_code + ' ' + row.fiscal_period).join('、') + '）'
        : ticker + '：未提取到关键指标数值',
    }
  } catch (err) {
    const message = String(err?.message ?? err)
    warnings.push(message)
    return { ticker, market, success: false, skipped: false, rows: [], warnings, message: ticker + ' 关键指标构建失败：' + message }
  } finally {
    if (ownStore) await closeStore(store)
  }
}

function minConfidenceOf(targets, code) {
  const target = targets.find((t) => t.code === code)
  return Number(target?.minConfidence ?? 60)
}

/** Force build: re-extract and replace the stored keyword rows. */
export async function forceBuild(config, inputTicker, options = {}) {
  return build(config, inputTicker, { ...options, force: true })
}
