/**
 * L1 interaction: user configuration management.
 *
 * The plugin layers configuration as bundle defaults < user overrides < runtime
 * arguments (see lib/core/config.js). This module is the write side of the
 * middle layer: it lets a user read and edit the workspace copies under
 * `<workspace>/config/` without touching the installed bundle.
 *
 * Phase 1 exposes the two per-company knobs:
 *   - `keyword-metrics`      config/keyword-metrics.json  (keyword -> metric extraction)
 *   - `segment-extraction`   config/extraction/<TICKER>.json (segment aliases / metrics)
 *
 * Every write goes through writeJsonAtomic, so a crash cannot leave a truncated
 * config file behind, and the merged view returned by get() is exactly what
 * loadConfig() will see on the next call.
 * @module lib/interaction/config/userConfig
 */
import path from 'node:path'
import fs from 'node:fs'
import { readJson, writeJsonAtomic } from '../../core/util.js'

/**
 * Supported sections. `perTicker` sections key their payload by stock code.
 * @type {Record<string, {file:string, perTicker:boolean, requiresTicker:boolean, label:string}>}
 */
export const SECTIONS = {
  'keyword-metrics': {
    file: 'keyword-metrics.json',
    perTicker: true,
    requiresTicker: false,
    label: '个股关键字指标提取规则',
  },
  'segment-extraction': {
    file: path.join('extraction', '{TICKER}.json'),
    perTicker: true,
    requiresTicker: true,
    label: '个股分部提取配置',
  },
}

/** @param {string} section */
export function describeSection(section) {
  const spec = SECTIONS[section]
  if (!spec) {
    throw new Error(`unknown config section "${section}" (supported: ${Object.keys(SECTIONS).join(', ')})`)
  }
  return spec
}

/**
 * Resolve the on-disk paths involved in one section.
 * @param {any} config effective InvestConfig
 * @param {string} section
 * @param {string} [ticker]
 */
export function configPaths(config, section, ticker) {
  const spec = describeSection(section)
  const code = String(ticker ?? '').toUpperCase()
  if (spec.requiresTicker && !code) {
    throw new Error(`config section "${section}" requires a ticker`)
  }
  const userFile = path.join(config.paths.userConfig, spec.file.replace('{TICKER}', code))
  const bundleFile = path.join(config.packageRoot, 'config', spec.file.replace('{TICKER}', code))
  return { userFile, bundleFile, ticker: code || null }
}

/**
 * Read one section, reporting where the effective value came from.
 * The returned value is the same object loadConfig() would use.
 * @param {any} config
 * @param {{section:string, ticker?:string}} options
 */
export function get(config, options = {}) {
  const { section, ticker } = options
  const { userFile, bundleFile, ticker: code } = configPaths(config, section, ticker)
  const userExists = fs.existsSync(userFile)
  const bundleExists = fs.existsSync(bundleFile)
  let value = null
  let source = 'none'
  if (userExists) {
    try {
      value = readJson(userFile)
      source = 'user'
    } catch (err) {
      return {
        ok: false,
        section,
        ticker: code,
        file: userFile,
        source: 'user',
        error: `cannot read ${userFile}: ${String(err?.message ?? err)}`,
      }
    }
  } else if (bundleExists) {
    try {
      value = readJson(bundleFile)
      source = 'bundle'
    } catch {
      value = null
    }
  }
  if (section === 'keyword-metrics' && code) {
    // A ticker-scoped read returns that company's entries, not the whole map.
    value = value?.companies?.[code] ?? []
  }
  return {
    ok: true,
    section,
    ticker: code,
    label: SECTIONS[section].label,
    file: source === 'user' ? userFile : bundleFile,
    userFile,
    bundleFile,
    source,
    exists: Boolean(userExists || bundleExists),
    value,
  }
}

/**
 * Write one section into the user workspace, then return the merged view.
 *
 * Objects are merged into the current effective value by default so a partial
 * payload (for example "only this company's keyword rules") never drops the
 * other companies that the bundle supplies. Pass mode:'replace' to overwrite.
 * @param {any} config
 * @param {{section:string, ticker?:string, value:any, mode?:'merge'|'replace'}} options
 */
export function set(config, options = {}) {
  const { section, ticker, value, mode = 'merge' } = options
  const { userFile, bundleFile, ticker: code } = configPaths(config, section, ticker)
  const effective = get(config, { section, ticker })
  if (!effective.ok) return effective

  let next
  if (section === 'keyword-metrics') {
    const base = mode === 'replace'
      ? { companies: {} }
      : { companies: { ...readCompanies(config) } }
    if (code) {
      if (Array.isArray(value)) {
        base.companies[code] = value
      } else if (value && typeof value === 'object') {
        base.companies[code] = value.entries ?? value
      } else {
        return { ok: false, section, ticker: code, error: 'value must be an array of {code, keywords, hint} entries' }
      }
      if (!base.companies[code].length) delete base.companies[code]
    } else if (value && typeof value === 'object') {
      base.companies = mode === 'replace' ? (value.companies ?? value) : { ...base.companies, ...(value.companies ?? value) }
    } else {
      return { ok: false, section, ticker: null, error: 'value must be an object with a companies map' }
    }
    next = base
  } else if (section === 'segment-extraction') {
    const base = mode === 'replace' ? {} : (effective.value ?? {})
    next = mergeDeep(base, value ?? {})
    if (!next.companyCode && code) next.companyCode = code
    if (!Array.isArray(next.segments) && !next.metrics && !next.metricCategories) {
      return { ok: false, section, ticker: code, error: 'segment extraction value must contain segments / metrics' }
    }
  } else {
    return { ok: false, section, error: `section "${section}" is not writable` }
  }

  try {
    writeJsonAtomic(userFile, next)
  } catch (err) {
    return { ok: false, section, ticker: code, file: userFile, error: `cannot write ${userFile}: ${String(err?.message ?? err)}` }
  }
  return { ...get(config, { section, ticker }), ok: true, written: userFile, mode }
}

/**
 * Delete the user override for a section (reverting to the bundle default).
 * @param {any} config
 * @param {{section:string, ticker?:string}} options
 */
export function reset(config, options = {}) {
  const { section, ticker } = options
  const { userFile, ticker: code } = configPaths(config, section, ticker)
  const existed = fs.existsSync(userFile)
  if (existed) fs.rmSync(userFile, { force: true })
  return { ok: true, section, ticker: code, file: userFile, removed: existed, ...get(config, { section, ticker }) }
}

/**
 * Summarize what the workspace currently overrides (for a "what can I edit" call).
 * @param {any} config
 * @param {{ticker?:string}} [options]
 */
export function summary(config, options = {}) {
  const sections = Object.entries(SECTIONS).map(([section, spec]) => {
    try {
      const info = get(config, { section, ticker: options.ticker })
      return {
        section,
        label: spec.label,
        requiresTicker: spec.requiresTicker,
        ticker: info.ticker ?? null,
        source: info.ok ? info.source : 'error',
        file: info.ok ? info.file : null,
        error: info.ok ? undefined : info.error,
      }
    } catch (err) {
      // A ticker-scoped section cannot be summarized without a ticker; report it
      // instead of failing the whole summary.
      return {
        section,
        label: spec.label,
        requiresTicker: spec.requiresTicker,
        ticker: null,
        source: 'requires-ticker',
        file: null,
        error: String(err?.message ?? err),
      }
    }
  })
  return { ok: true, home: config.home, userConfigDir: config.paths.userConfig, sections }
}

/** Effective keyword-metrics companies map (user file wins over bundle). */
function readCompanies(config) {
  const file = path.join(config.paths.userConfig, 'keyword-metrics.json')
  if (fs.existsSync(file)) {
    try {
      return readJson(file)?.companies ?? {}
    } catch {
      /* fall back to the bundle */
    }
  }
  try {
    return readJson(path.join(config.packageRoot, 'config', 'keyword-metrics.json'))?.companies ?? {}
  } catch {
    return {}
  }
}

/** Deep merge used by the segment-extraction payload (arrays replace wholesale). */
function mergeDeep(base, patch) {
  const out = { ...(base ?? {}) }
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue
    const current = out[key]
    if (value && typeof value === 'object' && !Array.isArray(value) && current && typeof current === 'object' && !Array.isArray(current)) {
      out[key] = mergeDeep(current, value)
    } else {
      out[key] = value
    }
  }
  return out
}

/** Render a section as Markdown for the tool output. */
export function renderConfig(info) {
  if (!info.ok) return 'invest_config failed: ' + info.error
  const head = [
    `# 用户配置：${info.label ?? info.section}`,
    '',
    '- 分区: `' + info.section + '`' + (info.ticker ? ' / `' + info.ticker + '`' : ''),
    '- 生效来源: **' + ({ user: '用户覆盖', bundle: '内置默认', none: '未配置' }[info.source] ?? info.source) + '**',
    '- 文件: `' + info.file + '`',
  ]
  if (info.written) head.push('- 已写入: `' + info.written + '`')
  return head.join('\n') + '\n\n```json\n' + JSON.stringify(info.value, null, 2) + '\n```'
}
