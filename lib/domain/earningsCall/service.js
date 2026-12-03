/**
 * L3 earnings-call domain service.
 *
 * Owns the "which call transcripts do we already have on disk, and fetch the
 * ones we do not" contract for one ticker. Read-only lookups never hit the
 * network; `build` / `forceBuild` are the only entry points that fetch.
 *
 * Storage layout (one Markdown document per quarter):
 *   {workspace}/earnings-call/<TICKER>/<YYYY>-Q<N>.md
 *
 * The Markdown file is the stored document format, so the serializer below is
 * storage serialization, not a presentation view. Market routing and HTML
 * parsing live in the L4 gateway (`lib/infra/stockanalysis/transcripts.js`).
 * @module lib/domain/earningsCall/service
 */
import fs from 'node:fs'
import path from 'node:path'
import { earningsCallDir, normalizeTicker, parsePeriod, periodSortKey, sleep, writeTextAtomic } from '../../infra/base/util.js'
import { fetchTranscript, listTranscripts } from '../../infra/stockanalysis/transcripts.js'

/** Stored transcript file name: 2026-Q3.md */
const FILE_RE = /^(\d{4})-Q([1-4])\.md$/i

/** Build the canonical file name for a quarter. */
function fileNameFor(year, quarter) {
  return `${year}-Q${quarter}.md`
}

/** Parse a stored file name into a period label, or null. */
function periodOfFile(name) {
  const m = String(name).match(FILE_RE)
  return m ? `${m[1]}Q${m[2]}` : null
}

/** mm:ss for a second offset. */
function stamp(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

/** Split turns into the prepared-remarks and Q&A sections. */
function splitSections(turns) {
  const marker = /(open the line for questions|first question (?:comes )?from|question-and-answer session is now open|compile the Q&A roster)/i
  let cut = -1
  turns.forEach((turn, i) => {
    if (cut < 0 && i > 1 && marker.test(turn.text)) cut = i
  })
  // The turn that hands over to the operator ("please open the line for
  // questions") still belongs to the prepared remarks when the operator speaks next.
  if (cut > 0 && /operator/i.test(turns[cut + 1]?.speaker ?? '')) cut += 1
  if (cut < 0) return [{ title: '业绩陈述', turns }]
  return [
    { title: '业绩陈述', turns: turns.slice(0, cut) },
    { title: '问答', turns: turns.slice(cut) }
  ]
}

/**
 * Serialize one transcript into its stored Markdown document.
 * @param {{title:string, heading:string, callDate:string, year:number, quarter:number, turns:any[]}} transcript
 * @param {{ticker:string, url:string, source:string}} meta
 */
export function toMarkdown(transcript, meta) {
  const lines = []
  const period = `${transcript.year}Q${transcript.quarter}`
  lines.push(`# ${meta.ticker} ${period} 电话会纪要`)
  lines.push('')
  lines.push(`- 数据源：${meta.source}`)
  lines.push(`- 来源：${meta.url}`)
  lines.push(`- 季度：${period}`)
  if (transcript.callDate) lines.push(`- 会议日期：${transcript.callDate}`)
  lines.push(`- 说话人轮次：${transcript.turns.length}`)
  lines.push(`- 词数：${transcript.wordCount}`)
  lines.push('')
  for (const section of splitSections(transcript.turns)) {
    if (!section.turns.length) continue
    lines.push(`## ${section.title}`)
    lines.push('')
    for (const turn of section.turns) {
      lines.push(`**${turn.speaker}** \`[${stamp(turn.startSec)}]\``)
      lines.push('')
      lines.push(turn.text)
      lines.push('')
    }
  }
  return lines.join('\n').trimEnd() + '\n'
}

/**
 * List the transcripts already stored for a ticker, newest quarter first.
 * Pure read: never fetches.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{period?:string}} [options]
 */
export function query(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const dir = earningsCallDir(config.paths, ticker)
  const want = options.period ? (parsePeriod(options.period)?.label ?? String(options.period)) : null
  const files = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .filter((name) => FILE_RE.test(name))
    .map((name) => {
      const period = periodOfFile(name)
      const file = path.join(dir, name)
      return { name, file, period, bytes: fs.statSync(file).size }
    })
    .filter((f) => (want ? f.period === want : true))
    .sort((a, b) => periodSortKey(b.period ?? '') - periodSortKey(a.period ?? '') || a.name.localeCompare(b.name))
  return {
    ticker,
    market,
    dir,
    files,
    fileCount: files.length,
    periods: files.map((f) => f.period),
    message: files.length
      ? `${ticker}：本地已有 ${files.length} 份电话会纪要（${files.map((f) => f.period).join('、')}）`
      : `${ticker}：${dir} 下没有电话会纪要`
  }
}

/** Parse a period filter (array or comma/space separated string) into labels. */
function periodFilter(periods) {
  if (!periods) return []
  const list = Array.isArray(periods) ? periods : String(periods).split(/[,，\s]+/)
  return list.map((p) => String(p).trim()).filter(Boolean).map((p) => parsePeriod(p)?.label ?? p.toUpperCase())
}

/**
 * Select the quarters to build from the index listing.
 * Explicit `periods` wins; then a `startPeriod`/`endPeriod` window; the default
 * is the newest `<earningsCall.defaultPeriods>` quarters.
 */
function selectQuarters(quarters, config, options) {
  const max = Number(config?.earningsCall?.maxPeriods) || 0
  const cap = (list) => (max > 0 ? list.slice(0, max) : list)
  const wanted = periodFilter(options.periods)
  if (wanted.length) {
    const byPeriod = new Map(quarters.map((q) => [`${q.year}Q${q.quarter}`, q]))
    return cap(wanted.map((p) => byPeriod.get(p)).filter(Boolean))
  }
  const startKey = periodSortKey(parsePeriod(options.startPeriod)?.label ?? '')
  const endKey = periodSortKey(parsePeriod(options.endPeriod)?.label ?? '')
  if (Number.isFinite(startKey) || Number.isFinite(endKey)) {
    return cap(
      quarters.filter((q) => {
        const key = q.year * 10 + q.quarter
        if (Number.isFinite(startKey) && key < startKey) return false
        if (Number.isFinite(endKey) && key > endKey) return false
        return true
      })
    )
  }
  const limit = Number(config?.earningsCall?.defaultPeriods) || 0
  return cap(limit > 0 ? quarters.slice(0, limit) : quarters)
}

/**
 * Fetch and store the missing transcripts for a ticker.
 *
 * Contract: query first and only build what is absent. `force` re-fetches every
 * quarter inside the requested window. Never throws for a source-side miss — the
 * report carries `success:false` plus per-quarter failures instead.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{periods?:string|string[], startPeriod?:string, endPeriod?:string, force?:boolean,
 *          list?:Function, fetch?:Function}} [options]
 *   `list` / `fetch` are injection points for tests; production leaves them unset.
 */
export async function build(config, inputTicker, options = {}) {
  const warnings = []
  try {
    const existing = query(config, inputTicker, {})
    const listed = options.list ? await options.list(inputTicker) : await listTranscripts(config, inputTicker)
    const quarters = Array.isArray(listed?.quarters) ? listed.quarters : []
    if (!quarters.length) {
      return {
        ...existing,
        success: false,
        built: [],
        skipped: [],
        failures: [],
        warnings,
        message: existing.message + '；' + (listed?.message ?? `${existing.ticker}：数据源没有可用的逐字稿`)
      }
    }
    const targets = selectQuarters(quarters, config, options)
    const have = new Set(existing.periods)
    const todo = options.force === true ? targets : targets.filter((q) => !have.has(`${q.year}Q${q.quarter}`))
    const skipped = targets.filter((q) => !todo.includes(q))
    if (!todo.length) {
      return {
        ...existing,
        success: true,
        skippedBuild: true,
        built: [],
        skipped: skipped.map((q) => `${q.year}Q${q.quarter}`),
        failures: [],
        warnings,
        message: `${existing.ticker}：目标区间内 ${targets.length} 份纪要已存在，跳过构建`
      }
    }
    const dir = existing.dir
    fs.mkdirSync(dir, { recursive: true })
    const fetchOne = options.fetch ?? ((url) => fetchTranscript(config, url))
    const interval = Number(config?.earningsCall?.requestIntervalMs) || 0
    const built = []
    const failures = []
    for (const [index, quarter] of todo.entries()) {
      const period = `${quarter.year}Q${quarter.quarter}`
      if (index > 0 && interval > 0) await sleep(interval)
      try {
        const transcript = await fetchOne(quarter.url)
        if (!transcript?.turns?.length) throw new Error('逐字稿正文为空')
        const minWords = Number(config?.earningsCall?.minWords) || 0
        if (minWords > 0 && transcript.wordCount < minWords) throw new Error(`正文仅 ${transcript.wordCount} 词，疑似不完整`)
        const meta = {
          ticker: existing.ticker,
          url: quarter.url,
          source: String(config?.earningsCall?.source ?? 'stockanalysis')
        }
        const doc = toMarkdown(
          { ...transcript, year: transcript.year ?? quarter.year, quarter: transcript.quarter ?? quarter.quarter },
          meta
        )
        const file = path.join(dir, fileNameFor(quarter.year, quarter.quarter))
        writeTextAtomic(file, doc)
        built.push({ period, file, wordCount: transcript.wordCount, turns: transcript.turns.length })
      } catch (err) {
        const reason = String(err?.message ?? err)
        failures.push({ period, url: quarter.url, reason })
        warnings.push(`${period} 抓取失败：${reason}`)
      }
    }
    const after = query(config, inputTicker, {})
    const ok = failures.length === 0
    return {
      ...after,
      success: ok,
      built,
      skipped: skipped.map((q) => `${q.year}Q${q.quarter}`),
      failures,
      warnings,
      message:
        `${after.ticker}：新增 ${built.length} 份纪要，本地共 ${after.fileCount} 份` +
        (failures.length ? `；${failures.length} 份失败` : '')
    }
  } catch (err) {
    const message = String(err?.message ?? err)
    warnings.push(message)
    return {
      ticker: String(inputTicker ?? '').toUpperCase(),
      dir: config?.paths ? earningsCallDir(config.paths, String(inputTicker ?? '').toUpperCase()) : null,
      files: [],
      fileCount: 0,
      periods: [],
      success: false,
      built: [],
      skipped: [],
      failures: [{ period: null, url: null, reason: message }],
      warnings,
      message: `${String(inputTicker ?? '').toUpperCase()} 电话会纪要构建失败：${message}`
    }
  }
}

/**
 * Force a rebuild bounded by an explicit period range. A range is mandatory so a
 * caller cannot accidentally re-fetch the whole history.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{startPeriod?:string, endPeriod?:string, periods?:string|string[], list?:Function, fetch?:Function}} [options]
 */
export async function forceBuild(config, inputTicker, options = {}) {
  if (!options.startPeriod && !options.endPeriod) {
    throw new Error('forceBuild requires an explicit period range (startPeriod / endPeriod)')
  }
  return build(config, inputTicker, { ...options, force: true })
}
