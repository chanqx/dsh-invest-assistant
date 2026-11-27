/**
 * Plugin configuration: three-layer override (review principle 4).
 * Layers, highest priority last:
 *   1. bundled defaults  <packageRoot>/config/*.json  (read-only, ships in the bundle)
 *   2. user overrides    <workspace>/config/*.json    (editable, survives upgrades)
 *   3. runtime arguments                             (tool / CLI parameters)
 * @module lib/core/config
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
 * @property {any} keywordMetrics
 * @property {any} dcfDefaults
 * @property {any} raw
 * @property {{provider:'auto'|'fixture'|'futu'|'http', fixtureDir:string, futu:{enabled:boolean,command:string,python:string,args:string[]|null,openDHost:string,openDPort:number,sdkMin:string,timeoutMs:number}, http:{urlTemplate:string,headers:Record<string,string>}}} sources
 * @property {{autoBackfillThreshold:number, defaultPeriods:number, maxPeriods:number, qaTopK:number, tickerCacheTtlDays:number}} query
 * @property {{userAgent:string, retries:number, retryDelayMs:number, startYear:number|null, endYear:number|null, python:string}} download
 * @property {{baseUrl:string, apiKey:string, model:string, timeoutMs:number}|null} llm
 */

const DEFAULTS = {
  sources: {
    provider: 'auto',
    fixtureDir: '',
    // Live OpenD access is discovered at runtime (interpreter + bundled script);
    // `command`/`python` only need setting to pin a specific interpreter.
    futu: { enabled: false, command: '', python: '', args: null, openDHost: '', openDPort: 0, sdkMin: '', timeoutMs: 180000 },
    http: { urlTemplate: '', headers: {} },
  },
  query: { autoBackfillThreshold: 4, defaultPeriods: 6, maxPeriods: 16, qaTopK: 10, tickerCacheTtlDays: 30 },
  download: { userAgent: 'dsh-invest-assistant/0.1 (contact: set download.userAgent)', retries: 3, retryDelayMs: 1500, startYear: null, endYear: null, python: '' },
  llm: null,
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
  const sources = raw.sources ?? structuredClone(DEFAULTS.sources)
  sources.fixtureDir = sources.fixtureDir || paths.statements

  const catalogFile = configFile(paths, packageRoot, 'metric-catalog.json')
  const fieldMappingFile = readConfigJson(paths, packageRoot, 'field-mapping.json')
  const stockSearchFile = readConfigJson(paths, packageRoot, 'stock-search.json')
  const keywordDictFile = readConfigJson(paths, packageRoot, 'keyword-dict.json')
  const keywordMetricsFile = readConfigJson(paths, packageRoot, 'keyword-metrics.json')

  return {
    packageRoot,
    home,
    paths,
    catalog: loadCatalog(catalogFile.file),
    fieldMapping: fieldMappingFile.value,
    stockSearch: stockSearchFile.value,
    keywordDict: keywordDictFile.value,
    keywordMetrics: keywordMetricsFile.value,
    /** Provenance of each config file: bundle / user. */
    configSource: {
      catalog: catalogFile.source,
      fieldMapping: fieldMappingFile.source,
      stockSearch: stockSearchFile.source,
      keywordDict: keywordDictFile.source,
      keywordMetrics: keywordMetricsFile.source,
    },
    sources,
    query: raw.query,
    download: raw.download,
    llm: raw.llm && raw.llm.baseUrl ? merge({ apiKey: '', model: '', timeoutMs: 60000 }, raw.llm) : null,
    raw: raw0,
  }
}

function merge(base, override) {
  const out = structuredClone(base)
  for (const [key, value] of Object.entries(override ?? {})) {
    // An explicit undefined means "not provided" and must not erase the default.
    if (value === undefined) continue
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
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
    try { return readJson(user) } catch { /* fall through */ }
  }
  const file = path.join(config.packageRoot, 'config', 'extraction', name)
  try {
    return readJson(file)
  } catch {
    return null
  }
}

/** Load the shared segment metric dictionary. @param {InvestConfig} config */
export function loadMetricDict(config) {
  const userDir = config?.paths?.userConfig
  const user = userDir ? path.join(userDir, 'extraction', 'metric_dict.json') : null
  if (user && fs.existsSync(user)) {
    try { return readJson(user) } catch { /* fall through */ }
  }
  return readJson(path.join(config.packageRoot, 'config', 'extraction', 'metric_dict.json'))
}
