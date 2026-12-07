/**
 * L3 filing QA domain service: local glob/grep retrieval with sentence-boundary
 * expansion and optional LLM synthesis (OpenAI-compatible). Deterministic
 * fallback returns ranked snippets with [Cn] citations. Filing discovery and
 * download are delegated to the filing domain service.
 * @module lib/domain/filingQa/service
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { htmlToText } from '../../infra/base/html.js'
import { fetchText, filingDir, isFile, parsePeriod, writeTextAtomic } from '../../infra/base/util.js'
import { extractPdfText } from '../../infra/pdf/text.js'
import { download as downloadFilings, query as queryFilings } from '../filing/service.js'

const SYNONYMS = {
  buyback: ['回购', '回購', 'share repurchase', 'share buyback', 'repurchase of shares', 'treasury stock'],
  dividend: ['分红', '派息', '派付股息', 'dividends paid', 'dividend payment'],
  capex: ['资本开支', '資本開支', 'capital expenditure', 'capex'],
  sbc: ['股份支付', '股权激励', 'share-based compensation', 'sbc']
}
const STOPWORDS = new Set([
  '的',
  '了',
  '和',
  '与',
  '在',
  '是',
  '多少',
  '什么',
  '怎么',
  '如何',
  '请问',
  '帮我',
  '最近',
  '最新',
  'the',
  'a',
  'of',
  'for',
  'to',
  'in',
  'on',
  'is',
  'are',
  'how',
  'what',
  'did',
  'does'
])

/**
 * filing_kb_qa(question, ticker?, period?, top_k?)
 * @param {import('../../infra/base/config.js').InvestConfig} config
 * @param {string} question
 * @param {{ticker?:string, period?:string, top_k?:number, store?:any}} [options]
 */
export async function filingQa(config, question, options = {}) {
  const warnings = []
  const topK = Number(options.top_k ?? config.query.qaTopK ?? 10)
  let ticker = options.ticker ? String(options.ticker).toUpperCase() : null
  if (!ticker) ticker = detectTicker(question)
  const period = options.period ?? detectPeriod(question)
  if (!ticker) {
    return {
      answer: '未检索到：无法从问题中确定股票代码，请用 ticker 参数指定。',
      citations: [],
      snippets: [],
      found: false
    }
  }
  let files = listFilingFiles(config, ticker)
  if (files.length === 0 && options.download === true) {
    const report = await downloadFilings(config, ticker, {})
    warnings.push(...(report.warnings ?? []))
    files = listFilingFiles(config, ticker)
  }
  if (files.length === 0) {
    return {
      answer: `未检索到：${filingDir(config.paths, ticker)} 下没有 ${ticker} 的财报文件，请先下载。`,
      citations: [],
      snippets: [],
      found: false
    }
  }
  const keywords = extractKeywords(question)
  const candidates = []
  for (const file of files) {
    if (period && !fileMatchesPeriod(path.basename(file), period)) continue
    try {
      const lines = await readTextLines(config, file)
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        const lower = line.toLowerCase()
        let score = 0
        const hits = []
        for (const kw of keywords) {
          if (lower.includes(kw.toLowerCase())) {
            score += kw.length >= 4 ? 2 : 1
            hits.push(kw)
          }
        }
        if (score === 0) continue
        if (/\d[\d,.]*\s*(百万| billion| million|亿|元|\$)/i.test(line)) score += 1
        const start = Math.max(0, i - 5)
        const end = Math.min(lines.length, i + 7)
        const context = lines.slice(start, end).join('\n')
        candidates.push({ file, line: i + 1, score, hits, text: context.slice(0, 1000) })
      }
    } catch (err) {
      warnings.push(`读取 ${path.basename(file)} 失败: ${String(err?.message ?? err)}`)
    }
  }
  candidates.sort((a, b) => b.score - a.score)
  const snippets = candidates.slice(0, topK).map((c, index) => ({
    citation: `C${index + 1}`,
    file: path.basename(c.file),
    line: c.line,
    score: c.score,
    text: c.text
  }))
  if (snippets.length === 0) {
    return {
      answer: '未检索到相关片段（可尝试调整关键词或期间）。',
      citations: [],
      snippets: [],
      found: false,
      warnings
    }
  }
  // Optional LLM synthesis.
  if (config.llm?.baseUrl) {
    try {
      const answer = await synthesize(question, snippets, config.llm)
      return { answer, citations: snippets.map((s) => s.citation), snippets, found: true, warnings }
    } catch (err) {
      warnings.push(`LLM 合成失败，降级为片段列表: ${String(err?.message ?? err)}`)
    }
  }
  const lines = ['未配置 LLM（或合成失败），以下为检索到的相关片段：']
  for (const s of snippets) lines.push(`[${s.citation}] ${s.file}:L${s.line} (score ${s.score})\n${s.text}`)
  return { answer: lines.join('\n\n'), citations: snippets.map((s) => s.citation), snippets, found: true, warnings }
}

/** Extract keywords from a question, expanding with the synonym dictionary. */
export function extractKeywords(question) {
  const cleaned = String(question ?? '')
    .replace(/[?？。，,、,.!！]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOPWORDS.has(w.toLowerCase()))
  const words = new Set(cleaned)
  const lower = String(question ?? '').toLowerCase()
  for (const [key, synonyms] of Object.entries(SYNONYMS)) {
    if (lower.includes(key) || synonyms.some((s) => lower.includes(s.toLowerCase()))) {
      for (const s of synonyms) words.add(s)
    }
  }
  // Chinese questions are not space-separated; also add 2-4 char slices around known terms.
  for (const term of ['回购', '分红', '派息', '资本开支', '毛利率', '净利润', '收入']) {
    if (lower.includes(term)) words.add(term)
  }
  return [...words].sort((a, b) => b.length - a.length)
}

function detectTicker(question) {
  const m = String(question ?? '').match(/\b([A-Z]{1,5}|\d{5,6})\b/)
  return m ? m[1].toUpperCase() : null
}

function detectPeriod(question) {
  const m = String(question ?? '').match(/(\d{4})\s*(?:年|FY)?\s*(Q[1-4]|第[一二三四]季度|H1|半年)/i)
  if (!m) return null
  const q = m[2].toUpperCase().replace('第', '').replace('季度', '')
  const map = { 一: 1, 二: 2, 三: 3, 四: 4 }
  const quarter = map[q] ?? Number(q.replace('Q', '').replace('H', '')) ?? 1
  return `${m[1]}Q${quarter}`
}

function fileMatchesPeriod(fileName, period) {
  const p = parsePeriod(period)
  if (!p) return true
  const name = fileName.toUpperCase()
  if (p.fy && /ANNUAL|10-K|20-F/.test(name)) return true
  return name.includes(String(p.year)) || name.includes(String(p.year - 1))
}

/**
 * Read a filing as text lines, using an on-disk cache.
 * Empty / stale (0-byte) cache entries are treated as misses so a previously
 * failed extraction does not poison every later request.
 */
export async function readTextLines(config, file) {
  // Hash the whole path: a truncated encoding makes two filings under a long
  // workspace path share one cache entry, and every later read then returns the
  // text of whichever file was cached first.
  const key = createHash('sha256').update(file).digest('hex')
  const cacheFile = path.join(config.paths.textCache, key + '.txt')
  if (isFile(cacheFile)) {
    const cached = fs.readFileSync(cacheFile, 'utf8')
    if (cached.trim()) return cached.split(/\r?\n/)
  }
  let text
  if (/\.html?$/i.test(file)) text = htmlToText(fs.readFileSync(file, 'utf8'))
  else if (/\.pdf$/i.test(file)) {
    // Preferred: an explicit pdftotext-style command from config.
    if (config.sources.pdfTextCommand) {
      try {
        const { execFileSync } = await import('node:child_process')
        text = execFileSync(config.sources.pdfTextCommand, ['-layout', file, '-'], { encoding: 'utf8', timeout: 60000 })
      } catch {
        text = ''
      }
    }
    // Fallback: discover a Python interpreter with a PDF library and extract.
    if (!text?.trim()) {
      const result = await extractPdfText({ config, file })
      text = result.text
    }
  } else text = fs.readFileSync(file, 'utf8')
  const lines = String(text ?? '').split(/\r?\n/)
  // Only cache a non-empty extraction; an empty result is not worth reusing.
  if (text?.trim()) writeTextAtomic(cacheFile, lines.join('\n'))
  return lines
}

async function synthesize(question, snippets, llm) {
  const prompt = [
    '你只能依据下面的财报片段回答问题。每个关键事实后用 [Cn] 标注引用编号。',
    '如果片段中没有披露该事实，回答“未披露”，不要推测或编造。',
    '',
    '问题：' + question,
    '',
    ...snippets.map((s) => `[${s.citation}] ${s.file}:L${s.line}\n${s.text}`)
  ].join('\n')
  const res = await fetchText(llm.baseUrl.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${llm.apiKey}` },
    body: JSON.stringify({ model: llm.model, messages: [{ role: 'user', content: prompt }], temperature: 0 }),
    timeoutMs: llm.timeoutMs ?? 60000
  })
  const data = JSON.parse(res.text)
  return data?.choices?.[0]?.message?.content ?? JSON.stringify(data).slice(0, 1000)
}

/**
 * Filing documents usable as QA sources (text-bearing only: PDF / HTML).
 * Delegates discovery to the filing domain so there is one source of truth for
 * "which filings do we have".
 */
function listFilingFiles(config, ticker) {
  return queryFilings(config, ticker)
    .files.map((f) => f.file)
    .filter((file) => /\.(pdf|html?)$/i.test(file))
}
