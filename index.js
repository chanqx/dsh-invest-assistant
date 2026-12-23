/**
 * DSH Host plugin: registers the invest-assistant tools and an agent-preset.
 * @module index
 */
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { loadConfig } from './lib/infra/base/config.js'
import { getStockTicker, renderTickerResults } from './lib/infra/eastmoney/ticker.js'
import { build, downloadFilings, forceBuildStatements } from './lib/application/orchestrator.js'
import { buildEarningsCall, forceBuildEarningsCall, queryEarningsCall } from './lib/application/earningsCall.js'
import { renderBuild as renderEarningsCallBuild, renderQuery as renderEarningsCallQuery } from './lib/interaction/view/earningsCallMarkdown.js'
import { fetchFxRate } from './lib/infra/fx/rate.js'
import { financialDataQuery } from './lib/application/query.js'
import { financialSegmentQuery } from './lib/domain/segment/service.js'
import { generateSegmentConfig, renderSegmentConfigResult } from './lib/application/segmentConfigGenerator.js'
import { filingQa } from './lib/domain/filingQa/service.js'
import { keyMetrics } from './lib/application/keyMetrics.js'
import { createStore, closeStore } from './lib/infra/db/store.js'
import { checkReadOnlySql } from './lib/infra/db/readonlySql.js'
import { registerWebApi } from './lib/interaction/api/webApi.js'
import { startWebServer } from './lib/interaction/api/webServer.js'
import {
  checkFutuEnv,
  ensureFutuEnv,
  futuOptionalText,
  futuRequired,
  futuRequiredText,
  futuStatusText
} from './lib/infra/futu/env.js'
import { ensurePdfEnv, pdfStatusText } from './lib/infra/pdf/env.js'
import {
  get as getUserConfig,
  renderConfig,
  set as setUserConfig,
  summary as userConfigSummary
} from './lib/interaction/config/userConfig.js'
import { STRATEGY_TOOL_SPECS } from './lib/application/strategy/tools.js'
import { OPTION_TOOL_SPECS } from './lib/application/option/tools.js'
import { STOCK_SCREEN_TOOL_SPECS } from './lib/application/stockScreen/tools.js'
import { diagnose, diagnoseSession, listRoles as listDiagnosisRoles } from './lib/application/diagnosis/tools.js'
import { resolveChatClient } from './lib/infra/llm/chat.js'
import { renderDiagnosis, renderDiagnosisPause } from './lib/interaction/view/diagnosisMarkdown.js'
import { renderReportLink, saveDiagnosisReport } from './lib/interaction/view/diagnosisReport.js'
import { industry, industrySession, listRoles as listIndustryRoles } from './lib/application/industry/tools.js'
import { renderIndustry, renderIndustryPause } from './lib/interaction/view/industryMarkdown.js'
import { renderIndustryReportLink, saveIndustryReport } from './lib/interaction/view/industryReport.js'
import { renderExplain as renderStrategyExplain } from './lib/interaction/view/backtestExplainMarkdown.js'
import {
  renderCatalog as renderStrategyCatalog,
  renderQuery as renderStrategyQuery,
  renderRun as renderStrategyRun
} from './lib/interaction/view/backtestMarkdown.js'
import {
  renderOptionChain,
  renderOptionRecommendation,
  renderOptionRuns,
  renderOptionStrategies
} from './lib/interaction/view/optionMarkdown.js'
import { renderPayload as renderStockScreenPayload } from './lib/interaction/view/stockScreenMarkdown.js'

export const name = 'dsh-invest-assistant'
export const inject = ['tools', 'webServer']

export const Config = Schema.object({
  home: Schema.string().description('Workspace directory (default: ${DSH_HOME}/invest-assistant/workspace)'),
  sources: Schema.object({}).description('Data source settings'),
  query: Schema.object({}).description('Query defaults'),
  download: Schema.object({}).description('Filing download settings'),
  storage: Schema.object({}).description('Storage medium settings: {medium: "sqlite", path}'),
  strategy: Schema.object({}).description('Trading-strategy settings (config/strategy/strategy.json): kline/backtest/strategies'),
  diagnosis: Schema.object({}).description('Stock-diagnosis council settings (config/diagnosis/diagnosis.json): roles/budget/executor'),
  industry: Schema.object({}).description('Industry-analysis council settings (config/industry/industry.json): roles/budget/executor'),
  option: Schema.object({}).description('Option recommendation settings (config/option/option.json): chain/history/kelly/strategies'),
  stockScreen: Schema.object({}).description('Stock screen settings (config/stockScreen/stock-screen.json): query/catalog/output'),
  sql: Schema.object({}).description('Read-only SQL policy for invest_sql: {enabled, tables} (off by default)'),
  network: Schema.object({}).description('Web source whitelist for council gap-fill (config/infra/network.json): {webWhitelist: {domestic, global}}'),
  llm: Schema.object({}).description('Optional OpenAI-compatible LLM settings'),
  registerTools: Schema.boolean().default(true).description('Register the invest-assistant tools'),
  webUi: Schema.boolean().default(true).description('Serve interactive profile page at /invest/ui'),
  webPort: Schema.number().description('Fixed port for the interactive page server (default 18888)'),
  webHost: Schema.string().description('Bind host for the interactive page server (default 127.0.0.1)')
}).description('Personal invest assistant (local-first financial data)')

function textOutput(description) {
  return {
    schema: { type: 'string', description },
    render(_args, value) {
      return [{ type: 'text', text: String(value) }]
    }
  }
}

export function apply(ctx, config) {
  let disposeWebApi = () => {}
  const pluginConfig = {
    home: config.home,
    sources: config.sources,
    query: config.query,
    download: config.download,
    storage: config.storage,
    strategy: config.strategy,
    diagnosis: config.diagnosis,
    industry: config.industry,
    option: config.option,
    stockScreen: config.stockScreen,
    sql: config.sql,
    llm: config.llm,
    web: { host: config.webHost, port: config.webPort }
  }
  if (config.webUi !== false) {
    // The page's port comes from config/interaction/web.json (18888 by default), so a user
    // edit of that file pins the URL without touching the host web server.
    const web = loadConfig(pluginConfig).web
    // Fixed-port server first (stable URL); the host server stays as the fallback
    // for when that port is taken, so the page is reachable either way.
    try {
      disposeWebApi = startWebServer(pluginConfig, web, {
        logger: ctx.logger,
        onBindError() {
          hostFallback()
        }
      })
    } catch (err) {
      ctx.logger?.warn?.('invest-assistant web API failed: ' + String(err?.message ?? err))
    }

    function hostFallback() {
      const webServer = ctx.webServer
      if (!webServer) return
      try {
        const dispose = registerWebApi(ctx, pluginConfig)
        disposeWebApi = () => {
          dispose()
        }
      } catch (err) {
        ctx.logger?.warn?.('invest-assistant host web API failed: ' + String(err?.message ?? err))
      }
    }
  }
  ctx.effect(() => () => disposeWebApi())
  const cfg = () => loadConfig({ home: config.home, raw: pluginConfig })

  // Auto-check the optional Python sidecar on activation. This never blocks
  // startup and never throws: a missing interpreter / futu SDK / OpenD client is
  // reported once in the log, and the user can run invest_env_check to fix it.
  // The probe only runs when a configured source still asks for futu; with the
  // default East Money sources it would spawn a Python child for nothing.
  ctx.effect(() => {
    let cancelled = false
    void (async () => {
      try {
        const current = cfg()
        if (!futuRequired(current).needed) {
          ctx.logger?.debug?.('invest-assistant: ' + futuOptionalText(current))
          return
        }
        const report = await checkFutuEnv({ config: current })
        if (cancelled) return
        if (report.ok) ctx.logger?.info?.('invest-assistant: ' + futuStatusText(report))
        else ctx.logger?.warn?.('invest-assistant: ' + futuStatusText(report))
      } catch (err) {
        if (!cancelled) ctx.logger?.debug?.('invest-assistant env check failed: ' + String(err?.message ?? err))
      }
    })()
    return () => {
      cancelled = true
    }
  })

  if (config.registerTools === false) return

  const toolDefs = [
    defineTool({
      name: 'invest_get_stock_ticker',
      description:
        '按公司名或代码查询股票代码、交易所、市场大区、公司类型、年报/季报/半年报类型与监管机构。输入如“阿里巴巴”“腾讯”“BABA”。',
      parameters: {
        company: { type: 'string', required: true, description: 'Company name or ticker, e.g. 阿里巴巴 / 腾讯 / BABA' },
        limit: { type: 'number', description: 'Maximum candidates (default 1)' },
        preferredExchanges: { type: 'string', description: 'Comma-separated exchange preference, e.g. HKG,NASDAQ,NYSE' }
      },
      output: textOutput('Markdown table of candidate stocks'),
      async execute(args) {
        const result = await getStockTicker(cfg(), args.company, {
          limit: args.limit ?? 1,
          preferredExchanges: args.preferredExchanges
        })
        if (result.error) return result.error
        return renderTickerResults(result.results)
      }
    }),
    defineTool({
      name: 'invest_build',
      description:
        '采集指定股票的三大财务报表数据（多期）、归一化入库，并返回幂等采集结果。默认只补齐本地缺失的期间；force=true 时强制重建，且必须用 startPeriod/endPeriod 指定时间范围以限制工作量。输入裸代码如 BABA / 00700 / 600519。',
      parameters: {
        ticker: { type: 'string', required: true, description: 'Bare ticker, e.g. BABA / 00700 / 600519' },
        periods: { type: 'number', description: 'Number of reporting periods (default 16)' },
        startPeriod: { type: 'string', description: 'Range start, e.g. 2024Q1 (required with force)' },
        endPeriod: { type: 'string', description: 'Range end, e.g. FY2025 (required with force)' },
        force: { type: 'boolean', description: 'Force a rebuild inside [startPeriod, endPeriod] (default false)' }
      },
      output: textOutput('Build result message'),
      async execute(args) {
        const opts = {
          periods: args.periods,
          startPeriod: args.startPeriod,
          endPeriod: args.endPeriod,
          force: args.force === true
        }
        try {
          const result =
            args.force === true
              ? await forceBuildStatements(cfg(), args.ticker, opts)
              : await build(cfg(), args.ticker, opts)
          return result.message + (result.warnings?.length ? '\n\n注意：\n- ' + result.warnings.join('\n- ') : '')
        } catch (err) {
          return 'invest_build failed: ' + String(err?.message ?? err)
        }
      }
    }),
    defineTool({
      name: 'invest_financial_query',
      description:
        '查询个股财务指标，返回“分层指标树 × 期间”的 Markdown 表格。支持中文名/英文名/编码、期间、口径；查询时派生毛利率/净利率/ROE/FCF。',
      parameters: {
        ticker: { type: 'string', required: true, description: 'Bare ticker' },
        metrics: { type: 'string', description: 'Comma-separated metric names/codes, e.g. 毛利率,净利润,REVENUE' },
        periods: { type: 'string', description: 'Comma-separated periods, e.g. 2025Q1,FY2024' },
        periodType: {
          type: 'string',
          description: 'SINGLE_Q / CUMULATIVE / FY (default SINGLE_Q with adaptive fallback)'
        },
        limit: { type: 'number', description: 'Number of recent periods to show (default 6)' },
        autoBuild: { type: 'boolean', description: 'Auto-fetch and store missing metrics/periods (default true)' }
      },
      output: textOutput('Markdown financial data table'),
      async execute(args) {
        const result = await financialDataQuery(cfg(), args.ticker, {
          metrics: args.metrics,
          periods: args.periods,
          period_type: args.periodType,
          limit: args.limit,
          autoBuild: args.autoBuild
        })
        return result.markdown ?? result.error ?? 'No data'
      }
    }),
    defineTool({
      name: 'invest_segment_query',
      description:
        '查询公司分部的收入/成本/毛利/EBITA 等数据，返回“分部 × 指标 × 期间”Markdown 表格；需先下载财报并完成分部提取。',
      parameters: {
        ticker: { type: 'string', required: true, description: 'Bare ticker' },
        periods: { type: 'string', description: 'Comma-separated periods (optional)' },
        limit: { type: 'number', description: 'Number of recent periods to show (default 6)' },
        autoBuild: { type: 'boolean', description: 'Auto-extract and store segments when missing (default true)' }
      },
      output: textOutput('Markdown segment data table'),
      async execute(args) {
        const result = await financialSegmentQuery(cfg(), args.ticker, {
          periods: args.periods,
          limit: args.limit,
          autoBuild: args.autoBuild
        })
        return result.markdown
      }
    }),
    defineTool({
      name: 'invest_filing_qa',
      description: '基于已下载的本地财报文件回答问题，返回带 [Cn] 引用的答案或检索片段。需先下载财报。',
      parameters: {
        question: { type: 'string', required: true, description: 'Natural-language question' },
        ticker: { type: 'string', description: 'Bare ticker (inferred from question when omitted)' },
        period: { type: 'string', description: 'Period filter, e.g. 2025Q1 / FY2025' },
        top_k: { type: 'number', description: 'Number of snippets (default 10)' }
      },
      output: textOutput('Answer with citations or ranked snippets'),
      async execute(args) {
        const result = await filingQa(cfg(), args.question, {
          ticker: args.ticker,
          period: args.period,
          top_k: args.top_k
        })
        return result.answer
      }
    }),
    defineTool({
      name: 'invest_download',
      description:
        '按市场下载财报原始 PDF：美股优先 SEC EDGAR，港股/A 股优先巨潮资讯（CNINFO，规避东方财富风控空白文件）；可接着运行三大表采集。source=auto（默认）按市场优先选择，cninfo/eastmoney/sec 可单独指定渠道。',
      parameters: {
        ticker: { type: 'string', required: true, description: 'Bare ticker' },
        types: { type: 'string', description: 'Comma-separated report types (default per market)' },
        startYear: { type: 'number', description: 'Start year' },
        endYear: { type: 'number', description: 'End year' },
        build: { type: 'boolean', description: 'Run a three-statement build after download' },
        source: {
          type: 'string',
          description: 'Download source: auto (default, market-aware), cninfo (巨潮资讯), eastmoney, sec (SEC EDGAR)'
        }
      },
      output: textOutput('Download report message'),
      async execute(args) {
        const result = await downloadFilings(cfg(), args.ticker, {
          types: args.types,
          startYear: args.startYear,
          endYear: args.endYear,
          source: args.source,
          build: args.build === true
        })
        return result.message + (result.warnings.length ? '\n\n注意：\n- ' + result.warnings.join('\n- ') : '')
      }
    }),
    defineTool({
      name: 'invest_metrics',
      description: '列出标准财务指标目录（code、中文名、别名、层级、派生标记），可按报表过滤。',
      parameters: {
        statement: { type: 'string', description: 'income / balance / cashflow / derived' }
      },
      output: textOutput('Metric catalog text'),
      async execute(args) {
        return cfg().catalog.render(args.statement)
      }
    }),
    defineTool({
      name: 'invest_sql',
      description:
        '对本地财务库执行只读 SELECT 查询，返回 JSON 行；供验收与调试。默认关闭，需在插件配置里设 sql.enabled=true 并列出允许的表。',
      parameters: {
        sql: { type: 'string', required: true, description: 'Read-only SQL SELECT statement' }
      },
      output: textOutput('JSON rows'),
      async execute(args) {
        const config = cfg()
        const verdict = checkReadOnlySql(args.sql, config.sql)
        if (!verdict.ok) return verdict.error
        const store = createStore(config)
        try {
          return JSON.stringify(await store.raw(verdict.sql), null, 2)
        } catch (err) {
          return 'invest_sql failed: ' + String(err?.message ?? err)
        } finally {
          await closeStore(store)
        }
      }
    }),
    defineTool({
      name: 'invest_key_metrics',
      description:
        '关键业务指标提取：从财报文本中提取三大表之外的指标（默认资本开支、股票回购、股息），配置见 config/keywordMetrics/keyword-dict.json；默认先构建（无财报文件时自动下载）再返回结果。输入裸代码如 00700 / BABA / 600519。',
      parameters: {
        ticker: { type: 'string', required: true, description: 'Bare ticker, e.g. 00700 / BABA / 600519' },
        codes: {
          type: 'string',
          description:
            'Comma-separated metric codes, e.g. ICS_CAPEX,SHARE_BUYBACK,DIVIDENDS_PAID (default: all configured)'
        },
        build: { type: 'boolean', description: 'Extract from filings before reading (default true)' },
        force: { type: 'boolean', description: 'Re-extract and replace the stored KEYWORD rows (default false)' },
        download: { type: 'boolean', description: 'Download filings when none are on disk (default true)' }
      },
      output: textOutput('Markdown table of extracted key business metrics with source and confidence'),
      async execute(args) {
        try {
          const result = await keyMetrics(cfg(), args.ticker, {
            codes: args.codes
              ? String(args.codes)
                  .split(',')
                  .map((code) => code.trim())
                  .filter(Boolean)
              : undefined,
            build: args.build !== false,
            force: args.force === true,
            download: args.download !== false
          })
          return result.ok ? result.report : result.error
        } catch (err) {
          return 'invest_key_metrics failed: ' + String(err?.message ?? err)
        }
      }
    }),
    defineTool({
      name: 'invest_env_check',
      description:
        '检查/修复插件的外部 Python 依赖：Python 解释器、futu SDK、富途 OpenD 客户端连通性，以及财报 PDF 解析库（pdfplumber/pypdf）。默认只做诊断；install: true 时会在工作区自动创建私有 venv 并安装 PDF 依赖（futu-api 仅在配置为富途取数时安装）。三大表与股东回报默认走东方财富，只有把 sources.statements.provider / sources.shareholderReturns.provider 设为 futu 时才需要 OpenD 与 futu-api，届时才会检查这两项（设为 futu 时美股回购仍按市场路由到东方财富）。',
      parameters: {
        install: {
          type: 'boolean',
          description:
            'Auto-create <workspace>/.filing-venv (pdfplumber + pypdf), plus <workspace>/.futu-venv (futu-api) when a source uses the futu provider (default false)'
        },
        refresh: { type: 'boolean', description: 'Ignore the 60s probe cache and re-check now (default true)' }
      },
      output: textOutput('Markdown environment report for the Python sidecars (futu OpenD + PDF parsing)'),
      async execute(args) {
        try {
          const install = args.install === true
          const current = cfg()
          // OpenD + futu-api are only dependencies of the futu provider. With the
          // default East Money sources nothing needs them, so skip the probe
          // entirely instead of spawning Python to report a missing optional tool.
          const need = futuRequired(current)
          const report = need.needed ? await ensureFutuEnv({ config: current, install }) : null
          const pdf = await ensurePdfEnv({ config: current, install })
          const lines = [report ? futuStatusText(report) : futuOptionalText(current)]
          if (report?.python) {
            lines.push('', '- 解释器: `' + report.python + '`' + (report.source ? '（' + report.source + '）' : ''))
            if (report.pythonVersion) lines.push('- Python: ' + report.pythonVersion)
            lines.push('- futu SDK: ' + (report.sdkVersion ? report.sdkVersion : '未安装'))
            if (report.openD)
              lines.push(
                '- OpenD: ' +
                  report.openD.host +
                  ':' +
                  report.openD.port +
                  ' ' +
                  (report.openD.reachable ? '可连接' : '不可连接')
              )
            lines.push('- 内置脚本: `' + report.script + '`')
          }
          const failed = (report?.attempts ?? []).filter((a) => !a.ok)
          if (failed.length) {
            lines.push('', '**已尝试的解释器**')
            for (const a of failed)
              lines.push(
                '- `' +
                  a.python +
                  '` (' +
                  a.source +
                  '): ' +
                  (a.errorCode ?? 'unknown') +
                  (a.error ? ' — ' + String(a.error).slice(0, 160) : '')
              )
          }
          if (Array.isArray(report?.actions) && report.actions.length) {
            lines.push('', '**本次自动修复**')
            for (const action of report.actions) lines.push('- ' + action)
          }
          if (report && !report.ok) {
            lines.push('', '提示：' + futuRequiredText(current))
          } else if (!report) {
            // East Money sources: OpenD is not a dependency at all.
            lines.push('', '提示：' + futuOptionalText(current))
          }
          // PDF tooling is a separate sidecar: without it the downloaded filings
          // yield no text or table grid, so keyword metrics come back empty.
          lines.push('', '## 财报 PDF 解析', '', pdfStatusText(pdf))
          if (pdf.python) {
            lines.push('', '- 解释器: `' + pdf.python + '`' + (pdf.source ? '（' + pdf.source + '）' : ''))
            lines.push('- 表格抽取: ' + (pdf.usable?.tables ? '可用 ' + pdf.table.version : '缺失（需要 pdfplumber）'))
            lines.push('- 文本抽取: ' + (pdf.usable?.text ? '可用 ' + pdf.text.module : '缺失（需要 pypdf / fitz）'))
            lines.push(
              '- HTML 解析: ' +
                (pdf.usable?.html
                  ? '可用 ' + pdf.html.modules
                  : '缺失（需要 beautifulsoup4 + lxml，分部引擎导入期加载）')
            )
          }
          lines.push('- PDF venv: `' + pdf.venv + '`')
          if (Array.isArray(pdf.attempts) && pdf.attempts.length) {
            lines.push('', '**PDF 已尝试的解释器**')
            for (const a of pdf.attempts) {
              lines.push(
                '- `' +
                  a.python +
                  '` (' +
                  a.source +
                  '): 表格 ' +
                  (a.table ?? '缺失') +
                  ' / 文本 ' +
                  (a.text ?? '缺失') +
                  ' / HTML ' +
                  (a.html ?? '缺失')
              )
            }
          }
          if (Array.isArray(pdf.actions) && pdf.actions.length) {
            lines.push('', '**PDF 本次自动修复**')
            for (const action of pdf.actions) lines.push('- ' + action)
          }
          if (!pdf.ok) {
            lines.push(
              '',
              '提示：PDF 依赖缺失时，资本开支 ICS_CAPEX、股东回报回购、分部提取都会取不到值（提示"未定位到数值"其实是读不出文本）。'
            )
          }
          return lines.join('\n')
        } catch (err) {
          return 'invest_env_check failed: ' + String(err?.message ?? err)
        }
      }
    }),
    defineTool({
      name: 'invest_config_get',
      description:
        '读取工作区用户配置（一期支持 segment-extraction 个股分部提取配置），返回生效来源（用户覆盖/内置默认/未配置）与当前 JSON；省略 section 时列出全部可配置分区。',
      parameters: {
        section: { type: 'string', description: 'segment-extraction (omit to list every section)' },
        ticker: { type: 'string', description: 'Bare ticker; required for segment-extraction' }
      },
      output: textOutput('Effective user configuration as Markdown plus JSON'),
      async execute(args) {
        try {
          const config = cfg()
          const section = args.section ? String(args.section).trim() : ''
          if (!section) {
            const info = userConfigSummary(config, { ticker: args.ticker })
            const lines = [
              '# 用户配置分区',
              '',
              '- 工作区: `' + info.home + '`',
              '- 用户配置目录: `' + info.userConfigDir + '`',
              ''
            ]
            for (const s of info.sections) {
              lines.push(
                '- `' +
                  s.section +
                  '`（' +
                  s.label +
                  '）：' +
                  ({
                    user: '用户覆盖',
                    bundle: '内置默认',
                    none: '未配置',
                    error: '读取失败',
                    'requires-ticker': '需指定 ticker'
                  }[s.source] ?? s.source) +
                  (s.ticker ? ' / ' + s.ticker : '')
              )
            }
            lines.push('', '提示：读取某一分区用 section 参数，例如 section=segment-extraction。')
            return lines.join('\n')
          }
          return renderConfig(getUserConfig(config, { section, ticker: args.ticker }))
        } catch (err) {
          return 'invest_config_get failed: ' + String(err?.message ?? err)
        }
      }
    }),
    defineTool({
      name: 'invest_config_set',
      description:
        '写入工作区用户配置（一期支持 segment-extraction 个股分部提取配置），默认与内置默认深合并，不影响安装包；返回合并后的生效配置。',
      parameters: {
        section: { type: 'string', required: true, description: 'segment-extraction' },
        ticker: { type: 'string', description: 'Bare ticker; required for segment-extraction' },
        value: { type: 'json', description: 'JSON payload: segment-extraction takes the segment config object' },
        mode: { type: 'string', description: 'merge (default) or replace' }
      },
      output: textOutput('Written user configuration as Markdown plus JSON'),
      async execute(args) {
        try {
          const mode = args.mode === 'replace' ? 'replace' : 'merge'
          const info = setUserConfig(cfg(), { section: args.section, ticker: args.ticker, value: args.value, mode })
          if (!info.ok) return 'invest_config_set failed: ' + info.error
          return renderConfig(info)
        } catch (err) {
          return 'invest_config_set failed: ' + String(err?.message ?? err)
        }
      }
    }),
    defineTool({
      name: 'invest_generate_segment_config',
      description:
        '输入上市公司 ticker，读取其本地/已下载财报（缺失时自动下载），分析财报中披露的业务分部与指标口径，生成业务分部提取配置文件。默认复用宿主 LLM 做结构化，未配置 LLM 时退回规则抽取；优先生成预览，确认无误后用 save=true 写入 <workspace>/config/segment/extraction/<TICKER>.json（已有文件需 replace=true 覆盖）。输入如 NVDA / MU / FUTU / 09999 / 09992 / 02400。',
      parameters: {
        ticker: { type: 'string', required: true, description: 'Bare ticker, e.g. NVDA / 09999 / 600519' },
        save: { type: 'boolean', description: 'Persist the generated config to workspace (default false, preview only)' },
        replace: { type: 'boolean', description: 'Overwrite an existing user config (default false)' },
        download: { type: 'boolean', description: 'Auto-download filings when none exist (default true)' },
        maxChars: { type: 'number', description: 'Max filing evidence chars sent to LLM (default 24000)' },
        timeoutMs: { type: 'number', description: 'LLM timeout in milliseconds (default 90000)' }
      },
      output: textOutput('Generated segment extraction config as Markdown plus JSON'),
      async execute(args, exec) {
        try {
          const config = cfg()
          let hostLlm = null
          try {
            hostLlm = { llm: ctx.get('llm'), route: ctx.get('agentDefaultModel')?.currentSelection() }
          } catch {
            hostLlm = null
          }
          const result = await generateSegmentConfig(config, args.ticker, {
            save: args.save === true,
            replace: args.replace === true,
            download: args.download !== false,
            maxChars: args.maxChars,
            timeoutMs: args.timeoutMs,
            signal: exec?.signal,
            hostLlm
          })
          return renderSegmentConfigResult(result)
        } catch (err) {
          return 'invest_generate_segment_config failed: ' + String(err?.message ?? err)
        }
      }
    }),
    defineTool({
      name: 'invest_fx_rate',
      description: '获取实时汇率（1 交易币种 = X 报表币种），来源新浪财经开放接口，Frankfurter 兜底。',
      parameters: {
        from: { type: 'string', required: true, description: 'From currency, e.g. USD' },
        to: { type: 'string', required: true, description: 'To currency, e.g. CNY' }
      },
      output: textOutput('Live FX rate with source'),
      async execute(args) {
        const r = await fetchFxRate(args.from, args.to)
        if (!r) return 'invest_fx_rate failed: all FX sources unavailable'
        return (
          '1 ' +
          String(args.from).toUpperCase() +
          ' = ' +
          r.rate.toFixed(6) +
          ' ' +
          String(args.to).toUpperCase() +
          ' (' +
          r.source +
          ')'
        )
      }
    }),
    defineTool({
      name: 'invest_earnings_call',
      description:
        '财报电话会纪要（Earnings Call 逐字稿）：落到 {workspace}/earnings-call/{ticker}/YYYY-QN.md，中文对照版同目录 YYYY-QN.zh.md。默认先查询本地已有纪要，只构建缺失部分；force=true 时须用 startPeriod/endPeriod 指定窗口强制重建。默认只取英文原文，传 translate=true 才同时生成中文对照版（已存在则直接复用）。数据源为 stockanalysis.com（免费、免鉴权，覆盖美股/港股；A 股无英文电话会）。',
      parameters: {
        ticker: { type: 'string', required: true, description: 'Bare ticker, e.g. TCOM / 00700 / AAPL' },
        mode: {
          type: 'string',
          description: 'query（只查本地）/ build（先查、只补缺失，默认）/ force（强制重建，需窗口）'
        },
        periods: { type: 'string', description: 'Comma-separated periods, e.g. 2026Q3,2026Q2' },
        startPeriod: { type: 'string', description: 'Range start, e.g. 2025Q1 (required with force)' },
        endPeriod: { type: 'string', description: 'Range end, e.g. 2026Q3 (required with force)' },
        force: { type: 'boolean', description: 'Force a rebuild inside [startPeriod, endPeriod] (default false)' },
        translate: {
          type: 'boolean',
          description: 'Overwrite config/earningsCall/earnings-call.json translate.enabled for this call (default: config, i.e. false)'
        }
      },
      output: textOutput('Earnings-call transcript query/build result'),
      async execute(args) {
        const mode = String(args.mode ?? (args.force === true ? 'force' : 'build')).toLowerCase()
        // The host's own LLM is the zero-configuration translation engine: it is
        // already authenticated by the running profile. Resolution is defensive
        // because a profile without the service must degrade to "no translation"
        // rather than fail the transcript fetch that already succeeded.
        let hostLlm = null
        try {
          const llm = ctx.get('llm')
          const route = ctx.get('agentDefaultModel')?.currentSelection()
          if (llm && route) hostLlm = { llm, route }
        } catch {
          hostLlm = null
        }
        const options = {
          periods: args.periods,
          startPeriod: args.startPeriod,
          endPeriod: args.endPeriod,
          translate: args.translate,
          hostLlm
        }
        if (mode === 'query') {
          return renderEarningsCallQuery(
            queryEarningsCall(cfg(), args.ticker, { period: args.periods ? String(args.periods).split(/[,，\s]+/)[0] : undefined })
          )
        }
        if (mode === 'force') {
          if (!args.startPeriod && !args.endPeriod) {
            return 'invest_earnings_call failed: force 模式必须指定 startPeriod 或 endPeriod 作为重建窗口'
          }
          return renderEarningsCallBuild(await forceBuildEarningsCall(cfg(), args.ticker, options))
        }
        return renderEarningsCallBuild(await buildEarningsCall(cfg(), args.ticker, options))
      }
    }),
    defineTool({
      name: 'invest_diagnose',
      description:
        '个股诊断（多 agent 投资委员会）：协调者组织基本面/技术/行业/公司评估/投资大师顾问团分别给出交易建议，' +
        '公司评估专家按生意模式、管理层、价格三维打分，冲突时多轮讨论，讨论结束后每位成员再提出一个' +
        '最希望投资者想清楚的问题；' +
        '默认 50 步上限，超限暂停并返回进展，用户可用同一 sessionId + continue 续跑。输入裸代码如 BABA / 00700 / 600519。',
      parameters: {
        ticker: { type: 'string', description: 'Bare ticker, e.g. BABA / 00700 / 600519' },
        sessionId: { type: 'string', description: '续跑已有诊断会话（配合 continue=true）' },
        continue: { type: 'boolean', description: '续跑该会话（默认 true）；false 表示强制新建' },
        roles: { type: 'string', description: '只启用指定角色，逗号分隔，如 fundamental,buffett' },
        exclude: { type: 'string', description: '排除指定角色，逗号分隔' },
        executor: { type: 'string', description: 'auto | host | inline（默认 auto：优先宿主子 agent）' },
        maxSteps: { type: 'number', description: '本次运行的步数上限（默认取 config/diagnosis/diagnosis.json）' },
        maxRounds: { type: 'number', description: '讨论轮次上限（0 表示不再讨论，直接出报告）' }
      },
      output: textOutput('Markdown 个股诊断报告；暂停时返回进展与续跑指引'),
      async execute(args, exec) {
        const current = cfg()
        const payload = await diagnose(current, args, diagnosisDeps(ctx, current, exec))
        if (!payload.ok) {
          // A run that failed upstream still owes the caller the per-member
          // reasons: that text is what turns "it did not work" into a fix.
          const reasons = Array.isArray(payload.reasons) && payload.reasons.length
            ? '\n' + payload.reasons.map((line) => '- ' + line).join('\n')
            : ''
          const session = payload.sessionId ? '\n会话：' + payload.sessionId : ''
          return 'invest_diagnose failed: ' + String(payload.error ?? '未知错误') + session + reasons +
            (payload.hint ? '\n' + payload.hint : '')
        }
        return withReportLink(current, payload, payload.status === 'paused'
          ? renderDiagnosisPause(payload)
          : renderDiagnosis(payload, { disclaimer: current.diagnosis?.report?.disclaimer }), exec?.agent?.session?.id)
      }
    }),
    defineTool({
      name: 'invest_diagnose_session',
      description: '查看已保存的个股诊断会话（进度、各成员观点、未收敛分歧），不消耗步数。',
      parameters: {
        sessionId: { type: 'string', required: true, description: '诊断会话 id' }
      },
      output: textOutput('会话快照（Markdown）'),
      async execute(args, exec) {
        const payload = diagnoseSession(cfg(), args)
        if (!payload.ok) return 'invest_diagnose_session failed: ' + String(payload.error)
        // Anything that is not a finished run still owes the reader a decision.
        return withReportLink(cfg(), payload, payload.status === 'completed'
          ? renderDiagnosis(payload)
          : renderDiagnosisPause(payload), exec?.agent?.session?.id)
      }
    }),
    defineTool({
      name: 'invest_diagnose_roles',
      description: '列出个股诊断委员会的角色配置（id、名称、关注点）与预算/执行器设置。',
      parameters: {},
      output: textOutput('角色清单（Markdown）'),
      async execute() {
        return renderDiagnosisRoles(listDiagnosisRoles(cfg()))
      }
    }),
    defineTool({
      name: 'invest_industry',
      description:
        '行业分析（多 agent 研究委员会）：按 config/industry/<id>.json 冻结行业口径、数据锚与成员公司财务证据包，' +
        '由市场体量/竞争优势/利润/个股四位分析师并行产出模块，审计师逐项核验，存在质询或审计矛盾时多轮讨论；' +
        '输出完整行业报告（含核心结论、来源总表、审计校验表、数据缺口清单）。默认 50 步上限，超限暂停，' +
        '可用同一 sessionId + continue 续跑。',
      parameters: {
        industry: { type: 'string', description: '行业配置 id，如 coal（煤炭）、liner（集运）、chipdesign（芯片设计）、hotel（酒店住宿）或 payment（支付与清算）；续跑时可不传' },
        tickers: { type: 'string', description: '可选：覆盖成员公司代码，逗号分隔，如 601088,601225,600188' },
        sessionId: { type: 'string', description: '续跑已有行业分析会话（配合 continue=true）' },
        continue: { type: 'boolean', description: '续跑该会话（默认 true）；false 表示强制新建' },
        roles: { type: 'string', description: '只启用指定角色，逗号分隔，如 market,moat,profit,company,auditor' },
        exclude: { type: 'string', description: '排除指定角色，逗号分隔' },
        executor: { type: 'string', description: 'auto | host | inline（默认 auto：优先宿主子 agent）' },
        maxSteps: { type: 'number', description: '本次运行的步数上限（默认取 config/industry/industry.json）' },
        maxRounds: { type: 'number', description: '讨论轮次上限（0 表示不讨论，直接出报告）' }
      },
      output: textOutput('Markdown 行业分析报告；暂停时返回进展与续跑指引'),
      async execute(args, exec) {
        const current = cfg()
        const payload = await industry(current, args, diagnosisDeps(ctx, current, exec))
        if (!payload.ok) {
          const reasons = Array.isArray(payload.reasons) && payload.reasons.length
            ? '\n' + payload.reasons.map((line) => '- ' + line).join('\n')
            : ''
          const session = payload.sessionId ? '\n会话：' + payload.sessionId : ''
          const available = Array.isArray(payload.available) && payload.available.length
            ? '\n可用行业：' + payload.available.join('、')
            : ''
          return 'invest_industry failed: ' + String(payload.error ?? '未知错误') + session + reasons + available +
            (payload.hint ? '\n' + payload.hint : '')
        }
        return withIndustryReportLink(current, payload, payload.status === 'paused'
          ? renderIndustryPause(payload)
          : renderIndustry(payload, { disclaimer: current.industry?.report?.disclaimer }), exec?.agent?.session?.id)
      }
    }),
    defineTool({
      name: 'invest_industry_session',
      description: '查看已保存的行业分析会话（进度、各模块结论、未收敛冲突、证据包），不消耗步数。',
      parameters: {
        sessionId: { type: 'string', required: true, description: '行业分析会话 id（ix_ 开头）' }
      },
      output: textOutput('会话快照（Markdown）'),
      async execute(args, exec) {
        const payload = industrySession(cfg(), args)
        if (!payload.ok) return 'invest_industry_session failed: ' + String(payload.error)
        return withIndustryReportLink(cfg(), payload, payload.status === 'completed'
          ? renderIndustry(payload)
          : renderIndustryPause(payload), exec?.agent?.session?.id)
      }
    }),
    defineTool({
      name: 'invest_industry_roles',
      description: '列出行业分析委员会的角色配置（id、名称、关注点、persona 来源）与可用的行业配置 id。',
      parameters: {},
      output: textOutput('角色与行业清单（Markdown）'),
      async execute() {
        return renderIndustryRoles(listIndustryRoles(cfg()))
      }
    }),
    // Trading-strategy facade: specs live in lib/application/strategy/tools.js so the
    // domain owns its flags; the host only wraps them with defineTool + renderer.
    ...STRATEGY_TOOL_SPECS.map((spec) =>
      defineTool({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output: textOutput(spec.output),
        async execute(args) {
          return renderStrategyPayload(spec.name, await spec.run(cfg(), args))
        }
      })
    ),
    // Option recommendation facade: same split as the strategy tools — specs and
    // payloads live in lib/application/option/, the host only adds the renderer.
    ...OPTION_TOOL_SPECS.map((spec) =>
      defineTool({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output: textOutput(spec.output),
        async execute(args) {
          return renderOptionPayload(spec.name, await spec.run(cfg(), args))
        }
      })
    ),
    // Stock-screen facade: specs/payloads live in lib/application/stockScreen/,
    // the host only wraps them with defineTool + the Markdown renderer.
    ...STOCK_SCREEN_TOOL_SPECS.map((spec) =>
      defineTool({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output: textOutput(spec.output),
        async execute(args) {
          return renderStockScreenPayload(spec.name, await spec.run(cfg(), args))
        }
      })
    )
  ]

  for (const def of toolDefs) {
    ctx.tools.register(guardTool(def))
  }
}

/**
 * Assemble the diagnosis dependencies from the host context.
 *
 * Everything here is optional by design: a host without `subagents` still runs
 * the council through the inline LLM executor, and a profile without an LLM
 * gets an explicit "no executor" error instead of a stack trace.
 * @param {any} ctx cordis context
 * @param {any} config resolved plugin config
 * @param {any} exec tool execution context (carries the live parent agent)
 */
function diagnosisDeps(ctx, config, exec) {
  const deps = { parent: exec?.agent ?? null, subagents: null, chat: null, web: null, signal: exec?.signal }
  try {
    deps.web = ctx.get('web') ?? null
  } catch {
    deps.web = null
  }
  try {
    deps.subagents = ctx.get('subagents') ?? null
  } catch {
    deps.subagents = null
  }
  try {
    const hostLlm = { llm: ctx.get('llm'), route: ctx.get('agentDefaultModel')?.currentSelection() }
    deps.chat = resolveChatClient(config, { hostLlm, settings: config?.diagnosis?.llm })?.chat ?? null
  } catch {
    deps.chat = null
  }
  return deps
}

/**
 * Append the durable-report link to a rendered answer.
 *
 * Every call writes its own file (the name carries that payload's updatedAt), so
 * a resumed run keeps both the earlier pause snapshot and the finished report.
 * A write failure degrades to the plain answer: losing the link must never cost
 * the reader the diagnosis itself.
 * @param {any} config resolved plugin config
 * @param {any} payload diagnosis payload
 * @param {string} text rendered Markdown answer
 * @param {string} [sessionId] host session id authorizing the report read
 */
function withReportLink(config, payload, text, sessionId) {
  try {
    const saved = saveDiagnosisReport(config, payload, sessionId)
    return text + '\n\n---\n\n' + renderReportLink(saved)
  } catch (error) {
    return text + '\n\n---\n\n完整报告写入失败：' + String(error?.message ?? error)
  }
}

/** Render the role roster for invest_diagnose_roles. */
function renderDiagnosisRoles(payload) {
  const lines = ['## 个股诊断委员会', '']
  lines.push('| 角色 id | 名称 | 类型 | 关注点 | persona 来源 |', '| --- | --- | --- | --- | --- |')
  for (const role of payload.roles) {
    // Showing the persona source is what makes a broken `personaFile` visible
    // from the tool output alone, without reading the config file.
    const source = role.personaSource === 'file'
      ? '`' + role.personaFile + '`'
      : role.personaSource === 'fallback' ? '内联（引用失败）' : '内联'
    lines.push(
      '| ' + role.id + ' | ' + role.name + ' | ' + role.kind + ' | ' + (role.focus || '—') + ' | ' + source + ' |'
    )
  }
  lines.push('')
  if (payload.warnings?.length) {
    lines.push('⚠️ persona 引用问题：')
    for (const warning of payload.warnings) lines.push('- ' + warning)
    lines.push('')
  }
  lines.push(
    '执行器：' + payload.settings.executor + ' · 步数上限 ' + payload.settings.maxSteps +
    ' · 讨论轮次上限 ' + payload.settings.maxRounds + ' · 并发 ' + payload.settings.concurrency
  )
  return lines.join('\n')
}

/**
 * Pick the Markdown renderer for a trading-strategy tool payload.
 * @param {string} toolName
 * @param {any} payload facade payload
 */
function renderStrategyPayload(toolName, payload) {
  if (toolName === 'invest_strategy_list') return renderStrategyCatalog(payload)
  if (toolName === 'invest_strategy_detail') return renderStrategyCatalog({ strategies: [payload.strategy] })
  if (toolName === 'invest_strategy_run') return renderStrategyRun(payload.run)
  if (toolName === 'invest_strategy_explain') return renderStrategyExplain(payload)
  return renderStrategyQuery(payload)
}

/**
 * Pick the renderer for an `invest_option_*` tool result.
 * @param {string} toolName @param {any} payload
 */
function renderOptionPayload(toolName, payload) {
  if (toolName === 'invest_option_strategies') return renderOptionStrategies(payload)
  if (toolName === 'invest_option_chain') return renderOptionChain(payload)
  if (toolName === 'invest_option_runs') return renderOptionRuns(payload)
  return renderOptionRecommendation(payload)
}

/**
 * Assemble the industry-analysis dependencies from the host context.
 * Mirrors diagnosisDeps: every host service is optional, and the LLM chat client
 * falls back to null so a missing executor becomes an explicit error.
 * @param {any} ctx cordis context
 * @param {any} config resolved plugin config
 * @param {any} exec tool execution context
 */
function industryDeps(ctx, config, exec) {
  const deps = { parent: exec?.agent ?? null, subagents: null, chat: null, web: null, signal: exec?.signal }
  try {
    deps.web = ctx.get('web') ?? null
  } catch {
    deps.web = null
  }
  try {
    deps.subagents = ctx.get('subagents') ?? null
  } catch {
    deps.subagents = null
  }
  try {
    const hostLlm = { llm: ctx.get('llm'), route: ctx.get('agentDefaultModel')?.currentSelection() }
    deps.chat = resolveChatClient(config, { hostLlm, settings: config?.industry?.llm })?.chat ?? null
  } catch {
    deps.chat = null
  }
  return deps
}

/**
 * Append the durable industry-report link to a rendered answer.
 * A write failure degrades to the plain answer.
 * @param {any} config resolved plugin config
 * @param {any} payload industry payload
 * @param {string} text rendered Markdown answer
 * @param {string} [sessionId] host session id authorizing the report read
 */
function withIndustryReportLink(config, payload, text, sessionId) {
  try {
    const saved = saveIndustryReport(config, payload, sessionId)
    return text + '\n\n---\n\n' + renderIndustryReportLink(saved)
  } catch (error) {
    return text + '\n\n---\n\n完整报告写入失败：' + String(error?.message ?? error)
  }
}

/** Render the role roster and available industries for invest_industry_roles. */
function renderIndustryRoles(payload) {
  const lines = ['## 行业分析委员会', '']
  lines.push('| 角色 id | 名称 | 类型 | 关注点 | persona 来源 |', '| --- | --- | --- | --- | --- |')
  for (const role of payload.roles) {
    const source = role.personaSource === 'file'
      ? '`' + role.personaFile + '`'
      : role.personaSource === 'fallback' ? '内联（引用失败）' : '内联'
    lines.push(
      '| ' + role.id + ' | ' + role.name + ' | ' + role.kind + ' | ' + (role.focus || '—') + ' | ' + source + ' |'
    )
  }
  lines.push('')
  lines.push('可用行业配置：' + ((payload.industries ?? []).join('、') || '（无）'))
  lines.push('')
  if (payload.warnings?.length) {
    lines.push('⚠️ persona 引用问题：')
    for (const warning of payload.warnings) lines.push('- ' + warning)
    lines.push('')
  }
  lines.push(
    '执行器：' + payload.settings.executor + ' · 步数上限 ' + payload.settings.maxSteps +
    ' · 讨论轮次上限 ' + payload.settings.maxRounds + ' · 并发 ' + payload.settings.concurrency
  )
  return lines.join('\n')
}

/**
 * Wrap a tool definition so a rejection can never escape into the host.
 *
 * The host installs `process.on('unhandledRejection')` and reports any escaped
 * rejection as `dsh: fatal load failure` before exiting 1 — which closes the
 * whole application, not just the tool call. Tool bodies therefore must always
 * resolve; a failure is reported as a `failed:` text result instead.
 * @param {any} def tool definition from defineTool
 * @returns {any} definition with a non-throwing execute
 */
function guardTool(def) {
  const run = def.execute
  return {
    ...def,
    async execute(args, exec) {
      try {
        return await run(args, exec)
      } catch (err) {
        return def.name + ' failed: ' + String(err?.message ?? err)
      }
    }
  }
}
