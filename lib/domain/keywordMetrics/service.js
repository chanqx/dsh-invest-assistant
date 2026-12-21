/**
 * Keyword-driven extraction of key business metrics that are not part of the
 * three financial statements (CAPEX, share buybacks, dividends paid, ...).
 *
 * The metric set is configuration, not code: `config/keywordMetrics/keyword-dict.json` holds
 * the default target list plus the cn / tw / en keyword tables.
 *
 * Shareholder returns (buybacks / dividends) are a *quarterly* flow: they are
 * reported in interim filings, counted per quarter, stored per quarter and
 * charted per quarter. Every filing therefore yields as many rows as it covers
 * quarters, never a single 'best' row:
 *   - the covered quarter comes from the period wording in the document
 *     ('three months ended September 30, 2026', 'in the second quarter of 2026'),
 *     not from the filing date, which only says when the report was published
 *   - a cumulative figure ('nine months ended ...') is differenced against the
 *     previous cumulative figure of the same fiscal year to recover the single
 *     quarter it contributes
 *   - annual reports are skipped: their figures are whole-year totals and would
 *     otherwise be filed under one quarter.
 *
 * Extraction is deliberately heuristic (grep + line scoring + unit scaling),
 * mirroring the filing QA service; every row is written with source KEYWORD and
 * a confidence score so richer sources (FUTU_API / DERIVED) always win.
 * @module lib/domain/keywordMetrics/service
 */

import fs from 'node:fs'
import path from 'node:path'

import { naturalLabel, normalizeFyeMonth, normalizeTicker, periodSortKey, round } from '../../infra/base/util.js'
import { extractHtmlTables, xbrlDurationFacts } from '../../infra/base/html.js'
import { createStore, closeStore } from '../../infra/db/store.js'
import { checkPdfEnv } from '../../infra/pdf/env.js'
import { extractPdfTables } from '../../infra/pdf/tables.js'
import { download as downloadFilings, query as queryFilings } from '../filing/service.js'
import { readTextLines } from '../filingQa/service.js'
import { hitsFromTables } from './tableHits.js'

/** Metrics extracted when the configuration declares no defaults. */
export const DEFAULT_CODES = ['ICS_CAPEX', 'SHARE_BUYBACK', 'DIVIDENDS_PAID']

/** Source tag written for every extracted row. */
export const KEYWORD_SOURCE = 'KEYWORD'

/**
 * Filing types that carry full-year figures. They are excluded from the
 * quarterly scan: an annual total is not a quarter, and the quarters it covers
 * are already disclosed by the interim reports.
 */
const ANNUAL_RE = /ANNUAL|10-K|20-F|年报|年度报告/i

const MONTH_INDEX = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  jun: 6,
  jul: 7,
  aug: 8,
  sept: 9,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12
}

const MONTH_SRC =
  'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec'

/** 'three months ended September 30, 2026' and friends. */
const END_DATE_RES = [
  new RegExp(
    '(?:three|six|nine|twelve|\\d+)\\s+months?\\s+ended?\\s+(' + MONTH_SRC + ')\\s+(\\d{1,2}),?\\s+(\\d{4})',
    'i'
  ),
  new RegExp('(?:quarter|period|year|fiscal\\s+year)\\s+ended?\\s+(' + MONTH_SRC + ')\\s+(\\d{1,2}),?\\s+(\\d{4})', 'i')
]

const QUARTER_WORD = { first: 1, second: 2, third: 3, fourth: 4 }
const QUARTER_CN = { 一: 1, 二: 2, 三: 3, 四: 4, 1: 1, 2: 2, 3: 3, 4: 4 }

/** Currency tokens we can name; anything else stays null and inherits the company currency. */
const CURRENCY_RE = /(US\$|HK\$|RMB|CNY|USD|HKD|EUR|GBP|人民币|人民幣|港元|港幣|美元)/i

/** A currency-anchored amount: 'US$139.7 million', 'HK$2.1 billion', 'RMB16,632 million', 'for $ 44.0 billion'. */
const CURRENCY_AMOUNT_RE =
  /(US\$|HK\$|RMB|CNY|USD|HKD|EUR|GBP|人民币|人民幣|港元|港幣|美元|\$)\s*\(?\s*([\d,]+(?:\.\d+)?)\s*(billion|million|thousand|bn|mn|亿|万|千)?/gi

/** Text around an amount that marks it as a ceiling rather than a spend. */
const CEILING_CONTEXT_RE = /program(?:me)?|authori[sz]ed|up to|approved|上限|不超过|授权/i

/**
 * Wording that proves the line reports money actually spent or received in the
 * period, as opposed to a programme ceiling or a balance-sheet balance.
 */
const SPEND_EVIDENCE_RE =
  /for an aggregate consideration of|cash used in dividend|dividends?\s+(?:and\s+dividend\s+equivalents\s+)?(?:paid|paid and)|payments? for dividends|paid dividends|repurchased\s+(?:a total of\s+)?[\d,]|repurchases of (?:common|ordinary) shares|repurchases of common stock|share repurchase activity|回购.{0,20}(?:股|股份)|支付.{0,12}股息|派付.{0,12}股息/i

/**
 * Latest period end date the document itself discloses ('quarter ended September
 * 30, 2026', 'six months ended ...'). Used as the last-resort period hint for
 * lines whose own neighbourhood never names a period.
 *
 * The filing date must NOT be used here: it says when the report was published,
 * not which quarter it covers, so a 6-K released on 2026-11-19 for the quarter
 * ended 2026-09-30 would otherwise be filed as a 2026Q4 figure — a quarter the
 * company has not reported yet.
 */
function reportEndDateOf(lines) {
  let latest = null
  for (const line of lines) {
    const date = endDateOf(line)
    if (!date) continue
    if (!latest || date > latest) latest = date
  }
  return latest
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
    target.keywords = [
      ...new Set([...target.keywords, ...(def?.cn ?? []), ...(def?.tc ?? []), ...(def?.en ?? [])])
    ].filter(Boolean)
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
 * payables and disposals are applied, so 0 cannot be the sentinel.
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
  // A line that names an actual outlay ("repurchased ... for an aggregate
  // consideration of', 'cash used in dividend payment") outranks a bare mention.
  if (SPEND_EVIDENCE_RE.test(line)) score += 4
  // 'capital commitments contracted but not provided for' is a future obligation, never the spend.
  if (/commitment|not provided for|contract but not/i.test(line)) score -= 6
  // 'gain on disposals', 'disposals of' describe proceeds, not the outlay.
  if (/gain on disposals?|disposals? of/i.test(line)) score -= 4
  // Proceeds are money raised, and a sentence about them often names what the
  // cash will be spent on ('net proceeds of $49.6 billion, to be used for
  // general corporate purposes, including capital expenditures').
  if (/net proceeds|proceeds from|gross proceeds/i.test(line)) score -= 6
  // Balance-sheet payables are not the period's spend either.
  if (/payables? and accruals|accrued purchases? of property/i.test(line)) score -= 6
  // 'Depreciation of property and equipment' shares the wording but reports the
  // write-off of assets already bought, never the period's outlay.
  if (/depreciation|amorti[sz]ation|折旧|攤銷|摊销/i.test(line)) score -= 6
  // 'Property and equipment, net | 134,345 | 161,270' is a balance-sheet stock,
  // not the period's purchases.
  if (/property and equipment,?\s*(?:net|gross|at cost|in service)|物业、厂房及设备(?:净额|净值)/i.test(line)) score -= 6
  return score
}

/** Reporting currency named on the matched line; null when the line is silent. */
function currencyOf(line) {
  const m = String(line).match(CURRENCY_RE)
  if (!m) return null
  const token = m[1].toUpperCase()
  if (token === 'RMB' || token === 'CNY' || token === '人民币' || token === '人民幣') return 'CNY'
  if (token === 'HKD' || token === 'HK$' || token === '港元' || token === '港幣') return 'HKD'
  if (token === 'USD' || token === 'US$' || token === '美元') return 'USD'
  if (token === 'EUR') return 'EUR'
  if (token === 'GBP') return 'GBP'
  return null
}

/** Million multiplier for a trailing magnitude word. */
function scaleOfSuffix(suffix) {
  const s = String(suffix ?? '').toLowerCase()
  if (s === 'billion' || s === 'bn' || s === '十亿') return 1000
  if (s === 'million' || s === 'mn' || s === '百万') return 1
  if (s === 'thousand' || s === '千') return 0.001
  if (s === '亿') return 100
  if (s === '万') return 0.01
  return 1
}

/**
 * True when a line is a statement row (label | | 1,234 | | | 5,678 |).
 *
 * Table rows are self-contained: their columns are cells of one row, so fusing
 * them with the neighbouring rows would mix the figures of two different lines.
 */
function isTableRow(line) {
  const text = String(line ?? '')
  if (!text) return false
  return (text.match(/\|/g) ?? []).length >= 2
}

/** True when the text already ends a sentence. */
function endsSentence(text) {
  return /[.;!?。；！？]\s*$/.test(text)
}

/**
 * The disclosure sentence starting at line index.
 *
 * Filings hard-wrap prose, so a sentence routinely straddles two lines
 * (partly offset by capital / expenditures of RMB38,676 million). Scanning
 * single lines misses it entirely and falls back to an unrelated statement row,
 * which is how a capex figure ends up reading the column of the prior year. The
 * sentence is therefore rebuilt by joining following lines up to the first
 * sentence terminator. The whole window is handed to `amountsOn`, whose
 * nearest-wording rule then picks the figure that belongs to the metric — a
 * window cut at the first terminator would drop the half that names the figure.
 */
function sentenceAt(lines, index) {
  const line = lines[index] ?? ''
  if (isTableRow(line)) return line
  let text = line
  for (let i = index; i < lines.length - 1; i++) {
    if (endsSentence(text.trim())) break
    const next = lines[i + 1]
    if (!next || isTableRow(next)) break
    // A hyphenated word stays one word when the wrap splits it.
    text = /-$/.test(text.trimEnd()) ? text.trimEnd().slice(0, -1) + String(next).trimStart() : text + ' ' + next
  }
  return text
}

/** The sentence of `text` that names the metric; `text` itself when none does. */
function metricSentence(text, keywords) {
  for (const sentence of sentencesOf(text)) {
    const lower = sentence.toLowerCase()
    if (keywords.some((keyword) => lower.includes(String(keyword).toLowerCase()))) return sentence
  }
  return text
}

/** True when line index only continues the sentence that started above it. */
function isSentenceTail(lines, index) {
  const prev = lines[index - 1]
  if (index === 0 || !prev) return false
  if (isTableRow(prev) || isTableRow(lines[index])) return false
  return !endsSentence(String(prev).trim())
}

/**
 * Sentences of a filing line; prose packs several disclosures into one line.
 *
 * Bullets count as separators too: a list of disclosures is joined line by line
 * and its items rarely end with a full stop, so '… for general corporate
 * purposes • Capital expenditures … were $44.9 billion' would otherwise read as
 * one sentence and lend the capital-expenditure wording to the unrelated figure
 * printed before it.
 */
function sentencesOf(text) {
  return String(text)
    .split(/(?<=[.;!?])\s+|\s*[•▪◦]\s+/)
    .filter((sentence) => sentence.trim().length > 0)
}

/** The sentence containing `index`, used to scope 'as of <date>' running totals. */
function clauseAround(line, index) {
  let cursor = 0
  for (const sentence of sentencesOf(line)) {
    const at = line.indexOf(sentence, cursor)
    if (at < 0) continue
    const end = at + sentence.length
    if (index >= at && index < end) return sentence
    cursor = end
  }
  return line
}

const DIVIDEND_WORD_RE = /dividend|股息|股利|分红|派息|派付/i
const BUYBACK_WORD_RE = /repurchas|buyback|buy-back|treasury stock|回购|回購|購回/i
const CAPEX_WORD_RE =
  /capital expenditure|capex|purchases? of property|property and equipment|资本开支|资本支出|購建|购置/i

/**
 * Which metric the wording nearest to `offset` is talking about.
 *
 * Both sides of the figure are read, because the two languages order the pair
 * differently: Chinese filings name the metric first ('资本开支人民币 5,047 百万元'),
 * English ones name it after the amount ('we spent $12.0 billion on capital
 * expenditures'). Looking only backwards leaves the English form unattributed,
 * so a neighbouring 'depreciation on property and equipment' — which does sit
 * right before its figure — outranks the real capital expenditure. When both
 * sides name a metric, the closer mention wins.
 */
function attributionOf(line, offset, window = 90) {
  const back = line.slice(Math.max(0, offset - window), offset)
  const forward = line.slice(offset, offset + window)
  let best = null
  const consider = (kind, distance) => {
    if (!best || distance < best.distance) best = { kind, distance }
  }
  // The distance is reported so a sentence quoting several figures can keep the
  // one the metric actually sits next to.
  for (const [kind, re] of [
    ['dividends', DIVIDEND_WORD_RE],
    ['buyback', BUYBACK_WORD_RE],
    ['capex', CAPEX_WORD_RE]
  ]) {
    const global = new RegExp(re.source, 'gi')
    let last = null
    for (const found of back.matchAll(global)) last = found
    if (last) consider(kind, back.length - (last.index ?? 0))
    const ahead = forward.match(new RegExp(re.source, 'i'))
    if (ahead) {
      // '... reflected capital expenditures of RMB50,477': the wording ahead
      // belongs to the figure printed after it, so it cannot claim the figure
      // seen now. '... on capital expenditures, respectively' introduces no
      // figure of its own and does claim it.
      const from = (ahead.index ?? 0) + ahead[0].length
      if (!/\d/.test(forward.slice(from, from + 40))) consider(kind, ahead.index ?? 0)
    }
  }
  return best ?? null
}

const ATTRIBUTION_BY_CODE = { DIVIDENDS_PAID: 'dividends', SHARE_BUYBACK: 'buyback', ICS_CAPEX: 'capex' }

/**
 * Offset of the figure a 'totaling / totalled / in total' cue introduces, or null.
 *
 * 'Repurchases of Class A and Class C shares were $2.8 billion and $12.5 billion,
 * respectively, totaling $15.3 billion' splits one quarter's spend into two share
 * classes and then restates it as a total: the figures before the cue are the
 * splits, the one after it is the spend, so the splits must not be taken as the
 * quarter's figure.
 * @returns {number|null}
 */
function totalCueIndex(line) {
  const cue = /\b(?:totall?ing|totall?ed|in\s+total|合计|合計)\b/i.exec(line)
  if (!cue) return null
  const after = cue.index + cue[0].length
  for (const match of line.matchAll(CURRENCY_AMOUNT_RE)) {
    if ((match.index ?? 0) >= after) return match.index ?? after
  }
  return after
}

/**
 * Amounts carried by one line, split per currency when a line quotes several
 * ('HK$2.1 billion on the HKEX ... US$150.9 million on the Nasdaq').
 *
 * One sentence often carries a programme ceiling, the quarter's spend and a
 * cumulative total at once, so each amount is judged on its own neighbourhood:
 * a ceiling within 70 characters before or 45 after disqualifies it, a running
 * total in the same sentence disqualifies it, and the metric named closest
 * before it must match the metric being extracted.
 *
 * @returns {{value:number, currency:string|null, attributed:boolean}[]} values already in millions
 */
function amountsOn(line, target = null) {
  const amounts = []
  const want = target ? ATTRIBUTION_BY_CODE[target.code] : null
  const anchored = [...line.matchAll(CURRENCY_AMOUNT_RE)]
  if (anchored.length > 0) {
    // 'Repurchases of Class A and Class C shares were $2.8 billion and $12.5
    // billion, respectively, totaling $15.3 billion': the quarter's spend is the
    // stated total, not the first of the two per-class splits it is made of.
    const totalCue = totalCueIndex(line)
    for (const match of anchored) {
      const start = match.index ?? 0
      if (totalCue != null && start < totalCue) continue
      const end = start + match[0].length
      const before = line.slice(Math.max(0, start - 70), start)
      const after = line.slice(end, end + 45)
      if (CEILING_CONTEXT_RE.test(before)) continue
      // 'US$1.0 billion share repurchase program': the magnitude word sits before
      // the programme noun, so the ceiling is named after the amount here.
      if (/^\s*(?:billion|million|bn|mn)?\s*(?:share\s+)?(?:repurchase|buyback)\s+program/i.test(after)) continue
      if (isRunningTotalLine(clauseAround(line, start))) continue
      const attribution = attributionOf(line, start)
      if (want && attribution && attribution.kind !== want) continue
      const raw = Number(match[2].replaceAll(',', ''))
      if (!Number.isFinite(raw) || raw <= 0) continue
      const value = round(raw * scaleOfSuffix(match[3] ?? (/\bbillion\b/i.test(line) ? 'billion' : '')), 4)
      if (value <= 0) continue
      const owned = want ? attribution?.kind === want : true
      amounts.push({
        value,
        currency: currencyOf(match[1]) ?? currencyOf(line),
        attributed: owned,
        distance: owned ? (attribution?.distance ?? 0) : Number.POSITIVE_INFINITY
      })
    }
    // One sentence often quotes a total before the metric ('net cash used in
    // investing activities of RMB19,831 million ... primarily reflected capital
    // expenditures of RMB50,477 million'). Once a figure is attributed to the
    // metric, its unattributed neighbours are context for that figure, not the
    // metric itself — otherwise the total would be stored as the capex.
    const attributed = amounts.filter((amount) => amount.attributed)
    return attributed.length > 0 ? attributed : amounts
  }

  // Statement rows ('( 86,390 ) | ( 90,711 ) | ( 94,949 )') are never read: which
  // column belongs to the reported quarter depends on the table — Alphabet prints
  // '2025 | 2026' (current period last), Microsoft prints the current period
  // first — and neither the row nor the figure says which. Only wording that
  // names the metric beside its figure is trusted.
  return amounts
}

/** A month/day/year date on its own row, without a 'months ended' prefix. */
const PLAIN_DATE_RE = new RegExp('\\b(' + MONTH_SRC + ')\\s+(\\d{1,2}),?\\s+(\\d{4})\\b', 'i')

/**
 * First cell of a statement caption row, so "Three Months Ended | Six Months
 * Ended" reads as the three-month column that comes first in the table.
 */
function firstCaptionCell(line) {
  const cells = String(line)
    .split('|')
    .map((cell) => cell.trim())
    .filter(Boolean)
  return cells[0] ?? String(line)
}

/** Month count a phrase covers: 3 = single quarter, 6 / 9 / 12 = cumulative. */
function monthsCoveredOf(text) {
  const line = String(text)
  // A sentence that names both a quarter and a longer cumulative period
  // ('third quarter and first nine months') carries two figures with two
  // different month counts; the line-level count is ambiguous and the paired
  // period path resolves each figure separately.
  const quarterWord = /\b(first|second|third|fourth)\s+quarter\b|\bQ[1-4]\b|第?\s*[一二三四1-4]\s*季度|季度/i
  const longerWord = /\bfirst\s+half\b|\bfirst\s+nine\s+months\b|\bfirst\s+six\s+months\b|\bsix\s+months\b|\bnine\s+months\b/i
  if (quarterWord.test(line) && longerWord.test(line)) return null
  // A numbered quarter ('first quarter of fiscal year 2025', 'Q3 2026') is a
  // single quarter even when the phrase also says 'fiscal year'. The explicit
  // duration phrases are checked first so "first nine months of fiscal year
  // 2026" is read as 9 months, not as a fiscal-year total.
  if (/\btwelve\s+months?\b|十二个月/i.test(line)) return 12
  if (/\bnine\s+months?\b|九个月|first\s+nine\b/i.test(line)) return 9
  if (/\bsix\s+months?\b|六个月|first\s+half\b/i.test(line)) return 6
  if (/\bthree\s+months?\b|三个月|quarter\s+ended/i.test(line)) return 3
  if (quarterWord.test(line)) return 3
  // "fiscal year" / "year ended" alone states a full-year figure; reading it as
  // a single quarter would put an annual total into a quarterly column.
  if (/fiscal\s+years?\b|\byear\s+ended\b|年度/i.test(line)) return 12
  return null
}

/**
 * Map an explicit fiscal quarter (year + quarter) to a natural quarter label,
 * using the company's fiscal-year end month. NVDA's FY ends in January, so
 * 'first quarter of fiscal year 2026' (Feb-Apr 2025) is natural 2025Q2.
 *
 * Fiscal years are labelled by the calendar year they END in, so every quarter
 * before the fiscal year's last one ends in the PREVIOUS calendar year. For
 * NVDA (FY ends late January), fiscal 2026 Q1 ends April 2025 -> natural 2025Q2,
 * while fiscal 2026 Q4 ends January 2026 -> natural 2026Q1.
 *
 * @param {number} year fiscal year the disclosure names
 * @param {number} quarter fiscal quarter 1-4
 * @param {number} fyEndMonth fiscal year end month 1-12
 * @returns {string} natural quarter label like `2025Q2`
 */
function fiscalQuarterToNaturalLabel(year, quarter, fyEndMonth = 12) {
  const m = normalizeFyeMonth(fyEndMonth)
  // End month of the fiscal quarter (1-12); q1 ends at m, q2 at m+3, ...
  const endMonth = ((m + 3 * quarter - 1) % 12) + 1
  const naturalYear = endMonth <= m ? year : year - 1
  const naturalQuarter = Math.floor((endMonth - 1) / 3) + 1
  return `${naturalYear}Q${naturalQuarter}`
}

/** End date of the first column in a statement header row. */
function plainDateOf(line) {
  const cells = String(line)
    .split('|')
    .map((cell) => cell.trim())
    .filter(Boolean)
  for (const cell of cells) {
    const m = cell.match(PLAIN_DATE_RE)
    if (!m) continue
    const month = MONTH_INDEX[m[1].toLowerCase()]
    const day = Number(m[2])
    const year = Number(m[3])
    if (!month || !day || !year) continue
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  }
  return null
}

/** End date written on a line ('three months ended September 30, 2026'). */
function endDateOf(line) {
  for (const re of END_DATE_RES) {
    const m = String(line).match(re)
    if (!m) continue
    const month = MONTH_INDEX[m[1].toLowerCase()]
    const day = Number(m[2])
    const year = Number(m[3])
    if (!month || !day || !year) continue
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  }
  return null
}

/**
 * Explicit quarter wording: 'in the second quarter of 2026', '2026年第二季度',
 * 'Q3 2026', or NVDA-style 'in the third quarter of fiscal year 2026'.
 *
 * 'second quarter and first half of fiscal year 2025' names the quarter as its
 * first clause; the paired cumulative figure is handled by `pairedPeriodsOf`
 * and the amount-alignment logic, so the quarter clause is still resolved here.
 * `fiscal: true` marks a phrase whose year is a fiscal year that still has to be
 * converted by `fiscalQuarterToNaturalLabel`.
 */
function explicitQuarterOf(line) {
  const text = String(line)
  const en = text.match(
    /\b(first|second|third|fourth)\s+quarter(?:\s+and\s+(?:first\s+half|first\s+nine\s+months|first\s+six\s+months|full\s+year))?\s+(?:of\s+)?(fiscal\s+years?\s+|FY\s*)?(\d{4})/i
  )
  if (en)
    return {
      year: Number(en[3]),
      quarter: QUARTER_WORD[en[1].toLowerCase()],
      fiscal: Boolean(en[2])
    }
  const zh = text.match(/(\d{4})\s*年\s*第?\s*([一二三四1-4])\s*季度/)
  if (zh) return { year: Number(zh[1]), quarter: QUARTER_CN[zh[2]], fiscal: false }
  const plain = text.match(/\bQ([1-4])\s*(?:of\s*|FY\s*)?(\d{4})/i)
  if (plain) return { year: Number(plain[2]), quarter: Number(plain[1]), fiscal: /FY/i.test(plain[0]) }
  return null
}

/** Natural quarter label (`2026Q3`) for a period end date. */
function labelFromDate(date) {
  return naturalLabel(date)
}

/**
 * Period a hit belongs to, plus how many months the figure covers.
 *
 * Order of preference: explicit quarter wording on the line, the period phrase
 * on the line, the statement header above the line (a table carries its period
 * in the caption, e.g. 'Three Months Ended | Six Months Ended' followed by the
 * end dates), and only then the latest period end the document discloses.
 *
 * The first column of a statement is the period the filing reports, so the
 * first date on the header row is the one that applies.
 */
function periodOfHit(line, lines, index, reportEndDate, fyEndMonth = 12) {
  const explicit = explicitQuarterOf(line)
  if (explicit) {
    const label = explicit.fiscal
      ? fiscalQuarterToNaturalLabel(explicit.year, explicit.quarter, fyEndMonth)
      : `${explicit.year}Q${explicit.quarter}`
    return { label, months: monthsCoveredOf(line) ?? 3, from: 'quarter' }
  }
  const lineDate = endDateOf(line)
  if (lineDate) {
    const label = labelFromDate(lineDate)
    if (label) return { label, months: monthsCoveredOf(line) ?? 3, from: 'line-date' }
  }
  // Statement header: find the nearest period caption and the date row under it.
  // The caption may name several column groups ("Three Months Ended | Six Months
  // Ended"), so only its first cell describes the column the row starts with.
  for (let i = index; i >= 0 && i > index - 80; i--) {
    const header = lines[i]
    if (!header) continue
    const months = monthsCoveredOf(firstCaptionCell(header))
    if (months === null) continue
    for (let j = i; j <= i + 4 && j < lines.length; j++) {
      const date = plainDateOf(lines[j]) ?? endDateOf(lines[j])
      if (!date) continue
      const label = labelFromDate(date)
      if (label) return { label, months, from: 'header-date' }
    }
  }
  if (!reportEndDate) return null
  const label = labelFromDate(reportEndDate)
  if (!label) return null
  return { label, months: 3, from: 'report-date' }
}

/**
 * Periods listed in the order their figures appear.
 *
 * 'During the three months ended March 31, 2024 and 2025, we spent $12.0 billion
 * and $17.2 billion on capital expenditures, respectively' names two periods and
 * quotes two figures; reading only the first date files both under 2024Q1 and
 * loses 2025Q1 entirely. The pairs are matched only when the counts agree and the
 * sentence says 'respectively', so an unpaired figure still falls back to the
 * single-period reading.
 * @returns {{label:string, months:number}[]|null}
 */
function pairedPeriodsOf(line) {
  const text = String(line)
  if (!/respectively/i.test(text)) return null
  const re = new RegExp(
    '(?:three|six|nine|twelve|\\d+)\\s+months?\\s+ended?\\s+(' +
      MONTH_SRC +
      ')\\s+(\\d{1,2}),?\\s+(\\d{4})((?:\\s*,?\\s*and\\s+\\d{4})+)',
    'i'
  )
  const m = text.match(re)
  if (!m) return null
  const month = MONTH_INDEX[m[1].toLowerCase()]
  const day = Number(m[2])
  if (!month || !day) return null
  const years = [Number(m[3]), ...[...m[4].matchAll(/and\s+(\d{4})/gi)].map((x) => Number(x[1]))]
  const months = monthsCoveredOf(text) ?? 3
  const periods = []
  for (const year of years) {
    const label = labelFromDate(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`)
    if (!label) return null
    periods.push({ label, months })
  }
  return periods.length > 1 ? periods : null
}

/**
 * Fiscal-year period pairs stated with 'respectively'.
 *
 * Two shapes appear in 10-Q disclosures:
 *   - 'the first quarter of fiscal years 2026 and 2025, respectively' — one
 *     quarter wording followed by two fiscal years: both figures are 3-month
 *     flows ending in the same fiscal quarter of two different fiscal years.
 *   - 'the second quarter and first half of fiscal year 2025, respectively' —
 *     two period expressions for one fiscal year: the quarter (3 months) and
 *     the cumulative period (6 / 9 / 12 months) both end at that fiscal quarter.
 *
 * Labels are converted to natural quarters with the company's fiscal-year end
 * month, so the figures reach the same quarterly buckets as date-based hits.
 * @returns {{label:string, months:number}[]|null}
 */
function pairedFiscalPeriodsOf(text, fyEndMonth) {
  const yearsMatch = text.match(
    /\b(first|second|third|fourth)\s+quarter\s+(?:of\s+)?fiscal\s+years?\s+(\d{4})\s+and\s+(\d{4})\b/i
  )
  if (yearsMatch) {
    const quarter = QUARTER_WORD[yearsMatch[1].toLowerCase()]
    const periods = [Number(yearsMatch[2]), Number(yearsMatch[3])].map((year) => ({
      label: fiscalQuarterToNaturalLabel(year, quarter, fyEndMonth),
      months: 3
    }))
    return periods
  }
  const spanMatch = text.match(
    /\b(first|second|third|fourth)\s+quarter\s+and\s+(first\s+half|first\s+six\s+months|first\s+nine\s+months|first\s+nine|full\s+year)\s+(?:of\s+)?fiscal\s+year\s+(\d{4})/i
  )
  if (spanMatch) {
    const quarter = QUARTER_WORD[spanMatch[1].toLowerCase()]
    const span = spanMatch[2].toLowerCase()
    const spanMonths =
      span === 'first half' || span === 'first six months' ? 6 : span === 'first nine' || span === 'first nine months' ? 9 : 12
    const year = Number(spanMatch[3])
    const label = fiscalQuarterToNaturalLabel(year, quarter, fyEndMonth)
    return [
      { label, months: 3 },
      { label, months: spanMonths }
    ]
  }
  return null
}

/**
 * True when the figure on a line is a running total since the programme began
 * ('approximately US$139.7 million as of May 26, 2026', 'repurchased to date')
 * rather than the flow of the quarter the report covers.
 */
function isRunningTotalLine(line) {
  const text = String(line)
  if (/\bas of\s+(?:the date|today|(?:[a-z]+\s+\d{1,2},?\s*\d{4})|\d{4}-\d{1,2}-\d{1,2})/i.test(text)) return true
  if (/to date|year-to-date|\bytd\b|since inception|自.{0,12}起|年初至今|截至.{0,18}止/i.test(text)) return true
  return false
}

/**
 * True when a sentence reports an execution window that is not a reported
 * quarter ('From April 29, 2024 through May 24, 2024, we repurchased …').
 * Those windows sit after the quarter end stated by the filing and would
 * otherwise be filed under whichever quarter the document reports.
 */
function isStrayWindowLine(line) {
  const text = String(line)
  if (!/\bfrom\s+[a-z]+\s+\d{1,2},?\s*\d{4}\s+(?:through|to|until)\s+/i.test(text)) return false
  return explicitQuarterOf(text) === null
}

/** Per-share disclosures ('$0.27 per share') are rates, not amounts paid. */
function isPerShareLine(line) {
  return /per\s+(?:ordinary\s+|common\s+)?share|per\s+ads|每股|每份/i.test(String(line))
}

/**
 * Footnotes ("(2) In May 2026, the Company entered into … up-front payments
 * totaling $10.0 billion") quote commitments whose period cannot be read off the
 * text, so they would land on whatever caption happens to sit above them.
 */
function isFootnoteLine(line) {
  return /^\s*\(\s*\d{1,2}\s*\)/.test(String(line))
}

/** True when line `index` falls under the nearest 'cash flows from investing activities' heading. */ function inInvestingBlock(
  lines,
  index
) {
  for (let i = index; i >= 0 && i > index - 200; i--) {
    if (/cash flows? from investing activities|投资活动产生的?现金流/i.test(lines[i])) return true
    if (/cash flows? from financing activities|cash flows? from operating activities/i.test(lines[i])) return false
  }
  return false
}

/**
 * All quarterly hits for one metric in one file. A file may report the same
 * metric for several quarters (a 6-K covers three), so this returns a list.
 *
 * PDFs go through the table grid first: Chinese-language filings put the rows
 * and their period columns in a table, and the extracted cell grid keeps the
 * label aligned with its numbers. Only when no table row matches the metric do
 * we fall back to scanning the flattened text.
 * @returns {{label:string, months:number, value:number, currency:string|null, score:number, snippet:string}[]}
 */
async function scanFileHits(config, file, target) {
  // The fiscal-year end month converts fiscal-quarter wording ('first quarter
  // of fiscal year 2026') to a natural quarter label, and decides which
  // repeated table column is cumulative.
  const fyEndMonth = normalizeFyeMonth(config.__fyEndMonth)
  if (/\.pdf$/i.test(file)) {
    const tableHits = await scanTableHits(config, file, target, fyEndMonth)
    if (tableHits.length > 0) return tableHits
  }
  // Inline-XBRL facts carry the issuer's own period and scale, so they beat any
  // guess from flattened prose/tables. Return them before touching the text cache.
  const xbrlHits = /\.html?$/i.test(file) ? scanXbrlHits(file, target) : []
  if (xbrlHits.length > 0) return xbrlHits
  const htmlTableHits = /\.html?$/i.test(file) ? scanHtmlTableHits(file, target, fyEndMonth) : []
  const lines = await readTextLines(config, file)
  const reportEndDate = reportEndDateOf(lines)
  // A filing that states the metric in prose is read from that wording; a table
  // grid is the fallback for filings that only put the figure in a table row
  // (Vipshop's capex) — otherwise a generic table row such as Alibaba's
  // 'Purchase of property and equipment' would compete with its own prose.
  const hits = []
  for (let i = 0; i < lines.length; i++) {
    // A wrapped sentence is scanned once, from the line it starts on.
    if (isSentenceTail(lines, i)) continue
    const paragraph = sentenceAt(lines, i)
    // A hard-wrapped paragraph carries several disclosues at once; only the one
    // naming the metric speaks about its figures, and reading the neighbours in
    // as well lets their numbers pose as the metric's.
    const line = metricSentence(paragraph, target.keywords)
    let score = scoreLine(line, target.keywords)
    if (score === null) continue
    if (inInvestingBlock(lines, i)) score += 3
    if (score <= 0) continue
    if (isFootnoteLine(line)) continue
    if (isPerShareLine(line)) continue
    if (isStrayWindowLine(line)) continue
    // Ceilings ('up to US$1.0 billion') and running totals ("as of May 26,
    // 2026") are rejected per amount below: one sentence often mixes a
    // programme size, the quarter's spend and a cumulative figure.
    const amounts = amountsOn(line, target)
    if (amounts.length === 0) continue
    const period = periodOfHit(line, lines, i, reportEndDate, fyEndMonth)
    if (!period) continue
    // '... 2024 and 2025 ... $12.0 billion and $17.2 billion, respectively': the
    // k-th figure belongs to the k-th period, in the order both are printed.
    const paired = pairedPeriodsOf(line) ?? pairedFiscalPeriodsOf(line, fyEndMonth)
    const aligned = paired && paired.length === amounts.length ? paired : null
    for (const [k, amount] of amounts.entries()) {
      const own = aligned ? aligned[k] : period
      hits.push({
        label: own.label,
        months: Number.isFinite(own.months) ? own.months : 3,
        value: amount.value,
        currency: amount.currency,
        // A sentence that names the metric right next to the figure is stronger
        // evidence than a statement row, whose columns carry no label of their own.
        direct: amount.attributed === true,
        score,
        snippet: line.trim().slice(0, 300)
      })
    }
  }
  return hits.length > 0 ? hits : htmlTableHits
}

/**
 * Precise inline-XBRL facts beat heuristic prose/table hits: they carry the
 * exact duration and the issuer's own scale. Only capex has a standard tag we
 * can rely on; other configured metrics stay on the text path.
 */
const XBRL_TAGS = {
  ICS_CAPEX: /^us-gaap:PaymentsToAcquirePropertyPlantAndEquipment$/i,
  // Shareholder-return cash flows carry standard us-gaap tags in SEC filings.
  // Reading the exact tagged amount avoids the positional guesses of statement
  // rows ('Repurchases of stock | (15,696) | (15,068)'), where the per-share and
  // share-count columns used to pose as money amounts.
  SHARE_BUYBACK: /^us-gaap:PaymentsForRepurchaseOfCommonStock$/i,
  // Issuers differ on the exact dividends tag. META tags quarterly common-stock
  // dividends with PaymentsOfDividendsCommonStock (split into class A / class B
  // component facts that share a context), while others use PaymentsOfDividends
  // or PaymentsOfOrdinaryDividends. Include all of them.
  DIVIDENDS_PAID: /^us-gaap:PaymentsOfDividends$|^us-gaap:PaymentsOfOrdinaryDividends$|^us-gaap:PaymentsOfDividendsCommonStock$/i
}

function scanXbrlHits(file, target) {
  const pattern = XBRL_TAGS[target.code]
  if (!pattern) return []
  try {
    const stat = fs.statSync(file)
    // One file holds many different tags, so the cache must be keyed by metric
    // as well: otherwise the first metric's facts are reused for every later
    // metric scanned on the same file and their values come out identical.
    const cacheKey = file + '|' + target.code
    const cached = htmlXbrlCache.get(cacheKey)
    let facts
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      facts = cached.facts
    } else {
      facts = xbrlDurationFacts(fs.readFileSync(file, 'utf8'), pattern)
      htmlXbrlCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, facts })
    }
    return facts.map((fact) => ({
      label: naturalLabel(fact.endDate),
      months: fact.months,
      value: Math.abs(fact.value),
      currency: fact.currency,
      direct: true,
      score: 100,
      snippet: fact.startDate + ' to ' + fact.endDate
    }))
  } catch {
    return []
  }
}

/** file+metric -> cached XBRL facts, keyed with the file signature like the HTML table cache. */
const htmlXbrlCache = new Map()

/** file -> {mtimeMs, size, tables} so one build pass extracts each HTML grid once. */
const htmlTableCache = new Map()

/**
 * HTML tables as column hits. Filings such as Vipshop's 6-K state capex only in
 * a table row ('Capital expenditures | (481,300)'), whose flattened text carries
 * no currency anchor; reading the header columns keeps the period and currency
 * of each figure. Only tables whose caption states the period ('For the three
 * months ended') contribute, so a plain statement row or a balance sheet without
 * one stays unread.
 */
function scanHtmlTableHits(file, target, fyEndMonth) {
  try {
    const stat = fs.statSync(file)
    const cached = htmlTableCache.get(file)
    let tables
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      tables = cached.tables
    } else {
      tables = extractHtmlTables(fs.readFileSync(file, 'utf8'))
      htmlTableCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, tables })
    }
    return hitsFromTables(tables, target, { fyEndMonth })
  } catch {
    return []
  }
}

/** Table-grid hits for one target; swallowed to [] when extraction is unavailable. */
async function scanTableHits(config, file, target, fyEndMonth) {
  try {
    const extracted = await extractPdfTables({ config, file })
    if (!extracted.tables || extracted.tables.length === 0) return []
    return hitsFromTables(extracted.tables, target, { fyEndMonth })
  } catch {
    return []
  }
}

/** Fiscal year and quarter index encoded in a `2026Q3` label. */
function splitLabel(label) {
  const m = String(label).match(/^(\d{4})Q([1-4])$/)
  if (!m) return null
  return { year: Number(m[1]), quarter: Number(m[2]) }
}

/**
 * Whether `candidate` beats `current` for the same quarter and currency.
 *
 * A figure the sentence attributes to the metric ('capital expenditures of
 * RMB50,477 million') outranks a statement row that merely carries the wording
 * ('Less: Purchase of property and equipment | 11,939 | 38,629 | 5,392'), even
 * when the row scores higher on context: the row's columns are unlabelled, so
 * picking one of them is a positional guess.
 */
function isBetterHit(candidate, current) {
  if (candidate.direct !== current.direct) return candidate.direct === true
  return candidate.score > current.score
}

/**
 * Reduce raw hits to one row per (metric, quarter, currency).
 *
 * A single-quarter figure wins over a cumulative one for the same quarter; a
 * cumulative figure is kept aside so the quarter it ends on can be derived by
 * differencing against the same fiscal year's previous cumulative figure
 * (nine months − six months = Q3, six months − three months = Q2).
 */
function resolveQuarterlyRows(target, hits, companyCurrency, warnings, fyEndMonth = 12) {
  const single = new Map()
  const cumulative = new Map()
  for (const hit of hits) {
    const part = splitLabel(hit.label)
    if (!part) continue
    const currency = hit.currency ?? companyCurrency ?? null
    if (hit.months > 3) {
      const key = `${hit.label}|${hit.months}|${currency ?? ''}`
      const existing = cumulative.get(key)
      if (!existing || hit.score > existing.score) cumulative.set(key, { ...hit, currency })
      continue
    }
    const key = `${hit.label}|${currency ?? ''}`
    const existing = single.get(key)
    if (!existing || isBetterHit(hit, existing)) single.set(key, { ...hit, currency })
  }

  const rows = []
  const push = (hit, period, derived) => {
    rows.push({
      fiscal_period: period,
      period_type: 'SINGLE_Q',
      metric_code: target.code,
      value: round(hit.value, 2),
      yoy: null,
      qoq: null,
      currency: hit.currency ?? companyCurrency ?? null,
      unit: 'million',
      source: KEYWORD_SOURCE,
      // Exact XBRL cumulative figures differenced into a single quarter are as
      // reliable as a directly disclosed value; prose-derived guesses are not.
      confidence: derived && Number(hit.score ?? 0) < 100 ? 55 : 60,
      document_id: hit.document_id ?? null,
      snippet: hit.snippet
    })
  }

  for (const hit of single.values()) push(hit, hit.label, false)

  // Derive the quarters that are only disclosed cumulatively. Cumulative
  // figures are differenced within the same FISCAL year (nine months minus six
  // months = Q3), so the bucket is the fiscal year a natural quarter belongs
  // to, not its calendar year: a fiscal year that ends in January spans two
  // calendar years, and grouping by calendar year would leave its 12-month
  // figure without its 9-month base.
  const fyeMonth = normalizeFyeMonth(fyEndMonth)
  // Natural quarter that ends the fiscal year (Dec -> Q4, Sep -> Q3, Jun -> Q2,
  // Mar/Jan -> Q1). A fiscal year Y covers natural quarters up to that quarter
  // of year Y and the three before it, so its cumulative chain (3/6/9/12 months)
  // lands in one bucket even when the fiscal year spans two calendar years.
  const fyeQuarter = Math.ceil(fyeMonth / 3)
  const fiscalYearOf = (part) => (part.quarter <= fyeQuarter ? part.year : part.year + 1)
  const byFiscalYear = new Map()
  for (const hit of cumulative.values()) {
    const part = splitLabel(hit.label)
    if (!part) continue
    const key = `${fiscalYearOf(part)}|${hit.currency ?? ''}`
    if (!byFiscalYear.has(key)) byFiscalYear.set(key, [])
    byFiscalYear.get(key).push({ ...hit, year: part.year, quarter: part.quarter })
  }
  for (const list of byFiscalYear.values()) {
    list.sort((a, b) => a.months - b.months)
    const ytd = new Map(list.map((hit) => [hit.months, hit]))
    for (const hit of list) {
      const label = `${hit.year}Q${hit.quarter}`
      // A three-month column in the same statement already covers this quarter.
      if ([...single.values()].some((row) => row.label === label && (row.currency ?? companyCurrency) === hit.currency))
        continue
      const previousMonths = hit.months - 3
      let previous = ytd.get(previousMonths)
      let base = previous?.value ?? null
      if (!previous && previousMonths === 3) {
        // The three-month column is a single-quarter figure, so it lives in
        // `single` rather than in the cumulative buckets. It is the natural
        // quarter immediately before this one.
        const priorLabel =
          hit.quarter > 1 ? `${hit.year}Q${hit.quarter - 1}` : `${hit.year - 1}Q4`
        const priorSingle = [...single.values()].find(
          (row) => row.label === priorLabel && (row.currency ?? companyCurrency) === hit.currency
        )
        if (priorSingle) base = priorSingle.value
      }
      if (base === null || base === undefined) {
        if (!previous && previousMonths !== 3) {
          warnings.push(
            `${target.code} ${hit.label} 只有 ${hit.months} 个月累计数，缺少 ${previousMonths} 个月累计数，无法还原单季`
          )
        }
        continue
      }
      const value = round(hit.value - base, 4)
      if (value <= 0) {
        warnings.push(`${target.code} ${label} 累计差分为 ${value}，已跳过`)
        continue
      }
      push({ ...hit, value }, label, true)
    }
  }

  rows.sort(
    (a, b) =>
      periodSortKey(a.fiscal_period) - periodSortKey(b.fiscal_period) ||
      String(a.currency).localeCompare(String(b.currency))
  )
  return rows
}

/**
 * Keep one row per (metric, quarter) in the reporting currency.
 *
 * A filing quotes its figures twice — RMB and the US$ convenience
 * translation — and the store key is (ticker, fiscal_period, period_type,
 * metric_code, source), which does not carry the currency. Both rows would land
 * on the same key and the later one would overwrite the earlier, so a USD
 * translation could silently replace the RMB figure the statements are kept in.
 * The reporting currency therefore wins and the translation is dropped; it stays
 * available only for a period the reporting currency does not cover.
 * @returns {any[]} rows to persist
 */
function preferReportingCurrency(rows, companyCurrency) {
  if (!companyCurrency) return rows
  const chosen = new Map()
  for (const row of rows) {
    const key = row.metric_code + '|' + row.fiscal_period + '|' + row.period_type
    const existing = chosen.get(key)
    if (!existing) {
      chosen.set(key, row)
      continue
    }
    if (existing.currency === companyCurrency) continue
    if (row.currency === companyCurrency) chosen.set(key, row)
  }
  return [...chosen.values()]
}

/**
 * Explain an empty extraction when the host cannot read PDFs at all.
 *
 * A missing PDF library makes every filing yield zero lines, which otherwise
 * reads as 'the wording never matched' and sends the user hunting for keywords.
 * @returns {Promise<string|null>} a warning line, or null when reading worked
 */
async function emptyReadReason(config, files) {
  const pdfs = (files ?? []).filter((meta) => /\.pdf$/i.test(meta.file ?? ''))
  if (pdfs.length === 0) return null
  try {
    const report = await checkPdfEnv({ config, refresh: false })
    if (report.ok) return null
    return (
      'PDF 解析依赖缺失（' +
      (report.errorCode ?? 'PDF_DEPS_MISSING') +
      '）：' +
      pdfs.length +
      ' 份季报读不出文本/表格，请运行 invest_env_check 并传 install: true'
    )
  } catch {
    return null
  }
}

/**
 * Extracted quarterly rows for the given filings, one row per quarter and
 * currency that the documents actually disclose.
 * @param {string[]|null} [codes] restrict the extraction to these metric codes
 */
export async function extractFromFiles(config, ticker, files, fyEndMonth = 12, companyCurrency = null, codes = null) {
  const targets = resolveTargets(config, ticker, Array.isArray(codes) && codes.length > 0 ? { codes } : {})
  const rows = []
  const warnings = []
  // Period detection reads fyEndMonth from the scan; keep it off the config object
  // so concurrent builds cannot leak one company's calendar into another's.
  const scopedConfig = Object.create(config)
  scopedConfig.__fyEndMonth = normalizeFyeMonth(fyEndMonth)

  const quarterly = files.filter((meta) => !ANNUAL_RE.test(meta.name ?? path.basename(meta.file)))
  const annuals = files.filter((meta) => ANNUAL_RE.test(meta.name ?? path.basename(meta.file)))
  if (quarterly.length === 0) {
    warnings.push(ticker + '：本地没有季度财报，股东回报按季度提取需要季报（年报的整年数字不会被拆成季度）')
  }

  for (const target of targets) {
    const collected = []
    for (const meta of quarterly) {
      let hits = []
      try {
        hits = await scanFileHits(scopedConfig, meta.file, target)
      } catch {
        continue
      }
      for (const hit of hits) collected.push({ ...hit, document_id: path.basename(meta.file) })
    }
    // Annual reports are the only source for the fiscal fourth quarter (MU's
    // ends in August), but a full-year prose total is not a single quarter. Only
    // the exact 12-month inline-XBRL fact is read from annual filings, so it can
    // be differenced against the 9-month figure to recover that quarter.
    for (const meta of annuals) {
      if (!/\.html?$/i.test(meta.file)) continue
      for (const hit of scanXbrlHits(meta.file, target)) {
        collected.push({ ...hit, document_id: path.basename(meta.file) })
      }
    }
    if (collected.length === 0) {
      warnings.push('关键字 ' + target.code + ' 未在 ' + ticker + ' 季报中定位到数值')
      const reason = await emptyReadReason(config, quarterly)
      if (reason) warnings.push(reason)
      continue
    }
    rows.push(...resolveQuarterlyRows(target, collected, companyCurrency, warnings, scopedConfig.__fyEndMonth))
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
    rows.sort(
      (a, b) =>
        periodSortKey(b.fiscal_period) - periodSortKey(a.fiscal_period) ||
        String(a.metric_code).localeCompare(String(b.metric_code))
    )
    return {
      ticker,
      market,
      rows,
      stored: rows.length,
      targets,
      message:
        rows.length > 0
          ? ticker + '：本地已有 ' + rows.length + ' 条关键指标（' + codes.join(' / ') + '）'
          : ticker + '：本地暂无关键指标数据，可执行构建'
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
      return {
        ticker,
        market,
        success: true,
        skipped: true,
        rows: [],
        warnings,
        message: ticker + '：未配置可提取的关键指标'
      }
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
          message:
            ticker +
            '：本地已有 ' +
            stored.length +
            ' 条关键指标（' +
            [...new Set(stored.map((row) => row.metric_code))].join(' / ') +
            '），跳过构建；如需补齐缺失指标请执行强制构建'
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
      return {
        ticker,
        market,
        success: false,
        skipped: false,
        rows: [],
        warnings,
        message: ticker + ' 关键指标构建失败：没有可用的财报文件（可通过财报下载获取）'
      }
    }
    const company = store.getCompany(ticker)
    const fyEndMonth = normalizeFyeMonth(company?.fy_end_month)
    const extracted = await extractFromFiles(config, ticker, files, fyEndMonth, company?.currency ?? null, codes)
    warnings.push(...extracted.warnings)
    if (options.force === true) store.deleteMetricValues(ticker, { metricCodes: codes, sources: [KEYWORD_SOURCE] })
    let persisted = 0
    for (const row of preferReportingCurrency(extracted.rows, company?.currency ?? null)) {
      if (Number(row.confidence ?? 0) < minConfidenceOf(targets, row.metric_code)) continue
      store.upsertMetricValue(ticker, row)
      persisted++
    }
    const periodCount = new Set(extracted.rows.map((row) => row.fiscal_period)).size
    const byPeriod = [...new Set(extracted.rows.map((row) => row.metric_code + ' ' + row.fiscal_period))].sort()
    return {
      ticker,
      market,
      success: persisted > 0,
      skipped: false,
      rows: extracted.rows,
      periodCount,
      metricCount: extracted.rows.length,
      warnings,
      message:
        persisted > 0
          ? ticker +
            '：提取 ' +
            persisted +
            ' 项关键指标，覆盖 ' +
            periodCount +
            ' 个季度（' +
            byPeriod.join('、') +
            '）'
          : ticker + '：未提取到关键指标数值'
    }
  } catch (err) {
    const message = String(err?.message ?? err)
    warnings.push(message)
    return {
      ticker,
      market,
      success: false,
      skipped: false,
      rows: [],
      warnings,
      message: ticker + ' 关键指标构建失败：' + message
    }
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
