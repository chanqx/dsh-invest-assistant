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

/** Per-field policy for the valuation block (config/diagnosis.json -> evidence.valuation). */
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
