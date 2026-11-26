/**
 * Host HTTP API for the interactive company-profile page.
 * Registers authenticated exact routes on the Web server:
 *   GET /invest/api/health
 *   GET /invest/api/profile?ticker=...&quarters=...&years=...
 *       - builds / refreshes financials, segments, returns and FCF analysis,
 *         then returns the full structured company profile as JSON.
 *   GET /invest/ui              - the interactive HTML page.
 * @module lib/api/webApi
 */
import { loadConfig } from '../core/config.js'
import { UI_HTML } from '../view/interactiveHtml.js'
import { refreshAll } from '../processing/orchestrator.js'
import { cleanupTemp } from '../core/util.js'
import { companyProfile } from '../services/companyProfile.js'
import { buildRichProfile } from '../services/profileData.js'

const healthPath = '/invest/api/health'
const profilePath = '/invest/api/profile'
const uiPath = '/invest/ui'

// The interactive page is often opened as a file:// document, so the browser
// sends cross-origin requests to the host API. Allow them explicitly.
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'content-type',
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS_HEADERS },
  })
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...CORS_HEADERS },
  })
}

/** Answer CORS preflight for the page's cross-origin fetch. */
function options() {
  return new Response(null, { status: 204, headers: CORS_HEADERS })
}

/** True when the request is a CORS preflight (OPTIONS). */
function isPreflight(request) {
  return String(request?.method || 'GET').toUpperCase() === 'OPTIONS'
}

/** Build config from the plugin config (home = workspace). */
function apiConfig(pluginConfig) {
  return loadConfig({
    home: pluginConfig.home,
    raw: {
      sources: pluginConfig.sources,
      query: pluginConfig.query,
      download: pluginConfig.download,
      llm: pluginConfig.llm,
    },
  })
}

/**
 * One-shot data build: three statements + segments + keyword returns + FCF analysis.
 * All data lands in fin.db; no artifacts remain outside the workspace.
 */
export async function buildAllData(config, ticker, { quarters, years, force } = {}) {
  try {
    return await refreshAll(config, ticker, { periods: quarters, withSegments: true, withKeyword: true, force: force === true })
  } finally {
    // Task-scoped scratch data never outlives the request (principle 4).
    cleanupTemp(config.paths)
  }
}

/** Register all host routes. @param ctx Cordis context @param pluginConfig plugin config */
export function registerWebApi(ctx, pluginConfig) {
  const disposers = []
  const getWebServer = () => (ctx.get ? ctx.get('webServer') : ctx.webServer)
  const server = getWebServer()
  if (!server) return () => {}

  disposers.push(server.register({ kind: 'exact', path: healthPath, resource: async (request) => (isPreflight(request) ? options() : json({ ok: true, service: 'invest-assistant' })) }))

  disposers.push(server.register({
    kind: 'exact', path: profilePath,
    resource: async (request) => {
      if (isPreflight(request)) return options()
      try {
        const url = new URL(request.url)
        const ticker = (url.searchParams.get('ticker') || '').trim()
        if (!ticker) return json({ ok: false, error: 'ticker is required' }, 400)
        const quarters = Math.max(1, Math.min(64, Number(url.searchParams.get('quarters')) || 16))
        const years = Math.max(1, Math.min(30, Number(url.searchParams.get('years')) || 8))
        const period = url.searchParams.get('period') || undefined
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
        const config = apiConfig(pluginConfig)
        const buildResult = await buildAllData(config, ticker, { quarters, years, force })
        const rich = await buildRichProfile(config, ticker, { quarters, years, periodType: period, force })
        if (!rich.ok) return json({ ok: false, error: rich.error, build: buildResult }, 500)
        // build.warnings always describes THIS build: start from an empty list and
        // take only the current run's messages (deduplicated, order preserved).
        const warnings = []
        for (const message of [...(buildResult.warnings || []), ...(rich.segmentWarnings || [])]) {
          const text = String(message ?? '').trim()
          if (text && !warnings.includes(text)) warnings.push(text)
        }
        return json({
          ok: true,
          build: { success: buildResult.success, message: buildResult.message, warnings },
          profile: rich.profile,
          rich: { segmentCards: rich.segmentCards, segmentComposition: rich.segmentComposition,
            segmentMarkdown: rich.segmentMarkdown,
            compositions: rich.compositions, returns: rich.returns, cashMetrics: rich.cashMetrics,
            periods: rich.periods, periodType: rich.periodType },
          markdown: rich.profile.markdown,
        })
      } catch (err) {
        return json({ ok: false, error: String(err?.stack || err) }, 500)
      }
    },
  }))

  disposers.push(server.register({
    kind: 'exact', path: uiPath,
    resource: async (request) => (isPreflight(request) ? options() : html(UI_HTML)),
  }))

  return () => disposers.forEach((d) => d())
}

/** Self-contained interactive page. Uses only the host API above + Chart.js CDN. */
