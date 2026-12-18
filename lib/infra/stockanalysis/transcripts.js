/**
 * L4 gateway for stockanalysis.com earnings-call transcripts.
 *
 * Free, no-auth source with the best structure available: speaker turns plus
 * per-sentence text. Timestamps were present on older pages; the current
 * markup no longer carries them, so audio offsets are optional and null when
 * absent. This module only talks HTTP and parses HTML; it never touches the
 * filesystem and never imports an upper layer.
 *
 * Two entry points:
 * - `listTranscripts(config, ticker)` resolves the ticker to a stockanalysis
 *   listing (US `stocks/<t>`, HK `quote/hkg/<code>`, ...) and reads its
 *   transcripts index into a normalized quarter list.
 * - `fetchTranscript(config, url)` reads one detail page into speaker turns.
 *
 * Coverage note: A-share tickers have no English transcript index (404), and a
 * few US listings are not covered either; callers must treat an empty list as
 * "not available for this ticker" rather than an error.
 * @module lib/infra/stockanalysis/transcripts
 */
import { fetchText, sleep } from '../base/util.js'
import { decodeEntities } from '../base/html.js'

/** Index link pattern: /transcripts/752340-q3-2026/ */
const INDEX_LINK_RE = /href="([^"]*?\/transcripts\/(\d+)-q(\d)-(\d{4})\/?)"/g

/** Speaker block marker on a detail page. */
const SPEAKER_MARK_RE = /<div class="text-lg font-bold text-default md:text-xl">/g

/** One transcript sentence; audio offsets are optional in the current markup. */
const SENTENCE_RE = /<span class="transcript-sentence[^"]*"([^>]*)>([\s\S]*?)<\/span>/g

/** Audio offset attributes on a sentence span, when the page still carries them. */
const START_SEC_RE = /\bdata-start-sec="([\d.]+)"/
const END_SEC_RE = /\bdata-end-sec="([\d.]+)"/

/** Strip tags and decode entities from a fragment of HTML. */
function text(html) {
  return decodeEntities(String(html ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** Settings for one request, resolved from the plugin config. */
function settings(config) {
  const conf = config?.earningsCall ?? {}
  const download = config?.download ?? {}
  return {
    baseUrl: String(conf.baseUrl ?? 'https://stockanalysis.com').replace(/\/+$/, ''),
    searchPath: String(conf.searchPath ?? '/api/search'),
    timeoutMs: Number(conf.timeoutMs) > 0 ? Number(conf.timeoutMs) : 30000,
    retries: Number(conf.retries) >= 0 ? Number(conf.retries) : 2,
    retryDelayMs: Number(conf.retryDelayMs) > 0 ? Number(conf.retryDelayMs) : Number(download.retryDelayMs) || 1200,
    userAgent: String(conf.userAgent ?? download.userAgent ?? '')
  }
}

/**
 * Issue a GET with the configured timeout and user agent.
 *
 * Client errors (4xx other than 429) are permanent and surface immediately;
 * network faults and 5xx are retried up to `earningsCall.retries` times.
 */
async function get(config, url) {
  const { timeoutMs, userAgent, retries, retryDelayMs } = settings(config)
  const headers = userAgent ? { 'user-agent': userAgent } : {}
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fetchText(url, { timeoutMs, headers })
    } catch (err) {
      const status = Number(err?.status)
      const permanent = status >= 400 && status < 500 && status !== 429
      if (permanent || attempt >= retries) throw err
      await sleep(retryDelayMs)
    }
  }
}

/**
 * Search stockanalysis listings for a ticker or company name.
 * @returns {Promise<Array<{id:string, s:string, n:string}>>}
 */
async function search(config, term) {
  const { baseUrl, searchPath } = settings(config)
  const { text: body } = await get(config, `${baseUrl}${searchPath}?q=${encodeURIComponent(term)}`)
  const parsed = JSON.parse(body)
  return Array.isArray(parsed?.data) ? parsed.data : []
}

/** Turn a stockanalysis listing id into its page path and display label. */
function listingOf(candidate) {
  const id = String(candidate.id ?? '')
  if (id.includes('-')) {
    const [exchange, code] = [id.slice(0, id.indexOf('-')), id.slice(id.indexOf('-') + 1)]
    return { id, name: String(candidate.n ?? ''), path: `quote/${exchange.toLowerCase()}/${code}`, label: `${exchange}:${code}` }
  }
  return { id, name: String(candidate.n ?? ''), path: `stocks/${id.toLowerCase()}`, label: id.toUpperCase() }
}

/** Read one transcripts index page into a normalized quarter list (may be empty). */
async function readIndex(config, listing) {
  const { baseUrl } = settings(config)
  const url = `${baseUrl}/${listing.path}/transcripts/`
  let body = ''
  try {
    body = (await get(config, url)).text
  } catch (err) {
    if (Number(err?.status) === 404) return { url, quarters: [] }
    throw err
  }
  const rows = [...String(body).matchAll(INDEX_LINK_RE)].map((m) => ({
    url: `${baseUrl}${m[1].startsWith('/') ? '' : '/'}${m[1]}`,
    transcriptId: m[2],
    quarter: Number(m[3]),
    year: Number(m[4])
  }))
  const unique = [...new Map(rows.map((r) => [`${r.year}Q${r.quarter}`, r])).values()]
  unique.sort((a, b) => b.year - a.year || b.quarter - a.quarter)
  return { url, quarters: unique }
}

/**
 * Candidate search terms for a ticker.
 *
 * stockanalysis keys HK listings on the 4-digit code (HKG-0700) while this
 * plugin normalizes to the 5-digit form (00700), so the leading zero has to be
 * tried both ways. CN 6-digit codes and US letters are searched as-is.
 * @param {string} ticker
 */
function searchTerms(ticker) {
  const terms = [ticker]
  if (/^\d{5}$/.test(ticker)) terms.push(ticker.slice(1))
  if (/^\d{4}$/.test(ticker)) terms.push(`0${ticker}`)
  return [...new Set(terms)]
}

/**
 * Resolve a ticker to its stockanalysis transcripts index.
 *
 * A ticker is searched by code (plus its HK zero variants), then by the primary
 * listing's company name — China ADRs often only carry transcripts on their HK
 * or secondary listing page. Candidates are tried in order until one yields
 * links.
 * @param {any} config
 * @param {string} ticker Bare ticker, e.g. TCOM / 00700 / 600519.
 */
export async function listTranscripts(config, ticker) {
  const bare = String(ticker ?? '').trim().toUpperCase()
  if (!bare) throw new Error('ticker is required')
  const byCode = []
  for (const term of searchTerms(bare)) byCode.push(...(await search(config, term)))
  const unique = [...new Map(byCode.map((d) => [d.id, d])).values()]
  if (!unique.length) return { ticker: bare, listing: null, indexUrl: null, quarters: [], message: `${bare}：stockanalysis 未收录该代码` }
  const code = bare.replace(/^0+(?=\d)/, '')
  const primary =
    unique.find((d) => String(d.s ?? '').toUpperCase() === bare) ??
    unique.find((d) => new RegExp(`-0*${code}$`).test(String(d.id ?? ''))) ??
    unique[0]
  let byName = []
  if (primary?.n) {
    try {
      byName = await search(config, primary.n)
    } catch {
      byName = []
    }
  }
  const pool = [...byCode, ...byName]
  const sameName = pool.filter((d) => d?.n && d.n === primary.n)
  const ordered = [...new Map([primary, ...sameName, ...pool].map((d) => [d.id, d])).values()]

  for (const candidate of ordered) {
    const listing = listingOf(candidate)
    const index = await readIndex(config, listing)
    if (index.quarters.length) {
      return { ticker: bare, listing, indexUrl: index.url, quarters: index.quarters }
    }
  }
  return { ticker: bare, listing: null, indexUrl: null, quarters: [], message: `${bare}：stockanalysis 无电话会逐字稿索引` }
}

/**
 * Read one transcript detail page into speaker turns.
 * Each turn keeps its sentences so callers can render timestamps without
 * re-parsing; audio offsets are null on pages that no longer publish them.
 * @param {any} config
 * @param {string} url Transcript detail page URL.
 */
export async function fetchTranscript(config, url) {
  const { text: html } = await get(config, url)
  const page = String(html)
  const title = text((page.match(/<title>([^<]*)<\/title>/) ?? [])[1] ?? '')
  const heading = page.match(/<h1 class="mb-0 text-2xl font-bold">([^<]*)<\/h1>\s*<p class="[^"]*text-faded">([^<]*)<\/p>/)
  const headingText = text(heading?.[1] ?? '')
  const callDate = text(heading?.[2] ?? '')
  const quarterMatch = headingText.match(/Q([1-4])\s*(\d{4})/i)
  const panelAt = page.indexOf('id="transcript-panel-full"')
  const panel = panelAt >= 0 ? page.slice(panelAt) : page

  // Speaker blocks start at each speaker marker and run until the next one.
  const marks = [...panel.matchAll(SPEAKER_MARK_RE)].map((m) => m.index + m[0].length)
  const turns = []
  for (let i = 0; i < marks.length; i += 1) {
    const start = marks[i]
    const end = i + 1 < marks.length ? marks[i + 1] - '<div class="text-lg font-bold text-default md:text-xl">'.length : panel.length
    const block = panel.slice(start, end)
    const close = block.indexOf('</div>')
    const speaker = text(close >= 0 ? block.slice(0, close) : block.slice(0, 120))
    const sentences = [...block.matchAll(SENTENCE_RE)]
      .map((s) => {
        const attrs = s[1] ?? ''
        const start = attrs.match(START_SEC_RE)
        const end = attrs.match(END_SEC_RE)
        const sentence = { text: text(s[2]) }
        if (start) sentence.startSec = Number(start[1])
        if (end) sentence.endSec = Number(end[1])
        return sentence
      })
      .filter((s) => s.text)
    if (!sentences.length) continue
    // Offsets are optional: pages without audio keep the sentence text but
    // report no start/end instead of inventing `00:00`.
    const timed = sentences.filter((s) => Number.isFinite(s.startSec))
    const lastEnd = sentences.filter((s) => Number.isFinite(s.endSec)).pop()
    turns.push({
      speaker,
      startSec: timed.length ? timed[0].startSec : null,
      endSec: lastEnd ? lastEnd.endSec : null,
      text: sentences.map((s) => s.text).join(' '),
      sentences
    })
  }
  return {
    url,
    title,
    heading: headingText,
    callDate,
    year: quarterMatch ? Number(quarterMatch[2]) : null,
    quarter: quarterMatch ? Number(quarterMatch[1]) : null,
    turns,
    wordCount: turns.reduce((sum, t) => sum + t.text.split(/\s+/).filter(Boolean).length, 0)
  }
}
