/**
 * Futu option-chain gateway (L4): expiries, contracts and per-contract quotes.
 *
 * Everything comes from Futu OpenD through the bundled Python sidecar
 * (scripts/fetch_option_chain_json.py), which is the only place that talks to the
 * SDK. This module runs that sidecar, validates the document it prints, and
 * normalizes it into the shapes the option domain reasons about. It never decides
 * which strategy to recommend — that belongs to L3.
 * @module lib/infra/futu/option
 */
import path from 'node:path'
import { PACKAGE_ROOT, normalizeTicker, toDataSourceCode } from '../base/util.js'
import { runFutuScript, readScriptOutput } from './client.js'

/** Bundled OpenD bridge script for option chains and contract quotes. */
export const OPTION_CHAIN_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'fetch_option_chain_json.py')

/**
 * Effective option settings: config/option/option.json < plugin config, with the
 * defaults shipped in lib/infra/base/config.js.
 * @param {any} config
 */
export function optionSettings(config) {
  const option = config?.option ?? {}
  const chain = option.chain ?? {}
  const history = option.history ?? {}
  return {
    expiryWindowDays: Math.max(1, Number(chain.expiryWindowDays ?? 60)),
    expiryPolicy: String(chain.expiryPolicy ?? 'nearest_after'),
    maxStrikesPerSide: Math.max(1, Number(chain.maxStrikesPerSide ?? 12)),
    deltaMin: Number(chain.deltaMin ?? 0.05),
    deltaMax: Number(chain.deltaMax ?? 0.95),
    minVolume: Math.max(0, Number(chain.minVolume ?? 10)),
    minOpenInterest: Math.max(0, Number(chain.minOpenInterest ?? 100)),
    maxSpreadPct: Math.max(0, Number(chain.maxSpreadPct ?? 15)),
    maxContracts: Math.max(1, Number(chain.maxContracts ?? 40)),
    subscribeDelayMs: Math.max(0, Number(chain.subscribeDelayMs ?? 1200)),
    timeoutMs: Math.max(1000, Number(chain.timeoutMs ?? 180000)),
    quoteDays: Math.max(0, Number(history.quoteDays ?? 10)),
    klineDays: Math.max(0, Number(history.klineDays ?? 20)),
    historyEnabled: history.enabled !== false,
    maxAgeDays: Math.max(0, Number(history.maxAgeDays ?? 1))
  }
}

/** @param {any} value @returns {number|null} */
function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

/** @param {any} value @returns {string|null} */
function textOrNull(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  return text && text !== 'N/A' ? text : null
}

/**
 * Normalize one contract row from the sidecar.
 * @param {any} row @returns {any|null}
 */
export function normalizeContract(row) {
  if (!row) return null
  const optionCode = textOrNull(row.optionCode)
  const strikePrice = finiteOrNull(row.strikePrice)
  if (!optionCode || strikePrice === null) return null
  const optionType = String(textOrNull(row.optionType) ?? '').toUpperCase()
  return {
    optionCode,
    name: textOrNull(row.name),
    optionType: optionType === 'CALL' || optionType === 'PUT' ? optionType : null,
    strikePrice,
    expiry: textOrNull(row.strikeTime)?.slice(0, 10) ?? null,
    lotSize: finiteOrNull(row.lotSize),
    expirationCycle: textOrNull(row.expirationCycle),
    stockOwner: textOrNull(row.stockOwner)
  }
}

/**
 * Normalize one quote row from the sidecar. `mid` is derived here because the
 * sidecar only reports bid/ask, and every payoff calculation prices at mid.
 * @param {any} row @returns {any|null}
 */
export function normalizeQuote(row) {
  if (!row) return null
  const optionCode = textOrNull(row.optionCode)
  if (!optionCode) return null
  const bid = finiteOrNull(row.bid)
  const ask = finiteOrNull(row.ask)
  const last = finiteOrNull(row.lastPrice)
  const mid = bid !== null && ask !== null && ask > 0 ? (bid + ask) / 2 : last
  return {
    optionCode,
    bid,
    ask,
    lastPrice: last,
    midPrice: mid === null ? null : Number(mid.toFixed(6)),
    volume: finiteOrNull(row.volume),
    openInterest: finiteOrNull(row.openInterest),
    impliedVolatility: finiteOrNull(row.impliedVolatility),
    delta: finiteOrNull(row.delta),
    gamma: finiteOrNull(row.gamma),
    vega: finiteOrNull(row.vega),
    theta: finiteOrNull(row.theta),
    rho: finiteOrNull(row.rho),
    daysToExpiry: finiteOrNull(row.daysToExpiry),
    strikePrice: finiteOrNull(row.strikePrice),
    optionType: String(textOrNull(row.optionType) ?? '').toUpperCase() || null,
    expiry: textOrNull(row.strikeTime)?.slice(0, 10) ?? null,
    updateTime: textOrNull(row.updateTime)
  }
}

/**
 * Run the sidecar for one underlying/expiry and return the normalized document.
 * Nothing is written to disk here: persistence belongs to lib/infra/option/store.
 * @param {{ticker:string, expiry?:string, quoteDays?:number, config:any,
 *          settings?:ReturnType<typeof optionSettings>}} options
 */
export async function fetchOptionChain({ ticker, expiry = null, quoteDays, config, settings = optionSettings(config) }) {
  const { ticker: bare, market } = normalizeTicker(ticker)
  const code = toDataSourceCode(bare)
  const days = quoteDays === undefined ? (settings.historyEnabled ? settings.klineDays : 0) : quoteDays
  const args = [
    code,
    '--expiry-policy',
    settings.expiryPolicy,
    '--expiry-window-days',
    String(settings.expiryWindowDays),
    '--max-contracts',
    String(settings.maxContracts),
    '--max-strikes-per-side',
    String(settings.maxStrikesPerSide),
    '--delta-min',
    String(settings.deltaMin),
    '--delta-max',
    String(settings.deltaMax),
    '--min-volume',
    String(settings.minVolume),
    '--min-open-interest',
    String(settings.minOpenInterest),
    '--quote-days',
    String(Math.max(0, days)),
    '--subscribe-delay',
    String(settings.subscribeDelayMs)
  ]
  if (expiry) args.push('--expiry', String(expiry))

  const { stdout, stderr } = await runFutuScript(config, {
    script: OPTION_CHAIN_SCRIPT,
    args,
    timeoutMs: settings.timeoutMs
  })
  const parsed = readScriptOutput(stdout, stderr)
  if (!parsed) throw new Error(`futu option chain produced no document (stderr: ${String(stderr).slice(0, 300)})`)
  const doc = parsed.data ?? {}
  if (doc.error) {
    const error = new Error(doc.error)
    error.errorCode = doc.errorCode ?? 'OPTION_UNKNOWN'
    error.hint = doc.hint ?? null
    throw error
  }

  const contracts = (Array.isArray(doc.contracts) ? doc.contracts : []).map(normalizeContract).filter(Boolean)
  const quotes = (Array.isArray(doc.quotes) ? doc.quotes : []).map(normalizeQuote).filter(Boolean)
  const bars = {}
  for (const [optionCode, rows] of Object.entries(doc.bars ?? {})) {
    if (Array.isArray(rows) && rows.length) bars[optionCode] = rows
  }
  return {
    ticker: bare,
    market,
    code,
    expiry: doc.expiry ?? expiry ?? null,
    expiries: Array.isArray(doc.expiries) ? doc.expiries : [],
    tradeDate: doc.tradeDate ?? null,
    spot: finiteOrNull(doc.spot),
    contracts,
    quotes,
    bars,
    errors: Array.isArray(doc.errors) ? doc.errors : [],
    path: parsed.path
  }
}
