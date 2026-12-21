/**
 * L3 segment domain service: query (DB only), build (fetch the missing pieces,
 * downloading filings through the filing domain when none exist on disk) and
 * forceBuild (always re-parse).
 * @module lib/domain/segment/service
 */
import path from 'node:path'
import { loadExtractionConfig } from '../../infra/base/config.js'
import { createStore, closeStore } from '../../infra/db/store.js'
import { download as downloadFilings, query as queryFilings } from '../filing/service.js'
import {
  deriveSegmentQuarters,
  deriveQuarterFromAnnual,
  deriveGrossProfit,
  deriveSegmentHalves,
  aggregateChildMetrics,
  filterSegmentPeriodTypes
} from './segmentDerive.js'
import { extractWithEngine } from '../../infra/segment/engine.js'
import {
  formatMoney,
  formatYoy,
  fyeEndQuarter,
  normalizeFyeMonth,
  normalizeTicker,
  parsePeriod,
  percentChange,
  periodSortKey,
  round
} from '../../infra/base/util.js'

const METRIC_CODE_MAP = { RD_EXPENSES: 'RD_EXPENSE' }

/** Structural period conversion used by ingest (SegmentIngestor#canonicalPeriod). */
export function canonicalPeriod(raw, fyeMonth = 12) {
  if (!raw) return null
  const text = String(raw).trim().toUpperCase()
  const prefixed = text.match(/FY\s*(\d{4})/)
  const m = text.match(/(\d{4})(FY|Q[1-4]|H[12])/)
  if (!m && !prefixed) return null
  const fy = Number(prefixed ? prefixed[1] : m[1])
  const tag = prefixed ? 'FY' : m[2]
  if (tag === 'FY') return 'FY' + fy
  const fye = normalizeFyeMonth(fyeMonth)
  const span = tag.startsWith('Q') ? 3 * Number(tag.slice(1)) : 6 * Number(tag.slice(1))
  let endMonth = fye + span
  let endYear = fy
  if (endMonth > 12) endMonth -= 12
  else endYear = fy - 1
  if (tag.startsWith('Q')) return endYear + 'Q' + Math.floor((endMonth - 1) / 3 + 1)
  return endYear + 'H' + (endMonth <= 6 ? 1 : 2)
}

/** Natural period label -> fiscal label (inverse of canonicalPeriod). */
export function toFiscalLabel(period, fyeMonth = 12) {
  const p = parsePeriod(period)
  if (!p) return null
  if (p.fy) return 'FY' + p.year
  const fye = normalizeFyeMonth(fyeMonth)
  const month = p.quarter * 3
  const fiscalYear = month > fye ? p.year + 1 : p.year
  const offset = (month - ((fye % 12) + 1) + 12) % 12
  const qIndex = Math.floor(offset / 3) + 1
  return `${fiscalYear}Q${qIndex}`
}

/** File name contract: <ticker>_<yyyy-MM-dd|yyyyMMdd>_<TYPE>.<pdf|html?> */
export const REPORT_FILE_RE =
  /^[^_]+_(\d{4}-\d{2}-\d{2}|\d{8})_(ANNUAL|INTERIM|QUARTERLY|10-K|10-Q|6-K|8-K|20-F)\.(pdf|html?|txt)$/i
/** Alternative naming used by downloaded HKEX TXT sidecars: <yyyy>_<MMdd>_<id>.txt */
export const HKEX_TXT_RE = /^(\d{4})_(\d{4})_\d+\.(txt|pdf)$/i

/** Natural period implied by a filing file name. */
export function reportNaturalPeriod(fileName, fyeMonth = 12) {
  const name = path.basename(String(fileName ?? '')).trim()
  let m = name.match(REPORT_FILE_RE)
  let date, type
  if (m) {
    date = m[1]
    type = m[2].toUpperCase()
  } else {
    const hk = name.match(HKEX_TXT_RE)
    if (!hk) return null
    const yyyy = hk[1],
      mmdd = hk[2]
    date = yyyy + mmdd
    // March => annual results; August => interim; November/June => quarterly
    const mm = Number(mmdd.slice(0, 2))
    type = mm === 3 ? 'ANNUAL' : mm === 8 ? 'INTERIM' : 'QUARTERLY'
  }
  const year = Number(date.slice(0, 4))
  const month = date.includes('-') ? Number(date.slice(5, 7)) : Number(date.slice(4, 6))
  if (type === 'ANNUAL' || type === '10-K' || type === '20-F') {
    return 'FY' + (normalizeFyeMonth(fyeMonth) >= 6 ? year - 1 : year)
  }
  if (month <= 3) return year - 1 + 'Q4'
  if (month <= 6) return year + 'Q1'
  if (month <= 9) return year + 'Q2'
  return year + 'Q3'
}

/** Filter filings to covered natural periods (period + year-ago comparisons + annual fallback). */
export function filterReportsByPeriods(files, coveredCanonical, fyeMonth = 12) {
  const covered = new Set(coveredCanonical ?? [])
  const periodOf = new Map()
  const ownPeriods = new Set()
  for (const file of files) {
    const p = reportNaturalPeriod(file, fyeMonth)
    periodOf.set(file, p)
    if (p) ownPeriods.add(p)
  }
  const kept = []
  for (const file of files) {
    const period = periodOf.get(file)
    if (!period) {
      kept.push(file)
      continue
    }
    if (covered.has(period)) {
      kept.push(file)
      continue
    }
    const parsed = parsePeriod(period)
    if (parsed) {
      const yearAgo = parsed.fy ? 'FY' + (parsed.year - 1) : `${parsed.year - 1}Q${parsed.quarter}`
      if (covered.has(yearAgo) && !ownPeriods.has(yearAgo)) {
        kept.push(file)
        continue
      }
    }
    if (period.startsWith('FY')) {
      const lastQuarter = period.slice(2) + 'Q' + fyeEndQuarter(fyeMonth)
      if (covered.has(lastQuarter) && !ownPeriods.has(lastQuarter)) kept.push(file)
    }
  }
  return kept
}

/** Latest calendar quarter whose results period has ended. */
function latestCompletedQuarter(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  let year = d.getFullYear()
  let q = Math.floor(d.getMonth() / 3)
  if (q === 0) {
    year -= 1
    q = 4
  }
  return `${year}Q${q}`
}

/**
 * Compare stored direct segment periods with the requested window.  Only an
 * explicit periods/quarters/limit creates a window; plain queries keep the old
 * "any data is enough" behaviour.  Issuers that report only H1/H2 are not
 * forced into a quarterly cadence they do not publish.
 * @returns {{required:string[], missing:string[], anchor:string|null}}
 */
export function segmentPeriodWindow(values, options = {}, fyeMonth = 12, now = new Date()) {
  const stored = new Set((values ?? []).map((v) => v.fiscal_period).filter(Boolean))
  const requested = periodList(options.periods)
  if (requested.length) {
    return { required: requested, missing: requested.filter((p) => !stored.has(p)), anchor: null }
  }
  const count = Number(options.quarters ?? options.limit)
  if (!Number.isFinite(count) || count <= 0) return { required: [], missing: [], anchor: null }
  if ([...stored].some((p) => /H[12]$/.test(p)) && ![...stored].some((p) => /Q[1-4]$/.test(p))) {
    return { required: [], missing: [], anchor: null }
  }
  let anchor = latestCompletedQuarter(now)
  const key = (p) => {
    const m = String(p).match(/^(\d{4})Q([1-4])$/)
    return m ? Number(m[1]) * 4 + Number(m[2]) : 0
  }
  for (const p of stored) if (key(p) > key(anchor)) anchor = p
  const [year, q] = anchor.split('Q').map(Number)
  const required = []
  for (let i = count - 1; i >= 0; i--) {
    const index = year * 4 + (q - 1) - i
    required.push(`${Math.floor(index / 4)}Q${(index % 4) + 1}`)
  }
  return { required, missing: required.filter((p) => !stored.has(p)), anchor }
}

/**
 * Extract segment data from filings. Both PDF and HTML filings are delegated to
 * the vendored Python engine (config-driven, no hardcoded segment names).
 * @param {{ticker:string, files:string[], config:any, packageRoot:string}} options
 */
export async function extractSegments(options) {
  const { ticker, files, config } = options
  // Keep the full config so the workspace-level extraction override is honored.
  const scoped = { ...config, packageRoot: options.packageRoot ?? config.packageRoot }
  const companyConfig = loadExtractionConfig(scoped, ticker)
  if (!companyConfig)
    return { records: [], warnings: [`缺少公司分部配置：config/segment/extraction/${ticker}.json`], extracted: false }
  const records = []
  const warnings = []
  const seen = new Set()
  const sorted = [...files].sort((a, b) => path.basename(a).localeCompare(path.basename(b)))
  // PDF *and* HTML filings both go through the vendored Python engine. The
  // engine handles HTML with BeautifulSoup (colspan expansion, multi-row
  // headers, period grouping) which the in-process regex parser here cannot do
  // — parsing HTML locally silently lost every quarterly segment row.
  const engineFiles = sorted.filter((file) => /\.(pdf|html?)$/i.test(file))
  if (engineFiles.length > 0) {
    const engine = await extractWithEngine(config, { ticker, files: engineFiles })
    warnings.push(...(engine.warnings ?? []))
    for (const record of engine.records ?? []) {
      if (engine.fiscalYearEndMonth) companyConfig.fiscalYearEndMonth ??= engine.fiscalYearEndMonth
      const key = `${record.period}|${record.segmentCode}|${record.metricCode}`
      if (!record.period || seen.has(key)) continue
      seen.add(key)
      records.push(record)
    }
  }
  return { records, warnings, extracted: records.length > 0, config: companyConfig }
}

/**
 * Ingest flat records into fin_segment / fin_segment_value.
 * @param {{config:any, ticker:string, files:string[], store:any, records?:any[]}} options
 */
export async function ingestSegments(options) {
  const { config, ticker, store } = options
  const extraction = options.records
    ? { records: options.records, warnings: [] }
    : await extractSegments({ ticker, files: options.files, config, packageRoot: config.packageRoot })
  const warnings = [...(extraction.warnings ?? [])]
  if (extraction.records.length === 0) {
    return { extracted: false, segments: 0, values: 0, warnings, records: [] }
  }
  const company = store.getCompany(ticker)
  const fyeMonth = normalizeFyeMonth(company?.fy_end_month ?? extraction.config?.fiscalYearEndMonth)
  const segmentMap = new Map()
  const firstSeen = new Map()
  const valueMap = new Map()
  let seq = 0
  for (const rec of extraction.records) {
    if (rec.__meta__) continue
    const segCode = rec.segmentCode
    const period = canonicalPeriod(rec.period, fyeMonth)
    const metricCode = METRIC_CODE_MAP[rec.metricCode] ?? rec.metricCode
    if (!segCode || !period || !metricCode) continue
    const parentCode = rec.parentSegmentCode ? String(rec.parentSegmentCode).trim() || null : null
    let seg = segmentMap.get(segCode)
    if (!seg) {
      seg = {
        ticker,
        segmentCode: segCode,
        segmentName: rec.segmentName?.trim() || null,
        parentCode,
        level: Number(rec.level ?? 1)
      }
      segmentMap.set(segCode, seg)
      firstSeen.set(segCode, seq++)
    } else if (parentCode) {
      if (!seg.segmentName) seg.segmentName = rec.segmentName?.trim() || null
      if (!seg.parentCode) {
        seg.parentCode = parentCode
        seg.level = Number(rec.level ?? seg.level)
      }
    }
    const key = `${period}|${segCode}|${metricCode}`
    if (!valueMap.has(key)) {
      valueMap.set(key, {
        ticker,
        fiscal_period: period,
        segment_code: segCode,
        metric_code: metricCode,
        value: rec.value ?? null,
        currency: rec.currency ?? null,
        unit: 'million',
        source: 'SEGMENT_PARSE',
        confidence: rec.confidenceScore ?? null,
        document_id: rec.documentId ?? null
      })
    }
  }
  if (valueMap.size === 0)
    return {
      extracted: false,
      segments: 0,
      values: 0,
      warnings: [...warnings, '分部脚本未解析出有效数据。'],
      records: []
    }
  const segments = resolveHierarchy(segmentMap, firstSeen, warnings)
  // Ported from reference skill (review turn 22): derive single quarters from YTD,
  // aggregate L1 parents from children, then filter by configured period types.
  const rawValues = [...valueMap.values()]
  // YTD columns -> single quarters (Q2 = QTD6 - Q1, Q3 = QTD9 - QTD6, Q4 = FY - QTD9).
  const derivedCount = deriveSegmentQuarters(rawValues)
  // The quarter without a standalone disclosure (Q4 for a December year end, Q3 for
  // Apple, Q2 for a June year end) = FY - the other three matching natural quarters.
  const annualCount = deriveQuarterFromAnnual(rawValues, fyeMonth)
  const aggregatedCount = aggregateChildMetrics(segments, rawValues)
  // Segment-level gross profit = revenue - cost of revenue, for issuers that only
  // disclose a consolidated gross profit line (LI and other US-listed ADRs).
  // H2 = FY - H1, for issuers that publish only an interim report and an annual
  // report (most HKEX companies): there is no quarterly filing to cover the two
  // most recent quarters, but the half-year is pure arithmetic. Runs before the
  // gross-profit derivation so H2 gets a derived gross profit too.
  const halfCount = deriveSegmentHalves(rawValues)
  const grossProfitCount = deriveGrossProfit(rawValues)
  const includeTypes = extraction.config?.includePeriodTypes ?? []
  const values = fillSegmentYoY(filterSegmentPeriodTypes(rawValues, includeTypes))
  warnings.push(
    `YTD 派生单季 ${derivedCount} 条，年报配对补齐 ${annualCount} 条，父分部聚合 ${aggregatedCount} 条` +
      (grossProfitCount > 0 ? `，毛利派生 ${grossProfitCount} 条` : '') +
      (halfCount > 0 ? `，下半年派生 ${halfCount} 条` : '')
  )
  store.transaction(() => {
    // A window repair must merge into existing data.  Replacing the whole ticker
    // here would erase already-correct quarters outside the requested window.
    if (options.preserveExisting !== true) store.deleteSegmentsByTicker(ticker)
    for (const seg of segments) store.upsertSegment(seg)
    store.upsertSegmentValues(ticker, values)
  })
  return {
    extracted: true,
    segments: segments.length,
    values: values.length,
    warnings,
    records: extraction.records,
    merged: options.preserveExisting === true
  }
}

/** Add placeholder parents, break cycles, normalize level/sort order (pre-order). */
export function resolveHierarchy(segmentMap, firstSeen, warnings = []) {
  let added = true
  let guard = 0
  while (added && guard++ < 100) {
    added = false
    for (const seg of [...segmentMap.values()]) {
      const parent = seg.parentCode
      if (parent && !segmentMap.has(parent)) {
        segmentMap.set(parent, {
          ticker: seg.ticker,
          segmentCode: parent,
          segmentName: parent,
          parentCode: null,
          level: Math.max(1, Number(seg.level ?? 1) - 1)
        })
        firstSeen.set(parent, firstSeen.get(seg.segmentCode) ?? 0)
        warnings.push(`父分部 ${parent} 无数据行，已补占位节点`)
        added = true
      }
    }
  }
  for (const seg of segmentMap.values()) {
    const chain = new Set()
    let code = seg.segmentCode
    let walkGuard = 0
    while (code && chain.add(code) && walkGuard++ < 1000) {
      const node = segmentMap.get(code)
      code = node?.parentCode ?? null
    }
    if (code) {
      const node = segmentMap.get(code)
      if (node?.parentCode) {
        warnings.push(`分部父链存在循环引用（${code}），已断开为一级分部`)
        node.parentCode = null
      }
    }
  }
  const childrenOf = new Map()
  const roots = []
  for (const seg of segmentMap.values()) {
    if (!seg.parentCode) roots.push(seg.segmentCode)
    else {
      if (!childrenOf.has(seg.parentCode)) childrenOf.set(seg.parentCode, [])
      childrenOf.get(seg.parentCode).push(seg.segmentCode)
    }
  }
  const bySeen = (a, b) => (firstSeen.get(a) ?? Number.MAX_SAFE_INTEGER) - (firstSeen.get(b) ?? Number.MAX_SAFE_INTEGER)
  roots.sort(bySeen)
  for (const list of childrenOf.values()) list.sort(bySeen)
  const ordered = []
  let counter = 0
  const walk = (code, depth) => {
    const seg = segmentMap.get(code)
    if (!seg) return
    seg.level = depth
    seg.sort_order = counter++
    ordered.push(seg)
    for (const child of childrenOf.get(code) ?? []) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 1)
  return ordered
}

/** Segment YoY: same period one year earlier within the same segment+metric. */
export function fillSegmentYoY(values) {
  const index = new Map()
  for (const v of values) {
    if (v.value === null || v.value === undefined) continue
    index.set(`${v.segment_code}|${v.metric_code}|${v.fiscal_period}`, v)
  }
  for (const v of values) {
    const prior = index.get(`${v.segment_code}|${v.metric_code}|${yearAgoPeriod(v.fiscal_period)}`)
    if (prior && prior.value !== null && Number(prior.value) !== 0) {
      v.yoy = round(percentChange(v.value, prior.value), 2)
    }
  }
  return values
}

function yearAgoPeriod(period) {
  const p = parsePeriod(period)
  if (!p) return ''
  if (p.fy) return 'FY' + (p.year - 1)
  return `${p.year - 1}${period.slice(4)}`
}

/**
 * financial_segment_query: segment x metric rows, period columns, derived margins.
 * @param {import('../../infra/base/config.js').InvestConfig} config
 * @param {string} inputTicker
 * @param {{periods?:string|string[], limit?:number, store?:any}} [options]
 */
function formatSegmentYoy(periods, values, segmentCode, metricCode) {
  for (const period of periods) {
    const v = values.get(`${period}|${segmentCode}|${metricCode}`)
    if (v && v.yoy !== null && v.yoy !== undefined && Number.isFinite(Number(v.yoy))) {
      const n = Number(v.yoy)
      return (n > 0 ? '+' : '') + n.toFixed(1) + '%'
    }
  }
  return '—'
}

export async function financialSegmentQuery(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  try {
    let company = store.getCompany(ticker)
    const segmentsBefore = store.listSegments(ticker)
    const allBefore = store.listSegmentValues(ticker)
    const fyeMonth = normalizeFyeMonth(company?.fy_end_month)
    const window = segmentPeriodWindow(allBefore, options, fyeMonth, options.now)
    const empty = segmentsBefore.length === 0 || allBefore.length === 0
    if ((empty || window.missing.length > 0) && options.autoBuild !== false) {
      const ensured = await build(config, ticker, {
        store,
        force: options.force === true,
        periods: options.periods,
        quarters: options.quarters,
        limit: options.limit,
        now: options.now
      })
      if (ensured && !ensured.success && options.strict === true)
        return { markdown: `financial_segment_query failed: ${ensured.message}`, ticker, periods: [], empty: true }
      company = store.getCompany(ticker) ?? company
    }
    const segments = store.listSegments(ticker)
    const all = store.listSegmentValues(ticker)
    if (segments.length === 0 || all.length === 0) {
      return {
        markdown: `${ticker} 暂无分部数据。请先下载财报（财务报告下载）并确认 config/segment/extraction/${ticker}.json 存在，然后执行采集。`,
        ticker,
        periods: [],
        empty: true
      }
    }
    const requested = String(options.periods ?? '')
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
    const fyeForSort = normalizeFyeMonth(company?.fy_end_month)
    let periods
    if (requested.length) periods = requested
    else {
      periods = [...new Set(all.map((v) => v.fiscal_period))]
        .sort((a, b) => periodSortKey(b, fyeForSort) - periodSortKey(a, fyeForSort))
        .slice(0, Number(options.limit) || 6)
    }
    const values = new Map()
    for (const v of all) {
      if (!periods.includes(v.fiscal_period)) continue
      values.set(`${v.fiscal_period}|${v.segment_code}|${v.metric_code}`, v)
    }
    const ratioRules = [
      ['GROSS_MARGIN', 'GROSS_PROFIT', 'REVENUE'],
      ['OPERATING_MARGIN', 'OPERATING_INCOME', 'REVENUE'],
      ['EBITA_MARGIN', 'ADJUSTED_EBITA', 'REVENUE']
    ]
    for (const seg of segments) {
      for (const period of periods) {
        for (const [ratio, numCode, denCode] of ratioRules) {
          const num = values.get(`${period}|${seg.segment_code}|${numCode}`)
          const den = values.get(`${period}|${seg.segment_code}|${denCode}`)
          if (!num || !den || !Number(den.value)) continue
          values.set(`${period}|${seg.segment_code}|${ratio}`, {
            fiscal_period: period,
            segment_code: seg.segment_code,
            metric_code: ratio,
            value: (Number(num.value) / Number(den.value)) * 100,
            yoy: null,
            unit: 'percent'
          })
        }
      }
    }
    const currency = company?.currency ?? all.find((v) => v.currency)?.currency ?? ''
    const metricOrder = [
      'REVENUE',
      'COST_OF_REVENUE',
      'GROSS_PROFIT',
      'GROSS_MARGIN',
      'OPERATING_EXPENSES',
      'OPERATING_INCOME',
      'OPERATING_MARGIN',
      'ADJUSTED_EBITA',
      'EBITA_MARGIN',
      'NET_INCOME'
    ]
    const metricLabel = {
      REVENUE: '收入',
      COST_OF_REVENUE: '成本',
      GROSS_PROFIT: '毛利',
      GROSS_MARGIN: '毛利率',
      OPERATING_EXPENSES: '营业费用',
      OPERATING_INCOME: '营业利润',
      OPERATING_MARGIN: '营业利润率',
      ADJUSTED_EBITA: '调整后EBITA',
      EBITA_MARGIN: 'EBITA利润率',
      NET_INCOME: '净利润'
    }
    const showYoyColumn = requested.length === 0
    const lines = [
      `### ${ticker}（${market}）分部数据`,
      '',
      `> 币种：${currency || '—'} · 单位：百万 · 来源：SEGMENT_PARSE · 期间：${periods.join(' / ')}`,
      ''
    ]
    const segHeader = showYoyColumn ? ['分部 / 指标', ...periods, '同比变化'] : ['分部 / 指标', ...periods]
    lines.push('| ' + segHeader.join(' | ') + ' |')
    lines.push('| ' + segHeader.map(() => '---').join(' | ') + ' |')
    for (const seg of segments) {
      const usedMetrics = metricOrder.filter((code) =>
        periods.some((p) => values.get(`${p}|${seg.segment_code}|${code}`))
      )
      for (const code of usedMetrics) {
        const label =
          '　'.repeat(Math.max(0, seg.level - 1)) +
          (code === usedMetrics[0] ? seg.segment_name || seg.segment_code : '') +
          ` · ${metricLabel[code] ?? code}`
        const cells = periods.map((p) => {
          const v = values.get(`${p}|${seg.segment_code}|${code}`)
          if (!v || v.value === null || v.value === undefined) return '—'
          const text = code.endsWith('_MARGIN') ? Number(v.value).toFixed(2) + '%' : formatMoney(v.value)
          return showYoyColumn ? text : text + formatYoy(v.yoy)
        })
        const yoyCell = showYoyColumn ? [formatSegmentYoy(periods, values, seg.segment_code, code)] : []
        lines.push(`| ${label} | ${[...cells, ...yoyCell].join(' | ')} |`)
      }
    }
    lines.push('')
    lines.push(
      '- 分部数据来自本地财报解析（SEGMENT_PARSE），口径可能与三大表合并口径不同（尤其 EBITA 为非 GAAP 指标）。'
    )
    lines.push('- 比率按查询时计算：毛利/收入、营业利润/收入、调整后 EBITA/收入；括号内为同比。')
    return {
      markdown: lines.join('\n'),
      ticker,
      market,
      periods,
      codes: segments.map((s) => s.segment_code),
      empty: false
    }
  } catch (err) {
    return {
      markdown: `financial_segment_query failed: ${String(err?.message ?? err)}`,
      ticker,
      periods: [],
      empty: true
    }
  } finally {
    if (ownStore) await closeStore(store)
  }
}
/* ------------------------------------------------------------------ *
 * L3 three-state API: query / build / forceBuild
 * ------------------------------------------------------------------ */

/** Normalize a period filter argument into a list of canonical periods. */
function periodList(periods) {
  if (periods === undefined || periods === null || periods === '') return []
  const list = Array.isArray(periods) ? periods : String(periods).split(/[,，\s]+/)
  return list.map((p) => String(p).trim()).filter(Boolean)
}

/**
 * Query segment rows from the DB. Never extracts, never downloads.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{store?:any, periods?:string|string[], limit?:number}} [options]
 */
export function query(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  try {
    const company = store.getCompany(ticker)
    const segments = store.listSegments(ticker)
    const all = store.listSegmentValues(ticker)
    const fyeMonth = normalizeFyeMonth(company?.fy_end_month)
    const requested = periodList(options.periods)
    const periods = requested.length
      ? requested
      : [...new Set(all.map((v) => v.fiscal_period))]
          .sort((a, b) => periodSortKey(b, fyeMonth) - periodSortKey(a, fyeMonth))
          .slice(0, Number(options.limit) || 6)
    const values = all.filter((v) => periods.includes(v.fiscal_period))
    return {
      ticker,
      market,
      company,
      segments,
      values,
      periods,
      stored: all.length,
      empty: segments.length === 0 || values.length === 0,
      message:
        segments.length === 0
          ? ticker + '：本地暂无分部数据'
          : ticker + '：本地已有 ' + segments.length + ' 个分部 / ' + all.length + ' 条分部指标值'
    }
  } finally {
    if (ownStore) closeStore(store)
  }
}

/**
 * Build segment data: reuse the DB when it already covers the request, else
 * parse filings — downloading them through the filing domain when none exist.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{store?:any, periods?:string|string[], quarters?:number, force?:boolean, limit?:number, download?:boolean}} [options]
 */
export async function build(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const warnings = []
  try {
    const before = query(config, ticker, { store, periods: options.periods, limit: options.limit })
    const company = store.getCompany(ticker)
    const fyeMonth = normalizeFyeMonth(company?.fy_end_month)
    const storedSegments = store.listSegments(ticker)
    const storedValues = store.listSegmentValues(ticker)
    const window = segmentPeriodWindow(storedValues, options, fyeMonth, options.now)
    // Judge incrementality from what is persisted, not from the filtered query:
    // asking for an absent explicit period makes `before.empty` true even though
    // the ticker has correct older history that must not be replaced.
    const incremental = options.force !== true && storedSegments.length > 0 && storedValues.length > 0
    if (incremental && window.missing.length === 0) {
      return {
        ticker,
        market,
        success: true,
        skipped: true,
        segments: storedSegments.length,
        values: before.values.length,
        warnings,
        message:
          ticker + '：本地已有 ' + before.segments.length + ' 个分部 / ' + before.stored + ' 条分部指标值，跳过构建'
      }
    }
    let files = listFiles(config, ticker)
    if ((files.length === 0 || (incremental && window.missing.length > 0)) && options.download !== false) {
      const downloaded = await downloadFilings(config, ticker, {})
      warnings.push(...(downloaded.warnings ?? []))
      files = listFiles(config, ticker)
    }
    if (files.length === 0) {
      return {
        ticker,
        market,
        success: false,
        segments: 0,
        values: 0,
        warnings,
        message: ticker + ' 分部构建失败: 没有可用的财报文件（可通过财报下载获取）'
      }
    }
    let parseFiles = preferParseable(files)
    if (incremental) parseFiles = filterReportsByPeriods(parseFiles, window.missing, fyeMonth)
    if (parseFiles.length === 0) {
      return {
        ticker,
        market,
        success: false,
        segments: before.segments.length,
        values: 0,
        missing: window.missing,
        warnings,
        message: ticker + ' 分部构建失败: 未找到可补齐 ' + window.missing.join(' / ') + ' 的财报文件'
      }
    }
    const result = await ingestSegments({ config, ticker, files: parseFiles, store, preserveExisting: incremental })
    warnings.push(...(result.warnings ?? []))
    const after = query(config, ticker, { store, periods: options.periods, limit: options.limit })
    const afterWindow = segmentPeriodWindow(store.listSegmentValues(ticker), options, fyeMonth, options.now)
    const ok = result.values > 0 && afterWindow.missing.length === 0
    return {
      ticker,
      market,
      success: ok,
      segments: result.segments ?? 0,
      values: result.values ?? 0,
      periods: after.periods,
      missing: afterWindow.missing,
      incremental,
      warnings,
      message: ok
        ? ticker + ' (' + market + ')：' + result.segments + ' 个分部，' + result.values + ' 条指标值' +
          (incremental ? '（增量合并）' : '')
        : ticker + ' 分部构建失败: ' + (result.values > 0 ? '仍缺少 ' + afterWindow.missing.join(' / ') : '财报中未解析出有效分部数据')
    }
  } catch (err) {
    const msg = String(err?.message ?? err)
    warnings.push(msg)
    return {
      ticker,
      market,
      success: false,
      segments: 0,
      values: 0,
      warnings,
      message: ticker + ' 分部构建失败: ' + msg
    }
  } finally {
    if (ownStore) await closeStore(store)
  }
}

/** Force a rebuild from filings. */
export async function forceBuild(config, inputTicker, options = {}) {
  return build(config, inputTicker, { ...options, force: true })
}

/** Filing documents currently on disk for a ticker. */
function listFiles(config, ticker) {
  return queryFilings(config, ticker).files.map((f) => f.file)
}

/**
 * Keep only filings the extractor can parse: PDFs (Python engine) and HTML
 * documents. Loose `.txt` sidecars are dropped — the engine reads the original
 * documents and the sidecars are a flattened, geometry-free copy.
 */
function preferParseable(files) {
  return files.filter((f) => /\.(pdf|html?)$/i.test(f))
}
