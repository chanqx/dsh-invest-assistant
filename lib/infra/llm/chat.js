/**
 * L4 chat gateway.
 *
 * One plain request/response shape over two interchangeable backends:
 *
 *   - `createHttpChatClient(llm)` speaks the OpenAI-compatible
 *     `/chat/completions` protocol, so any local or hosted endpoint works.
 *   - `createHostChatClient({llm, route})` borrows the DSH host's own LLM
 *     service (already authenticated by the running profile), which is the
 *     zero-configuration path.
 *
 * Unlike the translation gateway this one is a general single-turn chat client:
 * it takes a system prompt plus one user turn and returns the text. Neither
 * backend imports a DSH package — both duck-type their client, so the plugin
 * keeps its single `cordis` + `schemastery` peer surface.
 * @module lib/infra/llm/chat
 */
import { fetchText } from '../base/util.js'

/**
 * @typedef {Object} ChatRequest
 * @property {string} system system prompt
 * @property {string} user single user turn
 * @property {number} [temperature]
 * @property {number} [maxTokens]
 * @property {number} [timeoutMs]
 * @property {AbortSignal} [signal]
 */

/** Unwrap an OpenAI-compatible chat completion. */
function completionText(data) {
  const content = data?.choices?.[0]?.message?.content
  if (typeof content === 'string' && content.trim()) return content.trim()
  // Some gateways return the OpenAI *Responses* shape instead.
  const text = data?.output_text
  if (typeof text === 'string' && text.trim()) return text.trim()
  throw new Error('chat endpoint returned no text')
}

/**
 * Build a chat client over an OpenAI-compatible `/chat/completions` endpoint.
 * @param {{baseUrl:string, apiKey?:string, model:string, timeoutMs?:number}} llm
 * @param {{timeoutMs?:number, maxTokens?:number, temperature?:number}} [settings]
 * @returns {(request: ChatRequest) => Promise<string>}
 */
export function createHttpChatClient(llm, settings = {}) {
  const base = String(llm?.baseUrl ?? '').replace(/\/$/, '')
  const model = String(llm?.model ?? '')
  if (!base || !model) throw new Error('chat endpoint needs both baseUrl and model')
  const defaultTimeout = Number(settings.timeoutMs ?? llm?.timeoutMs) || 120000
  return async (request) => {
    const res = await fetchText(base + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + String(llm?.apiKey ?? '')
      },
      body: JSON.stringify({
        model,
        temperature: Number(request?.temperature ?? settings.temperature ?? 0.2),
        max_tokens: Number(request?.maxTokens ?? settings.maxTokens ?? 2400),
        messages: [
          { role: 'system', content: String(request?.system ?? '') },
          { role: 'user', content: String(request?.user ?? '') }
        ]
      }),
      timeoutMs: Number(request?.timeoutMs ?? defaultTimeout)
    })
    return completionText(JSON.parse(res.text))
  }
}

/**
 * Build a chat client backed by the DSH host LLM service (`ctx.llm`).
 *
 * Ducked rather than imported: `prepareCall`/`stream` is the only surface used.
 * @param {{llm:any, route:{provider:string, model:string, reasoningEffort?:string},
 *          timeoutMs?:number, maxTokens?:number, temperature?:number}} options
 * @returns {(request: ChatRequest) => Promise<string>}
 */
export function createHostChatClient(options) {
  const { llm, route } = options
  if (!llm || typeof llm.prepareCall !== 'function') throw new Error('host LLM service is unavailable')
  if (!route?.provider || !route?.model) throw new Error('host LLM route is unresolved')
  const defaultTimeout = Number(options.timeoutMs) || 180000
  const defaultTokens = Number(options.maxTokens) || 2400
  return async (request) => {
    const temperature = Number(request?.temperature ?? options.temperature ?? 0.2)
    const maxTokens = Number(request?.maxTokens ?? defaultTokens)
    const call = await llm.prepareCall({ ...route, temperature, maxTokens })
    // `PreparedLlmCall.stream` rejects any config that differs from what was
    // prepared, so the request spreads `call.config` and adds only the payload.
    const stream = call.stream({
      ...call.config,
      system: String(request?.system ?? ''),
      messages: [{ role: 'user', content: [{ type: 'text', text: String(request?.user ?? '') }] }],
      signal: request?.signal ?? AbortSignal.timeout(Number(request?.timeoutMs ?? defaultTimeout))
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

/**
 * Resolve a chat client, in priority order:
 *   1. `options.client` — an injected `(request) => Promise<string>`.
 *   2. `config.llm` — an OpenAI-compatible endpoint from the plugin config.
 *   3. `options.hostLlm` — the DSH host's own LLM service (zero configuration).
 * Returns null when nothing is configured, so callers can report "no engine"
 * instead of throwing on a request that never wanted an LLM.
 * @param {any} config
 * @param {{client?:Function, hostLlm?:{llm:any, route:any}, settings?:any}} [options]
 */
export function resolveChatClient(config, options = {}) {
  if (typeof options.client === 'function') return { chat: options.client, engine: 'injected' }
  if (config?.llm?.baseUrl && config?.llm?.model) {
    return {
      chat: createHttpChatClient(config.llm, { ...options.settings, timeoutMs: config.llm.timeoutMs }),
      engine: config.llm.model + '@' + config.llm.baseUrl
    }
  }
  const host = options.hostLlm
  if (host?.llm && host?.route?.provider && host?.route?.model) {
    try {
      return {
        chat: createHostChatClient({ llm: host.llm, route: host.route, ...options.settings }),
        engine: 'host:' + host.route.provider + '/' + host.route.model
      }
    } catch {
      return null
    }
  }
  return null
}
