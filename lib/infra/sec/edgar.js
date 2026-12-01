/**
 * SEC EDGAR gateway — L4.
 *
 * Resolves a US ticker to its filings and downloads the document that actually
 * carries the financial statements. Three problems this module exists to solve:
 *
 * 1. FPI vs domestic issuer. A foreign private issuer (Alibaba, PDD, Li Auto)
 *    files 20-F annually and 6-K for its quarterly results; a domestic issuer
 *    (Apple, Google) files 10-K and 10-Q. Guessing from a hardcoded list rots,
 *    and guessing from the 3-letter ticker is impossible, so the issuer type is
 *    derived from the forms the CIK has actually filed.
 * 2. The 6-K cover page is NOT the report. It is an 11 KB exhibit index holding
 *    a link to `ex99-1.htm`, which is where the income statement lives. Saving
 *    the cover as `*_6-K.html` produces a file with no numbers in it.
 * 3. 8-K is never a report. Earnings 8-Ks carry a press release, not the
 *    filed statements, and letting them into the same bucket pushed real 10-Qs
 *    out of the per-type cap.
 *
 * Nothing here imports upwards: discovery and download only.
 * @module lib/infra/sec/edgar
 */
import path from 'node:path'
import { fetchText, fetchBytes, makeFileName, sleep, writeBytesAtomic, writeTextAtomic } from '../base/util.js'

/** Issuer classification derived from a CIK's form history. */
export const ISSUER = { FPI: 'fpi', DOMESTIC: 'domestic' }

/**
 * SEC endpoints drop connections under load; retry a few times before giving
 * up, using the same backoff policy as the other downloaders.
 * @param {string} url
 * @param {any} config
 * @param {{timeoutMs?: number}} [options]
 */
async function secFetchText(url, config, options = {}) {
  const retries = Math.max(1, Number(config.download.retries ?? 3))
  let lastError
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await fetchText(url, {
        headers: { 'user-agent': config.download.userAgent },
        timeoutMs: options.timeoutMs ?? 30000
      })
    } catch (err) {
      lastError = err
      // A definite 4xx will not improve on retry (404 for a missing document).
      if (err?.status >= 400 && err?.status < 500) throw err
      await sleep((config.download.retryDelayMs ?? 1500) * (attempt + 1))
    }
  }
  throw lastError ?? new Error(`SEC fetch failed: ${url}`)
}

/** Forms that only a foreign private issuer files. */
const FPI_FORMS = new Set(['20-F', '40-F'])

/** Quarterlies we accept, per issuer type. 8-K is deliberately absent. */
const QUARTERLY_FORMS = { [ISSUER.DOMESTIC]: ['10-Q'], [ISSUER.FPI]: ['6-K'] }
/** Annuals we accept, per issuer type. */
const ANNUAL_FORMS = { [ISSUER.DOMESTIC]: ['10-K'], [ISSUER.FPI]: ['20-F'] }

/**
 * Content score for a candidate document. A 6-K cover page and a 10-Q both
 * parse as HTML with tables; only the wording tells them apart, so the exhibit
 * body is scored on the phrases a statement page must contain.
 * @param {string} html
 * @returns {{score:number, hits:string[]}}
 */
export function scoreStatementHtml(html) {
  const text = String(html ?? '')
  const hits = []
  const checks = [
    [/three months ended|nine months ended|six months ended|twelve months ended/i, 'period'],
    [
      /condensed consolidated|consolidated statements of (operations|comprehensive|financial)|consolidated balance sheet/i,
      'statements'
    ],
    [/revenue|net income|net loss|gross profit|operating income/i, 'pnl'],
    [/unaudited|un-audited/i, 'unaudited'],
    [/earnings release|financial results|results of operations/i, 'title']
  ]
  for (const [re, label] of checks) if (re.test(text)) hits.push(label)
  return { score: hits.length, hits }
}

/**
 * Index the documents inside one filing folder and rank the likely exhibit.
 * `index.json` is the only listing an EDGAR accession offers; `size` filters
 * out the tiny cover/stylesheet noise before anything is downloaded.
 * @param {{cik:number|string, accession:string}} ref
 * @returns {Promise<Array<{name:string, size:number, url:string}>>}
 */
export async function listFilingDocuments(ref, config) {
  const acc = String(ref.accession).replace(/-/g, '')
  const res = await secFetchText(`https://www.sec.gov/Archives/edgar/data/${Number(ref.cik)}/${acc}/index.json`, config)
  const items = JSON.parse(res.text)?.directory?.item ?? []
  return items
    .filter((it) => /\.html?$/i.test(String(it.name ?? '')))
    .filter((it) => Number(it.size ?? 0) > 60000)
    .map((it) => ({
      name: String(it.name),
      size: Number(it.size ?? 0),
      url: `https://www.sec.gov/Archives/edgar/data/${Number(ref.cik)}/${acc}/${it.name}`
    }))
    .sort((a, b) => Number(/ex-?99/i.test(b.name)) - Number(/ex-?99/i.test(a.name)) || b.size - a.size)
}

/**
 * Pick the document that most likely holds the statements, by fetching the top
 * candidates and scoring their text. Returns the first one clearing the bar.
 * @param {Array<{name:string,size:number,url:string}>} documents
 * @returns {Promise<{name:string,url:string,score:number,hits:string[]}|null>}
 */
export async function pickStatementDocument(documents, config, { limit = 2, minScore = 4 } = {}) {
  let best = null
  for (const doc of documents.slice(0, limit)) {
    try {
      const res = await secFetchText(doc.url, config, { timeoutMs: 60000 })
      const scored = scoreStatementHtml(res.text)
      if (scored.score >= minScore) return { name: doc.name, url: doc.url, ...scored }
      if (!best || scored.score > best.score) best = { name: doc.name, url: doc.url, ...scored }
    } catch {
      /* a broken exhibit must not abort the whole listing */
    }
    await sleep(150)
  }
  return best && best.score >= minScore ? best : null
}

/**
 * Read a CIK's recent form history once, then answer both "what forms do they
 * file' (issuer type) and 'which filings do we want" from that single payload.
 * @param {string} cik10 zero-padded 10-digit CIK
 */
async function readSubmissions(cik10, config) {
  const res = await secFetchText(`https://data.sec.gov/submissions/CIK${cik10}.json`, config)
  const subs = JSON.parse(res.text)
  const recent = subs.filings?.recent ?? {}
  return {
    cik10,
    sic: subs.sic ?? null,
    forms: Array.isArray(recent.form) ? recent.form : [],
    dates: Array.isArray(recent.filingDate) ? recent.filingDate : [],
    accessions: Array.isArray(recent.accessionNumber) ? recent.accessionNumber : [],
    primaries: Array.isArray(recent.primaryDocument) ? recent.primaryDocument : []
  }
}

/**
 * Classify the issuer by the forms it has on file. A single 20-F/40-F is
 * conclusive; without one the filer is a domestic issuer.
 * @param {string[]} forms
 * @returns {'fpi'|'domestic'}
 */
export function classifyIssuer(forms) {
  for (const form of forms) if (FPI_FORMS.has(String(form).toUpperCase())) return ISSUER.FPI
  return ISSUER.DOMESTIC
}

/**
 * Resolve a US ticker to its CIK via the company_tickers map (one request,
 * cached for the lifetime of the call).
 * @param {string} ticker
 */
export async function resolveCik(ticker, config) {
  const res = await secFetchText('https://www.sec.gov/files/company_tickers.json', config)
  for (const entry of Object.values(JSON.parse(res.text))) {
    if (String(entry.ticker).toUpperCase() === ticker) return { cik: Number(entry.cik_str), title: entry.title ?? null }
  }
  return null
}

/**
 * Discover the annual/quarterly report documents for one US ticker.
 *
 * Returns documents already resolved to their statement-bearing URL, so the
 * caller never has to know that a 6-K is a cover page.
 * @param {object} params
 * @param {string} params.ticker
 * @param {'10-K'|'10-Q'|'ANNUAL'|'QUARTERLY'} params.type
 * @param {number} params.startYear
 * @param {number} params.endYear
 * @param {any} params.config
 * @param {number} [params.limit]
 */
export async function findEdgar({ ticker, type, startYear, endYear, config, limit = 8 }) {
  const warnings = []
  const filings = []
  const wantAnnual = type === '10-K' || type === 'ANNUAL'
  try {
    const resolved = await resolveCik(ticker, config)
    if (!resolved) return { filings, warnings: [`EDGAR 未找到 ${ticker} 的 CIK`], issuer: null }
    const subs = await readSubmissions(String(resolved.cik).padStart(10, '0'), config)
    const issuer = classifyIssuer(subs.forms)
    const accepted = (wantAnnual ? ANNUAL_FORMS[issuer] : QUARTERLY_FORMS[issuer]) ?? []
    if (!accepted.length) return { filings, warnings, issuer }

    // 6-K is a stream of announcements, not a report series: only the quarterly
    // results exhibit qualifies, so each candidate must be opened and scored.
    const isSixK = accepted.includes('6-K')
    for (let i = 0; i < subs.forms.length; i++) {
      const form = String(subs.forms[i] ?? '').toUpperCase()
      if (!accepted.includes(form)) continue
      const date = String(subs.dates[i] ?? '').slice(0, 10)
      const year = Number(date.slice(0, 4))
      if (!year || year < startYear || year > endYear) continue
      const accession = String(subs.accessions[i] ?? '')
      if (!accession) continue
      if (isSixK) {
        const picked = await pickSixKExhibit({ cik: resolved.cik, accession }, config)
        if (!picked) {
          await sleep(120)
          continue
        }
        filings.push({
          date,
          url: picked.url,
          extension: 'html',
          type: '6-K',
          document: picked.name,
          score: picked.score
        })
      } else {
        const primary = String(subs.primaries[i] ?? '')
        if (!primary) continue
        filings.push({
          date,
          url: `https://www.sec.gov/Archives/edgar/data/${resolved.cik}/${accession.replace(/-/g, '')}/${primary}`,
          extension: /\.pdf$/i.test(primary) ? 'pdf' : 'html',
          type: form,
          document: primary
        })
      }
      await sleep(120)
      if (filings.length >= limit) break
    }
    if (!filings.length) warnings.push(`EDGAR 未找到 ${ticker} ${startYear}-${endYear} 的 ${accepted.join('/')} 文件`)
    return { filings, warnings, issuer }
  } catch (err) {
    warnings.push(`EDGAR 检索失败: ${String(err?.message ?? err)}`)
    return { filings, warnings, issuer: null }
  }
}

/**
 * Find the statements exhibit of a 6-K.
 *
 * A 6-K's primary document is an exhibit index; the numbers live in the
 * `ex99-1.htm` attachment. Candidates are ranked by name (ex-99 first) and
 * size, then opened and scored so that a results announcement is told apart
 * from an AGM notice or a change-of-director form.
 * @param {{cik:number|string, accession:string}} ref
 */
export async function pickSixKExhibit(ref, config) {
  const documents = await listFilingDocuments(ref, config)
  return pickStatementDocument(documents, config, { limit: 2, minScore: 4 })
}

/**
 * Download the discovered documents into `outDir`.
 * @param {Array<{date:string,url:string,extension:string,type:string}>} filings
 * @param {string} outDir
 * @param {string} ticker
 * @param {any} config
 */
export async function saveFilings(filings, outDir, ticker, config) {
  const written = []
  const warnings = []
  for (const doc of filings) {
    const name = makeFileName(ticker, doc.date, doc.type, doc.extension ?? 'html')
    const file = path.join(outDir, name)
    try {
      if (doc.extension === 'pdf') {
        const res = await fetchBytes(doc.url, {
          headers: { 'user-agent': config.download.userAgent },
          timeoutMs: 120000
        })
        assertSoundPdf(res.bytes, doc.url)
        writeBytesAtomic(file, res.bytes)
      } else {
        const res = await fetchText(doc.url, {
          headers: { 'user-agent': config.download.userAgent },
          timeoutMs: 120000
        })
        writeTextAtomic(file, res.text)
      }
      written.push(file)
    } catch (err) {
      warnings.push(`下载失败 ${doc.type} ${doc.date}: ${String(err?.message ?? err)}`)
    }
    await sleep(200)
  }
  return { written, warnings }
}

/**
 * Reject a 'PDF' that is really a text-decoded one. Guarding here keeps the
 * failure at the download boundary instead of surfacing later as an empty
 * statement set.
 * @param {Buffer} bytes
 * @param {string} url
 */
export function assertSoundPdf(bytes, url = '') {
  const head = bytes.subarray(0, 5).toString('latin1')
  if (head !== '%PDF-') throw new Error(`not a PDF (missing %PDF- header)${url ? ' for ' + url : ''}`)
  let fffd = 0
  for (let i = 0; i < bytes.length - 2; i++) {
    if (bytes[i] === 0xef && bytes[i + 1] === 0xbf && bytes[i + 2] === 0xbd) fffd++
  }
  if (fffd > 16)
    throw new Error(`PDF corrupted by text decoding (${fffd} x U+FFFD replacement bytes)${url ? ' for ' + url : ''}`)
  return true
}
