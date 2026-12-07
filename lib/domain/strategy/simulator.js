/**
 * Trading-strategy engine (L3 domain): the broker.
 *
 * Replays daily bars through a rule set from `turtle.js` and books cash, fills,
 * fees and the equity curve. Timing is deliberately simple and documented:
 * - channel/breakout signals are evaluated on a bar close, filled at the NEXT
 *   bar open (`fillModel = next_open`, the only supported model in phase 1);
 * - protective stops and unit add-ons are intrabar touches, filled at the
 *   trigger price (or the gap open, if worse) plus slippage.
 *
 * No configuration or clock is read here; costs and lot size are arguments.
 * @module lib/domain/strategy/simulator
 */
export const SIMULATOR_VERSION = 1

/** @param {number} value @param {number} digits */
function round(value, digits = 4) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * Cost model for one fill.
 * @param {'buy'|'sell'} side
 * @param {number} price
 * @param {number} shares
 * @param {{commissionBps?:number, minCommission?:number, stampDutyBps?:Record<string,number>}} costs
 * @param {string} market
 */
export function fillCost(side, price, shares, costs = {}, market = 'US') {
  const notional = price * shares
  const commission = Math.max(
    Number(costs.minCommission ?? 0),
    (notional * Number(costs.commissionBps ?? 0)) / 10000
  )
  const stampDuty = side === 'sell' ? (notional * Number(costs.stampDutyBps?.[market] ?? 0)) / 10000 : 0
  return round(commission + stampDuty, 2)
}

/** @param {any} bar */
function validBar(bar) {
  return (
    bar &&
    ['open', 'high', 'low', 'close'].every((key) => Number.isFinite(bar[key])) &&
    bar.open > 0 &&
    bar.close > 0 &&
    bar.high >= bar.low
  )
}

/**
 * Run a rule set over the bars.
 * @param {{
 *   bars: Array<any>,
 *   strategy: ReturnType<import('./turtle.js').createTurtle>,
 *   capital: number,
 *   costs?: {commissionBps?:number, minCommission?:number, slippageBps?:number, stampDutyBps?:Record<string,number>},
 *   lotSize?: number,
 *   market?: string,
 *   fillModel?: string
 * }} input
 */
export function simulate({ bars, strategy, capital, costs = {}, lotSize = 1, market = 'US', fillModel = 'next_open' }) {
  if (!Array.isArray(bars) || !bars.length) throw new Error('simulate requires bars')
  if (!(Number(capital) > 0)) throw new Error('simulate requires a positive capital')
  if (fillModel !== 'next_open') throw new Error(`unsupported fillModel "${fillModel}" (supported: next_open)`)
  const series = strategy.prepare(bars)
  const slippage = Number(costs.slippageBps ?? 0) / 10000
  const lot = Math.max(1, Math.round(Number(lotSize) || 1))

  let cash = Number(capital)
  let shares = 0
  let units = 0
  let entryAvgPrice = 0
  let lastEntryPrice = 0
  let stopPrice = null
  let trip = null
  let pending = null
  let realizedPnl = 0
  const fills = []
  const roundTrips = []
  const equity = []
  const warnings = []

  const buy = (index, date, price, count, reason, atrValue) => {
    const notional = round(price * count, 2)
    const fee = fillCost('buy', price, count, costs, market)
    if (notional + fee > cash + 1e-6) return false
    cash = round(cash - notional - fee, 2)
    shares += count
    entryAvgPrice = round((entryAvgPrice * (shares - count) + price * count) / shares, 6)
    lastEntryPrice = price
    units += 1
    stopPrice = round(strategy.stopLevel(price, atrValue), 4)
    if (!trip) trip = { entryDate: date, entryIndex: index, entryCost: 0 }
    trip.entryCost = round((trip.entryCost ?? 0) + notional + fee, 2)
    fills.push({ date, index, side: 'buy', shares: count, price, notional, fee, reason, units })
    return true
  }

  const sell = (index, date, price, reason) => {
    if (!shares) return
    const count = shares
    const closedUnits = units
    const notional = round(price * count, 2)
    const fee = fillCost('sell', price, count, costs, market)
    cash = round(cash + notional - fee, 2)
    shares = 0
    units = 0
    stopPrice = null
    lastEntryPrice = 0
    entryAvgPrice = 0
    fills.push({ date, index, side: 'sell', shares: count, price, notional, fee, reason })
    if (trip) {
      const pnl = round(notional - fee - trip.entryCost, 2)
      realizedPnl = round(realizedPnl + pnl, 2)
      roundTrips.push({
        entryDate: trip.entryDate,
        entryIndex: trip.entryIndex,
        exitDate: date,
        exitIndex: index,
        shares: count,
        pnl,
        returnPct: trip.entryCost > 0 ? round((pnl / trip.entryCost) * 100, 4) : 0,
        days: Math.max(0, Math.round((Date.parse(date) - Date.parse(trip.entryDate)) / 86400000)),
        units: closedUnits,
        reason
      })
      trip = null
    }
  }

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]
    if (!validBar(bar)) {
      warnings.push(`bar ${i} (${bar?.date ?? '?'}) skipped: invalid OHLC`)
      continue
    }
    const atrValue = series.atr[i]
    const canTrade = Number.isFinite(atrValue) && atrValue > 0 && i >= series.warmup

    // 1) Orders queued on the previous close execute at this bar's open.
    if (pending) {
      if (pending.action === 'entry') {
        const price = round(bar.open * (1 + slippage), 4)
        const size = strategy.sizeUnit({ equity: cash, price, atrValue: pending.atrValue, cash, lotSize: lot })
        const label = pending.label ?? 'breakout'
        if (size > 0) {
          if (!buy(i, bar.date, price, size, label, pending.atrValue)) {
            warnings.push(`${bar.date}: ${label} entry skipped, cash short`)
          }
        } else {
          warnings.push(`${bar.date}: ${label} entry skipped, no affordable lot`)
        }
      } else {
        sell(i, bar.date, round(bar.open * (1 - slippage), 4), 'signal')
      }
      pending = null
    }

    // 2) Protective stop is an intrabar touch; a gap open fills worse.
    if (shares > 0 && stopPrice != null && bar.low <= stopPrice) {
      const raw = bar.open < stopPrice ? bar.open : stopPrice
      sell(i, bar.date, round(raw * (1 - slippage), 4), 'stop')
    }

    // 3) Add another unit while the trend advances 0.5N past the last entry.
    if (shares > 0 && units < strategy.params.maxUnits && canTrade) {
      const level = strategy.addLevel(lastEntryPrice, atrValue)
      if (bar.high >= level) {
        const price = round(Math.max(level, bar.open) * (1 + slippage), 4)
        const markEquity = cash + shares * bar.close
        const size = strategy.sizeUnit({ equity: markEquity, price, atrValue, cash, lotSize: lot })
        if (size > 0) {
          if (!buy(i, bar.date, price, size, 'add', atrValue)) warnings.push(`${bar.date}: unit add skipped, cash short`)
        }
      }
    }

    // 4) Channel signals on this close; they fill at the next open.
    if (canTrade && !pending) {
      if (shares > 0) {
        if (strategy.exitSignal(i, bars, series)) {
          if (i === bars.length - 1) warnings.push(`${bar.date}: exit signal on the last bar cannot be filled`)
          else pending = { action: 'exit' }
        }
      } else if (!trip) {
        const signal = strategy.entrySignal(i, bars, series)
        if (signal) {
          if (i === bars.length - 1) warnings.push(`${bar.date}: entry signal on the last bar cannot be filled`)
          else pending = { action: 'entry', atrValue, label: signal.mode ?? 'breakout' }
        }
      }
    }

    equity.push({
      date: bar.date,
      close: bar.close,
      equity: round(cash + shares * bar.close, 2),
      cash: round(cash, 2),
      shares,
      exposure: shares > 0 ? 1 : 0
    })
  }

  // 5) Wind down an open position at the last close so equity and trades agree.
  const last = bars.at(-1)
  if (shares > 0 && last) {
    sell(bars.length - 1, last.date, round(last.close * (1 - slippage), 4), 'end_of_data')
    const final = equity.at(-1)
    if (final) {
      final.equity = round(cash, 2)
      final.cash = round(cash, 2)
      final.shares = 0
      final.exposure = 0
    }
  }

  return {
    simulatorVersion: SIMULATOR_VERSION,
    fills,
    roundTrips,
    equity,
    realizedPnl,
    finalEquity: round(cash, 2),
    warnings
  }
}
