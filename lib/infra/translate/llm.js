/**
 * L4 translation gateway.
 *
 * Two interchangeable backends, both reduced to the same shape: an async
 * `(text) => Promise<string>` translator over one plain-text chunk.
 *
 *   - `createHttpTranslator(llm)` speaks the OpenAI-compatible
 *     `/chat/completions` protocol, so any local or hosted endpoint works.
 *   - `createHostTranslator({llm, route})` borrows the DSH host's own LLM
 *     service (already authenticated by the running profile), which is the
 *     zero-configuration path.
 *
 * Neither module imports a DSH package: both duck-type their client, so the
 * plugin keeps its single `cordis` + `schemastery` peer surface.
 * @module lib/infra/translate/llm
 */
import { fetchText } from '../base/util.js'

/** Instruction shared by every backend: translate, never summarize. */
const SYSTEM_PROMPT = [
  '你是专业的财经翻译，负责把上市公司业绩电话会的英文逐字稿翻译成简体中文。',
  '',
  '规则：',
  '1. 逐句完整翻译，不概括、不省略、不合并句子。',
  '2. 数字、金额、百分比必须与原文完全一致，不得四舍五入或换算单位。',
  '3. 人名、公司名、产品名保留英文原文（如 Pony Ma、WorkBuddy、Hunyuan）。',
  '4. 常见术语按国内财经惯例：Video Accounts→视频号，Weixin→微信，Mini Programs→小程序，',
  '   Mini Shops→小店，Moments→朋友圈，Official Accounts→公众号，CNY→人民币。',
  '5. 只输出译文本身，不要输出解释、注释或原文。'
].join('\n')

/**
 * Split text into translation-sized chunks at paragraph boundaries.
 *
 * Providers behave best on a few thousand characters per call, and a single
 * rambling turn can be several times that. Splitting on blank lines keeps the
 * speaker's flow intact; a paragraph longer than the limit is cut on sentence
 * boundaries so no chunk is truncated mid-clause.
 * @param {string} text
 * @param {number} maxChars
 * @returns {string[]}
 */
export function splitText(text, maxChars = 3500) {
  const source = String(text ?? '').trim()
  if (!source) return []
  if (source.length <= maxChars) return [source]
  const paragraphs = source.split(/\n{2,}/)
  const chunks = []
  let current = ''
  const flush = () => {
    if (current.trim()) chunks.push(current.trim())
    current = ''
  }
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      flush()
      // Cut an oversized paragraph on sentence ends, then hard-split anything left.
      for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
        if ((current + ' ' + sentence).trim().length > maxChars) {
          flush()
          if (sentence.length > maxChars) {
            for (let i = 0; i < sentence.length; i += maxChars) chunks.push(sentence.slice(i, i + maxChars))
            continue
          }
        }
        current = current ? current + ' ' + sentence : sentence
      }
      flush()
      continue
    }
    if ((current + '\n\n' + paragraph).trim().length > maxChars) flush()
    current = current ? current + '\n\n' + paragraph : paragraph
  }
  flush()
  return chunks
}

/** Unwrap an OpenAI-compatible chat completion. */
function completionText(data) {
  const content = data?.choices?.[0]?.message?.content
  if (typeof content === 'string' && content.trim()) return content.trim()
  // Some gateways return the OpenAI *Responses* shape instead.
  const text = data?.output_text
  if (typeof text === 'string' && text.trim()) return text.trim()
  throw new Error('translation endpoint returned no text')
}

/**
 * Build a translator over an OpenAI-compatible `/chat/completions` endpoint.
 * @param {{baseUrl:string, apiKey?:string, model:string, timeoutMs?:number}} llm
 * @param {{timeoutMs?:number}} [settings]
 * @returns {(text:string) => Promise<string>}
 */
export function createHttpTranslator(llm, settings = {}) {
  const base = String(llm?.baseUrl ?? '').replace(/\/$/, '')
  const model = String(llm?.model ?? '')
  if (!base || !model) throw new Error('translation endpoint needs both baseUrl and model')
  const timeoutMs = Number(settings.timeoutMs ?? llm?.timeoutMs) || 120000
  return async (text) => {
    const res = await fetchText(base + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${String(llm?.apiKey ?? '')}`
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: text }
        ]
      }),
      timeoutMs
    })
    return completionText(JSON.parse(res.text))
  }
}

/**
 * Build a translator backed by the DSH host LLM service (`ctx.llm`).
 *
 * Ducked rather than imported: `prepareCall`/`stream` is the only surface used,
 * so the plugin does not take a compile-time dependency on the host packages.
 * @param {{llm:any, route:{provider:string, model:string, reasoningEffort?:string},
 *          timeoutMs?:number, maxTokens?:number}} options
 * @returns {(text:string) => Promise<string>}
 */
export function createHostTranslator(options) {
  const { llm, route } = options
  if (!llm || typeof llm.prepareCall !== 'function') throw new Error('host LLM service is unavailable')
  if (!route?.provider || !route?.model) throw new Error('host LLM route is unresolved')
  const timeoutMs = Number(options.timeoutMs) || 180000
  const maxTokens = Number(options.maxTokens) || 8000
  return async (text) => {
    // Surface a cancellation to the caller's signal only; the adapter enforces
    // the deadline through `signal` on the stream call below.
    const call = await llm.prepareCall({ ...route, temperature: 0, maxTokens })
    // `PreparedLlmCall.stream` rejects any config that differs from what was
    // prepared, so the request spreads `call.config` and adds only the payload.
    const stream = call.stream({
      ...call.config,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      signal: AbortSignal.timeout(timeoutMs)
    })
    const chunks = []
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta') chunks.push(String(chunk.text ?? ''))
    }
    const out = chunks.join('').trim()
    if (!out) throw new Error('host LLM returned no text')
    return out
  }
}
