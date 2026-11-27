/**
 * L3 filing QA domain service: local glob/grep retrieval with sentence-boundary
 * expansion and optional LLM synthesis (OpenAI-compatible). Deterministic
 * fallback returns ranked snippets with [Cn] citations. Filing discovery and
 * download are delegated to the filing domain service.
 * @module lib/domain/filingQa/service
 */
import fs from 'node:fs'
import path from 'node:path'
import { htmlToText } from '../../core/html.js'
import { fetchText, filingDir, isFile, parsePeriod, writeTextAtomic } from '../../core/util.js'
import { Store, createStore } from '../../infra/db/store.js'
import { download as downloadFilings, query as queryFilings } from '../filing/service.js'

const SYNONYMS = {
  buyback: ['回购', '回購', 'share repurchase', 'share buyback', 'repurchase of shares', 'treasury stock'],
  dividend: ['分红', '派息', '派付股息', 'dividends paid', 'dividend payment'],
  capex: ['资本开支', '資本開支', 'capital expenditure', 'capex'],
  sbc: ['股份支付', '股权激励', 'share-based compensation', 'sbc'],
}
const STOPWORDS = new Set(['的', '了', '和', '与', '在', '是', '多少', '什么', '怎么', '如何', '请问', '帮我', '最近', '最新', 'the', 'a', 'of', 'for', 'to', 'in', 'on', 'is', 'are', 'how', 'what', 'did', 'does'])

/**
 * filing_kb_qa(question, ticker?, period?, top_k?)
 * @param {import('../core/config.js').InvestConfig} config
 * @param {string} question
 * @param {{ticker?:string, period?:string, top_k?:number, store?:Store}} [options]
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
      citations: [], snippets: [], found: false,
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
      citations: [], snippets: [], found: false,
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
    text: c.text,
  }))
  if (snippets.length === 0) {
    return { answer: '未检索到相关片段（可尝试调整关键词或期间）。', citations: [], snippets: [], found: false, warnings }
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

/** Read a filing as text lines, using an on-disk cache. */
export async function readTextLines(config, file) {
  const key = Buffer.from(file).toString('base64url').slice(0, 120)
  const cacheFile = path.join(config.paths.textCache, key + '.txt')
  if (isFile(cacheFile)) return fs.readFileSync(cacheFile, 'utf8').split(/\r?\n/)
  let text
  if (/\.html?$/i.test(file)) text = htmlToText(fs.readFileSync(file, 'utf8'))
  else if (/\.pdf$/i.test(file)) {
    if (config.sources.pdfTextCommand) {
      try {
        const { execFileSync } = await import('node:child_process')
        text = execFileSync(config.sources.pdfTextCommand, ['-layout', file, '-'], { encoding: 'utf8', timeout: 60000 })
      } catch {
        text = ''
      }
    } else text = ''
  } else text = fs.readFileSync(file, 'utf8')
  const lines = String(text).split(/\r?\n/)
  writeTextAtomic(cacheFile, lines.join('\n'))
  return lines
}

async function synthesize(question, snippets, llm) {
  const prompt = [
    '你只能依据下面的财报片段回答问题。每个关键事实后用 [Cn] 标注引用编号。',
    '如果片段中没有披露该事实，回答“未披露”，不要推测或编造。',
    '',
    '问题：' + question,
    '',
    ...snippets.map((s) => `[${s.citation}] ${s.file}:L${s.line}\n${s.text}`),
  ].join('\n')
  const res = await fetchText(llm.baseUrl.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${llm.apiKey}` },
    body: JSON.stringify({ model: llm.model, messages: [{ role: 'user', content: prompt }], temperature: 0 }),
    timeoutMs: llm.timeoutMs ?? 60000,
  })
  const data = JSON.parse(res.text)
  return data?.choices?.[0]?.message?.content ?? JSON.stringify(data).slice(0, 1000)
}

/** Keyword-driven supplementary metric extraction (grep + optional LLM). */
export async function supplementKeywords(config, ticker, store = null) {
  const warnings = []
  const ownStore = !store
  store = store ?? createStore(config)
  const entries = config.keywordMetrics?.companies?.[String(ticker).toUpperCase()] ?? []
  if (entries.length === 0) return { values: [], warnings }
  const files = listFilingFiles(config, ticker)
  if (files.length === 0) return { values: [], warnings: [`关键字提取跳过：无 ${ticker} 财报文件`] }
  const values = []
  for (const entry of entries) {
    const code = entry.code
    const keywords = [String(entry.keywords ?? ''), ...(config.keywordDict?.keywords ?? []).find((k) => k.code === code)?.cn ?? [], ...((config.keywordDict?.keywords ?? []).find((k) => k.code === code)?.en ?? [])].filter(Boolean)
    let extracted = null
    for (const file of files) {
      try {
        const lines = await readTextLines(config, file)
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]
          if (!keywords.some((kw) => line.toLowerCase().includes(String(kw).toLowerCase()))) continue
          const numbers = [...line.matchAll(/[\d,]+\.?\d*/g)]
            .map((m) => Number(m[0].replaceAll(',', '')))
            .filter((n) => Number.isFinite(n) && n > 0)
          if (numbers.length === 0) continue
          // Heuristic: the first large number in the matched line is the amount.
          const amount = numbers.find((n) => n >= 100) ?? numbers[0]
          const unitScale = /十亿|\bbillion\b/i.test(line) ? 1000 : /千元|\bthousand\b/i.test(line) ? 0.001 : 1
          extracted = {
            fiscal_period: derivePeriodFromFileName(path.basename(file)) ?? 'FY' + new Date().getUTCFullYear(),
            period_type: 'FY',
            metric_code: code,
            value: amount * unitScale,
            yoy: null,
            qoq: null,
            currency: null,
            unit: 'million',
            source: 'KEYWORD',
            confidence: 60,
            document_id: path.basename(file),
          }
          break
        }
      } catch {
        // skip unreadable file
      }
      if (extracted) break
    }
    if (extracted) {
      if (config.llm?.baseUrl) {
        try {
          const refined = await refineAmount(entry, extracted, config.llm)
          extracted = { ...extracted, ...refined }
        } catch {
          // keep heuristic value
        }
      }
      const minConfidence = Number(entry.min_confidence ?? 60)
      if ((extracted.confidence ?? 0) >= minConfidence) {
        store.upsertMetricValue(ticker, extracted)
        values.push(extracted)
      }
    } else {
      warnings.push(`关键字 ${code} 未在 ${ticker} 财报中定位到数值`)
    }
  }
  if (ownStore) store.close()
  return { values, warnings }
}

function derivePeriodFromFileName(name) {
  const m = String(name).match(/_(\d{4})-(\d{2})-(\d{2})_/)
  if (!m) return null
  return 'FY' + m[1]
}

async function refineAmount(entry, row, llm) {
  const prompt = [
    '你是财报数值核对助手。只输出 JSON，不要解释。',
    '指标：' + entry.code + '，提示：' + (entry.hint ?? ''),
    '候选值：' + row.value + '（单位：百万），来源文件：' + row.document_id,
    '如候选值正确输出 {"confidence":85}，如明显错误输出 {"confidence":40}。',
  ].join('\n')
  const res = await fetchText(llm.baseUrl.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${llm.apiKey}` },
    body: JSON.stringify({ model: llm.model, messages: [{ role: 'user', content: prompt }], temperature: 0 }),
    timeoutMs: llm.timeoutMs ?? 60000,
  })
  const data = JSON.parse(res.text)
  const text = data?.choices?.[0]?.message?.content ?? '{}'
  const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? '{}')
  return { confidence: Number(parsed.confidence ?? 60) }
}

/**
 * Filing documents usable as QA sources (text-bearing only: PDF / HTML).
 * Delegates discovery to the filing domain so there is one source of truth for
 * "which filings do we have".
 */
function listFilingFiles(config, ticker) {
  return queryFilings(config, ticker)
    .files
    .map((f) => f.file)
    .filter((file) => /\.(pdf|html?)$/i.test(file))
}