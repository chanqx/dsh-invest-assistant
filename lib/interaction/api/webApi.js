/**
 * Host HTTP API for the interactive company-profile page.
 * Registers authenticated exact routes on the Web server:
 *   GET /invest/api/health
 *   GET /invest/api/profile?ticker=...&quarters=...
 *       - reads the local dossier (financials, segments, returns) and returns the
 *         full structured company profile as JSON, with its build button state.
 *   GET /invest/api/income/build?ticker=...&quarters=...&force=0|1
 *       - build / rebuild the three statements behind the 收入和利润 panel. Same
 *         contract as returns/build: force=0 reuses local rows when the requested
 *         quarter window is already covered, force=1 always re-acquires.
 *   GET /invest/api/segments/build?ticker=...&quarters=...&force=0|1
 *       - rebuild segment extraction only (业务分部 panel button).
 *   GET /invest/api/returns/build?ticker=...&force=0|1
 *       - build / rebuild shareholder returns (股东回报 panel button): dividends
 *         via the corporate-actions domain service, buybacks via key-metric
 *         extraction, composed by lib/application/shareReturns.js.
 *   GET /invest/api/key-metrics/build?ticker=...&force=0|1
 *       - build / rebuild capital expenditure (ICS_CAPEX) (自由现金流 panel button).
 *   GET /invest/ui              - the interactive HTML page.
 * @module lib/interaction/api/webApi
 */
import { loadConfig } from '../../infra/base/config.js'
import { UI_HTML } from '../view/interactiveHtml.js'
import { renderProfile } from '../view/profileMarkdown.js'
import { refreshAll, buildKeyMetrics, forceBuildKeyMetrics } from '../../application/orchestrator.js'
import { SHARE_RETURN_CODES, buildShareReturns, forceBuildShareReturns } from '../../application/shareReturns.js'
import { cleanupTemp } from '../../infra/base/util.js'
import { createStore, closeStore } from '../../infra/db/store.js'
import { buildRichProfile, rebuildSegmentsOnly } from '../../application/profileData.js'
import { checkFutuEnv, checkPdfEnv } from '../../infra/futu/env.js'

const healthPath = '/invest/api/health'
const profilePath = '/invest/api/profile'
const uiPath = '/invest/ui'
const segmentsBuildPath = '/invest/api/segments/build'
const incomeBuildPath = '/invest/api/income/build'
const returnsBuildPath = '/invest/api/returns/build'
const keyMetricsBuildPath = '/invest/api/key-metrics/build'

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
    home: pluginConfig?.home,
    raw: {
      sources: pluginConfig?.sources,
      query: pluginConfig?.query,
      download: pluginConfig?.download,
      llm: pluginConfig?.llm,
    },
  })
}

/**
 * Financial-statement build (the page's 收入和利润 section): three statements +
 * keyword returns ONLY. Segment extraction is triggered by its own section
 * button, so a financial build never re-derives it.
 *
 * Rule: a normal build first checks local data for the requested quarter range;
 * if every period already has data, nothing is fetched. A force build skips the
 * check and always re-acquires/refreshes.
 */
export async function buildAllData(config, ticker, { quarters, force } = {}) {
  const skip = { success: true, message: '本地已有数据，跳过构建', warnings: [], skipped: true }
  if (force !== true) {
    const store = createStore(config)
    try {
      const rows = await store.listMetricValues(ticker)
      const periods = [...new Set(rows.filter((r) => r.metric_code === 'REVENUE' && r.value != null && !String(r.fiscal_period).startsWith('FY')).map((r) => r.fiscal_period))]
      if (periods.length >= quarters) return skip
    } finally { await closeStore(store) }
  }
  try {
    const res = await refreshAll(config, ticker, { periods: quarters, withSegments: false, force: force === true })
    return { ...res, skipped: false }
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

  disposers.push(server.register({
    kind: 'exact', path: healthPath,
    resource: async (request) => {
      if (isPreflight(request)) return options()
      const body = { ok: true, service: 'invest-assistant' }
      // Environment probing spawns a Python child, so it is opt-in (?env=1).
      const url = new URL(request.url ?? 'http://localhost/')
      if (url.searchParams.get('env') === '1') {
        const config = loadConfig({ home: pluginConfig?.home, raw: { sources: pluginConfig?.sources, download: pluginConfig?.download } })
        try {
          const report = await checkFutuEnv({ config })
          body.futu = {
            ok: report.ok,
            python: report.python,
            pythonVersion: report.pythonVersion,
            sdkVersion: report.sdkVersion,
            openD: report.openD,
            errorCode: report.errorCode,
          }
        } catch (err) {
          body.futu = { ok: false, error: String(err?.message ?? err) }
        }
        // Filing reads are a separate sidecar (pdfplumber / pypdf); report it so
        // an empty extraction can be traced to the environment, not the wording.
        try {
          const pdf = await checkPdfEnv({ config })
          body.pdf = { ok: pdf.ok, python: pdf.python, table: pdf.usable?.tables ?? false, text: pdf.usable?.text ?? false, html: pdf.usable?.html ?? false, errorCode: pdf.errorCode, venv: pdf.venv }
        } catch (err) {
          body.pdf = { ok: false, error: String(err?.message ?? err) }
        }
      }
      return json(body)
    },
  }))

  disposers.push(server.register({
    kind: 'exact', path: profilePath,
    resource: async (request) => {
      if (isPreflight(request)) return options()
      try {
        const url = new URL(request.url)
        const ticker = (url.searchParams.get('ticker') || '').trim()
        if (!ticker) return json({ ok: false, error: 'ticker is required' }, 400)
        const quarters = Math.max(1, Math.min(64, Number(url.searchParams.get('quarters')) || 16))
        const period = url.searchParams.get('period') || undefined
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
        const build = url.searchParams.get('build') === '1' || url.searchParams.get('build') === 'true'
        const config = apiConfig(pluginConfig)
        // 普通查询只读取本地数据；?build=1（构建档案）先查数据，存在则跳过；
        // ?force=1（强制构建）不查询，直接重采集。窗口只有季度一个维度。
        const buildResult = (force || build) ? await buildAllData(config, ticker, { quarters, force }) : { success: true, message: '复用本地数据', warnings: [], skipped: true }
        // emptyOnMissing: a ticker with no local rows still returns a full dossier
        // shape (all panels empty), so the page can offer its per-section build
        // buttons instead of collapsing into a single "query failed" panel.
        const rich = await buildRichProfile(config, ticker, { quarters, periodType: period, force: false, emptyOnMissing: true })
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
          empty: rich.empty === true,
          build: { success: buildResult.success, message: buildResult.message, warnings, skipped: buildResult.skipped === true },
          profile: rich.profile,
          rich: { segmentCards: rich.segmentCards, segmentComposition: rich.segmentComposition,
            segmentMarkdown: rich.segmentMarkdown,
            compositions: rich.compositions, returns: rich.returns, cashMetrics: rich.cashMetrics,
            periods: rich.periods, compositionPeriods: rich.compositionPeriods, periodType: rich.periodType,
            annualPeriods: rich.annualPeriods, annualCompositionPeriods: rich.annualCompositionPeriods },
          markdown: renderProfile(rich.view),
        })
      } catch (err) {
        return json({ ok: false, error: String(err?.stack || err) }, 500)
      }
    },
  }))

  disposers.push(server.register({
    kind: 'exact', path: segmentsBuildPath,
    resource: async (request) => {
      if (isPreflight(request)) return options()
      try {
        const url = new URL(request.url)
        const ticker = (url.searchParams.get('ticker') || '').trim()
        if (!ticker) return json({ ok: false, error: 'ticker is required' }, 400)
        const config = apiConfig(pluginConfig)
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
        const quarters = Math.max(1, Math.min(64, Number(url.searchParams.get('quarters')) || 16))
        // 构建分部先查本地是否已有该区间的分部数据；存在则跳过，强制构建直接重建。
        if (!force) {
          const store = createStore(config)
          try {
            const segmentValues = await store.listSegmentValues(ticker)
            const segments = await store.listSegments(ticker)
            const covered = new Set(segmentValues.filter((v) => v.value != null && !String(v.fiscal_period).startsWith('FY')).map((v) => v.fiscal_period))
            const existing = segments.length && covered.size >= quarters
            if (existing) return json({ ok: true, ticker, skipped: true, message: '本地已有分部数据，跳过构建' })
          } finally { await closeStore(store) }
        }
        const result = await rebuildSegmentsOnly(config, ticker)
        return json({ ok: true, ticker, skipped: false, segments: result.segments, values: result.values, periods: result.periods, warnings: result.warnings })
      } catch (err) {
        return json({ ok: false, error: String(err?.stack || err) }, 500)
      }
    },
  }))

  /**
   * 收入和利润 panel build: 三大表 + 关键字回报。与 returns/build 同一契约——
   * force=0 先看本地是否已覆盖该季度窗口，覆盖则跳过；force=1 直接重新采集。
   * 分部与股东回报各有自己的按钮，这里不会触发它们。
   */
  disposers.push(server.register({
    kind: 'exact', path: incomeBuildPath,
    resource: async (request) => {
      if (isPreflight(request)) return options()
      try {
        const url = new URL(request.url)
        const ticker = (url.searchParams.get('ticker') || '').trim()
        if (!ticker) return json({ ok: false, error: 'ticker is required' }, 400)
        const config = apiConfig(pluginConfig)
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
        const quarters = Math.max(1, Math.min(64, Number(url.searchParams.get('quarters')) || 16))
        const result = await buildAllData(config, ticker, { quarters, force })
        return json({
          ok: true,
          ticker,
          quarters,
          skipped: result.skipped === true,
          success: result.success !== false,
          message: result.message ?? '',
          warnings: result.warnings ?? [],
          // Same shape as the profile route so the page can report failures uniformly.
          build: {
            success: result.success !== false,
            message: result.message ?? '',
            skipped: result.skipped === true,
            warnings: result.warnings ?? [],
          },
        })
      } catch (err) {
        return json({ ok: false, error: String(err?.stack || err) }, 500)
      }
    },
  }))

  /**
   * Panel build for the metric panels (股东回报 / 自由现金流): the caller names the
   * metric codes and the application entry point that builds them, so the route
   * stays agnostic of which domain service ends up producing each metric.
   */
  const registerKeyMetricsBuild = (routePath, codes, build) => {
    disposers.push(server.register({
      kind: 'exact', path: routePath,
      resource: async (request) => {
        if (isPreflight(request)) return options()
        try {
          const url = new URL(request.url)
          const ticker = (url.searchParams.get('ticker') || '').trim()
          if (!ticker) return json({ ok: false, error: 'ticker is required' }, 400)
          const config = apiConfig(pluginConfig)
          const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true'
          // 「季度数」是股东回报的取数窗口：股息 / 回购都按季度落到 SINGLE_Q，
          // 面板选 4 个季度就只回看最近 4 个季度（资本开支走财报文本，不看它）。
          const quarters = Math.max(1, Math.min(48, Number(url.searchParams.get('quarters')) || 8))
          // 默认先读本地已存数据，存在则跳过；强制构建直接重新提取。
          const result = await build(config, ticker, force, quarters)
          return json({
            ok: true,
            ticker,
            codes,
            quarters: result.quarters ?? quarters,
            skipped: result.skipped === true,
            success: result.success !== false,
            message: result.message ?? '',
            periodCount: result.periodCount ?? 0,
            warnings: result.warnings ?? [],
            // Same shape as the profile route so the page can report failures uniformly.
            build: {
              success: result.success !== false,
              message: result.message ?? '',
              skipped: result.skipped === true,
              warnings: result.warnings ?? [],
            },
          })
        } catch (err) {
          return json({ ok: false, error: String(err?.stack || err) }, 500)
        }
      },
    }))
  }

  // 股东回报：股息与回购都取自富途企业行动，回购缺失时由 application/shareReturns
  // 回落到财报关键字提取；季度数决定取数窗口。
  registerKeyMetricsBuild(returnsBuildPath, SHARE_RETURN_CODES, (config, ticker, force, quarters) => (
    force ? forceBuildShareReturns(config, ticker, { quarters }) : buildShareReturns(config, ticker, { quarters })
  ))
  // 自由现金流：资本开支走财报关键字提取。
  registerKeyMetricsBuild(keyMetricsBuildPath, ['ICS_CAPEX'], (config, ticker, force) => (
    force ? forceBuildKeyMetrics(config, ['ICS_CAPEX'], ticker, {}) : buildKeyMetrics(config, ['ICS_CAPEX'], ticker, {})
  ))

  disposers.push(server.register({
    kind: 'exact', path: uiPath,
    resource: async (request) => (isPreflight(request) ? options() : html(UI_HTML)),
  }))

  return () => disposers.forEach((d) => d())
}

/** Self-contained interactive page. Uses only the host API above + Chart.js CDN. */