/**
 * Futu market snapshot — the L4 gateway to per-ticker quote / size / valuation
 * fields (price, market cap, PE/PB, dividend yield, 52-week range).
 *
 * The financial statements live in their own domain; this module exists because
 * a diagnosis that cannot say what the market pays for the business is arguing
 * about the wrong question. It only normalises what OpenD returns — every
 * derived ratio (EV, EV/EBIT) belongs to the application layer, which owns the
 * statement figures needed to compute it.
 * @module lib/infra/futu/snapshot
 */
import path from 'node:path'
import { PACKAGE_ROOT, normalizeTicker, toDataSourceCode } from '../base/util.js'
import { readScriptOutput, runFutuScript } from './client.js'

/** Bundled OpenD bridge script for one market snapshot. */
export const SNAPSHOT_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'fetch_snapshot_json.py')

/** Per-field policy for the valuation block (config/diagnosis/diagnosis.json -> evidence.valuation). */
export function snapshotSettings(config) {
  return config?.diagnosis?.evidence?.valuation ?? {}
}

/**
 * Fetch the normalised snapshot for one ticker.
 * Returns null when the block is disabled, and throws when the channel is
 * unavailable — the caller degrades to available:false with the message.
 * @param {{ticker:string, config:any, timeoutMs?:number}} options
 */
export async function fetchSnapshot({ ticker: input, config, timeoutMs } = {}) {
  const settings = snapshotSettings(config)
  if (settings.enabled === false) return null
  const { ticker } = normalizeTicker(input)
  const code = toDataSourceCode(ticker)
  const { stdout, stderr } = await runFutuScript(config, {
    script: SNAPSHOT_SCRIPT,
    args: [code],
    timeoutMs: timeoutMs ?? settings.timeoutMs
  })
  const result = readScriptOutput(stdout, stderr)
  if (!result?.data || typeof result.data !== 'object') {
    throw new Error('futu snapshot produced no JSON (stderr: ' + String(stderr).slice(0, 300) + ')')
  }
  const doc = result.data
  const snapshot = doc.snapshot ?? {}
  if (!Number.isFinite(Number(snapshot.lastPrice))) {
    throw new Error('futu snapshot for ' + code + ' carries no last price')
  }
  return {
    code: doc.code ?? code,
    market: doc.market ?? null,
    currency: doc.currency ?? snapshot.currency ?? null,
    path: result.path ?? null,
    ...snapshot
  }
}

/**
 * Fetch one batch of snapshots without applying the diagnosis evidence toggle.
 * Each requested ticker receives its own entry; one missing symbol or a failed
 * row never discards the other companies in the batch.
 * @param {{tickers:string[], config:any, timeoutMs?:number}} options
 * @returns {Promise<Array<{ticker:string, code:string, snapshot:object|null, error?:string}>>}
 */
export async function fetchSnapshots({ tickers = [], config, timeoutMs } = {}) {
  const requested = [...new Set(tickers.map((input) => normalizeTicker(input).ticker))].map((ticker) => ({
    ticker,
    code: toDataSourceCode(ticker)
  }))
  if (!requested.length) return []
  const { stdout, stderr } = await runFutuScript(config, {
    script: SNAPSHOT_SCRIPT,
    args: [requested.map((item) => item.code).join(',')],
    timeoutMs: timeoutMs ?? config?.company?.quoteTimeoutMs ?? config?.sources?.futu?.timeoutMs
  })
  const result = readScriptOutput(stdout, stderr)
  const doc = result?.data
  if (!doc || typeof doc !== 'object') {
    throw new Error('futu snapshot produced no JSON (stderr: ' + String(stderr).slice(0, 300) + ')')
  }
  if (doc.error || doc.errorCode) {
    const error = new Error(doc.error || doc.errorCode)
    error.code = doc.errorCode ?? null
    throw error
  }
  const items = Array.isArray(doc.snapshots) ? doc.snapshots : null
  return requested.map(({ ticker, code }) => {
    const item = items
      ? items.find((row) => row.code === code)
      : (doc.code === code || requested.length === 1 ? doc : null)
    const snapshot = item?.snapshot && typeof item.snapshot === 'object' ? item.snapshot : null
    if (!snapshot) {
      return { ticker, code, snapshot: null, error: item?.error?.message ?? item?.error ?? '快照未返回该标的' }
    }
    const missingPrice = !Number.isFinite(Number(snapshot.lastPrice))
    return {
      ticker,
      code: item.code ?? code,
      snapshot,
      ...(item.error || missingPrice ? { error: item?.error?.message ?? String(item?.error ?? '快照缺少当前股价') } : {})
    }
  })
}
