/**
 * L2 earnings-call orchestration.
 *
 * One entry point per business capability the interaction layer asks for:
 * `queryEarningsCall` (read only), `buildEarningsCall` (fill the gaps),
 * `forceBuildEarningsCall` (re-fetch an explicit window) and
 * `getEarningsCall` (the "give me one quarter" call that also produces the
 * Chinese copy). It owns the "query first, then build only what is missing"
 * decision and delegates fetching to the L3 domain service. Rendering stays in
 * the L1 view layer, and the translation engine is resolved here because
 * credentials and host services are not a domain concern.
 * @module lib/application/earningsCall
 */
import { build, ensureTranslated, forceBuild, query } from '../domain/earningsCall/service.js'
import { createHostTranslator, createHttpTranslator } from '../infra/translate/llm.js'

/** Read `<earningsCall.translate>` with the caller's per-request overrides applied. */
function translateSettings(config, options) {
  const base = config?.earningsCall?.translate ?? {}
  return {
    // Translation is opt-in: only an explicit `true` turns it on, so a request
    // that never asked for a Chinese copy does not spend LLM tokens on one.
    enabled: options.translate === undefined ? base.enabled === true : Boolean(options.translate),
    lang: String(options.lang ?? base.lang ?? 'zh'),
    concurrency: Number(options.concurrency ?? base.concurrency) || 4,
    chunkChars: Number(options.chunkChars ?? base.chunkChars) || 3500,
    maxRetries: Number(options.maxRetries ?? base.maxRetries) || 0
  }
}

/**
 * Resolve the translation engine, in priority order:
 *   1. `options.translator` — an injected `(text) => Promise<string>`.
 *   2. `config.llm` — an OpenAI-compatible endpoint from the plugin config.
 *   3. `options.hostLlm` — the DSH host's own LLM service, already authenticated
 *      by the running profile; needs no key.
 * Returns null when nothing is configured, so callers can report "not enabled"
 * instead of throwing on a request that never wanted a translation.
 * @param {any} config
 * @param {any} options
 */
export function resolveTranslator(config, options = {}) {
  if (typeof options.translator === 'function') return { translate: options.translator, engine: 'injected' }
  if (config?.llm?.baseUrl && config?.llm?.model) {
    return {
      translate: createHttpTranslator(config.llm, { timeoutMs: config.llm.timeoutMs }),
      engine: `${config.llm.model}@${config.llm.baseUrl}`
    }
  }
  const host = options.hostLlm
  if (host?.llm && host?.route?.provider && host?.route?.model) {
    try {
      return {
        translate: createHostTranslator({ llm: host.llm, route: host.route, maxTokens: options.maxTokens }),
        engine: `host:${host.route.provider}/${host.route.model}`
      }
    } catch {
      return null
    }
  }
  return null
}

/**
 * Read the stored transcripts for a ticker.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{period?:string}} [options]
 */
export function queryEarningsCall(config, inputTicker, options = {}) {
  return query(config, inputTicker, options)
}

/**
 * Translate the requested quarters that do not have a `<lang>` sibling yet.
 * Returns one entry per period; `cached: true` means the file already existed,
 * which is the cheap path for a repeated request.
 */
async function translatePeriods(config, ticker, periods, options) {
  const settings = translateSettings(config, options)
  if (!periods.length) return { translations: [], skipped: [] }
  // Off is reported, not silent: the caller asked for a build and needs to know
  // why no Chinese copy appeared. Off is the default, so the hint names the
  // switch that turns it on rather than the one that turned it off.
  if (!settings.enabled) {
    return { translations: [], skipped: periods, reason: '默认不翻译，需传 translate=true' }
  }
  const engine = resolveTranslator(config, options)
  if (!engine) return { translations: [], skipped: periods, reason: '翻译引擎未配置（config.llm 或宿主 LLM 均不可用）' }
  const translations = []
  for (const period of periods) {
    try {
      translations.push(
        await ensureTranslated(config, ticker, period, {
          translate: engine.translate,
          engine: engine.engine,
          lang: settings.lang,
          concurrency: settings.concurrency,
          chunkChars: settings.chunkChars,
          maxRetries: settings.maxRetries,
          force: options.forceTranslate === true
        })
      )
    } catch (err) {
      translations.push({ period, success: false, error: String(err?.message ?? err) })
    }
  }
  return { translations }
}

/**
 * Build the missing transcripts for a ticker (query first, fill only the gaps).
 * @param {any} config
 * @param {string} inputTicker
 * @param {any} [options]
 */
export async function buildEarningsCall(config, inputTicker, options = {}) {
  const result = await build(config, inputTicker, options)
  // Newly fetched quarters always get a Chinese copy. Already-stored ones only
  // do when the caller named them explicitly, so a default 8-quarter build does
  // not fan out into eight translations the user never asked for.
  const periods = [
    ...(result.built ?? []).map((b) => b.period),
    ...(options.periods ? (result.skipped ?? []) : [])
  ]
  if (!periods.length) return { ...result, translations: [] }
  const { translations, reason } = await translatePeriods(config, result.ticker, periods, options)
  return { ...result, translations, ...(reason ? { translationNote: reason } : {}) }
}

/**
 * Re-fetch an explicit period window.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{startPeriod?:string, endPeriod?:string} & any} options
 */
export async function forceBuildEarningsCall(config, inputTicker, options = {}) {
  const result = await forceBuild(config, inputTicker, options)
  const periods = (result.built ?? []).map((b) => b.period)
  if (!periods.length) return result
  const { translations, reason } = await translatePeriods(config, result.ticker, periods, { ...options, forceTranslate: true })
  return { ...result, translations, ...(reason ? { translationNote: reason } : {}) }
}

/**
 * Get one quarter's transcript, fetching it when absent.
 *
 * The single call the agent interface exposes: `period` selects the quarter,
 * `translate` (default from config, overridable per request) decides whether the
 * bilingual copy is produced as well.
 * @param {any} config
 * @param {string} inputTicker
 * @param {string} period e.g. `2026Q3`
 * @param {{translate?:boolean, force?:boolean} & Record<string, any>} [options]
 */
export async function getEarningsCall(config, inputTicker, period, options = {}) {
  const stored = query(config, inputTicker, { period })
  let built = null
  if (!stored.files.length) {
    const result = await build(config, inputTicker, { ...options, periods: period })
    if (!result.success) return { ...result, translations: [], translated: false }
    built = result
  } else {
    built = { ticker: stored.ticker, market: stored.market, built: [], skipped: [stored.periods[0]] }
  }
  const label = stored.periods[0] ?? built.built?.[0]?.period
  const { translations, reason } = await translatePeriods(config, built.ticker, label ? [label] : [], options)
  const translation = translations[0] ?? null
  return {
    ticker: built.ticker,
    market: built.market,
    period: label,
    success: true,
    fetched: Boolean(built.built?.length),
    built: built.built ?? [],
    skipped: built.skipped ?? [],
    translation,
    translated: translation?.success === true,
    ...(reason ? { translationNote: reason } : {})
  }
}
