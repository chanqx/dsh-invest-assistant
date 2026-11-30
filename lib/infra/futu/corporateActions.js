/**
 * Futu corporate actions (dividends / buybacks) — L4 bridge over
 * scripts/fetch_corporate_actions_json.py. Returns the raw per-announcement
 * records plus issued shares, and the per-share dividend text parser the
 * shareholder-return domain service uses to derive DIVIDENDS_PAID totals.
 * @module lib/infra/futu/corporateActions
 */
import { normalizeTicker, toDataSourceCode } from '../base/util.js'
import { CORPORATE_ACTIONS_SCRIPT, readScriptOutput, runFutuScript } from './client.js'

/**
 * Fetch the corporate-action announcements behind shareholder returns.
 *
 * The caller thinks in QUARTERS (the panel's 季度数). `--years` is only this
 * script's history hint, so it is derived from the requested quarter window —
 * never hard-coded — otherwise a 4-quarter request would still pull 8 years of
 * announcements.
 * @param {{ticker:string, config:any, quarters?:number, years?:number, timeoutMs?:number}} options
 */
export async function fetchCorporateActions({ ticker: input, config, quarters, years, timeoutMs } = {}) {
  const { ticker } = normalizeTicker(input)
  const code = toDataSourceCode(ticker)
  const requestedQuarters = Number(quarters) > 0 ? Number(quarters) : (Number(years) > 0 ? Number(years) * 4 : 32)
  // +1 year of slack: the window is counted back from today, and a quarter that
  // straddles the boundary must still be fetched whole.
  const windowYears = Math.max(1, Math.ceil(requestedQuarters / 4) + 1)
  const { stdout, stderr } = await runFutuScript(config, {
    script: CORPORATE_ACTIONS_SCRIPT,
    args: [code, '--years', String(windowYears)],
    timeoutMs,
  })
  const result = readScriptOutput(stdout, stderr)
  if (!result?.data || typeof result.data !== 'object') {
    throw new Error(`futu corporate actions produced no JSON (stderr: ${String(stderr).slice(0, 300)})`)
  }
  const doc = result.data
  return {
    code: doc.code ?? code,
    market: doc.market ?? null,
    issuedShares: doc.issuedShares ?? null,
    snapshot: doc.snapshot ?? {},
    dividends: Array.isArray(doc.dividends) ? doc.dividends : [],
    buybacks: Array.isArray(doc.buybacks) ? doc.buybacks : [],
    errors: doc.errors ?? {},
    notes: doc.notes ?? null,
    path: result.path ?? null,
  }
}

/**
 * Parse the per-share cash amount from a futu dividend `statement` text.
 * In-kind / scrip / bonus-share distributions (e.g. "每10股获发1股美团") carry
 * no cash and return null so the caller can skip them.
 * @param {string} statement
 * @returns {{perShare:number, currency:string|null}|null}
 */
export function parseDividendPerShare(statement) {
  const text = String(statement ?? '').trim()
  if (!text) return null
  // In-kind / scrip / bonus-share dividends have no cash amount per share.
  if (/獲發|获发|送股|紅股|红股|以股代息|實物分派|实物分派|scrip|bonus issue|share dividend|in-?kind/i.test(text)) return null

  let currency = null
  if (/港元|港币|港幣|HKD/i.test(text)) currency = 'HKD'
  else if (/美元|USD/i.test(text)) currency = 'USD'
  else if (/人民币|人民幣|RMB|CNY/i.test(text)) currency = 'CNY'

  // "每 N 股派 X" (per-N-shares) form → divide by N.
  const perN = text.match(/每\s*(\d+)\s*股\s*(?:派|送|分派|獲派|获派|分)\s*([0-9]+(?:\.[0-9]+)?)/)
  if (perN) {
    const n = Number(perN[1])
    const amount = Number(perN[2])
    if (n > 0) return { perShare: amount / n, currency }
  }

  // "Cash Dividend: 5.30000 HKD Per Share" / "末期息 5.3 港元" / "每股派 0.5".
  const perShare = text.match(/(?:cash dividend|末期息|中期息|特別股息|特别股息|派息|每股派息?|每股股息|每股|股息|股利)\s*[:：]?\s*([0-9]+(?:\.[0-9]+)?)/i)
  if (perShare) return { perShare: Number(perShare[1]), currency }

  // Bare "X.XX 港元 / HKD" amount.
  const bare = text.match(/([0-9]+(?:\.[0-9]+)?)\s*(?:港元|港币|港幣|美元|人民币|人民幣|HKD|USD|CNY|RMB|元)/i)
  if (bare) return { perShare: Number(bare[1]), currency }
  return null
}
