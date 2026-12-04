/**
 * Plugin configuration: three-layer override (review principle 4).
 * Layers, highest priority last:
 *   1. bundled defaults  <packageRoot>/config/*.json  (read-only, ships in the bundle)
 *   2. user overrides    <workspace>/config/*.json    (editable, survives upgrades)
 *   3. runtime arguments                             (tool / CLI parameters)
 * @module lib/infra/base/config
 */
import path from 'node:path'
import fs from 'node:fs'
import { PACKAGE_ROOT, ensureDirs, pathsFor, readJson, resolveHome } from './util.js'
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
 * @property {{autoBackfillThreshold:number, defaultPeriods:number, maxPeriods:number, qaTopK:number, tickerCacheTtlDays:number}} query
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
    // Shareholder returns (dividends / buy-backs) follow the same rule: East
    // Money's datacenter by default, Futu's corporate-action announcements only
    // when the user explicitly selects provider: 'futu'.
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
  query: { autoBackfillThreshold: 4, defaultPeriods: 6, maxPeriods: 16, qaTopK: 10, tickerCacheTtlDays: 30 },
  storage: { medium: 'sqlite', path: '', url: '', user: 'root', password: '', host: '', port: 3306, database: '' },
  download: {
    userAgent: 'dsh-invest-assistant/0.1 (contact: set download.userAgent)',
    retries: 3,
    retryDelayMs: 1500,
    startYear: null,
    endYear: null,
    python: ''
  },
  // The interactive page has its own server on a fixed port so its URL never
  // moves with the host web port; port 0 lets the OS pick a free one.
  web: { host: DEFAULT_WEB.host, port: DEFAULT_WEB.port },
  // Read-only SQL policy for invest_sql. Off by default: the tool exposes raw
  // SELECT, so enabling it is a deliberate act done through the plugin config
  // (`sql: {enabled: true, tables: [...]}`), never through a shipped file.
  sql: { enabled: false, tables: [] },
  llm: null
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
  // (<workspace>/config/sources.json) instead of the installed profile patch:
  // DEFAULTS < bundle/user sources.json < plugin config arguments.
  const sourcesFile = readConfigJson(paths, packageRoot, 'sources.json')
  const sources = merge(merge(DEFAULTS.sources, sourcesFile.value ?? {}), raw0.sources ?? {})

  const catalogFile = configFile(paths, packageRoot, 'metric-catalog.json')
  const fieldMappingFile = readConfigJson(paths, packageRoot, 'field-mapping.json')
  const stockSearchFile = readConfigJson(paths, packageRoot, 'stock-search.json')
  const keywordDictFile = readConfigJson(paths, packageRoot, 'keyword-dict.json')
  const cninfoFile = readConfigJson(paths, packageRoot, 'cninfo.json')
  // East Money statement item table (Chinese code -> field id / metric).
  const eastmoneyStatementsFile = readConfigJson(paths, packageRoot, 'eastmoney-statements.json')
  // Earnings-call transcript source settings (bundle copy < user copy < args).
  const earningsCallFile = readConfigJson(paths, packageRoot, 'earnings-call.json')
  // web.json pins the interactive page port (bundle copy < user copy < args).
  const webFile = readConfigJson(paths, packageRoot, 'web.json')
  // storage.json selects the storage medium (bundle copy < user copy < args), so
  // the medium can be switched by editing <workspace>/config/storage.json without
  // touching cordis.patch.yml or the installed bundle.
  const storageFile = readConfigJson(paths, packageRoot, 'storage.json')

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
      sources: sourcesFile.source
    },
    sources,
    query: raw.query,
    download: raw.download,
    // Port of the interactive page: DEFAULTS < web.json < plugin config args.
    web: merge(merge(DEFAULTS.web, webFile.value ?? {}), raw0.web ?? {}),
    // DEFAULTS < storage.json < plugin config args.
    storage: merge(merge(DEFAULTS.storage, storageFile.value ?? {}), raw0.storage ?? {}),
    llm: raw.llm && raw.llm.baseUrl ? merge({ apiKey: '', model: '', timeoutMs: 60000 }, raw.llm) : null,
    raw: raw0
  }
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
  const user = userDir ? path.join(userDir, 'extraction', name) : null
  if (user && fs.existsSync(user)) {
    try {
      return readJson(user)
    } catch {
      /* fall through */
    }
  }
  const file = path.join(config.packageRoot, 'config', 'extraction', name)
  try {
    return readJson(file)
  } catch {
    return null
  }
}
