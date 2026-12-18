/**
 * Minimal, dependency-free HTML helpers: table extraction, cell text, number
 * parsing, and plain-text conversion for filing QA.
 * @module lib/infra/base/html
 */
const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  middot: '·',
  bull: '•'
}

/** Decode HTML entities (named subset + numeric). @param {string} text */
export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);?/g, (match, body) => {
    if (body[0] === '#') {
      const code =
        body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    const value = ENTITIES[body.toLowerCase()]
    return value === undefined ? match : value
  })
}

/** Collapse ASCII whitespace, keeping NBSP inside text. @param {string} text */
function collapseWhitespace(text) {
  return String(text ?? '')
    .replace(/[ \t\r\n\f]+/g, ' ')
    .trim()
}

/** Strip comments, scripts, and styles. @param {string} html */
function sanitizeHtml(html) {
  return String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
}

/** Text of one cell: tags become spaces, entities decoded, whitespace collapsed. @param {string} cellHtml */
function cellText(cellHtml) {
  const text = String(cellHtml ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|tr|td|th|h[1-6]|section)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
  return collapseWhitespace(decodeEntities(text))
}

/**
 * Parse one table: thead/th headers (else first row), then data rows.
 * @param {string} tableHtml
 * @returns {{headers: string[], rows: Array<{label:string, cells:string[], numeric: Array<number|null>}>}}
 */
export function parseTable(tableHtml) {
  const cleaned = sanitizeHtml(tableHtml)
  const theadMatch = cleaned.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i)
  let headers = []
  let body = cleaned
  if (theadMatch) {
    headers = [...theadMatch[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cellText(m[1]))
    body = cleaned.replace(/<thead\b[^>]*>[\s\S]*?<\/thead>/i, ' ')
    if (headers.length === 0) {
      const firstRow = cleaned.match(/<tr\b[^>]*>([\s\S]*?)<\/tr>/i)
      if (firstRow) headers = parseCells(firstRow[1]).map((c) => cellText(c))
    }
  }
  const trs = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => m[1])
  let dataRows = trs
  if (!theadMatch && trs.length > 0) {
    headers = parseCells(trs[0]).map((c) => cellText(c))
    dataRows = trs.slice(1)
  }
  const rows = []
  for (const tr of dataRows) {
    const cells = parseCells(tr)
    if (cells.length === 0) continue
    const texts = cells.map((c) => cellText(c))
    const label = texts[0] ?? ''
    let values = texts.slice(1)
    values = mergeSplitParentheses(values)
    rows.push({ label, cells: values, numeric: values.map((t) => parseCellNumber(t)) })
  }
  return { headers, rows }
}

function parseCells(trHtml) {
  return [...trHtml.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => m[1])
}

/** Merge '(1,234' + ')' split across adjacent cells. @param {string[]} cells */
export function mergeSplitParentheses(cells) {
  for (let i = 0; i < cells.length; i++) {
    const t = cells[i]
    if (!t || !t.startsWith('(') || t.endsWith(')')) continue
    for (let j = i + 1; j < cells.length; j++) {
      const next = cells[j]
      if (!next) continue
      if (next.startsWith(')')) {
        cells[i] = t + next
        cells[j] = ''
      }
      break
    }
  }
  return cells
}

/** Expand one table row into grid cells; a colspan cell's text sits on its last spanned column. */
function gridRowCells(trHtml) {
  const cells = []
  for (const match of trHtml.matchAll(/<t[dh]\b([^>]*)>([\s\S]*?)<\/t[dh]>/gi)) {
    const span = Math.max(1, Number(/colspan\s*=\s*"?(\d+)/i.exec(match[1])?.[1] ?? 1))
    const text = cellText(match[2])
    for (let i = 0; i < span; i++) cells.push(i === span - 1 ? text : '')
  }
  return mergeSplitParentheses(cells)
}

/** Last visible text line immediately above a table, used as its caption. */
function captionBeforeTable(source, start) {
  const before = source
    .slice(Math.max(0, start - 3000), start)
    .replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  const lines = decodeEntities(before)
    .split(/\n/)
    .map((line) => collapseWhitespace(line))
    .filter(Boolean)
  return lines[lines.length - 1] ?? null
}

/**
 * Extract HTML tables as a column grid so callers can read period headers and
 * figure columns without flattening the row into text. `colspan` is expanded
 * (the text lands on the last spanned column, matching right-aligned figures)
 * and split parentheses are merged back into one numeric cell.
 * @param {string} html
 * @returns {{tableId:string, headerRows:string[][], dataRows:string[][], caption:string|null}[]}
 */
export function extractHtmlTables(html) {
  const source = sanitizeHtml(html)
  const tables = []
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi
  let match
  while ((match = tableRe.exec(source))) {
    const rows = [...match[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((row) => gridRowCells(row[1]))
    if (rows.length === 0) continue
    // A data row carries a label in its first column and a figure beside it;
    // header rows repeat only the date/unit cells.
    const firstData = rows.findIndex(
      (row) =>
        String(row[0] ?? '').trim().length > 0 &&
        row.some((cell, index) => index > 0 && parseCellNumber(cell) !== null)
    )
    const headerRows = firstData > 0 ? rows.slice(0, firstData) : []
    const dataRows = firstData >= 0 ? rows.slice(firstData) : rows
    if (dataRows.length === 0) continue
    tables.push({
      tableId: `html_table_${tables.length}`,
      headerRows,
      dataRows,
      caption: captionBeforeTable(source, match.index ?? 0)
    })
  }
  return tables
}

/**
 * Strict numeric parse: parentheses negatives, currency symbols, comma separators.
 * Returns null for placeholders, percentages are numeric (callers can filter).
 * @param {string} text
 */
export function parseCellNumber(text) {
  if (text === null || text === undefined) return null
  let clean = String(text).trim()
  if (!clean) return null
  let negative = false
  if (clean.startsWith('(') && clean.endsWith(')')) {
    negative = true
    clean = clean.slice(1, -1)
  }
  if (clean.startsWith('-') || clean.startsWith('−')) {
    negative = true
    clean = clean.slice(1)
  }
  clean = clean
    .replace(/HK\$|US\$|RMB/g, '')
    .replace(/[\$¥%]/g, '')
    .replace(/,/g, '')
    .trim()
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(clean)) return null
  const value = Number(clean)
  if (!Number.isFinite(value)) return null
  return negative ? -value : value
}

/**
 * Inline-XBRL duration facts for one tag, as used by SEC 10-Q / 10-K HTML.
 * The context supplies the exact period; a `scale` of 6 means the printed
 * figure is already in millions of the fact's unit, so values are normalised
 * to millions. Instant facts and facts without a resolvable context are skipped.
 * @param {string} html
 * @param {RegExp} namePattern matches the `name` attribute of `ix:nonFraction`
 * @returns {{startDate:string, endDate:string, months:number, value:number, currency:string|null}[]}
 */
export function xbrlDurationFacts(html, namePattern) {
  const source = String(html ?? '')
  const nameMatcher = new RegExp(namePattern.source, namePattern.flags.replace(/[gy]/g, ''))
  const contextCache = new Map()
  const seen = new Set()
  const facts = []
  const attribute = (attrs, name) => {
    const match = new RegExp('\\b' + name + '\\s*=\\s*["\']([^"\']*)["\']', 'i').exec(attrs)
    return match ? match[1] : null
  }
  const contextOf = (id) => {
    if (!id) return null
    if (contextCache.has(id)) return contextCache.get(id)
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(
      '<(?:xbrli:)?context\\b[^>]*id\\s*=\\s*["\']' + escaped + '["\'][^>]*>([\\s\\S]*?)<\\/(?:xbrli:)?context>',
      'i'
    )
    const match = re.exec(source)
    const start = match ? /(?:xbrli:)?startDate>([^<]+)/i.exec(match[1])?.[1]?.trim() : null
    const end = match ? /(?:xbrli:)?endDate>([^<]+)/i.exec(match[1])?.[1]?.trim() : null
    const context = start && end ? { start, end } : null
    contextCache.set(id, context)
    return context
  }

  for (const fact of source.matchAll(/<ix:nonfraction\b([^>]*)>([\s\S]*?)<\/ix:nonfraction>/gi)) {
    const name = attribute(fact[1], 'name')
    if (!name || !nameMatcher.test(name)) continue
    const context = contextOf(attribute(fact[1], 'contextRef'))
    if (!context) continue
    const days = (Date.parse(context.end) - Date.parse(context.start)) / 86400000
    if (!Number.isFinite(days) || days <= 0) continue
    const raw = parseCellNumber(decodeEntities(fact[2].replace(/<[^>]+>/g, ' ')))
    if (raw === null) continue
    const scale = Number(attribute(fact[1], 'scale') ?? 0)
    const value = raw * Math.pow(10, Number.isFinite(scale) ? scale - 6 : -6)
    if (!Number.isFinite(value)) continue
    const signed = attribute(fact[1], 'sign') === '-' ? -value : value
    const unit = attribute(fact[1], 'unitRef')
    const currency = unit && /^[a-z]{3}$/i.test(unit) ? unit.toUpperCase() : null
    const key = context.start + '|' + context.end + '|' + signed + '|' + (currency ?? '')
    if (seen.has(key)) continue
    seen.add(key)
    facts.push({
      startDate: context.start,
      endDate: context.end,
      months: Math.max(1, Math.round(days / 30.44)),
      value: signed,
      currency
    })
  }
  return facts
}

/**
 * Convert HTML to readable text: table cells joined with ' | ', block elements
 * become newlines. Used by filing QA.
 * @param {string} html
 */
export function htmlToText(html) {
  let out = sanitizeHtml(html)
  out = out.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (table) => {
    const { headers, rows } = parseTable(table)
    const lines = []
    if (headers.length) lines.push(headers.join(' | '))
    for (const row of rows) {
      if (!row.label && row.cells.every((c) => !c)) continue
      lines.push([row.label, ...row.cells].join(' | '))
    }
    return '\n' + lines.join('\n') + '\n'
  })
  out = out.replace(/<\/(p|div|tr|li|h[1-6]|section|article)>/gi, '\n')
  out = out.replace(/<br\s*\/?>/gi, '\n')
  out = out.replace(/<[^>]+>/g, ' ')
  out = decodeEntities(out)
  return out
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f]+/g, ' ').trim())
    .filter((line, index, list) => line.length > 0 || (index > 0 && list[index - 1]?.length > 0))
    .join('\n')
}
