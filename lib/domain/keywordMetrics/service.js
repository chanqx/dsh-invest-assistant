/**
 * Keyword-driven extraction of key business metrics that are not part of the
 * three financial statements (CAPEX, share buybacks, dividends paid, ...).
 *
 * The metric set is configuration, not code: `config/keyword-dict.json` holds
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

import path from 'node:path'

import { naturalLabel, normalizeFyeMonth, normalizeTicker, periodSortKey, round } from '../../infra/base/util.js'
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

/** Any number, parenthesised negatives included, as printed in a statement row. */
const ANY_NUMBER_RE = /\(\s*[\d,]+(?:\.\d+)?\s*\)|[\d,]+\.\d+|[\d,]+/g

/** Month names that make a bare number look like a date instead of an amount. */
const DATE_NEIGHBOUR_RE =
  /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\b\s*\.?\s*$/i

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
  // Statement rows carry no label of their own, so reading a figure off one of
  // them is a guess about which column belongs to the reported quarter. A
  // statement puts the current period first and another puts it last, so no
  // fixed column is right for both: the guess is off by default and only the
  // wording that names the metric beside its figure is trusted.
  const statementRows = config.keywordDict?.statementRows === true
  for (const target of targets.values()) {
    const def = dict.find((d) => d.code === target.code)
    target.keywords = [
      ...new Set([...target.keywords, ...(def?.cn ?? []), ...(def?.tc ?? []), ...(def?.en ?? [])])
    ].filter(Boolean)
    target.statementRows = statementRows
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
 * Statement-level unit ('(In millions, except per share amounts)'), read from the
 * table caption above the row. Defaults to millions, which is how this repo
 * stores every amount.
 */
function unitScaleFromContext(lines, index) {
  for (let i = index; i >= 0 && i > index - 60; i--) {
    const line = lines[i]
    if (/\bin\s+billions?\b|十亿元|亿元/i.test(line)) return 1000
    if (/\bin\s+millions?\b|百万元|万元/i.test(line)) return /\b万元/.test(line) ? 0.01 : 1
    if (/\bin\s+thousands?\b|千元/i.test(line)) return 0.001
  }
  return 1
}

/** True when the number sitting at `offset` in `line` belongs to a date, not to an amount. */
function looksLikeDate(line, offset) {
  const before = line.slice(Math.max(0, offset - 12), offset)
  if (DATE_NEIGHBOUR_RE.test(before)) return true
  const after = line.slice(offset, offset + 14)
  // '2026,' followed by a year-like run means we are inside a date or a footnote id.
  if (/^\s*[,.]\s*\d{4}\b/.test(after)) return true
  return false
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
function amountsOn(line, contextScale = 1, target = null) {
  const amounts = []
  const want = target ? ATTRIBUTION_BY_CODE[target.code] : null
  const anchored = [...line.matchAll(CURRENCY_AMOUNT_RE)]
  if (anchored.length > 0) {
    for (const match of anchored) {
      const start = match.index ?? 0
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

  // Statement row: '( 86,390 ) | ( 90,711 ) | ( 94,949 )'. Which column belongs
  // to the reported quarter depends on the table: Alphabet prints '2025 | 2026'
  // (current period last), Microsoft prints 'Three Months Ended ... 2024 | 2023'
  // (current period first), and neither the row nor the figure says which. Until
  // the column can be read off the header, this whole branch stays off by
  // default (config/keywordDict.statementRows) and only a sentence that names the
  // metric beside its figure is trusted.
  if (target && target.statementRows !== true) return amounts
  const cells = line
    .split('|')
    .map((cell) => cell.trim())
    .filter(Boolean)
  const ranges = cellRangesOf(line)
  const numbers = [...line.matchAll(ANY_NUMBER_RE)]
  // A prose sentence with a single stray figure is a date, a footnote id or a
  // share count; only tabular rows carry money columns.
  if (numbers.length < 3 && cells.length < 3) return amounts
  let chosen = null
  for (const match of numbers) {
    const start = match.index ?? 0
    if (looksLikeDate(line, start)) continue
    // 'Accrued purchases of property and equipment (1)': a figure inside a label
    // cell is a footnote reference, a per-share rate or a share count.
    const cell = ranges.find((range) => start >= range.start && start < range.end)
    if (cell && /[a-z]{2,}/i.test(cell.text.replace(/us\$|hk\$|rmb|cny|usd|hkd|eur|gbp/gi, ''))) continue
    const raw = Number(match[0].replace(/[(),\s]/g, ''))
    if (!Number.isFinite(raw) || raw <= 0) continue
    // A bare four-digit year is a column label, not an amount.
    if (Number.isInteger(raw) && raw >= 1900 && raw <= 2100) continue
    if (raw < 10 && cells.length < 3) continue
    chosen = { value: round(raw * contextScale, 4), negative: match[0].includes('('), at: start }
  }
  if (!chosen) return amounts
  amounts.push({
    value: chosen.value,
    currency: currencyOf(line),
    negative: chosen.negative,
    attributed: false,
    at: chosen.at
  })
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

/**
 * Offsets of each cell on a '|'-delimited statement row, so a figure can be told
 * apart from the label text it sits next to ('Accrued purchases of property and
 * equipment (1) | $ | 7,104').
 * @returns {{start:number, end:number, text:string}[]}
 */
function cellRangesOf(line) {
  const text = String(line)
  const ranges = []
  let start = 0
  for (const piece of text.split('|')) {
    ranges.push({ start, end: start + piece.length, text: piece.trim() })
    start += piece.length + 1
  }
  return ranges
}

/** Month count a phrase covers: 3 = single quarter, 6 / 9 / 12 = cumulative. */
function monthsCoveredOf(text) {
  const line = String(text)
  // 'In the year ended March 31, 2024 and 2025' / 'for fiscal year 2025' state a
  // full-year figure; reading it as a single quarter would put an annual total
  // into a quarterly column.
  if (/twelve\s+months?|fiscal\s+year|\byear\s+ended|年度|十二个月/i.test(line)) return 12
  if (/nine\s+months?|九个月/i.test(line)) return 9
  if (/six\s+months?|六个月/i.test(line)) return 6
  if (/three\s+months?|三个月|quarter\s+ended|季度/i.test(line)) return 3
  return null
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

/** Explicit quarter wording: 'in the second quarter of 2026', '2026年第二季度', 'Q3 2026'. */
function explicitQuarterOf(line) {
  const text = String(line)
  const en = text.match(/\b(first|second|third|fourth)\s+quarter\s+(?:of\s+)?(?:fiscal\s+)?(\d{4})/i)
  if (en) return { year: Number(en[2]), quarter: QUARTER_WORD[en[1].toLowerCase()] }
  const zh = text.match(/(\d{4})\s*年\s*第?\s*([一二三四1-4])\s*季度/)
  if (zh) return { year: Number(zh[1]), quarter: QUARTER_CN[zh[2]] }
  const plain = text.match(/\bQ([1-4])\s*(?:of\s*|FY\s*)?(\d{4})/i)
  if (plain) return { year: Number(plain[2]), quarter: Number(plain[1]) }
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
function periodOfHit(line, lines, index, reportEndDate) {
  const explicit = explicitQuarterOf(line)
  if (explicit) {
    return { label: `${explicit.year}Q${explicit.quarter}`, months: monthsCoveredOf(line) ?? 3, from: 'quarter' }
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
  // The fiscal-year end no longer drives period labels (they are natural
  // quarters), but it still decides which repeated table column is cumulative.
  const fyEndMonth = normalizeFyeMonth(config.__fyEndMonth)
  if (/\.pdf$/i.test(file)) {
    const tableHits = await scanTableHits(config, file, target, fyEndMonth)
    if (tableHits.length > 0) return tableHits
  }
  const lines = await readTextLines(config, file)
  const reportEndDate = reportEndDateOf(lines)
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
    // Ceilings ('up to US$1.0 billion') and running totals ("as of May 26,
    // 2026") are rejected per amount below: one sentence often mixes a
    // programme size, the quarter's spend and a cumulative figure.
    const amounts = amountsOn(line, unitScaleFromContext(lines, i), target)
    if (amounts.length === 0) continue
    const period = periodOfHit(line, lines, i, reportEndDate)
    if (!period) continue
    // '... 2024 and 2025 ... $12.0 billion and $17.2 billion, respectively': the
    // k-th figure belongs to the k-th period, in the order both are printed.
    const paired = pairedPeriodsOf(line)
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
  return hits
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
function resolveQuarterlyRows(target, hits, companyCurrency, warnings) {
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
      confidence: derived ? 55 : 60,
      document_id: hit.document_id ?? null,
      snippet: hit.snippet
    })
  }

  for (const hit of single.values()) push(hit, hit.label, false)

  // Derive the quarters that are only disclosed cumulatively.
  const byYearCurrency = new Map()
  for (const hit of cumulative.values()) {
    const part = splitLabel(hit.label)
    if (!part) continue
    const key = `${part.year}|${hit.currency ?? ''}`
    if (!byYearCurrency.has(key)) byYearCurrency.set(key, [])
    byYearCurrency.get(key).push({ ...hit, year: part.year, quarter: part.quarter })
  }
  for (const list of byYearCurrency.values()) {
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
      if (!previous && previousMonths === 3 && hit.quarter > 1) {
        // The three-month column is a single-quarter figure, so it lives in
        // `single` rather than in the cumulative buckets.
        const priorLabel = `${hit.year}Q${hit.quarter - 1}`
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
    if (collected.length === 0) {
      warnings.push('关键字 ' + target.code + ' 未在 ' + ticker + ' 季报中定位到数值')
      const reason = await emptyReadReason(config, quarterly)
      if (reason) warnings.push(reason)
      continue
    }
    rows.push(...resolveQuarterlyRows(target, collected, companyCurrency, warnings))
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
