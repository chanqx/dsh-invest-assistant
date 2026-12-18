/**
 * Turn extracted PDF table grids into keyword-metric hits.
 *
 * Hong Kong / A-share earnings releases report 資本開支 / 股息 as a table row whose
 * columns are grouped: the first group is single-quarter columns, a later group
 * repeats the same end dates as year-to-date columns. Cells are never merged into
 * one string, so the row label and its values stay aligned — which is exactly
 * what the line-based scanner loses on Chinese PDFs.
 *
 * Column periods are read from the header (Chinese numerals included). When a
 * header cell is unparseable, the column borrows the month/day of the previous
 * parseable column and, if it repeats an earlier end date, is treated as the
 * cumulative column for that period.
 * @module lib/domain/keywordMetrics/tableHits
 */
import { naturalLabel, normalizeFyeMonth, round } from '../../infra/base/util.js'

const CN_DIGIT = { 〇: 0, 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const EN_MONTH = {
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

/** Parse a run of Chinese digits ('二〇二六' / '二零二六') into an integer. */
function cnDigits(text) {
  let value = 0
  for (const ch of String(text)) {
    const digit = CN_DIGIT[ch]
    if (digit === undefined) return null
    value = value * 10 + digit
  }
  return value
}

/** Parse a Chinese counting numeral ('九' / '十' / '十一' / '三十' / '二十三'). */
function cnNumber(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  if (!raw.includes('十')) return cnDigits(raw)
  const [tens, ones] = raw.split('十')
  const high = tens === '' ? 1 : CN_DIGIT[tens]
  const low = ones === '' ? 0 : cnDigits(ones)
  if (high === undefined || low === null) return null
  return high * 10 + low
}

/**
 * Parse the parts of an end date from a header column.
 *
 * Filings wrap headers across several rows — 「二零二六年」 on one row and
 * 「九月三十日」 on the next — so the caller passes the whole column joined
 * top-to-bottom. Any part may be missing; the caller fills it in.
 * @returns {{year:number|null, month:number|null, day:number|null}}
 */
function parseHeaderParts(text) {
  const raw = String(text ?? '').replace(/\u00a0/g, ' ')
  if (!raw.trim()) return { year: null, month: null, day: null }
  let year = null
  let month = null
  let day = null
  const cnYear = raw.match(/([〇零一二三四五六七八九]{4})\s*年/)
  if (cnYear) year = cnDigits(cnYear[1])
  if (year === null) {
    const shortYear = raw.match(/([〇零一二三四五六七八九]{2})\s*年/)
    if (shortYear) {
      const digits = cnDigits(shortYear[1])
      if (digits !== null) year = 2000 + digits
    }
  }
  if (year === null) {
    const arYear = raw.match(/\b(20\d{2})\b/)
    if (arYear) year = Number(arYear[1])
  }
  // 月在日之前出现时才取第一个「X月」，避免把「十二月」拆成两段。
  const cnMonth = raw.match(/([一二三四五六七八九十]{1,3})\s*月/)
  const arMonth = raw.match(/(\d{1,2})\s*月/)
  if (cnMonth && cnNumber(cnMonth[1])) month = cnNumber(cnMonth[1])
  else if (arMonth) month = Number(arMonth[1]) || null
  if (month === null) {
    const en = raw.match(/\b([a-z]{3,9})\s+(\d{1,2})\b/i)
    if (en && EN_MONTH[en[1].toLowerCase()]) {
      month = EN_MONTH[en[1].toLowerCase()]
      day = Number(en[2])
    }
  }
  const cnDay = raw.match(/([一二三四五六七八九十]{1,3})\s*日/)
  const arDay = raw.match(/(\d{1,2})\s*日/)
  if (day === null) {
    if (cnDay && cnNumber(cnDay[1])) day = cnNumber(cnDay[1])
    else if (arDay) day = Number(arDay[1]) || null
  }
  return { year, month, day }
}

/** Join one header column from every header row. */
function headerColumn(headerRows, col) {
  const parts = []
  for (const row of headerRows) {
    const cell = row?.[col]
    if (cell) parts.push(String(cell))
  }
  return parts.join(' ')
}

/** Last fragment of a header cell ('二零二六年 二零' -> '二零'). */
function trailingYearFragment(text) {
  const raw = String(text ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
  const m = raw.match(/([〇零一二三四五六七八九]{2,4})\s*年?\s*$/)
  return m ? cnDigits(m[1]) : null
}

/** Column count of a table, from its widest row. */
function widthOf(table) {
  let width = 0
  for (const row of table.dataRows ?? []) width = Math.max(width, row.length)
  for (const row of table.headerRows ?? []) width = Math.max(width, row.length)
  return width
}

/** Parse a value cell; negative and parenthesised forms accepted. */
function parseValue(text) {
  const raw = String(text ?? '')
    .replace(/\u00a0/g, ' ')
    .trim()
  if (!raw) return null
  if (/%|％/.test(raw)) return null
  const m = raw.match(/^\(\s*([\d,]+(?:\.\d+)?)\s*\)$/)
  if (m) return -Number(m[1].replace(/,/g, ''))
  if (!/^[-(−]?\s*[\d,]+(?:\.\d+)?$/.test(raw)) return null
  const cleaned = raw.replace(/[()（）,−\s]/g, '').replace(/^-/, '')
  const value = Number(cleaned)
  if (!Number.isFinite(value)) return null
  return /^\(|^[-−]/.test(raw) ? -value : value
}

/** Fiscal-year start month (January when the year ends in December). */
function fiscalStartMonth(fyEndMonth) {
  const end = normalizeFyeMonth(fyEndMonth)
  return end >= 12 ? 1 : end + 1
}

/** Months from the fiscal-year start through `month` (inclusive). */
function monthsToDate(month, fyEndMonth) {
  const start = fiscalStartMonth(fyEndMonth)
  return ((month - start + 12) % 12) + 1
}

/**
 * Rebuild header rows from the page text when the extractor dropped them.
 *
 * `pdfplumber-plaintext` reconstructs a table from column positions and loses the
 * caption block above it, leaving `headerRows` empty. The page text still carries
 * the same block as plain lines — a year line (「二零二三年 二零二三年 二零二二年」),
 * a month/day line (「九月三十日 六月三十日 九月三十日」) and a group line
 * (「截至下列日期止三個月 截至下列日期止九個月」) — so the columns can be rebuilt
 * by splitting those lines into cells.
 * @returns {string[][]|null}
 */
export function headerRowsFromPageText(snippet) {
  const text = String(snippet ?? '')
  if (!text) return null
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  // The caption block is a run of lines whose *every* token is a year or a
  // month/day. Prose paragraphs mentioning 「二零二三年第三季」 must not match, so
  // the whole line has to consist of such tokens.
  const yearOf = (token) => /^[〇零一二三四五六七八九]{2,4}\s*年$/.test(token)
  const dayOf = (token) => /^[一二三四五六七八九十]{1,3}\s*月\s*[一二三四五六七八九十]{1,3}\s*日$/.test(token)
  const allTokens = (line, predicate) => {
    const tokens = line.split(/\s+/).filter(Boolean)
    return tokens.length >= 2 && tokens.every(predicate) ? tokens : null
  }
  let years = null
  let days = null
  for (const line of lines) {
    if (!years) {
      const tokens = allTokens(line, yearOf)
      if (tokens) {
        years = tokens
        continue
      }
    }
    if (years && !days) {
      const tokens = allTokens(line, dayOf)
      if (tokens) days = tokens
    }
  }
  if (!years || !days || years.length !== days.length) return null
  // The label column has no header, so the rebuilt row starts with an empty cell.
  return [['', ...years.map((year, i) => `${year} ${days[i]}`)]]
}

/**
 * Resolve the period of each data column.
 *
 * Trusts parseable header columns; a column whose header is unparseable reuses
 * the previous column's month/day. A column whose end date repeats an earlier
 * column's is the cumulative column for that period, so it gets the year-to-date
 * month count instead of three.
 */
export function columnPeriods(table, fyEndMonth) {
  const width = widthOf(table)
  const headerRows = table.headerRows ?? []
  const columnTexts = []
  const parts = []
  for (let col = 0; col < width; col++) {
    const text = headerColumn(headerRows, col)
    columnTexts.push(text)
    parts.push(parseHeaderParts(text))
  }
  if (!parts.some((part) => part.year && part.month && part.day)) {
    // Header lost: rebuild it from the page text, which keeps the caption block.
    const rebuilt = headerRowsFromPageText(table.pageText ?? table.pageTextSnippet)
    if (rebuilt) {
      for (let col = 0; col < width; col++) {
        const text = headerColumn(rebuilt, col)
        columnTexts[col] = text
        parts[col] = parseHeaderParts(text)
      }
    }
  }
  // The report's own period supplies the month/day for columns whose header only
  // restated the year ('二五年' alone) or was split beyond recognition.
  const anchor = parts.find((part) => part.year && part.month && part.day) ?? null
  const resolved = parts.map((part) => {
    let { year, month, day } = part
    if (month === null) month = anchor?.month ?? null
    if (day === null) day = anchor?.day ?? null
    if (year === null) year = null
    return { year, month, day }
  })
  // Fill a missing year from the nearest preceding column that knows one.
  for (let col = 0; col < resolved.length; col++) {
    if (resolved[col].year !== null) continue
    for (let i = col - 1; i >= 0 && resolved[col].year === null; i--) resolved[col].year = resolved[i].year
  }

  const seen = new Map()
  const captionMonths = captionMonthsOf(table)
  // A table-level unit caption ("All amounts in thousands" / "in millions")
  // applies to every column; column headers never repeat it. Resolve it once so
  // a header-only unit returns null and the table caption still wins.
  const tableScale = unitScaleOf(table.unit ?? table.caption)
  return resolved.map((date, col) => {
    if (!date.year || !date.month || !date.day) return null
    const key = `${date.year}-${date.month}-${date.day}`
    // With a table caption ('For the three months ended') the caption states the
    // period for every column; a repeated end date there is a second currency
    // translation, not a year-to-date group.
    const repeat = captionMonths === null && seen.has(key)
    if (!seen.has(key)) seen.set(key, col)
    const months = captionMonths ?? (repeat ? monthsToDate(date.month, fyEndMonth) : 3)
    const unit = columnUnitInfo(columnTexts[col])
    return { ...date, months, column: col, cumulative: repeat, currency: unit.currency, scale: unit.scale ?? tableScale }
  })
}

/**
 * Month count a table's caption states ("For the three months ended",
 * "For the trailing twelve months ended"). Only HTML tables carry a caption;
 * PDF tables describe columns through their own header rows.
 */
function captionMonthsOf(table) {
  if (table.caption === undefined || table.caption === null) return null
  const text = [table.caption, ...(table.headerRows ?? []).flat()].map(String).join(' ')
  if (/trailing\s+twelve\s+months|twelve\s+months|twelve-month/i.test(text)) return 12
  if (/\bnine\s+months\b/i.test(text)) return 9
  if (/\bsix\s+months\b/i.test(text)) return 6
  if (/\bthree\s+months\b/i.test(text)) return 3
  return null
}

/** Currency and scale carried by one column header ("Sept 30, 2026 RMB'000"). */
function columnUnitInfo(text) {
  const raw = String(text ?? '')
  const matched = /RMB|CNY|人民币|人民幣|HKD|HK\$|港元|港幣|USD|US\$|美元|EUR|欧元|GBP|英镑/i.test(raw)
  const currency = matched ? normalizeCurrency(raw) : null
  // Filings encode the thousands mark with several apostrophes (’ &rsquo;
  // &#146;), so compare on letters and digits only: "RMB&#146;000" -> RMB000.
  const compact = raw.replace(/[^a-z0-9]/gi, '')
  let scale = null
  if (/(rmb|cny|usd|us|hkd|hk|eur|gbp)0{3}/i.test(compact) || /thousand|千/i.test(raw)) scale = 0.001
  else if (/billion|十亿|十億/i.test(raw)) scale = 1000
  else if (/million|百萬|百万/i.test(raw)) scale = 1
  return { currency, scale }
}

/** Multiplier that turns a cell into millions, from the table's unit header. */
function unitScaleOf(unit) {
  const text = String(unit ?? '').toLowerCase()
  if (!text) return 1
  if (/billion|十亿|十億/.test(text)) return 1000
  if (/thousand|千/.test(text)) return 0.001
  if (/百萬|百万|million/.test(text)) return 1
  if (/萬|万|yuan|rmb$|元/.test(text)) return 0.000001
  return 1
}

/** Normalise the currency stamp a filing uses into the code the store keeps. */
function normalizeCurrency(value) {
  const text = String(value ?? '').toUpperCase()
  if (!text) return null
  if (/RMB|CNY|人民币|人民幣/.test(text)) return 'CNY'
  if (/HKD|HK\$|港元|港幣/.test(text)) return 'HKD'
  if (/USD|US\$|美元/.test(text)) return 'USD'
  if (/EUR|欧元/.test(text)) return 'EUR'
  if (/GBP|英镑/.test(text)) return 'GBP'
  return text
}

/**
 * Rows whose label matches `keywords`, converted to hits.
 *
 * @param {any[]} tables tables from `extractPdfTables`
 * @param {{code:string, keywords:string[]}} target
 * @param {{documentId?:string, fyEndMonth?:number, currency?:string}} [options]
 * @returns {{label:string, months:number, value:number, currency:string|null, score:number, snippet:string, document_id:string|null}[]}
 */
export function hitsFromTables(tables, target, options = {}) {
  const fyEndMonth = normalizeFyeMonth(options.fyEndMonth)
  const documentId = options.documentId ?? null
  const keywords = (target.keywords ?? []).map((word) => String(word).toLowerCase()).filter(Boolean)
  if (keywords.length === 0) return []
  const hits = []
  for (const table of tables ?? []) {
    // An HTML table is only readable when its caption states the period
    // ('For the three months ended' / 'trailing twelve months'). A balance-sheet
    // grid repeats the same date columns without one, and its 'Property and
    // equipment, net' row would otherwise match the capex keyword.
    if (table.caption !== undefined && captionMonthsOf(table) === null) continue
    const periods = columnPeriods(table, fyEndMonth)
    const currency = normalizeCurrency(table.currency ?? options.currency)
    for (const row of table.dataRows ?? []) {
      if (!Array.isArray(row) || row.length === 0) continue
      const label = String(row[0] ?? '').trim()
      if (!label) continue
      const lowered = label.toLowerCase()
      if (!keywords.some((word) => lowered.includes(word))) continue
      // A parenthesised footnote marker ('資本開支(d)') stays matched, but the
      // row must still carry numbers in at least one period column.
      for (let col = 1; col < row.length; col++) {
        const period = periods[col]
        if (!period) continue
        // A twelve-month column is a trailing-twelve / full-year figure, not a
        // single quarter and has no quarter chain to difference against.
        if (period.months >= 12) continue
        const value = parseValue(row[col])
        if (value === null || value === 0) continue
        // Natural quarter of the column's period end (never a fiscal label).
        const periodLabel = naturalLabel(
          `${period.year}-${String(period.month).padStart(2, '0')}-${String(period.day).padStart(2, '0')}`
        )
        if (!periodLabel) continue
        const scaled = value * (period.scale ?? unitScaleOf(table.unit))
        hits.push({
          label: periodLabel,
          months: period.months,
          value: round(target.code === 'ICS_CAPEX' ? Math.abs(scaled) : scaled, 4),
          currency: period.currency ?? currency,
          score: 12,
          snippet: `${label} [${table.tableId ?? ''} col${col}] ${row.join(' | ')}`.slice(0, 300),
          document_id: documentId
        })
      }
    }
  }
  return hits
}
