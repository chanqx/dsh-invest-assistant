/**
 * L3 option chain domain service.
 *
 * Owns the "what does the option chain for this underlying look like right now,
 * and what did it look like over the last few sessions" contract. `query` reads
 * what is on disk, `build` fetches when the stored data is stale, `forceBuild`
 * always fetches.
 *
 * Two data lines feed the recommendation and they are deliberately different
 * things:
 *   - the chain document (contracts, expiries) — static until expiration cycles roll
 *   - the daily quote snapshot (IV, greeks, open interest, volume) — one file per
 *     session, which is what makes "前几日的期权量价" possible
 *
 * Contract-level daily K bars, when the account is entitled to them, go into the
 * existing `fin_kline` table (ticker = option code) through the shared store, so
 * option history reuses the same plumbing as equity history.
 * @module lib/domain/option/chain
 */
import { fetchOptionChain, optionSettings } from '../../infra/futu/option.js'
import {
  listOptionChainExpiries,
  listOptionSnapshotDates,
  pruneOptionSnapshots,
  readOptionChain,
  readOptionSnapshot,
  writeOptionChain,
  writeOptionSnapshot
} from '../../infra/option/store.js'

/** Today in the format the chain files use. @param {Date} [now] */
function today(now = new Date()) {
  return now.toISOString().slice(0, 10)
}

/**
 * Pick the expiry to trade.
 *
 * `nearest_after` is the default because the recommendation is valued at
 * `targetDate`: an expiry before that date would have no time value left to mark.
 * An explicit `expiry` always wins, so the caller can pin a specific series.
 *
 * @param {string[]} expiries ISO dates, ascending
 * @param {{expiry?:string|null, targetDate?:string|null, policy?:string}} options
 * @returns {string|null}
 */
export function selectExpiry(expiries, { expiry = null, targetDate = null, policy = 'nearest_after' } = {}) {
  const list = (Array.isArray(expiries) ? expiries : [])
    .map((item) => String(item).slice(0, 10))
    .filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item))
    .sort()
  if (!list.length) return null
  if (expiry) {
    const wanted = String(expiry).slice(0, 10)
    // Honour an exact match; otherwise fall through to the policy so a mistyped
    // or delisted date does not silently produce nothing.
    if (list.includes(wanted)) return wanted
  }
  const anchor = String(targetDate ?? today()).slice(0, 10)
  const after = list.filter((item) => item >= anchor)
  if (policy === 'nearest') {
    return [...list].sort(
      (a, b) => Math.abs(Date.parse(a) - Date.parse(anchor)) - Math.abs(Date.parse(b) - Date.parse(anchor))
    )[0]
  }
  // nearest_after: first expiry at or after the anchor, else the last one available.
  return after.length ? after[0] : list[list.length - 1]
}

/**
 * Assemble the option-chain view for one ticker from whatever is stored.
 *
 * The contracts and the quotes are two separate stored documents, keyed the same
 * way (`<ticker>/<expiry>/<date>`). Resolution therefore works in two passes:
 *
 *   1. list the expiries that were actually captured, and pick one from that list
 *      (a pinned `expiry` wins; otherwise the policy runs against the real list);
 *   2. read the chain document of that expiry only.
 *
 * Step 1 matters: a single chain document only knows the expiry list its own fetch
 * reported, so reading one capture and then selecting from its list could pick a
 * series that was never captured. When the pinned expiry has no capture, the view
 * reports empty contracts and a warning instead of pairing this series' quotes
 * with another series' contract rows.
 *
 * @param {any} config
 * @param {string} ticker
 * @param {{expiry?:string|null, targetDate?:string|null, maxAgeDays?:number}} [options]
 */
export function queryChain(config, ticker, options = {}) {
  const settings = optionSettings(config)
  const maxAgeDays = options.maxAgeDays ?? settings.maxAgeDays
  const captured = listOptionChainExpiries(config, ticker)
  // Any capture is enough for the ticker-level metadata (market, code, board list).
  const newest = readOptionChain(config, ticker, { maxAgeDays })
  if (!newest && !captured.length) {
    return {
      ticker,
      found: false,
      message: '本地没有期权链数据，请先运行 invest_option_chain（build）采集',
      contracts: [],
      quotes: [],
      expiries: []
    }
  }
  const chain = newest?.doc ?? {}
  const pinned = options.expiry ? String(options.expiry).slice(0, 10) : null
  const candidates = captured.length ? captured : (chain.expiries ?? [])
  const expiry = pinned && candidates.includes(pinned)
    ? pinned
    : selectExpiry(candidates, {
        expiry: pinned,
        targetDate: options.targetDate ?? null,
        policy: settings.expiryPolicy
      })
  const stored = expiry ? readOptionChain(config, ticker, { maxAgeDays, expiry }) : null
  const warnings = []
  if (pinned && expiry !== pinned) {
    warnings.push(`到期日 ${pinned} 没有本地合约数据，已改用 ${expiry ?? '无'}`)
  } else if (expiry && !stored) {
    warnings.push(`到期日 ${expiry} 没有本地合约数据，请重新采集期权链`)
  }
  // Quotes belong to the capture that was actually found: pairing another day's or
  // another series' snapshot with these contracts would fabricate a market.
  const snapshot = expiry && stored?.tradeDate
    ? readOptionSnapshot(config, ticker, expiry, stored.tradeDate)
    : null
  return {
    ticker,
    found: true,
    market: chain.market,
    code: chain.code,
    tradeDate: stored?.tradeDate ?? newest?.tradeDate ?? null,
    capturedAt: stored?.doc?.capturedAt ?? chain.capturedAt,
    stale: stored?.doc?.stale === true || chain.stale === true,
    expiries: candidates,
    expiry,
    contracts: stored?.doc?.contracts ?? [],
    quotes: snapshot?.quotes ?? [],
    snapshotDate: snapshot?.tradeDate ?? null,
    historyDates: expiry ? listOptionSnapshotDates(config, ticker, expiry) : [],
    path: stored?.file ?? newest?.file ?? null,
    warnings
  }
}

/**
 * Fetch the chain and its quote snapshot, then persist both.
 *
 * The sidecar already applies the delta / volume / open-interest filters server
 * side, so what arrives here is a usable contract set rather than the full ladder.
 *
 * @param {any} config
 * @param {string} ticker
 * @param {{expiry?:string|null, targetDate?:string|null, force?:boolean, quoteDays?:number}} [options]
 */
export async function buildChain(config, ticker, options = {}) {
  const settings = optionSettings(config)
  const chain = await fetchOptionChain({
    ticker,
    expiry: options.expiry ?? null,
    quoteDays: options.quoteDays,
    config,
    settings
  })
  const expiry = chain.expiry ?? selectExpiry(chain.expiries, {
    expiry: options.expiry ?? null,
    targetDate: options.targetDate ?? null,
    policy: settings.expiryPolicy
  })
  if (!expiry) throw new Error(`期权链没有可用到期日：${ticker}`)
  const tradeDate = chain.tradeDate ?? today()
  const chainDoc = {
    ticker: chain.ticker,
    market: chain.market,
    code: chain.code,
    capturedAt: new Date().toISOString(),
    tradeDate,
    expiry,
    expiries: chain.expiries,
    contracts: chain.contracts
  }
  writeOptionChain(config, chainDoc)
  const snapshotDoc = {
    ticker: chain.ticker,
    expiry,
    tradeDate,
    capturedAt: chainDoc.capturedAt,
    quotes: chain.quotes
  }
  if (expiry && chain.quotes.length) {
    writeOptionSnapshot(config, snapshotDoc)
    // Keep the per-expiry history bounded; the run needs a handful of sessions, not all of them.
    pruneOptionSnapshots(config, chain.ticker, expiry, settings.quoteDays)
  }
  return {
    ...queryChain(config, ticker, { expiry, maxAgeDays: options.maxAgeDays }),
    built: true,
    warnings: chain.errors ?? []
  }
}

/**
 * `build` unless the stored chain is fresh, `force` when the caller insists.
 *
 * A capture of a *different* expiry does not satisfy a pinned `expiry`: with
 * per-expiry chain files a ticker can hold a fresh 2027-01-15 capture and still
 * have nothing for the 2026-12-31 the caller asked for, and silently returning the
 * wrong series would be worse than one extra fetch.
 *
 * @param {any} config
 * @param {string} ticker
 * @param {{force?:boolean, expiry?:string|null, targetDate?:string|null, maxAgeDays?:number}} [options]
 */
export async function ensureChain(config, ticker, options = {}) {
  if (options.force) return buildChain(config, ticker, options)
  const existing = queryChain(config, ticker, options)
  const covered = options.expiry ? existing.expiry === String(options.expiry).slice(0, 10) : true
  if (existing.found && !existing.stale && existing.expiries.length && covered) return existing
  return buildChain(config, ticker, options)
}

/**
 * Recent quote snapshots for one expiry, newest first — the "前几日的期权量价"
 * line that the recommendation uses to judge IV trend and volume follow-through.
 *
 * @param {any} config
 * @param {string} ticker
 * @param {string} expiry
 * @param {{days?:number}} [options]
 * @returns {{dates:string[], byDate:Record<string, any[]>}}
 */
export function readQuoteHistory(config, ticker, expiry, { days = 10 } = {}) {
  const dates = listOptionSnapshotDates(config, ticker, expiry).slice(0, Math.max(0, days))
  const byDate = {}
  for (const date of dates) {
    const snapshot = readOptionSnapshot(config, ticker, expiry, date)
    if (snapshot) byDate[date] = snapshot.quotes ?? []
  }
  return { dates, byDate }
}

/**
 * Per-contract statistics over the stored snapshots: how IV, volume and open
 * interest moved over the last few sessions.
 *
 * The recommendation uses these as evidence quality signals (is the option being
 * actively traded? is IV rising into the event?) rather than as inputs to Kelly —
 * the probability model stays the same for every candidate so the ranking remains
 * comparable.
 *
 * @param {{dates:string[], byDate:Record<string, any[]>}} history
 * @returns {Record<string, {ivChange:number|null, ivLatest:number|null, volumeAvg:number|null,
 *            volumeTrend:number|null, openInterestAvg:number|null, sessions:number}>}
 */
export function summarizeQuoteHistory(history) {
  const dates = Array.isArray(history?.dates) ? history.dates : []
  const byDate = history?.byDate ?? {}
  const perCode = new Map()
  for (const date of dates) {
    for (const quote of byDate[date] ?? []) {
      const code = quote?.optionCode
      if (!code) continue
      if (!perCode.has(code)) perCode.set(code, [])
      perCode.get(code).push({ date, quote })
    }
  }
  const result = {}
  for (const [code, rows] of perCode) {
    const sorted = [...rows].sort((a, b) => (a.date < b.date ? 1 : -1))
    const ivs = sorted.map((row) => Number(row.quote.impliedVolatility)).filter((value) => Number.isFinite(value) && value > 0)
    const volumes = sorted.map((row) => Number(row.quote.volume)).filter((value) => Number.isFinite(value))
    const interests = sorted
      .map((row) => Number(row.quote.openInterest))
      .filter((value) => Number.isFinite(value))
    const average = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null)
    // Split the window in half: a ratio above one means activity is building.
    const half = Math.max(1, Math.floor(volumes.length / 2))
    const recent = average(volumes.slice(0, half))
    const older = average(volumes.slice(half))
    result[code] = {
      ivLatest: ivs.length ? ivs[0] : null,
      ivChange: ivs.length >= 2 ? ivs[0] - ivs[ivs.length - 1] : null,
      volumeAvg: average(volumes),
      volumeTrend: recent !== null && older !== null && older > 0 ? recent / older : null,
      openInterestAvg: average(interests),
      sessions: sorted.length
    }
  }
  return result
}

/**
 * Underlying snapshot: last price, and realized volatility from recent closes.
 *
 * Historical vol is the honest fallback when the chain carries no usable implied
 * vol, and it is the reference for the IV/HV ratio that drives the `classic`
 * family selection.
 *
 * @param {any[]} bars daily bars, ascending, each `{close}` or `{close_price}`
 * @param {{window?:number, yearDays?:number}} [options]
 * @returns {{spot:number|null, hv:number|null, samples:number}}
 */
export function realizedVol(bars, { window = 20, yearDays = 252 } = {}) {
  const rows = Array.isArray(bars) ? bars : []
  const closes = rows
    .map((bar) => Number(bar?.close ?? bar?.close_price ?? bar?.closePrice))
    .filter((value) => Number.isFinite(value) && value > 0)
  if (!closes.length) return { spot: null, hv: null, samples: 0 }
  const spot = closes[closes.length - 1]
  const returns = []
  for (let i = 1; i < closes.length; i += 1) returns.push(Math.log(closes[i] / closes[i - 1]))
  const sample = returns.slice(-Math.max(2, window))
  if (sample.length < 2) return { spot, hv: null, samples: sample.length }
  const mean = sample.reduce((sum, value) => sum + value, 0) / sample.length
  const variance = sample.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (sample.length - 1)
  const hv = Math.sqrt(variance * yearDays)
  return Number.isFinite(hv) && hv > 0 ? { spot, hv, samples: sample.length } : { spot, hv: null, samples: sample.length }
}
