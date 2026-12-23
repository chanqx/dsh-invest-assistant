/**
 * Plugin configuration: three-layer override (review principle 4).
 * Layers, highest priority last:
 *   1. bundled defaults  <packageRoot>/config/<owner>/<file>.json  (read-only, ships in the bundle)
 *   2. user overrides    <workspace>/config/<owner>/<file>.json    (editable, survives upgrades)
 *   3. runtime arguments                             (tool / CLI parameters)
 * @module lib/infra/base/config
 */
import path from 'node:path'
import fs from 'node:fs'
import { PACKAGE_ROOT, ensureDirs, pathsFor, readJson, resolveHome, stripBom } from './util.js'
import { loadCatalog } from './catalog.js'

/**
 * @typedef {Object} InvestConfig
 * @property {string} packageRoot
 * @property {string} home Workspace directory (all runtime data lives here)
 * @property {ReturnType<typeof pathsFor>} paths
 * @property {import('./catalog.js').MetricCatalog} catalog
 * @property {any} fieldMapping
 * @property {any} stockSearch
 * @property {any} keywordDict
 * @property {any} eastmoneyStatements
 * @property {{enabled:boolean, tables:string[]}} sql
 * @property {any} raw
 * @property {{statements:{provider:string,fallback:boolean}, shareholderReturns:{provider:string,fallback:boolean}, futu:{enabled:boolean,command:string,python:string,args:string[]|null,openDHost:string,openDPort:number,sdkMin:string,timeoutMs:number}}} sources
 * @property {{autoBackfillThreshold:number, defaultPeriods:number, maxPeriods:number, qaTopK:number}} query
 * @property {{userAgent:string, retries:number, retryDelayMs:number, startYear:number|null, endYear:number|null, python:string}} download
 * @property {{baseUrl:string, apiKey:string, model:string, timeoutMs:number}|null} llm
 */

/** Web settings of the interactive page, also used as the plugin Config default. */
export const DEFAULT_WEB = { host: '127.0.0.1', port: 18888 }

const DEFAULTS = {
  sources: {
    // Statements default to East Money's public F10 datacenter: plain HTTP, no
    // OpenD client and no futu SDK, so a fresh install builds statements without
    // any external environment. Set provider to 'futu' to use OpenD instead —
    // that is the only case where futu-api + a logged-in OpenD client is needed.
    // `fallback: false` keeps the default path entirely free of futu: asking
    // OpenD after an East Money failure would spawn a Python probe.
    statements: { provider: 'eastmoney', fallback: false },
    // Shareholder returns default to East Money's datacenter (no OpenD needed).
    // When the user opts into `provider: 'futu'`, dividends follow Futu, but
    // US buy-backs are still routed to East Money because Futu's buy-back API
    // only covers HK / A shares. Set provider to 'futu' to use Futu where possible.
    shareholderReturns: { provider: 'eastmoney', fallback: false },
    futu: {
      enabled: false,
      command: '',
      python: '',
      args: null,
      openDHost: '',
      openDPort: 0,
      sdkMin: '',
      timeoutMs: 180000
    }
  },
  query: { autoBackfillThreshold: 4, defaultPeriods: 6, maxPeriods: 16, qaTopK: 10 },
  storage: { medium: 'sqlite', path: '', url: '', user: 'root', password: '', host: '', port: 3306, database: '' },
  // Short-lived quote cache and Futu batch size for the company-list tab.
  company: { cacheTtlMs: 60000, batchSize: 20, quoteTimeoutMs: 30000 },
  download: {
    userAgent: 'dsh-invest-assistant/0.1 (contact: set download.userAgent)',
    retries: 3,
    retryDelayMs: 1500,
    startYear: null,
    endYear: null,
    python: ''
  },
  // Trading-strategy defaults (K-line window, costs, strategy parameters). Every
  // tunable lives here or in config/strategy/strategy.json, never in code (CLAUDE.md 5.2).
  strategy: {
    kline: { ktype: 'K_DAY', autype: 'QFQ', maxCount: 1000, pageDelayMs: 350, maxAgeDays: 7, timeoutMs: 180000 },
    backtest: {
      defaultCapital: 1000000,
      maxWindowYears: 20,
      fillModel: 'next_open',
      commissionBps: 3,
      minCommission: 0,
      slippageBps: 2,
      stampDutyBps: { CN: 5, HK: 0, US: 0 },
      riskFreeRatePct: 2,
      tradingDaysPerYear: 252,
      lotSize: { US: 1, HK: 100, CN: 100 },
      benchmark: 'buy_and_hold'
    },
    strategies: {
      turtle: {
        enabled: true,
        params: {
          entryPeriod: 20,
          exitPeriod: 10,
          atrPeriod: 20,
          atrMethod: 'wilder',
          stopAtrMultiple: 2,
          riskPerUnitPct: 1,
          maxUnits: 4,
          addOnAtrMultiple: 0.5,
          stopMode: 'last_entry',
          entryTrigger: 'close',
          exitTrigger: 'touch',
          volumeConfirm: true,
          volumePeriod: 20,
          volumeMultiple: 1,
          volTargetPct: 0,
          maxPositionPct: 100,
          allowShort: false,
          system2: { enabled: false, entryPeriod: 55, exitPeriod: 20 }
        }
      },
      vsa: {
        enabled: true,
        params: {
          atrPeriod: 20,
          atrMethod: 'wilder',
          spreadPeriod: 20,
          volumePeriod: 20,
          closeLookback: 20,
          trendPeriod: 50,
          entries: 'either',
          narrowSpreadRatio: 0.8,
          wideSpreadMultiple: 1.5,
          noSupplyVolumeRatio: 0.7,
          ultraVolumeMultiple: 2,
          closeUpperFraction: 0.6,
          closeLowerFraction: 0.4,
          testTolerancePct: 0.5,
          requireSupportTouch: false,
          requireTrend: true,
          stopAtrMultiple: 2,
          stopBufferAtr: 0.25,
          riskCapAtrMultiple: 3,
          riskPerUnitPct: 1,
          maxPositionPct: 25,
          volTargetPct: 0,
          exitAtrMultiple: 3,
          exitOnNoDemand: true,
          exitOnUpthrust: true,
          upthrustVolumeRatio: 1.5,
          exitOnClimax: true,
          minHoldBars: 3
        }
      },
      trend: {
        enabled: true,
        params: {
          mode: 'dual_ma',
          fastPeriod: 50,
          slowPeriod: 200,
          tsmomPeriod: 252,
          atrPeriod: 20,
          atrMethod: 'wilder',
          stopAtrMultiple: 3,
          trailingAtrMultiple: 0,
          riskPerUnitPct: 2,
          maxPositionPct: 100
        }
      },
      meanrev: {
        enabled: true,
        params: {
          mode: 'either',
          bandPeriod: 20,
          bandMultiple: 2,
          rsiPeriod: 2,
          rsiEntry: 10,
          rsiExit: 70,
          exitMode: 'middle',
          maxHoldBars: 10,
          trendPeriod: 200,
          requireUptrend: true,
          atrPeriod: 20,
          atrMethod: 'wilder',
          stopAtrMultiple: 3,
          riskPerUnitPct: 2,
          maxPositionPct: 100
        }
      },
      livermore: {
        enabled: true,
        params: {
          trendPeriod: 150,
          trendSlopeBars: 20,
          swingLookback: 20,
          consolidationLookback: 20,
          consolidationMinBars: 10,
          atrPeriod: 20,
          atrMethod: 'wilder',
          entries: 'continuation',
          entryTrigger: 'close',
          breakoutAtrMultiple: 0.25,
          closeUpperFraction: 0.6,
          volumeConfirm: true,
          volumePeriod: 20,
          volumeMultiple: 1.5,
          confirmBars: 1,
          requireConsolidation: true,
          consolidationMaxAtrMultiple: 3,
          reversalLookback: 30,
          riskPerUnitPct: 1,
          maxPositionPct: 100,
          maxUnits: 4,
          probeFraction: 0.5,
          addOnAtrMultiple: 1,
          addScale: 0.6,
          stopAtrMultiple: 2,
          maxLossPct: 10,
          stopMode: 'last_entry',
          volTargetPct: 0,
          exitOnKeyPointBreak: true,
          exitBreakLookback: 10,
          exitOnTrendBreak: false,
          trailingAtrMultiple: 3,
          maxHoldBars: 0,
          timeStopMinGainAtr: 1,
          extensionAtrMultiple: 0
        }
      },
      high52: {
        enabled: true,
        params: {
          lookbackPeriod: 252,
          exitMaPeriod: 50,
          requireMomentum: false,
          tsmomPeriod: 252,
          atrPeriod: 20,
          atrMethod: 'wilder',
          stopAtrMultiple: 3,
          trailingAtrMultiple: 0,
          volumeConfirm: false,
          volumePeriod: 20,
          volumeMultiple: 1,
          riskPerUnitPct: 2,
          maxPositionPct: 100
        }
      },
      vcp: {
        enabled: true,
        params: {
          trendPeriod: 200,
          midPeriod: 50,
          trendSlopeBars: 20,
          maxFromHighPct: 25,
          baseLookback: 120,
          reversalPct: 3,
          minContractions: 2,
          maxContractions: 4,
          contractionRatio: 0.8,
          maxBaseDepthPct: 35,
          dryUpPeriod: 10,
          volumePeriod: 50,
          dryUpRatio: 0.8,
          breakoutVolumeMultiple: 1.5,
          exitMaPeriod: 50,
          atrPeriod: 20,
          atrMethod: 'wilder',
          stopAtrMultiple: 2,
          trailingAtrMultiple: 0,
          riskPerUnitPct: 2,
          maxPositionPct: 100
        }
      }
    }
  },
  // The interactive page has its own server on a fixed port so its URL never
  // moves with the host web port; port 0 lets the OS pick a free one.
  web: { host: DEFAULT_WEB.host, port: DEFAULT_WEB.port },
  // Read-only SQL policy for invest_sql. Off by default: the tool exposes raw
  // SELECT, so enabling it is a deliberate act done through the plugin config
  // (`sql: {enabled: true, tables: [...]}`), never through a shipped file.
  sql: { enabled: false, tables: [] },
  // Web source whitelist for the councils' gap-fill. Domains are grouped by
  // network region: mainland-China users reach `domestic` reliably while
  // `global` sites may need a proxy, so the prompt can steer members to sources
  // that are actually reachable. Empty lists disable the check entirely.
  network: {
    webWhitelist: {
      domestic: [],
      global: []
    }
  },
  // Stock-diagnosis defaults (config/diagnosis/diagnosis.json): the multi-agent council's
  // step budget, discussion rounds, executor channel and conflict thresholds.
  // The role roster and personas live in the JSON file only — they are content,
  // not knobs, and users edit them there.
  diagnosis: {
    maxSteps: 50,
    maxRounds: 2,
    concurrency: 5,
    maxSpeakersPerRound: 4,
    executor: 'auto',
    // Discussion and closing rounds only re-read the frozen evidence pack, so
    // they default to one plain LLM call per member instead of a full child
    // agent. 'host' restores the heavier path for every round.
    discussionExecutor: 'inline',
    // When true, council members may use the host's web_fetch / web_search to
    // fill genuine evidence gaps with public data and must cite sources. Set
    // false to keep a diagnosis strictly local-first.
    webGapFill: true,
    subagent: { provider: 'spawn', maxDepth: 1, timeoutMs: 300000 },
    llm: { timeoutMs: 180000, maxTokens: 2400, temperature: 0.2, retries: 1 },
    conflict: { confidenceGap: 30 },
    evidence: {
      metrics: [],
      limit: 6,
      periodType: '',
      segment: { enabled: true, limit: 4 },
      keyMetrics: { enabled: true },
      technical: { enabled: true, strategy: 'turtle', lookbackYears: 2 },
      // Market price / multiples come from the futu snapshot; EV needs the
      // balance-sheet lines named here, because the snapshot carries none of them.
      valuation: {
        enabled: true,
        debtMetrics: ['SHORT_TERM_BORROWING', 'LONG_TERM_BORROWING', 'BONDS_PAYABLE', 'LEASE_LIABILITY'],
        cashMetric: 'CASH_AND_EQUIVALENTS',
        ebitMetric: 'OPERATING_INCOME',
        fcfMetric: 'FREE_CASH_FLOW',
        // Capital-return ratios need a point-in-time equity balance and an
        // effective tax rate; the equity list is ordered, consolidated first.
        equityMetrics: ['TOTAL_EQUITY', 'EQUITY_PARENT'],
        netIncomeMetric: 'NET_INCOME',
        pretaxMetric: 'PRETAX_INCOME',
        taxMetric: 'INCOME_TAX',
        // 口径说明（非计算参数）：equityMetrics 按「合并优先」排序，与 NET_INCOME
        // （合并净利润）配对，分子分母同为合并口径、自洽；由 evidence.valuationText
        // 打印给委员会，避免角色混用归母口径。
        basisNote: 'equityMetrics 按合并优先（TOTAL_EQUITY 在前、EQUITY_PARENT 在后）；ROE / Graham 数字的权益取合并口径、净利润取 NET_INCOME（合并），分子分母自洽。若改用归母权益须同时把净利润换成 NET_INCOME_PARENT。'
      },
      // Accounting-quality scores run over cells already in the financial block.
      // `metrics` maps each line the scores read to a metric code; empty means
      // use the module's own defaults.
      forensics: { enabled: true, metrics: {} },
      graham: { enabled: true, receivablesDiscount: 0.75, inventoryDiscount: 0.5, ncavBuyRatio: 0.6667, metrics: {} }
    },
    report: { disclaimer: '' },
    roles: []
  },
  // Industry-council defaults (config/industry/industry.json): the multi-agent council
  // that analyzes a whole industry instead of one ticker. The role roster and
  // the per-industry module files live in the JSON file only — they are content,
  // not knobs, and users edit them there.
  industry: {
    maxSteps: 50,
    maxRounds: 2,
    concurrency: 5,
    maxSpeakersPerRound: 4,
    executor: 'auto',
    discussionExecutor: 'inline',
    // When true, council members may use the host's web_fetch / web_search to
    // fill genuine evidence gaps with public data and must cite sources.
    webGapFill: true,
    // Centralized web gap-fill: the coordinator fetches these many queries /
    // results once through the host web service and freezes them into the pack.
    webEvidence: {
      maxQueries: 6,
      maxResults: 5,
      timeoutMs: 12000,
      maxSources: 20,
      maxSnippetChars: 400
    },
    // Minimum number of Markdown tables each role should include in its module.
    outputTables: 4,
    subagent: { provider: 'spawn', maxDepth: 1, timeoutMs: 300000 },
    llm: { timeoutMs: 180000, maxTokens: 2400, temperature: 0.2, retries: 1 },
    conflict: { confidenceGap: 30 },
    evidence: {
      metrics: [],
      limit: 6,
      periodType: '',
      segment: { enabled: true, limit: 4 },
      keyMetrics: { enabled: true },
      // 行业模块文件：每个行业一个 config/industry/<ID>.json，program 字段描述
      // 该行业特有的数据采集步骤，由协调者按顺序执行（invest_* 工具优先）。
      modules: {}
    },
    report: { disclaimer: '' },
    // 通用委员会角色（所有行业共用）。行业特有角色写在行业模块的 roles 字段，
    // 运行时与通用角色合并。
    roles: []
  },
  llm: null,
  // Option recommendation defaults (config/option/option.json). Structurally identical
  // to the shipped file so the user copy only needs the keys it overrides.
  // Chain/history/kelly thresholds are knobs; `strategies` holds one block per
  // strategy family so a new family is a config addition, never a code edit.
  option: {
    chain: {
      expiryWindowDays: 60,
      expiryPolicy: 'nearest_after',
      maxStrikesPerSide: 12,
      deltaMin: 0.05,
      deltaMax: 0.95,
      minVolume: 10,
      minOpenInterest: 100,
      maxSpreadPct: 15,
      maxContracts: 40,
      subscribeDelayMs: 1200,
      timeoutMs: 180000
    },
    history: { quoteDays: 10, klineDays: 20, enabled: true, maxAgeDays: 1 },
    kelly: {
      fraction: 0.25,
      maxFraction: 0.35,
      gridPoints: 1000,
      volSource: 'iv',
      ivBlendWeight: 0.7,
      driftCapAnnualPct: 150,
      minExpectedReturn: 0.05,
      topN: 5,
      minContracts: 1
    },
    strategies: {
      input: { enabled: true, deltaTiers: [0.3, 0.5, 0.7] },
      vertical: { enabled: true, widthTiers: [1, 2, 3], shortDelta: 0.3 },
      straddle: { enabled: true },
      strangle: { enabled: true, putDelta: 0.3, callDelta: 0.3 },
      iron_condor: { enabled: true, shortDelta: 0.25, wingDelta: 0.1, wingWidthPct: 2 },
      butterfly: { enabled: true, wingWidthPct: 3 },
      classic: { enabled: true, families: ['vertical', 'straddle', 'strangle', 'iron_condor', 'butterfly'] }
    },
    recommend: {
      defaultCapital: 100000,
      maxLossPct: 5,
      allowNakedShort: false,
      keepRuns: 50,
      ivCheapRatio: 0.9,
      ivRichRatio: 1.1,
      trendLookbackDays: 5
    }
  },
  // Stock-screen defaults (config/stockScreen/stock-screen.json). Structurally identical
  // to the shipped file so the user copy only needs the keys it overrides.
  stockScreen: {
    query: {
      defaultMarket: ['HK'],
      pageSize: 50,
      maxPages: 10,
      maxRecords: 1000,
      timeoutMs: 120000,
      keepRuns: 50
    },
    catalog: { cacheDays: 7 },
    output: {
      markdownRows: 100,
      defaultRetrieve: ['basic.CODE', 'basic.NAME', 'simple.MARKET_CAP', 'simple.PE_TTM', 'financial.ROE']
    }
  }
}

/** Resolve a config file, preferring the user workspace copy over the bundled one. */
function configFile(paths, packageRoot, name) {
  const user = path.join(paths.userConfig, name)
  if (fs.existsSync(user)) return { file: user, source: 'user' }
  return { file: path.join(packageRoot, 'config', name), source: 'bundle' }
}

/** Read a JSON config through the override chain. */
function readConfigJson(paths, packageRoot, name) {
  const { file, source } = configFile(paths, packageRoot, name)
  const value = readJson(file)
  return { value, file, source }
}

/**
 * Build the effective configuration.
 * @param {Partial<InvestConfig> & {home?: string}} [options]
 * @returns {InvestConfig & {settings: any}}
 */
export function loadConfig(options = {}) {
  const home = resolveHome(options)
  const paths = pathsFor(home)
  ensureDirs(paths)
  const packageRoot = PACKAGE_ROOT
  const raw0 = options.raw ?? {}
  const raw = merge(DEFAULTS, raw0)
  // sources.json makes the data-source choice editable from the workspace
  // (<workspace>/config/infra/sources.json) instead of the installed profile patch:
  // DEFAULTS < bundle/user sources.json < plugin config arguments.
  const sourcesFile = readConfigJson(paths, packageRoot, 'infra/sources.json')
  const sources = merge(merge(DEFAULTS.sources, sourcesFile.value ?? {}), raw0.sources ?? {})

  const catalogFile = configFile(paths, packageRoot, 'statement/metric-catalog.json')
  const fieldMappingFile = readConfigJson(paths, packageRoot, 'statement/field-mapping.json')
  const stockSearchFile = readConfigJson(paths, packageRoot, 'infra/stock-search.json')
  const keywordDictFile = readConfigJson(paths, packageRoot, 'keywordMetrics/keyword-dict.json')
  const cninfoFile = readConfigJson(paths, packageRoot, 'filing/cninfo.json')
  // East Money statement item table (Chinese code -> field id / metric).
  const eastmoneyStatementsFile = readConfigJson(paths, packageRoot, 'infra/eastmoney-statements.json')
  // Earnings-call transcript source settings (bundle copy < user copy < args).
  const earningsCallFile = readConfigJson(paths, packageRoot, 'earningsCall/earnings-call.json')
  // web.json pins the interactive page port (bundle copy < user copy < args).
  const webFile = readConfigJson(paths, packageRoot, 'interaction/web.json')
  // storage.json selects the storage medium (bundle copy < user copy < args), so
  // the medium can be switched by editing <workspace>/config/infra/storage.json without
  // touching cordis.patch.yml or the installed bundle.
  const storageFile = readConfigJson(paths, packageRoot, 'infra/storage.json')
  // strategy.json holds every trading-strategy tunable (K-line window, costs,
  // turtle parameters): bundle copy < user copy < runtime arguments.
  const strategyFile = readConfigJson(paths, packageRoot, 'strategy/strategy.json')
  // diagnosis.json holds the multi-agent council settings and the role roster:
  // bundle copy < user copy < runtime arguments.
  const diagnosisFile = readConfigJson(paths, packageRoot, 'diagnosis/diagnosis.json')
  // option.json holds every option-recommendation tunable (chain filters, history
  // window, Kelly constants, per-family strategy parameters):
  // bundle copy < user copy < runtime arguments.
  const optionFile = readConfigJson(paths, packageRoot, 'option/option.json')
  // stock-screen.json holds the stock-screen tunables (defaults for market,
  // paging caps, run retention, catalog cache age, default retrieve fields):
  // bundle copy < user copy < runtime arguments.
  const stockScreenFile = readConfigJson(paths, packageRoot, 'stockScreen/stock-screen.json')
  // company.json holds the company-list quote cache and batching tunables.
  const companyFile = readConfigJson(paths, packageRoot, 'company/company.json')
  // industry.json holds the industry-council settings and the generic roster;
  // per-industry modules live in config/industry/<ID>.json (see DEFAULTS.industry).
  const industryFile = readConfigJson(paths, packageRoot, 'industry/industry.json')
  // network.json holds the web source whitelist used by council gap-fill.
  const networkFile = readConfigJson(paths, packageRoot, 'infra/network.json')

  return {
    packageRoot,
    home,
    paths,
    catalog: loadCatalog(catalogFile.file),
    fieldMapping: fieldMappingFile.value,
    stockSearch: stockSearchFile.value,
    keywordDict: keywordDictFile.value,
    /** East Money statement item table: bundle copy overridden by workspace copy. */
    eastmoneyStatements: eastmoneyStatementsFile.value,
    // Runtime arguments layer on top of bundle/user cninfo.json (review principle 4).
    cninfo: merge(cninfoFile.value ?? {}, options.cninfo ?? {}),
    /** Earnings-call transcript source: bundle copy overridden by workspace copy. */
    earningsCall: merge(earningsCallFile.value ?? {}, options.earningsCall ?? {}),
    /** Read-only SQL policy for the invest_sql tool: {enabled, tables}. */
    sql: raw.sql,
    // Web source whitelist for council gap-fill: DEFAULTS < network.json < args.
    // Grouped by network region so the prompt can flag sites that need a proxy.
    network: stripCommentKeys(merge(merge(DEFAULTS.network, networkFile.value ?? {}), raw0.network ?? {})),
    /** Provenance of each config file: bundle / user. */
    configSource: {
      catalog: catalogFile.source,
      fieldMapping: fieldMappingFile.source,
      stockSearch: stockSearchFile.source,
      keywordDict: keywordDictFile.source,
      cninfo: cninfoFile.source,
      eastmoneyStatements: eastmoneyStatementsFile.source,
      earningsCall: earningsCallFile.source,
      web: webFile.source,
      storage: storageFile.source,
      strategy: strategyFile.source,
      diagnosis: diagnosisFile.source,
      option: optionFile.source,
      stockScreen: stockScreenFile.source,
      company: companyFile.source,
      industry: industryFile.source,
      network: networkFile.source,
      sources: sourcesFile.source
    },
    sources,
    query: raw.query,
    download: raw.download,
    // Port of the interactive page: DEFAULTS < web.json < plugin config args.
    web: merge(merge(DEFAULTS.web, webFile.value ?? {}), raw0.web ?? {}),
    // DEFAULTS < storage.json < plugin config args.
    storage: merge(merge(DEFAULTS.storage, storageFile.value ?? {}), raw0.storage ?? {}),
    // DEFAULTS < strategy.json < plugin config args.
    strategy: merge(merge(DEFAULTS.strategy, strategyFile.value ?? {}), raw0.strategy ?? {}),
    // DEFAULTS < diagnosis.json < plugin config args.
    diagnosis: merge(merge(DEFAULTS.diagnosis, diagnosisFile.value ?? {}), raw0.diagnosis ?? {}),
    // DEFAULTS < industry.json < plugin config args.
    industry: merge(merge(DEFAULTS.industry, industryFile.value ?? {}), raw0.industry ?? {}),
    // DEFAULTS < option.json < plugin config args.
    option: merge(merge(DEFAULTS.option, optionFile.value ?? {}), raw0.option ?? {}),
    // DEFAULTS < stock-screen.json < plugin config args.
    stockScreen: merge(merge(DEFAULTS.stockScreen, stockScreenFile.value ?? {}), raw0.stockScreen ?? {}),
    // DEFAULTS < company.json < plugin config args.
    company: merge(merge(DEFAULTS.company, companyFile.value ?? {}), options.company ?? raw0.company ?? {}),
    llm: raw.llm && raw.llm.baseUrl ? merge({ apiKey: '', model: '', timeoutMs: 60000 }, raw.llm) : null,
    raw: raw0
  }
}

/**
 * Drop documentation keys (`_comment`, `_note`, ...) from a config subtree.
 * Config files carry inline explanation next to real settings; callers should
 * only ever see the settings themselves.
 */
function stripCommentKeys(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (key.startsWith('_')) continue
    out[key] = stripCommentKeys(item)
  }
  return out
}

function merge(base, override) {
  const out = structuredClone(base)
  for (const [key, value] of Object.entries(override ?? {})) {
    // An explicit undefined means "not provided" and must not erase the default.
    if (value === undefined) continue
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      out[key] &&
      typeof out[key] === 'object' &&
      !Array.isArray(out[key])
    ) {
      out[key] = merge(out[key], value)
    } else {
      out[key] = value
    }
  }
  return out
}

/** Load a per-company segment extraction config (user override wins). */
export function loadExtractionConfig(config, ticker) {
  const name = ticker.toUpperCase() + '.json'
  const userDir = config?.paths?.userConfig
  const user = userDir ? path.join(userDir, 'segment', 'extraction', name) : null
  if (user && fs.existsSync(user)) {
    try {
      return readJson(user)
    } catch {
      /* fall through */
    }
  }
  const file = path.join(config.packageRoot, 'config', 'segment', 'extraction', name)
  try {
    return readJson(file)
  } catch {
    return null
  }
}

/** Valid industry id: lowercase slug, also the per-industry config file stem. */
const INDUSTRY_ID = /^[a-z0-9][a-z0-9_-]*$/i

/** File stems reserved for module-level config inside `config/industry/` (not industries). */
const RESERVED_INDUSTRY_IDS = new Set(['industry'])

/** Subdirectories under `config/industry/` that never contain industry configs. */
const RESERVED_INDUSTRY_SUBDIRS = new Set(['personas'])

/** Directories searched for per-industry config files, user override first. */
function industryRoots(config) {
  const roots = []
  if (config?.paths?.userConfig) roots.push(path.join(config.paths.userConfig, 'industry'))
  if (config?.packageRoot) roots.push(path.join(config.packageRoot, 'config', 'industry'))
  return roots
}

/** Searchable directories: each root and its topic subdirectories, user override first. */
function industryDirs(config) {
  const dirs = []
  for (const root of industryRoots(config)) {
    dirs.push(root)
    let entries = []
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      if (RESERVED_INDUSTRY_SUBDIRS.has(entry.name) || RESERVED_INDUSTRY_IDS.has(entry.name)) continue
      if (entry.name.startsWith('.')) continue
      dirs.push(path.join(root, entry.name))
    }
  }
  return dirs
}

/** Normalize an industry selector: id or display name -> file stem. */
function industrySlug(industryId) {
  return String(industryId ?? '').trim().toLowerCase()
}

/**
 * List configured industry ids (file stems), user overrides included.
 * @param {any} config runtime config
 * @returns {string[]}
 */
export function listIndustries(config) {
  const ids = new Set()
  for (const root of industryDirs(config)) {
    let entries = []
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const stem = entry.name.slice(0, -'.json'.length)
      if (!RESERVED_INDUSTRY_IDS.has(stem)) ids.add(stem)
    }
  }
  return [...ids].sort()
}

/**
 * Load one industry's configuration (`config/industry/<id>.json`).
 *
 * Mirrors {@link loadExtractionConfig}: the user copy under
 * `<workspace>/config/industry/` wins over the bundled one. Returns null when
 * the id is invalid or the file is missing, so callers can list valid ids.
 * Subdirectories (e.g. `config/industry/sectors/`) are searched as well.
 * @param {any} config runtime config
 * @param {string} industryId industry id, e.g. `liner` / `coal`
 * @returns {any|null}
 */
export function loadIndustryConfig(config, industryId) {
  const id = industrySlug(industryId)
  if (!id || !INDUSTRY_ID.test(id) || RESERVED_INDUSTRY_IDS.has(id)) return null
  for (const root of industryDirs(config)) {
    const file = path.resolve(root, id + '.json')
    if (!file.startsWith(path.resolve(root) + path.sep)) continue
    if (!fs.existsSync(file)) continue
    try {
      const value = readJson(file)
      if (!value || typeof value !== 'object') continue
      return { id, ...value, id: String(value.id ?? id), source: file }
    } catch {
      /* try the next root */
    }
  }
  return null
}

/**
 * Read one industry's narrative guidance Markdown (`config/industry/<id>.md`).
 * @param {any} config runtime config
 * @param {string} industryId industry id
 * @returns {{text:string, file:string}|null}
 */
export function readIndustryGuidance(config, industryId) {
  const id = industrySlug(industryId)
  if (!id || !INDUSTRY_ID.test(id) || RESERVED_INDUSTRY_IDS.has(id)) return null
  for (const root of industryDirs(config)) {
    const file = path.resolve(root, id + '.md')
    if (!file.startsWith(path.resolve(root) + path.sep)) continue
    try {
      const text = stripBom(fs.readFileSync(file, 'utf8')).trim()
      if (text) return { text, file }
    } catch {
      /* try the next root */
    }
  }
  return null
}
