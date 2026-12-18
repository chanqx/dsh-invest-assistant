/**
 * L3 earnings-call domain service.
 *
 * Owns the "which call transcripts do we already have on disk, and fetch the
 * ones we do not" contract for one ticker. Read-only lookups never hit the
 * network; `build` / `forceBuild` are the only entry points that fetch.
 *
 * Storage layout (one Markdown document per quarter, plus its translated sibling):
 *   {workspace}/earnings-call/<TICKER>/<YYYY>-Q<N>.md      English source
 *   {workspace}/earnings-call/<TICKER>/<YYYY>-Q<N>.zh.md   bilingual copy
 *
 * The Markdown file is the stored document format, so the serializer below is
 * storage serialization, not a presentation view. Market routing and HTML
 * parsing live in the L4 gateway (`lib/infra/stockanalysis/transcripts.js`);
 * the translator itself is injected by the caller, so this layer never reaches
 * for a provider or a credential.
 * @module lib/domain/earningsCall/service
 */
import fs from 'node:fs'
import path from 'node:path'
import { earningsCallDir, normalizeTicker, parsePeriod, periodSortKey, sleep, writeTextAtomic } from '../../infra/base/util.js'
import { fetchTranscript, listTranscripts } from '../../infra/stockanalysis/transcripts.js'
import { splitText } from '../../infra/translate/llm.js'

/** Stored transcript file name: 2026-Q3.md */
const FILE_RE = /^(\d{4})-Q([1-4])\.md$/i

/** A speaker line inside the stored Markdown: `**Name** `[mm:ss]`` */
const TURN_RE = /^\*\*(.+?)\*\* `\[(\d{1,2}):([0-5]\d)\]`$/

/** A speaker line without audio offsets (pages that no longer carry timestamps). */
const TURN_UNTIMED_RE = /^\*\*([^*]+?)\*\*$/

/** `**Name（中译）**` opens a translated block, not a new speaker turn. */
const TRANSLATED_LABEL_RE = /（[^）]+）$/

/** Build the canonical file name for a quarter. */
function fileNameFor(year, quarter) {
  return `${year}-Q${quarter}.md`
}

/** File name of the translated sibling: 2026-Q3.zh.md */
function translatedFileNameFor(year, quarter, lang) {
  return `${year}-Q${quarter}.${lang}.md`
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
  if (!transcript.turns.some((turn) => Number.isFinite(turn.startSec))) {
    lines.push('- 时间戳：源页面未提供')
  }
  lines.push('')
  for (const section of splitSections(transcript.turns)) {
    if (!section.turns.length) continue
    lines.push(`## ${section.title}`)
    lines.push('')
    for (const turn of section.turns) {
      lines.push(
        Number.isFinite(turn.startSec)
          ? `**${turn.speaker}** \`[${stamp(turn.startSec)}]\``
          : `**${turn.speaker}**`
      )
      lines.push('')
      lines.push(turn.text)
      lines.push('')
    }
  }
  return lines.join('\n').trimEnd() + '\n'
}

/**
 * Parse a stored transcript document back into sections and turns.
 *
 * The bilingual renderer works from the file on disk rather than from the fetch
 * result, so translating an already-downloaded quarter needs no network access
 * to the source and no re-fetch of a transcript we already trust.
 * @param {string} markdown
 * @returns {{head:string[], sections:{title:string, turns:{speaker:string, time:string, text:string}[]}[]}}
 */
export function parseStoredMarkdown(markdown) {
  const lines = String(markdown ?? '').split('\n')
  const head = []
  const sections = []
  let index = 0
  while (index < lines.length && !lines[index].startsWith('## ')) head.push(lines[index++])
  let section = null
  let turn = null
  const closeTurn = () => {
    if (turn && section) {
      turn.text = turn.lines.join('\n').trim()
      delete turn.lines
      section.turns.push(turn)
    }
    turn = null
  }
  for (; index < lines.length; index++) {
    const line = lines[index]
    const heading = line.match(/^##\s+(.+)$/)
    if (heading && !TURN_RE.test(line)) {
      closeTurn()
      section = { title: heading[1].trim(), turns: [] }
      sections.push(section)
      continue
    }
    const untimed = line.match(TURN_UNTIMED_RE)
    const match = line.match(TURN_RE) ?? (untimed && !TRANSLATED_LABEL_RE.test(untimed[1]) ? untimed : null)
    if (match) {
      closeTurn()
      if (!section) {
        section = { title: '正文', turns: [] }
        sections.push(section)
      }
      turn = {
        speaker: match[1],
        time: match[2] ? `${match[2]}:${match[3]}` : null,
        lines: []
      }
      continue
    }
    if (turn) turn.lines.push(line)
  }
  closeTurn()
  return { head, sections }
}

/**
 * Render the bilingual document: English turn, then its translation.
 * @param {ReturnType<typeof parseStoredMarkdown>} parsed
 * @param {{lang:string, translations:string[], source:string}} options
 *   `translations` is indexed against the flattened turn order.
 */
export function toTranslatedMarkdown(parsed, options) {
  const label = options.lang === 'zh' ? '中译' : options.lang
  const lines = [...parsed.head]
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  lines.push('')
  lines.push(`> 中英对照版本：每轮发言先列英文原文，再列${label}文；${options.source}`)
  lines.push('')
  let cursor = 0
  for (const section of parsed.sections) {
    lines.push(`## ${section.title}`)
    lines.push('')
    for (const turn of section.turns) {
      const zh = options.translations[cursor++]
      lines.push(turn.time ? `**${turn.speaker}** \`[${turn.time}]\`` : `**${turn.speaker}**`)
      lines.push('')
      lines.push(turn.text)
      lines.push('')
      lines.push(`**${turn.speaker}（${label}）**`)
      lines.push('')
      lines.push(zh ?? '')
      lines.push('')
    }
  }
  lines.push('---')
  lines.push('')
  lines.push(`*${label}文由 AI 生成，仅供参考；引用请以英文原文为准。*`)
  return lines.join('\n').trimEnd() + '\n'
}

/** Run `worker` over `items` with a fixed in-flight limit, preserving order. */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length || 1) }, async () => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * Translate one stored transcript into its bilingual sibling file.
 *
 * Chunks every turn, translates them with bounded concurrency, then writes
 * `<YYYY>-Q<N>.<lang>.md` next to the English source. A chunk that fails keeps
 * its English text in place of a translation and is reported in `failures`, so a
 * partial document is still usable.
 * @param {any} config
 * @param {{file:string, period:string, ticker:string}} target
 * @param {{translate:(text:string)=>Promise<string>, lang?:string, concurrency?:number,
 *          chunkChars?:number, maxRetries?:number, force?:boolean}} options
 */
export async function translateStored(config, target, options = {}) {
  const lang = String(options.lang ?? config?.earningsCall?.translate?.lang ?? 'zh')
  const settings = { ...(config?.earningsCall?.translate ?? {}), ...options }
  const source = fs.readFileSync(target.file, 'utf8')
  const parsed = parseStoredMarkdown(source)
  const turns = parsed.sections.flatMap((s) => s.turns)
  if (!turns.length) throw new Error('逐字稿没有可翻译的发言轮次')
  const outFile = path.join(path.dirname(target.file), path.basename(target.file).replace(/\.md$/i, `.${lang}.md`))
  const chunkChars = Number(settings.chunkChars) || 3500
  const concurrency = Number(settings.concurrency) || 4
  const maxRetries = Number(settings.maxRetries) || 0
  const failures = []
  // One task per (turn, chunk) pair; a short turn is a single task.
  const tasks = []
  turns.forEach((turn, turnIndex) => {
    splitText(turn.text, chunkChars).forEach((chunk, chunkIndex) => {
      tasks.push({ turnIndex, chunkIndex, chunk })
    })
  })
  const translated = await mapLimit(tasks, concurrency, async (task) => {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await settings.translate(task.chunk)
      } catch (err) {
        if (attempt === maxRetries) {
          failures.push({ period: target.period, turn: task.turnIndex + 1, reason: String(err?.message ?? err) })
          return task.chunk
        }
        await sleep(Math.min(4000, 600 * (attempt + 1)))
      }
    }
    return task.chunk
  })
  const byTurn = new Map()
  tasks.forEach((task, index) => {
    const list = byTurn.get(task.turnIndex) ?? []
    list[task.chunkIndex] = translated[index]
    byTurn.set(task.turnIndex, list)
  })
  const translations = turns.map((_, index) => (byTurn.get(index) ?? []).join('\n\n'))
  const doc = toTranslatedMarkdown(parsed, {
    lang,
    translations,
    source: `译文引擎：${settings.engine ?? config?.llm?.model ?? 'LLM'}；共 ${turns.length} 轮 / ${tasks.length} 段`
  })
  writeTextAtomic(outFile, doc)
  return {
    period: target.period,
    file: outFile,
    lang,
    turns: turns.length,
    chunks: tasks.length,
    translations: translations.filter(Boolean).length,
    failures,
    success: failures.length === 0
  }
}

/**
 * Translate a stored quarter if the sibling does not exist yet.
 * Idempotent: the presence of `<YYYY>-Q<N>.<lang>.md` short-circuits the work,
 * which is what makes "build then translate" cheap on a second request.
 * @param {any} config
 * @param {string} inputTicker
 * @param {string} period
 * @param {{translate?:(text:string)=>Promise<string>, lang?:string, force?:boolean} &
 *          Parameters<typeof translateStored>[2]} [options]
 */
export async function ensureTranslated(config, inputTicker, period, options = {}) {
  const { ticker } = normalizeTicker(inputTicker)
  const label = parsePeriod(period)?.label ?? String(period)
  const match = String(label).match(/^(\d{4})Q([1-4])$/i)
  if (!match) throw new Error(`无法识别的季度：${period}`)
  const lang = String(options.lang ?? config?.earningsCall?.translate?.lang ?? 'zh')
  const dir = earningsCallDir(config.paths, ticker)
  const source = path.join(dir, fileNameFor(match[1], match[2]))
  if (!fs.existsSync(source)) throw new Error(`${label} 还没有英文纪要，请先构建`)
  const outFile = path.join(dir, translatedFileNameFor(match[1], match[2], lang))
  if (!options.force && fs.existsSync(outFile)) {
    return {
      period: label,
      file: outFile,
      lang,
      cached: true,
      turns: 0,
      chunks: 0,
      translations: 0,
      failures: [],
      success: true,
      message: `${ticker} ${label}：已有 ${lang} 译文，直接复用`
    }
  }
  if (typeof options.translate !== 'function') throw new Error('翻译引擎未配置：请在 config 中提供 llm（baseUrl / model / apiKey）')
  const result = await translateStored(config, { file: source, period: label, ticker }, options)
  return { ...result, cached: false }
}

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
