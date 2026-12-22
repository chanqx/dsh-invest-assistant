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
 *   GET /invest/api/returns/build?ticker=...&quarters=...&force=0|1
 *       - build / rebuild shareholder returns (股东回报 panel button): dividends
 *         via the corporate-actions domain service, buybacks via key-metric
 *         extraction, composed by lib/application/shareholderReturns.js.
 *   GET /invest/api/key-metrics/build?ticker=...&force=0|1
 *       - build / rebuild capital expenditure (ICS_CAPEX) (自由现金流 panel button).
 *   GET /invest/api/fx?from=USD&to=TWD
 *       - live FX rate (1 from = X to) for the client-side unit conversion.
 *   GET /invest/api/strategy/list
 *       - trading strategies and their tunable parameters.
 *   GET /invest/api/strategy/run?ticker=...&start=...&end=...[&capital][&strategy][&params][&force]
 *       - run (or reuse) one backtest; `params` is URL-encoded JSON.
 *   GET /invest/api/strategy/runs?ticker=...|runId=...&limit=...
 *       - stored backtest runs.
 *   GET /invest/api/strategy/explain?ticker=...&date=...[&action][&strategy][&params][&capital][&lookbackYears]
 *       - 期望动作偏差分析：横向对照 + 观察日的指标与阈值对照 + 原因 + 配置建议。
 *   GET /invest/api/stock-screen/run?description=...|market=...&filters=<json>&...
 *       - 条件选股（OpenD get_stock_screen）；返回与工具同信封及 Markdown。
 *   GET /invest/api/stock-screen/fields[?category=...&query=...&refresh=1]
 *       - 因子目录（离线）。
 *   GET /invest/api/stock-screen/runs[?runId=...|limit=...]
 *       - 已保存选股记录。
 *   GET /invest/ui              - the interactive HTML page.
 * @module lib/interaction/api/webApi
 */
import { loadConfig } from '../../infra/base/config.js'
import { UI_HTML } from '../view/interactiveHtml.js'
import { renderProfile } from '../view/profileMarkdown.js'
import { renderRun as renderStrategyRun } from '../view/backtestMarkdown.js'
import { listStrategiesPayload, queryStrategies, reportPeriods, runStrategy } from '../../application/strategy/routes.js'
import {
  chainPayload as optionChainPayload,
  runRecommendation as runOptionRecommendation,
  runsPayload as optionRunsPayload,
  strategyCatalogPayload
} from '../../application/option/routes.js'
import {
  renderOptionChain,
  renderOptionRecommendation
} from '../view/optionMarkdown.js'
import { explainStrategy } from '../../application/strategy/explain.js'
import { renderExplain as renderStrategyExplain } from '../view/backtestExplainMarkdown.js'
import { refreshAll, buildKeyMetrics, forceBuildKeyMetrics } from '../../application/orchestrator.js'
import { SHARE_RETURN_CODES, buildShareReturns, forceBuildShareReturns } from '../../application/shareholderReturns.js'
import {
  fieldsPayload as stockScreenFields,
  runsPayload as stockScreenRuns,
  screenPayload as stockScreenRun
} from '../../application/stockScreen/routes.js'
import { renderPayload as renderStockScreen } from '../view/stockScreenMarkdown.js'
import { cleanupTemp } from '../../infra/base/util.js'
import { fetchFxRate } from '../../infra/fx/rate.js'
import { createStore, closeStore } from '../../infra/db/store.js'
import { buildRichProfile, rebuildSegmentsOnly } from '../../application/profileData.js'
import { segmentPeriodWindow } from '../../domain/segment/service.js'
import { checkFutuEnv, futuOptionalText, futuRequired, futuRequiredText } from '../../infra/futu/env.js'
import { checkPdfEnv } from '../../infra/pdf/env.js'
import {
  listCompanies as listCompanyCards,
  revealCompanyDirectory,
  setCompanyFavorite
} from '../../application/company/service.js'
import { QUARTER_WINDOW, readTicker, readQuarters, readFlag, buildState } from './request.js'
import { admitRequest, rejectionResponse } from './admission.js'

const healthPath = '/invest/api/health'
const profilePath = '/invest/api/profile'
const uiPath = '/invest/ui'
const segmentsBuildPath = '/invest/api/segments/build'
const incomeBuildPath = '/invest/api/income/build'
const returnsBuildPath = '/invest/api/returns/build'
const keyMetricsBuildPath = '/invest/api/key-metrics/build'
const fxPath = '/invest/api/fx'
const strategyListPath = '/invest/api/strategy/list'
const strategyRunPath = '/invest/api/strategy/run'
const strategyRunsPath = '/invest/api/strategy/runs'
const strategyPeriodsPath = '/invest/api/strategy/periods'
const strategyExplainPath = '/invest/api/strategy/explain'
const optionStrategiesPath = '/invest/api/option/strategies'
const optionChainPath = '/invest/api/option/chain'
const optionRecommendPath = '/invest/api/option/recommend'
const optionRunsPath = '/invest/api/option/runs'
const stockScreenRunPath = '/invest/api/stock-screen/run'
const stockScreenFieldsPath = '/invest/api/stock-screen/fields'
const stockScreenRunsPath = '/invest/api/stock-screen/runs'
const companiesPath = '/invest/api/companies'
const companyRevealPath = '/invest/api/company/reveal'
const companyFavoritePath = '/invest/api/company/favorite'

// Short-lived FX cache: redraws of the same currency pair reuse the rate for a
// few minutes instead of hitting Sina/Frankfurter on every render.
const FX_TTL_MS = 5 * 60 * 1000
const fxCache = new Map()

/** Reply for a route that needs a ticker but got none. */
const MISSING_TICKER = { ok: false, error: 'ticker is required' }

// The page is served from the same origin as these routes, so no CORS grant is
// issued: `access-control-allow-origin: *` would let any page the user happens
// to have open read the dossier and trigger builds on their machine.
function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  })
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
  })
}

/** Probe the futu sidecar and flatten it into the health payload. */
async function probeFutu(config) {
  try {
    const report = await checkFutuEnv({ config })
    const body = {
      ok: report.ok,
      required: true,
      python: report.python,
      pythonVersion: report.pythonVersion,
      sdkVersion: report.sdkVersion,
      openD: report.openD,
      errorCode: report.errorCode
    }
    if (!report.ok) body.note = futuRequiredText(config)
    return body
  } catch (err) {
    return { ok: false, required: true, error: String(err?.message ?? err) }
  }
}

/** Answer a same-origin preflight; no CORS grant is attached. */
function options() {
  return new Response(null, { status: 204 })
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
      // Storage medium must travel with the web path too, otherwise the page
      // silently keeps writing to the default SQLite while the tools honour
      // storage.medium.
      storage: pluginConfig?.storage,
      strategy: pluginConfig?.strategy,
      option: pluginConfig?.option,
      company: pluginConfig?.company,
      llm: pluginConfig?.llm
    }
  })
}

/**
 * Financial-statement build (the page's 收入和利润 section): three statements +
 * keyword returns ONLY. Segment extraction is triggered by its own section
 * button, so a financial build never re-derives it.
 *
 * Rule: a normal build first checks local data for the requested quarter range
 * if every period already has data, nothing is fetched. A force build skips the
 * check and always re-acquires/refreshes.
 */
export async function buildAllData(config, ticker, { quarters, force } = {}) {
  const skip = { success: true, message: '本地已有数据，跳过构建', warnings: [], skipped: true }
  if (force !== true) {
    const store = createStore(config)
    try {
      const rows = await store.listMetricValues(ticker)
      const periods = [
        ...new Set(
          rows
            .filter((r) => r.metric_code === 'REVENUE' && r.value != null && !String(r.fiscal_period).startsWith('FY'))
            .map((r) => r.fiscal_period)
        )
      ]
      if (periods.length >= quarters) return skip
    } finally {
      await closeStore(store)
    }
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
  const server = ctx.get ? ctx.get('webServer') : ctx.webServer
  if (!server) return () => {}

  /**
   * Wrap a route body with the parts every route shares: the admission fence, the
   * preflight answer and a 500 reply that carries the stack instead of dropping
   * the request.
   */
  const route = (path, handler) => {
    disposers.push(
      server.register({
        kind: 'exact',
        path,
        resource: async (request) => {
          const rejection = admitRequest(ctx, request)
          if (rejection !== undefined) return rejectionResponse(rejection)
          if (isPreflight(request)) return options()
          try {
            return await handler(new URL(request.url), request)
          } catch (err) {
            return json({ ok: false, error: String(err?.stack || err) }, 500)
          }
        }
      })
    )
  }

  /** GET /invest/api/companies[?refresh=1&scope=favorite|all]: company cards with local ROE and live quotes. */
  route(companiesPath, async (url, request) => {
    if (String(request?.method || 'GET').toUpperCase() !== 'GET') {
      return json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: '仅支持 GET' }, 405)
    }
    const config = apiConfig(pluginConfig)
    return json(
      await listCompanyCards(config, {
        refresh: readFlag(url, 'refresh'),
        scope: url.searchParams.get('scope') || 'favorite'
      })
    )
  })

  /** POST /invest/api/company/favorite: store the favorite tag on fin_company. */
  route(companyFavoritePath, async (_url, request) => {
    if (String(request?.method || 'GET').toUpperCase() !== 'POST') {
      return json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: '仅支持 POST' }, 405)
    }
    let body
    try {
      body = await request.json()
    } catch {
      return json({ ok: false, code: 'INVALID_BODY', error: '请求体需为 JSON' }, 400)
    }
    const result = await setCompanyFavorite(apiConfig(pluginConfig), {
      ticker: body?.ticker,
      favorite: body?.favorite
    })
    const status = result.ok ? 200 : ['INVALID_TICKER', 'INVALID_BODY'].includes(result.code) ? 400 : 404
    return json(result, status)
  })

  /** POST /invest/api/company/reveal: open one whitelisted report directory. */
  route(companyRevealPath, async (_url, request) => {
    if (String(request?.method || 'GET').toUpperCase() !== 'POST') {
      return json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: '仅支持 POST' }, 405)
    }
    let body
    try {
      body = await request.json()
    } catch {
      return json({ ok: false, code: 'INVALID_BODY', error: '请求体需为 JSON' }, 400)
    }
    const result = await revealCompanyDirectory(apiConfig(pluginConfig), {
      ticker: body?.ticker,
      kind: body?.kind
    })
    const status = result.ok
      ? 200
      : ['COMPANY_NOT_FOUND', 'DIR_NOT_FOUND'].includes(result.code)
        ? 404
        : ['INVALID_BODY', 'INVALID_KIND', 'INVALID_TICKER'].includes(result.code)
          ? 400
          : result.code === 'UNSUPPORTED_PLATFORM' ? 501 : 500
    return json(result, status)
  })

  route(healthPath, async (url) => {
    const body = { ok: true, service: 'invest-assistant' }
    // Environment probing spawns a Python child, so it is opt-in (?env=1).
    if (url.searchParams.get('env') === '1') {
      const config = apiConfig(pluginConfig)
      const need = futuRequired(config)
      // OpenD and futu-api are dependencies of the futu provider only. With the
      // default East Money sources the answer is a static explanation, not a probe.
      body.futu = need.needed
        ? await probeFutu(config)
        : { ok: true, optional: true, required: false, note: futuOptionalText(config) }
      // Filing reads are a separate sidecar (pdfplumber / pypdf); report it so
      // an empty extraction can be traced to the environment, not the wording.
      try {
        const pdf = await checkPdfEnv({ config })
        body.pdf = {
          ok: pdf.ok,
          python: pdf.python,
          table: pdf.usable?.tables ?? false,
          text: pdf.usable?.text ?? false,
          html: pdf.usable?.html ?? false,
          errorCode: pdf.errorCode,
          venv: pdf.venv
        }
      } catch (err) {
        body.pdf = { ok: false, error: String(err?.message ?? err) }
      }
    }
    return json(body)
  })

  route(profilePath, async (url) => {
    const ticker = readTicker(url)
    if (!ticker) return json(MISSING_TICKER, 400)
    const quarters = readQuarters(url, QUARTER_WINDOW.statements)
    const period = url.searchParams.get('period') || undefined
    const force = readFlag(url, 'force')
    const build = readFlag(url, 'build')
    const config = apiConfig(pluginConfig)
    // 普通查询只读取本地数据；?build=1（构建档案）先查数据，存在则跳过；
    // ?force=1（强制构建）不查询，直接重采集。窗口只有季度一个维度。
    const buildResult =
      force || build
        ? await buildAllData(config, ticker, { quarters, force })
        : { success: true, message: '复用本地数据', warnings: [], skipped: true }
    // emptyOnMissing: a ticker with no local rows still returns a full dossier
    // shape (all panels empty), so the page can offer its per-section build
    // buttons instead of collapsing into a single 'query failed' panel.
    const rich = await buildRichProfile(config, ticker, {
      quarters,
      periodType: period,
      force: false,
      emptyOnMissing: true
    })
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
      build: { ...buildState(buildResult), warnings },
      profile: rich.profile,
      rich: {
        segmentCards: rich.segmentCards,
        segmentComposition: rich.segmentComposition,
        segmentMarkdown: rich.segmentMarkdown,
        compositions: rich.compositions,
        returns: rich.returns,
        cashMetrics: rich.cashMetrics,
        periods: rich.periods,
        compositionPeriods: rich.compositionPeriods,
        // 收入和利润 自己的期间轴（半年报发行人：H1 + FY 交替）。
        incomePeriods: rich.incomePeriods,
        incomeCompositionPeriods: rich.incomeCompositionPeriods,
        periodType: rich.periodType,
        annualPeriods: rich.annualPeriods,
        annualCompositionPeriods: rich.annualCompositionPeriods
      },
      markdown: renderProfile(rich.view)
    })
  })

  route(segmentsBuildPath, async (url) => {
    const ticker = readTicker(url)
    if (!ticker) return json(MISSING_TICKER, 400)
    const config = apiConfig(pluginConfig)
    const force = readFlag(url, 'force')
    const quarters = readQuarters(url, QUARTER_WINDOW.statements)
    // 构建分部先查本地是否已有该区间的分部数据；存在则跳过，强制构建直接重建。
    if (!force) {
      const store = createStore(config)
      try {
        const segmentValues = await store.listSegmentValues(ticker)
        const segments = await store.listSegments(ticker)
        // Exact requested window, not a raw row-window count.  H1/H2 reporters
        // are accepted by the shared helper; quarterly reporters must cover
        // every one of the trailing quarters (including Q4 from annual reports).
        const window = segmentPeriodWindow(segmentValues, { quarters })
        const existing = segments.length > 0 && segmentValues.length > 0 && window.missing.length === 0
        if (existing) return json({ ok: true, ticker, skipped: true, message: '本地已有分部数据，跳过构建' })
      } finally {
        await closeStore(store)
      }
    }
    // force 必须一路传到 ensureSegments：此前只用于跳过判断，重建请求会命中
    // 「库里非空即返回」的门槛，导致「强制构建」实际什么都不解析。
    const result = await rebuildSegmentsOnly(config, ticker, { force, quarters })
    const success = result.ok !== false
    const skipped = force ? false : result.rebuilt !== true
    // 与 income/build 同一契约：路由本身成功（ok:true），解析成败放在 build 里，
    // 这样页面既能刷新出已有数据，又能把失败原因显示出来。
    return json({
      ok: true,
      ticker,
      skipped,
      rebuilt: result.rebuilt === true,
      segments: result.segments ?? 0,
      values: result.values ?? 0,
      periods: result.periods ?? [],
      missing: result.missing ?? [],
      warnings: result.warnings ?? [],
      ...(success ? {} : { error: result.error }),
      build: buildState({
        success,
        message: success ? '' : (result.error ?? '分部未解析出有效数据'),
        skipped,
        warnings: result.warnings ?? []
      })
    })
  })

  /**
   * 收入和利润 panel build: 三大表 + 关键字回报。与 returns/build 同一契约——
   * force=0 先看本地是否已覆盖该季度窗口，覆盖则跳过；force=1 直接重新采集。
   * 分部与股东回报各有自己的按钮，这里不会触发它们。
   */
  route(incomeBuildPath, async (url) => {
    const ticker = readTicker(url)
    if (!ticker) return json(MISSING_TICKER, 400)
    const config = apiConfig(pluginConfig)
    const force = readFlag(url, 'force')
    const quarters = readQuarters(url, QUARTER_WINDOW.statements)
    const result = await buildAllData(config, ticker, { quarters, force })
    return json({
      ok: true,
      ticker,
      quarters,
      skipped: result.skipped === true,
      ...buildState(result),
      // The page reads `build.*` for every panel, so the nested envelope stays.
      build: buildState(result)
    })
  })

  /**
   * Panel build for the metric panels (股东回报 / 自由现金流): the caller names the
   * metric codes and the application entry point that builds them, so the route
   * stays agnostic of which domain service ends up producing each metric.
   */
  const registerKeyMetricsBuild = (routePath, codes, build) => {
    route(routePath, async (url) => {
      const ticker = readTicker(url)
      if (!ticker) return json(MISSING_TICKER, 400)
      const config = apiConfig(pluginConfig)
      const force = readFlag(url, 'force')
      // 「季度数」是股东回报的取数窗口：股息 / 回购都按季度落到 SINGLE_Q，
      // 面板选 4 个季度就只回看最近 4 个季度（资本开支走财报文本，不看它）。
      const quarters = readQuarters(url, QUARTER_WINDOW.returns)
      // 默认先读本地已存数据，存在则跳过；强制构建直接重新提取。
      const result = await build(config, ticker, force, quarters)
      return json({
        ok: true,
        ticker,
        codes,
        quarters: result.quarters ?? quarters,
        periodCount: result.periodCount ?? 0,
        ...buildState(result),
        // The page reads `build.*` for every panel, so the nested envelope stays.
        build: buildState(result)
      })
    })
  }

  // 股东回报：股息与回购默认取自东方财富，配置为 futu 时改取富途企业行动；
  // 回购缺失时由 application/shareholderReturns 回落到财报关键字提取；季度数决定取数窗口。
  registerKeyMetricsBuild(returnsBuildPath, SHARE_RETURN_CODES, (config, ticker, force, quarters) =>
    force ? forceBuildShareReturns(config, ticker, { quarters }) : buildShareReturns(config, ticker, { quarters })
  )
  // 自由现金流：资本开支走财报关键字提取。
  registerKeyMetricsBuild(keyMetricsBuildPath, ['ICS_CAPEX'], (config, ticker, force) =>
    force ? forceBuildKeyMetrics(config, ['ICS_CAPEX'], ticker, {}) : buildKeyMetrics(config, ['ICS_CAPEX'], ticker, {})
  )

  // Live FX for the client-side shareholder-return conversion. Cached briefly so
  // repeated redraws of the same currency pair do not hit the upstream each time.
  route(fxPath, async (url) => {
    const from = String(url.searchParams.get('from') || '').toUpperCase()
    const to = String(url.searchParams.get('to') || '').toUpperCase()
    if (!from || !to) return json({ ok: false, error: 'from and to are required' }, 400)
    if (from === to) return json({ ok: true, from, to, rate: 1, source: 'same currency' })
    const key = from + '/' + to
    const cached = fxCache.get(key)
    if (cached && Date.now() - cached.at < FX_TTL_MS) return json({ ok: true, from, to, ...cached.value })
    const value = await fetchFxRate(from, to)
    if (!value) return json({ ok: false, error: 'no FX rate for ' + key }, 502)
    fxCache.set(key, { at: Date.now(), value })
    return json({ ok: true, from, to, ...value })
  })

  route(uiPath, async () => html(UI_HTML))

  // 交易策略：列表无需参数；run 复用本地 K 线与同参数结果，force=1 强制重算；
  // runs 用 runId 取单次明细，否则按时间倒序列出该标的的回测。
  route(strategyListPath, async () => json(listStrategiesPayload()))

  route(strategyRunPath, async (url) => {
    const ticker = readTicker(url)
    if (!ticker) return json(MISSING_TICKER, 400)
    const config = apiConfig(pluginConfig)
    try {
      const payload = await runStrategy(config, {
        ticker,
        start: url.searchParams.get('start') || undefined,
        end: url.searchParams.get('end') || undefined,
        capital: url.searchParams.get('capital') || undefined,
        strategy: url.searchParams.get('strategy') || undefined,
        params: url.searchParams.get('params') || undefined,
        period: url.searchParams.get('period') || undefined,
        force: readFlag(url, 'force'),
        runId: url.searchParams.get('runId') || undefined
      })
      return json({ ...payload, markdown: renderStrategyRun(payload.run) })
    } catch (err) {
      // 回测失败（区间过短、OpenD 未连通、参数非法）要能在页面上读：只回第一行，
      // 不把整个 stack 塞给前端。
      return json({ ok: false, error: String(err?.message ?? err).split('\n')[0] }, 400)
    }
  })

  // 分周期报表：只对已存结果重新切片（季度 / 半年 / 年度），不重跑模拟。
  route(strategyPeriodsPath, async (url) => {
    const config = apiConfig(pluginConfig)
    try {
      return json(
        await reportPeriods(config, {
          ticker: readTicker(url) || undefined,
          runId: url.searchParams.get('runId') || undefined,
          period: url.searchParams.get('period') || undefined
        })
      )
    } catch (err) {
      const message = String(err?.message ?? err).split('\n')[0]
      const status = /not found|no stored backtest/i.test(message) ? 404 : 400
      return json({ ok: false, error: message }, status)
    }
  })

  // 期望动作偏差分析：只看观察日单根的门条件，不写库、不缓存。
  route(strategyExplainPath, async (url) => {
    const ticker = readTicker(url)
    if (!ticker) return json(MISSING_TICKER, 400)
    const config = apiConfig(pluginConfig)
    try {
      const payload = await explainStrategy(config, {
        ticker,
        date: url.searchParams.get('date') || undefined,
        action: url.searchParams.get('action') || undefined,
        strategy: url.searchParams.get('strategy') || undefined,
        params: url.searchParams.get('params') || undefined,
        capital: url.searchParams.get('capital') || undefined,
        lookbackYears: url.searchParams.get('lookbackYears') || undefined
      })
      return json({ ...payload, markdown: renderStrategyExplain(payload) })
    } catch (err) {
      // 区间过短、日期越界、OpenD 未连通、action 非法都要能在页面上读：只回第一行。
      return json({ ok: false, error: String(err?.message ?? err).split('\n')[0] }, 400)
    }
  })

  route(strategyRunsPath, async (url) => {
    const ticker = readTicker(url)
    const runId = url.searchParams.get('runId') || undefined
    if (!ticker && !runId) return json({ ok: false, error: 'ticker or runId is required' }, 400)
    const config = apiConfig(pluginConfig)
    const payload = await queryStrategies(config, {
      ticker,
      runId,
      limit: url.searchParams.get('limit') || undefined
    })
    return json(payload)
  })

  // 期权：链与推荐都只读本地快照，?force=1 时才向 OpenD 重新采集；
  // 推荐用 building 参数（date/price/confidence/capital/strategy）描述一次用户观点。
  route(optionStrategiesPath, async () => json(strategyCatalogPayload(apiConfig(pluginConfig))))

  route(optionChainPath, async (url) => {
    const ticker = readTicker(url)
    if (!ticker) return json(MISSING_TICKER, 400)
    const config = apiConfig(pluginConfig)
    try {
      const payload = await optionChainPayload(config, {
        ticker,
        expiry: url.searchParams.get('expiry') || undefined,
        date: url.searchParams.get('date') || undefined,
        build: readFlag(url, 'build'),
        force: readFlag(url, 'force'),
        contracts: readFlag(url, 'contracts'),
        quotes: readFlag(url, 'quotes')
      })
      return json({ ...payload, markdown: renderOptionChain(payload) })
    } catch (err) {
      return json({ ok: false, error: String(err?.message ?? err).split('\n')[0] }, 400)
    }
  })

  route(optionRecommendPath, async (url) => {
    const ticker = readTicker(url)
    if (!ticker) return json(MISSING_TICKER, 400)
    const config = apiConfig(pluginConfig)
    try {
      const payload = await runOptionRecommendation(config, {
        ticker,
        date: url.searchParams.get('date') || undefined,
        price: url.searchParams.get('price') || undefined,
        confidence: url.searchParams.get('confidence') || undefined,
        capital: url.searchParams.get('capital') || undefined,
        strategy: url.searchParams.get('strategy') || undefined,
        expiry: url.searchParams.get('expiry') || undefined,
        force: readFlag(url, 'force')
      })
      return json({ ...payload, markdown: renderOptionRecommendation(payload) })
    } catch (err) {
      // 输入非法、期权链缺失、合约池被过滤空都要能在页面上读：只回第一行。
      return json({ ok: false, error: String(err?.message ?? err).split('\n')[0] }, 400)
    }
  })

  route(optionRunsPath, async (url) => {
    const ticker = readTicker(url)
    const runId = url.searchParams.get('runId') || undefined
    if (!ticker && !runId) return json({ ok: false, error: 'ticker or runId is required' }, 400)
    const config = apiConfig(pluginConfig)
    return json(optionRunsPayload(config, { ticker, runId, limit: url.searchParams.get('limit') || undefined }))
  })

  // 条件选股：查询走 OpenD（?description/filters/... ），字段目录离线可读。
  // 与 tools 共用 application 层 payload，Markdown 由 interaction 层渲染。
  route(stockScreenRunPath, async (url) => {
    const config = apiConfig(pluginConfig)
    const p = url.searchParams
    try {
      const payload = await stockScreenRun(config, {
        description: p.get('description') || undefined,
        market: p.get('market') || undefined,
        filters: p.get('filters') || undefined,
        retrieve: p.get('retrieve') || undefined,
        sort: p.get('sort') || undefined,
        plan: p.get('plan') || undefined,
        request: p.get('request') || undefined,
        pageFrom: p.get('pageFrom') || undefined,
        pageCount: p.get('pageCount') || undefined,
        allPages: readFlag(url, 'allPages'),
        title: p.get('title') || undefined
      })
      // 同时返回结构化 payload 与 Markdown：UI 用 items 渲染表格，tools/CLI 仍可读 markdown。
      return json({ ...payload, markdown: renderStockScreen('invest_stock_screen', payload) })
    } catch (err) {
      return json({ ok: false, error: String(err?.message ?? err).split('\n')[0] }, 400)
    }
  })

  route(stockScreenFieldsPath, async (url) => {
    const config = apiConfig(pluginConfig)
    try {
      return json(
        await stockScreenFields(config, {
          category: url.searchParams.get('category') || undefined,
          query: url.searchParams.get('query') || undefined,
          refresh: readFlag(url, 'refresh')
        })
      )
    } catch (err) {
      return json({ ok: false, error: String(err?.message ?? err).split('\n')[0] }, 400)
    }
  })

  route(stockScreenRunsPath, async (url) => {
    const config = apiConfig(pluginConfig)
    try {
      return json(
        await stockScreenRuns(config, {
          runId: url.searchParams.get('runId') || undefined,
          limit: url.searchParams.get('limit') || undefined
        })
      )
    } catch (err) {
      return json({ ok: false, error: String(err?.message ?? err).split('\n')[0] }, 400)
    }
  })

  return () => disposers.forEach((d) => d())
}
