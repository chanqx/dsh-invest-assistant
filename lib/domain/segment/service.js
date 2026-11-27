/**
 * L3 segment domain service: query (DB only), build (fetch the missing pieces,
 * downloading filings through the filing domain when none exist on disk) and
 * forceBuild (always re-parse).
 * @module lib/domain/segment/service
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { findTables, parseTable, precedingText } from '../../core/html.js'
import { loadExtractionConfig, loadMetricDict } from '../../core/config.js'
import { Store, createStore } from '../../infra/db/store.js'
import { download as downloadFilings, query as queryFilings } from '../filing/service.js'
import { deriveSegmentQuarters, deriveMissingFirstQuarter, aggregateChildMetrics, filterSegmentPeriodTypes } from './segmentDerive.js'
import { extractSegmentTxt, segmentRowsFromTxt, SEGMENT_NAMES } from './segmentTxt.js'
import { extractSegmentZh, segmentRowsFromZh } from './segmentZh.js'
import { formatMoney, formatYoy, normalizeTicker, parsePeriod, percentChange, periodSortKey, round } from '../../core/util.js'

const execFileAsync = promisify(execFile)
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
  const fye = fyeMonth >= 1 && fyeMonth <= 12 ? fyeMonth : 12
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
  const fye = fyeMonth >= 1 && fyeMonth <= 12 ? fyeMonth : 12
  const month = p.quarter * 3
  const fiscalYear = month > fye ? p.year + 1 : p.year
  const offset = (month - ((fye % 12) + 1) + 12) % 12
  const qIndex = Math.floor(offset / 3) + 1
  return `${fiscalYear}Q${qIndex}`
}

/** File name contract: <ticker>_<yyyy-MM-dd|yyyyMMdd>_<TYPE>.<pdf|html?> */
export const REPORT_FILE_RE = /^[^_]+_(\d{4}-\d{2}-\d{2}|\d{8})_(ANNUAL|INTERIM|QUARTERLY|10-K|10-Q|6-K|8-K|20-F)\.(pdf|html?|txt)$/i
/** Alternative naming used by downloaded HKEX TXT sidecars: <yyyy>_<MMdd>_<id>.txt */
export const HKEX_TXT_RE = /^(\d{4})_(\d{4})_\d+\.(txt|pdf)$/i

/** Natural period implied by a filing file name. */
export function reportNaturalPeriod(fileName, fyeMonth = 12) {
  const name = path.basename(String(fileName ?? '')).trim()
  let m = name.match(REPORT_FILE_RE)
  let date, type
  if (m) { date = m[1]; type = m[2].toUpperCase() }
  else {
    const hk = name.match(HKEX_TXT_RE)
    if (!hk) return null
    const yyyy = hk[1], mmdd = hk[2]
    date = yyyy + mmdd
    // March => annual results; August => interim; November/June => quarterly
    const mm = Number(mmdd.slice(0, 2))
    type = mm === 3 ? 'ANNUAL' : mm === 8 ? 'INTERIM' : 'QUARTERLY'
  }
  const year = Number(date.slice(0, 4))
  const month = date.includes('-') ? Number(date.slice(5, 7)) : Number(date.slice(4, 6))
  if (type === 'ANNUAL' || type === '10-K' || type === '20-F') {
    return 'FY' + (fyeMonth >= 6 ? year - 1 : year)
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
      const lastQuarter = period.slice(2) + 'Q' + Math.floor((fyeMonth - 1) / 3 + 1)
      if (covered.has(lastQuarter) && !ownPeriods.has(lastQuarter)) kept.push(file)
    }
  }
  return kept
}

/** Flatten both config dialects: nested {code,children} and flat {segmentCode,parentCode}. */
export function flattenSegments(config) {
  const out = []
  const walk = (list, parentCode) => {
    for (const item of list ?? []) {
      const code = item.segmentCode ?? item.code
      if (!code) continue
      const parent = item.parentCode ?? parentCode ?? null
      out.push({
        segmentCode: code,
        segmentName: item.segmentName ?? item.name ?? code,
        aliases: [...(item.aliases ?? [])],
        level: Number(item.level ?? (parent ? 2 : 1)),
        parentCode: parent,
      })
      walk(item.children, code)
    }
  }
  walk(config?.segments, null)
  return out
}

/**
 * Alias match (config segment matches text).
 * Picks the LONGEST matching alias rather than the first configured segment: a
 * generic alias such as "E-commerce" is a substring of "International
 * E-commerce", and first-match-wins would attribute international revenue to
 * the domestic segment.
 */
export function matchSegment(text, segments) {
  const lower = normalizeLabel(text)
  if (!lower) return null
  let best = null
  let bestLen = 0
  for (const seg of segments) {
    const candidates = [seg.segmentCode, seg.segmentCode.replaceAll('_', ' '), seg.segmentName, ...seg.aliases]
    for (const candidate of candidates) {
      const c = normalizeLabel(candidate)
      if (!c || !lower.includes(c)) continue
      // Whole-word matches beat incidental substring hits at equal length.
      const boundary = new RegExp('(^|[^a-z0-9])' + c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9]|$)').test(lower) ? 1 : 0
      const score = c.length * 10 + boundary
      if (score > bestLen) { bestLen = score; best = seg }
    }
  }
  return best
}

/** Relatively strict "header cell is exactly this segment" match. */
export function matchSegmentHeader(text, segments) {
  const lower = normalizeLabel(text).replace(/:$/, '')
  if (!lower) return null
  for (const seg of segments) {
    const candidates = [seg.segmentCode, seg.segmentCode.replaceAll('_', ' '), seg.segmentName, ...seg.aliases]
    for (const candidate of candidates) {
      const c = normalizeLabel(candidate)
      if (!c) continue
      if (lower === c || lower.endsWith(' - ' + c) || lower.startsWith(c + ' ') || lower.startsWith(c + '(') || ` ${lower} `.includes(` ${c} `)) return seg
    }
    const words = normalizeLabel(seg.segmentName).split(/\s+/).filter((w) => w.length > 2)
    if (words.length >= 2 && words.every((w) => lower.includes(w))) return seg
  }
  return null
}

function normalizeLabel(text) {
  return String(text ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** metric_dict synonyms + company metricMappingRules -> standard metric code. */
export function matchMetric(label, metricDict, metricRules = []) {
  const lower = normalizeLabel(label)
  if (!lower) return null
  for (const rule of metricRules) {
    for (const raw of rule.rawMetricNames ?? []) {
      if (raw && lower.includes(normalizeLabel(raw))) return rule.standardMetricCode
    }
  }
  for (const def of metricDict) {
    for (const synonym of [def.metricName, def.metricCode, ...(def.synonyms ?? [])]) {
      const s = normalizeLabel(synonym)
      if (!s || !lower.includes(s)) continue
      if ((s.includes('operating income') || s.includes('经营利润')) && /expense|费用|开支/.test(lower)) continue
      if (s.length <= 2) continue
      return METRIC_CODE_MAP[def.metricCode] ?? def.metricCode
    }
  }
  return null
}

/** Infer the metric of a table from caption/header context. */
export function inferMetricFromContext(context, metricDict, metricRules = []) {
  const lower = normalizeLabel(context)
  if (!lower) return null
  let best = null
  let bestScore = 0
  for (const def of metricDict) {
    for (const synonym of [def.metricName, ...(def.synonyms ?? [])]) {
      const s = normalizeLabel(synonym)
      if (s.length < 3 || !lower.includes(s)) continue
      if (s.length > bestScore) {
        bestScore = s.length
        best = METRIC_CODE_MAP[def.metricCode] ?? def.metricCode
      }
    }
  }
  if (best) return best
  for (const rule of metricRules) {
    for (const raw of rule.rawMetricNames ?? []) {
      if (raw && lower.includes(normalizeLabel(raw))) return rule.standardMetricCode
    }
  }
  return null
}

const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 }

/**
 * Parse a period phrase into { natural: '2025Q2'|'FY2025'|'2025H1', date, months }.
 * @param {string} text
 */
export function parsePeriodPhrase(text) {
  const s = String(text ?? '').replace(/\u00a0/g, ' ')
  let m = s.match(/(?:^|[^0-9])(\d{4})[\s-]*(?:FY|财年)/i) || s.match(/(?:FY|财年)[\s-]*(\d{4})/i)
  if (m) return { natural: 'FY' + m[1], kind: 'FY' }
  m = s.match(/(\d{4})\s*Q([1-4])/i)
  if (m) return { natural: `${m[1]}Q${m[2]}`, kind: 'Q' }
  m = s.match(/Q([1-4])\s*(?:FY)?\s*(\d{4})/i)
  if (m) return { natural: `${m[2]}Q${m[1]}`, kind: 'Q' }
  m = s.match(/(?:^|[^0-9])([1-4])Q\s*'?(\d{2,4})/i)
  if (m) return { natural: `${normalizeYear(m[2])}Q${m[1]}`, kind: 'Q' }
  m = s.match(/(\d{4})\s*H([12])/i)
  if (m) return { natural: `${m[1]}H${m[2]}`, kind: 'H' }
  m = s.match(/H([12])\s*(\d{4})/i)
  if (m) return { natural: `${m[2]}H${m[1]}`, kind: 'H' }
  // Direct 'three/six/nine months ended Month DD, YYYY' first (reference period_type_util).
  m = s.match(/(three|six|nine|twelve|\d{1,2})\s+months?\s+ended\s+([A-Za-z]+)\s+\d{1,2},?\s*(\d{4})/i)
  if (m && MONTHS[m[2].toLowerCase()]) {
    const months = /three|3/i.test(m[1]) ? 3 : /six|6/i.test(m[1]) ? 6 : /nine|9/i.test(m[1]) ? 9 : 12
    return { date: `${m[2]} ${m[3]}`, months, kind: 'DATE' }
  }
  m = s.match(/(?:^|[^0-9])([A-Za-z]+)\s+\d{1,2},?\s*(\d{4})/)
  const dateMatch = s.match(/([A-Za-z]+)\s+\d{1,2},?\s*(\d{4})/)
  if (m && dateMatch && MONTHS[dateMatch[1].toLowerCase()]) {
    return { date: dateMatch[0], months: null, kind: 'DATE' }
  }
  m = s.match(/截至\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:止)?\s*(三个|六|九|十二个)?月?/i)
  if (m) {
    const months = !m[4] ? null : /三/.test(m[4]) ? 3 : /六/.test(m[4]) ? 6 : /九/.test(m[4]) ? 9 : 12
    return { date: `${m[1]}-${m[2]}-${m[3]}`, months, kind: 'DATE' }
  }
  m = s.match(/([A-Za-z]+)\s+(\d{1,2}),?\s*(\d{4})/)
  if (m && MONTHS[m[1].toLowerCase()]) return { date: `${m[3]}-${m[1]}`, months: null, kind: 'DATE' }
  return null
}

function normalizeYear(text) {
  const n = String(text)
  if (n.length === 4) return n
  const two = Number(n)
  const now = new Date().getUTCFullYear()
  const century = Math.floor(now / 100) * 100
  return String(two + century > now + 1 ? two + century - 100 : two + century)
}

/** Convert a phrase to a fiscal label for the company's calendar. */
export function phraseToFiscalLabel(phrase, fyeMonth) {
  if (!phrase) return null
  if (phrase.kind === 'DATE' && phrase.date) {
    const monthText = phrase.date.match(/^([A-Za-z]+)/)
    const month = monthText ? MONTHS[monthText[1].toLowerCase()] : Number((phrase.date.match(/-(\d{1,2})/) ?? [])[1])
    const year = Number((phrase.date.match(/(\d{4})/) ?? [])[1])
    if (!month || !year) return null
    const months = phrase.months ?? 3
    if (months === 12) return 'FY' + year
    const natural = `${year}Q${Math.floor((month - 1) / 3) + 1}`
    const fiscal = toFiscalLabel(natural, fyeMonth)
    if (!fiscal) return null
    if (months === 6) {
      const p = parsePeriod(fiscal)
      return p ? `${p.year}H1` : fiscal
    }
    return fiscal
  }
  if (phrase.kind === 'FY' || phrase.natural?.startsWith('FY')) return phrase.natural
  if (phrase.natural?.includes('H')) return phrase.natural
  if (phrase.natural) return toFiscalLabel(phrase.natural, fyeMonth)
  return null
}

/** Detect the reporting scale from context. */
export function detectUnitScale(context, defaultUnit) {
  const c = normalizeLabel(context)
  if (/in\s+billions|单位[:：]?\s*十亿|十亿元/.test(c)) return 1000
  if (/in\s+thousands|单位[:：]?\s*千元|千元/.test(c)) return 0.001
  if (/in\s+millions|单位[:：]?\s*百万元|百万元/.test(c)) return 1
  if (defaultUnit === 'thousand') return 0.001
  if (defaultUnit === 'billion') return 1000
  return 1
}

export function detectCurrency(context, fallback) {
  const c = normalizeLabel(context)
  if (/\brmb\b|人民币|人民幣/.test(c)) return 'RMB'
  if (/\busd\b|美元|美金/.test(c)) return 'USD'
  if (/\bhkd\b|港元|港币/.test(c)) return 'HKD'
  if (/\beur\b|欧元/.test(c)) return 'EUR'
  if (/\bcny\b/.test(c)) return 'CNY'
  return fallback ?? null
}

/**
 * Extract segment records from one HTML filing.
 * @param {string} html
 * @param {{fileName:string, ticker:string, config:any, metricDict:any[], metricRules:any[]}} options
 */
export function extractFromHtml(html, options) {
  const { fileName, ticker, config, metricDict, metricRules = [] } = options
  const fyeMonth = Number(config.fiscalYearEndMonth ?? 12) || 12
  const segments = flattenSegments(config)
  const warnings = []
  const records = []
  if (segments.length === 0) return { records, warnings: ['公司配置没有 segments'] }
  const fileNatural = reportNaturalPeriod(fileName, fyeMonth)
  const fileFiscal = fileNatural ? (fileNatural.startsWith('FY') ? fileNatural : toFiscalLabel(fileNatural, fyeMonth)) : null
  const tableMatches = [...String(html).matchAll(/<table\b[^>]*>/gi)]
  const tables = findTables(html)
  for (let t = 0; t < tables.length; t++) {
    const table = parseTable(tables[t])
    if (table.rows.length === 0) continue
    const tableIndex = tableMatches[t]?.index ?? 0
    const context = precedingText(html, tableIndex, 800) + ' ' + table.headers.join(' ')
    const scale = detectUnitScale(context, config.defaultUnit)
    const currency = detectCurrency(context, config.defaultCurrency)
    const phrases = []
    for (const h of table.headers) {
      const p = parsePeriodPhrase(h)
      if (p) phrases.push(p)
    }
    const contextPhrase = parsePeriodPhrase(context.slice(-300))
    const singlePhrase = phrases.length === 1 ? phrases[0] : contextPhrase
    const tablePeriod = phraseToFiscalLabel(singlePhrase, fyeMonth) ?? fileFiscal

    const headerSegments = table.headers.map((h) => matchSegmentHeader(h, segments))
    const segmentColumns = headerSegments.map((s, i) => (s ? i : -1)).filter((i) => i >= 0)
    const offset = table.headers.length === (table.rows[0]?.cells.length ?? 0) + 1 ? 1 : 0
    if (new Set(segmentColumns.map((i) => headerSegments[i].segmentCode)).size >= 2) {
      for (const row of table.rows) {
        const metric = matchMetric(row.label, metricDict, metricRules)
        if (!metric) continue
        for (const headerIndex of segmentColumns) {
          const seg = headerSegments[headerIndex]
          const cellIndex = headerIndex - offset
          if (cellIndex < 0 || cellIndex >= row.numeric.length) continue
          if (/%/.test(row.cells[cellIndex] ?? '')) continue
          const value = row.numeric[cellIndex]
          if (value === null || value === undefined) continue
          if (!tablePeriod) continue
          records.push(makeRecord({ ticker, seg, metric, value: round(value * scale, 4), period: tablePeriod, currency, confidence: 80, sourceType: 'TABLE_EXTRACT', sourceLocation: `table_${t}` }))
        }
      }
      continue
    }

    const periodColumns = table.headers.map((h) => phraseToFiscalLabel(parsePeriodPhrase(h), fyeMonth))
    const validPeriodColumns = periodColumns.filter(Boolean)
    const metricColumns = table.headers.map((h) => matchMetric(h, metricDict, metricRules))
    const validMetricColumns = metricColumns.filter(Boolean)
    for (const row of table.rows) {
      const seg = matchSegment(row.label, segments)
      if (!seg) continue
      if (validPeriodColumns.length >= 2 && validPeriodColumns.length >= row.numeric.length - 1) {
        const metric = inferMetricFromContext(context, metricDict, metricRules)
        if (!metric) continue
        for (let i = 0; i < row.numeric.length; i++) {
          const headerIndex = i + offset
          const period = periodColumns[headerIndex] ?? null
          if (!period) continue
          if (/%/.test(row.cells[i] ?? '')) continue
          const value = row.numeric[i]
          if (value === null || value === undefined) continue
          records.push(makeRecord({ ticker, seg, metric, value: round(value * scale, 4), period, currency, confidence: 80, sourceType: 'TABLE_EXTRACT', sourceLocation: `table_${t}` }))
        }
        continue
      }
      // Reference strategy: a single-period table (no period columns) with one
      // numeric cell per row: use the table period and infer the metric from context.
      if (validPeriodColumns.length === 0 && tablePeriod) {
        const metric = inferMetricFromContext(context, metricDict, metricRules)
        if (metric) {
          // SEC press-release tables repeat [current, prior, yoy%] blocks; the
          // current-period value is the first non-empty numeric cell.
          const numeric = row.numeric.find((v) => v !== null && v !== undefined)
          if (numeric !== undefined) {
            records.push(makeRecord({ ticker, seg, metric, value: round(numeric * scale, 4), period: tablePeriod, currency, confidence: 75, sourceType: 'TABLE_EXTRACT', sourceLocation: `table_${t}` }))
            continue
          }
        }
      }
      if (validMetricColumns.length >= 2) {
        for (let i = 0; i < row.numeric.length; i++) {
          const headerIndex = i + offset
          const metric = metricColumns[headerIndex]
          if (!metric) continue
          if (/%/.test(row.cells[i] ?? '')) continue
          const value = row.numeric[i]
          if (value === null || value === undefined) continue
          const period = tablePeriod
          if (!period) continue
          records.push(makeRecord({ ticker, seg, metric, value: round(value * scale, 4), period, currency, confidence: 80, sourceType: 'TABLE_EXTRACT', sourceLocation: `table_${t}` }))
        }
      }
    }
  }
  return { records, warnings, fileFiscal }
}

function makeRecord({ ticker, seg, metric, value, period, currency, confidence, sourceType, sourceLocation }) {
  return {
    segmentCode: seg.segmentCode,
    segmentName: seg.segmentName,
    level: seg.level,
    parentSegmentCode: seg.parentCode ?? null,
    period,
    metricCode: METRIC_CODE_MAP[metric] ?? metric,
    metricName: metric,
    value,
    currency,
    unit: 'million',
    sourceType,
    sourceLocation,
    confidenceScore: confidence,
  }
}

/**
 * Extract from a list of filings (HTML; PDF via an optional external command).
 * @param {{ticker:string, files:string[], config:any, packageRoot:string, pdfCommand?:string, metricDict?:any[]}} options
 */
export async function extractSegments(options) {
  const { ticker, files, config, metricDict } = options
  const companyConfig = loadExtractionConfig({ packageRoot: options.packageRoot ?? config.packageRoot }, ticker)
  if (!companyConfig) return { records: [], warnings: [`缺少公司分部配置：config/extraction/${ticker}.json`], extracted: false }
  const dict = metricDict ?? loadMetricDict({ packageRoot: options.packageRoot ?? config.packageRoot })
  const rules = companyConfig.metricMappingRules ?? []
  const records = []
  const warnings = []
  const seen = new Set()
  const sorted = [...files].sort((a, b) => path.basename(a).localeCompare(path.basename(b)))
  for (const file of sorted) {
    try {
      let fileRecords = []
      if (/\.txt$/i.test(file)) {
        // Eastmoney Chinese TXT (EM_ prefix): use the Chinese segment-table parser.
        if (/^EM_/i.test(path.basename(file))) {
          for (const row of segmentRowsFromZh(extractSegmentZh(file), ticker)) {
            const seg = companyConfig.segments?.find?.((s) => s.segmentCode === row.segment_code)
            fileRecords.push({
              period: row.fiscal_period, segmentCode: row.segment_code,
              segmentName: seg?.segmentName ?? row.segment_code,
              metricCode: row.metric_code, value: row.value, currency: row.currency,
              confidenceScore: row.confidence, level: seg?.level ?? 2,
              parentSegmentCode: seg?.parentCode ?? null,
            })
          }
        } else {
        // Flattened filing TXT: use the dedicated segment-table extractor (ported layout logic).
        const recs = extractSegmentTxt(path.dirname(file)).filter((r) => r.file === path.basename(file))
        for (const rec of recs) {
          for (const row of segmentRowsFromTxt([rec], ticker)) {
            const seg = companyConfig.segments?.find?.((s) => s.segmentCode === row.segment_code)
            fileRecords.push({
              period: row.fiscal_period, segmentCode: row.segment_code,
              segmentName: seg?.segmentName ?? SEGMENT_NAMES[row.segment_code] ?? row.segment_code,
              metricCode: row.metric_code, value: row.value, currency: row.currency,
              confidenceScore: row.confidence, level: seg?.level ?? 1,
              parentSegmentCode: seg?.parentCode ?? null,
            })
          }
        }
        }
      } else if (/\.html?$/i.test(file)) {
        const text = fs.readFileSync(file, 'utf8')
        fileRecords = extractFromHtml(text, { fileName: path.basename(file), ticker, config: companyConfig, metricDict: dict, metricRules: rules }).records
      } else if (/\.pdf$/i.test(file)) {
        const text = await extractPdfText(file, options.pdfCommand)
        if (!text) {
          warnings.push(`PDF 文本抽取不可用，已跳过 ${path.basename(file)}（配置 sources.pdf.command 可启用）`)
          continue
        }
        warnings.push(`PDF 分部抽取需要表格几何信息，当前未实现完整版式解析：已跳过 ${path.basename(file)}`)
        continue
      } else continue
      for (const record of fileRecords) {
        if (!record.period) continue
        const key = `${record.period}|${record.segmentCode}|${record.metricCode}`
        if (seen.has(key)) continue
        seen.add(key)
        records.push({ ...record, documentId: path.basename(file) })
      }
    } catch (err) {
      warnings.push(`解析 ${path.basename(file)} 失败: ${String(err?.message ?? err)}`)
    }
  }
  return { records, warnings, extracted: records.length > 0, config: companyConfig }
}

async function extractPdfText(file, command) {
  if (!command) return null
  try {
    const { stdout } = await execFileAsync(command, ['-layout', file], { timeout: 60000, maxBuffer: 64 * 1024 * 1024 })
    return stdout
  } catch {
    return null
  }
}

/**
 * Ingest flat records into fin_segment / fin_segment_value.
 * @param {{config:any, ticker:string, files:string[], store:Store, records?:any[]}} options
 */
export async function ingestSegments(options) {
  const { config, ticker, store } = options
  const extraction = options.records ? { records: options.records, warnings: [] } : await extractSegments({ ticker, files: options.files, config, packageRoot: config.packageRoot })
  const warnings = [...(extraction.warnings ?? [])]
  if (extraction.records.length === 0) {
    return { extracted: false, segments: 0, values: 0, warnings, records: [] }
  }
  const company = store.getCompany(ticker)
  const fyeMonth = company?.fy_end_month ?? extraction.config?.fiscalYearEndMonth ?? 12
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
      seg = { ticker, segmentCode: segCode, segmentName: rec.segmentName?.trim() || null, parentCode, level: Number(rec.level ?? 1) }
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
        document_id: rec.documentId ?? null,
      })
    }
  }
  if (valueMap.size === 0) return { extracted: false, segments: 0, values: 0, warnings: [...warnings, '分部脚本未解析出有效数据。'], records: [] }
  const segments = resolveHierarchy(segmentMap, firstSeen, warnings)
  // Ported from reference skill (review turn 22): derive single quarters from YTD,
  // aggregate L1 parents from children, then filter by configured period types.
  const rawValues = [...valueMap.values()]
  // Q1 is often only implicit (FY - Q2 - Q3 - Q4) for issuers without a Q1 filing.
  const q1Count = deriveMissingFirstQuarter(rawValues)
  const derivedCount = deriveSegmentQuarters(rawValues)
  const aggregatedCount = aggregateChildMetrics(segments, rawValues)
  const includeTypes = extraction.config?.includePeriodTypes ?? []
  const values = fillSegmentYoY(filterSegmentPeriodTypes(rawValues, includeTypes))
  warnings.push(`YTD 派生单季 ${derivedCount} 条，Q1 补齐 ${q1Count} 条，父分部聚合 ${aggregatedCount} 条`)
  store.transaction(() => {
    store.deleteSegmentsByTicker(ticker)
    for (const seg of segments) store.upsertSegment(seg)
    store.upsertSegmentValues(ticker, values)
  })
  store.insertBatch({ ticker, source: 'SEGMENT_PARSE', status: 'SUCCESS', periods: [...new Set(values.map((v) => v.fiscal_period))].sort().join(','), report: JSON.stringify({ segments: segments.length, values: values.length }) })
  return { extracted: true, segments: segments.length, values: values.length, warnings, records: extraction.records }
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
        segmentMap.set(parent, { ticker: seg.ticker, segmentCode: parent, segmentName: parent, parentCode: null, level: Math.max(1, Number(seg.level ?? 1) - 1) })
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
 * @param {import('../core/config.js').InvestConfig} config
 * @param {string} inputTicker
 * @param {{periods?:string|string[], limit?:number, store?:Store}} [options]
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
    if ((segmentsBefore.length === 0 || allBefore.length === 0) && options.autoBuild !== false) {
      const ensured = await build(config, ticker, { store, force: options.force === true })
      if (ensured && !ensured.success && options.strict === true) return { markdown: `financial_segment_query failed: ${ensured.message}`, ticker, periods: [], empty: true }
      company = store.getCompany(ticker) ?? company
    }
    const segments = store.listSegments(ticker)
    const all = store.listSegmentValues(ticker)
    if (segments.length === 0 || all.length === 0) {
      return { markdown: `${ticker} 暂无分部数据。请先下载财报（财务报告下载）并确认 config/extraction/${ticker}.json 存在，然后执行采集。`, ticker, periods: [], empty: true }
    }
    const requested = String(options.periods ?? '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)
    let periods
    if (requested.length) periods = requested
    else {
      periods = [...new Set(all.map((v) => v.fiscal_period))]
        .sort((a, b) => periodSortKey(b, company?.fy_end_month ?? 12) - periodSortKey(a, company?.fy_end_month ?? 12))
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
      ['EBITA_MARGIN', 'ADJUSTED_EBITA', 'REVENUE'],
    ]
    for (const seg of segments) {
      for (const period of periods) {
        for (const [ratio, numCode, denCode] of ratioRules) {
          const num = values.get(`${period}|${seg.segment_code}|${numCode}`)
          const den = values.get(`${period}|${seg.segment_code}|${denCode}`)
          if (!num || !den || !Number(den.value)) continue
          values.set(`${period}|${seg.segment_code}|${ratio}`, { fiscal_period: period, segment_code: seg.segment_code, metric_code: ratio, value: (Number(num.value) / Number(den.value)) * 100, yoy: null, unit: 'percent' })
        }
      }
    }
    const currency = company?.currency ?? all.find((v) => v.currency)?.currency ?? ''
    const metricOrder = ['REVENUE', 'COST_OF_REVENUE', 'GROSS_PROFIT', 'GROSS_MARGIN', 'OPERATING_EXPENSES', 'OPERATING_INCOME', 'OPERATING_MARGIN', 'ADJUSTED_EBITA', 'EBITA_MARGIN', 'NET_INCOME']
    const metricLabel = { REVENUE: '收入', COST_OF_REVENUE: '成本', GROSS_PROFIT: '毛利', GROSS_MARGIN: '毛利率', OPERATING_EXPENSES: '营业费用', OPERATING_INCOME: '营业利润', OPERATING_MARGIN: '营业利润率', ADJUSTED_EBITA: '调整后EBITA', EBITA_MARGIN: 'EBITA利润率', NET_INCOME: '净利润' }
    const showYoyColumn = requested.length === 0
    const lines = [`### ${ticker}（${market}）分部数据`, '', `> 币种：${currency || '—'} · 单位：百万 · 来源：SEGMENT_PARSE · 期间：${periods.join(' / ')}`, '']
    const segHeader = showYoyColumn ? ['分部 / 指标', ...periods, '同比变化'] : ['分部 / 指标', ...periods]
    lines.push('| ' + segHeader.join(' | ') + ' |')
    lines.push('| ' + segHeader.map(() => '---').join(' | ') + ' |')
    for (const seg of segments) {
      const usedMetrics = metricOrder.filter((code) => periods.some((p) => values.get(`${p}|${seg.segment_code}|${code}`)))
      for (const code of usedMetrics) {
        const label = '　'.repeat(Math.max(0, seg.level - 1)) + (code === usedMetrics[0] ? seg.segment_name || seg.segment_code : '') + ` · ${metricLabel[code] ?? code}`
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
    lines.push('- 分部数据来自本地财报解析（SEGMENT_PARSE），口径可能与三大表合并口径不同（尤其 EBITA 为非 GAAP 指标）。')
    lines.push('- 比率按查询时计算：毛利/收入、营业利润/收入、调整后 EBITA/收入；括号内为同比。')
    return { markdown: lines.join('\n'), ticker, market, periods, codes: segments.map((s) => s.segment_code), empty: false }
  } catch (err) {
    return { markdown: `financial_segment_query failed: ${String(err?.message ?? err)}`, ticker, periods: [], empty: true }
  } finally {
    if (ownStore) store.close()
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
    const fyeMonth = company?.fy_end_month ?? 12
    const requested = periodList(options.periods)
    const periods = requested.length
      ? requested
      : [...new Set(all.map((v) => v.fiscal_period))]
        .sort((a, b) => periodSortKey(b, fyeMonth) - periodSortKey(a, fyeMonth))
        .slice(0, Number(options.limit) || 6)
    const values = all.filter((v) => periods.includes(v.fiscal_period))
    return {
      ticker, market, company, segments, values, periods,
      stored: all.length,
      empty: segments.length === 0 || values.length === 0,
      message: segments.length === 0
        ? ticker + '：本地暂无分部数据'
        : ticker + '：本地已有 ' + segments.length + ' 个分部 / ' + all.length + ' 条分部指标值',
    }
  } finally {
    if (ownStore) store.close()
  }
}

/**
 * Build segment data: reuse the DB when it already covers the request, else
 * parse filings — downloading them through the filing domain when none exist.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{store?:any, periods?:string|string[], force?:boolean, limit?:number, download?:boolean}} [options]
 */
export async function build(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const warnings = []
  try {
    const before = query(config, ticker, { store, periods: options.periods, limit: options.limit })
    if (options.force !== true && before.empty === false) {
      return {
        ticker, market, success: true, skipped: true,
        segments: before.segments.length, values: before.values.length, warnings,
        message: ticker + '：本地已有 ' + before.segments.length + ' 个分部 / ' + before.stored + ' 条分部指标值，跳过构建',
      }
    }
    let files = listFiles(config, ticker)
    if (files.length === 0 && options.download !== false) {
      const downloaded = await downloadFilings(config, ticker, {})
      warnings.push(...(downloaded.warnings ?? []))
      files = listFiles(config, ticker)
    }
    if (files.length === 0) {
      return {
        ticker, market, success: false, segments: 0, values: 0, warnings,
        message: ticker + ' 分部构建失败: 没有可用的财报文件（可通过财报下载获取）',
      }
    }
    const result = await ingestSegments({ config, ticker, files: preferTextSidecars(files), store })
    warnings.push(...(result.warnings ?? []))
    const after = query(config, ticker, { store, periods: options.periods, limit: options.limit })
    const ok = result.values > 0
    return {
      ticker, market, success: ok,
      segments: result.segments ?? 0, values: result.values ?? 0,
      periods: after.periods, warnings,
      message: ok
        ? ticker + ' (' + market + ')：' + result.segments + ' 个分部，' + result.values + ' 条指标值'
        : ticker + ' 分部构建失败: 财报中未解析出有效分部数据',
    }
  } catch (err) {
    const msg = String(err?.message ?? err)
    warnings.push(msg)
    return { ticker, market, success: false, segments: 0, values: 0, warnings, message: ticker + ' 分部构建失败: ' + msg }
  } finally {
    if (ownStore) store.close()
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

/** Drop the PDF when a flattened TXT sidecar with the same stem exists. */
function preferTextSidecars(files) {
  const stems = new Set(files.filter((f) => /\.txt$/i.test(f)).map((f) => path.basename(f).replace(/\.txt$/i, '')))
  return files.filter((f) => !/\.pdf$/i.test(f) || !stems.has(path.basename(f).replace(/\.pdf$/i, '')))
}

