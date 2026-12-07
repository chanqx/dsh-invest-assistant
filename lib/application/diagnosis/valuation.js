/**
 * L2 stock-diagnosis: valuation arithmetic over the frozen evidence pack.
 *
 * Market data (price, market cap, multiples) comes from the L4 snapshot; the
 * enterprise-value figures need statement lines (cash, interest-bearing debt,
 * operating income) that the snapshot does not carry. This module is pure
 * arithmetic plus explicit provenance: every derived number names the periods
 * and metrics it came from, because a council arguing over a silent EV is worse
 * than one arguing over no EV at all.
 * @module lib/application/diagnosis/valuation
 */

const sum = (values) => values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0)

/** Read one metric across the periods that carry a value, newest first. */
function seriesOf(financial, code) {
  const out = []
  for (const period of financial?.periods ?? []) {
    const cell = financial.values?.[period + '|' + code]
    if (cell && cell.value !== null && cell.value !== undefined && Number.isFinite(Number(cell.value))) {
      out.push({ period, value: Number(cell.value) })
    }
  }
  return out
}

/** Latest value of one metric, or null. */
function latestOf(financial, code) {
  return seriesOf(financial, code)[0] ?? null
}

/**
 * Sum interest-bearing debt and cash from the latest balance-sheet period.
 * A missing line is skipped rather than treated as zero, and the returned
 * `missing` list tells the reader which lines were absent.
 */
function balanceOf(financial, settings) {
  const debtMetrics = settings.debtMetrics ?? []
  const debts = []
  const missing = []
  for (const code of debtMetrics) {
    const hit = latestOf(financial, code)
    if (hit) debts.push({ code, ...hit })
    else missing.push(code)
  }
  const cashHit = latestOf(financial, settings.cashMetric)
  if (!cashHit) missing.push(settings.cashMetric)
  // All balance-sheet lines must come from one period: mixing 2026Q3 debt with
  // a 2026Q2 cash line would silently fabricate an EV that never existed.
  const periods = new Set(debts.map((row) => row.period).concat(cashHit ? [cashHit.period] : []))
  return {
    debt: debts.length ? sum(debts.map((row) => row.value)) : null,
    cash: cashHit ? cashHit.value : null,
    period: periods.size === 1 ? [...periods][0] : periods.size > 1 ? [...periods].sort().join('/') : null,
    mixedPeriods: periods.size > 1,
    lines: debts,
    missing
  }
}

/**
 * Build a trailing-twelve-month figure for one metric.
 * A SINGLE_Q series needs four consecutive quarters; a FY series needs one
 * annual period. Anything else is reported as the latest single period with an
 * explicit basis label — never silently annualised, because a single quarter's
 * cash flow scaled up by four is a different number, not the same one.
 */
function ttmOf(financial, metric) {
  const rows = seriesOf(financial, metric)
  if (!rows.length) return { value: null, basis: '无 ' + metric + ' 数据', periods: [] }
  const singleQuarter = String(financial.periodType ?? '').toUpperCase() === 'SINGLE_Q'
  if (singleQuarter && rows.length >= 4) {
    const used = rows.slice(0, 4)
    return {
      value: sum(used.map((row) => row.value)),
      basis: 'TTM（' + used.map((row) => row.period).reverse().join(' + ') + '）',
      periods: used.map((row) => row.period)
    }
  }
  const first = rows[0]
  const annual = /^FY/.test(first.period)
  return {
    value: first.value,
    basis: annual ? '年度 ' + first.period : '单期 ' + first.period + '（不足 4 个季度，未年化）',
    periods: [first.period]
  }
}

const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null)

/**
 * Compute every valuation figure the council sees.
 * @param {{snapshot:any, financial:any, fx?:any, settings?:any}} input
 */
export function computeValuation({ snapshot, financial, fx, settings = {} }) {
  if (!snapshot) return { available: false, note: '无行情快照' }
  const quoteCurrency = snapshot.currency ?? null
  const statementCurrency = financial?.currency ?? null
  const marketCapRaw = Number(snapshot.totalMarketVal)
  // The market cap is quoted in the listing currency; EV must use the currency
  // the statements are reported in, otherwise debt and cash cannot be added.
  let rate = 1
  let fxNote = ''
  if (quoteCurrency && statementCurrency && quoteCurrency !== statementCurrency) {
    if (fx && Number.isFinite(Number(fx.rate))) rate = Number(fx.rate)
    else return {
      available: true,
      note: '缺少 ' + quoteCurrency + '/' + statementCurrency + ' 汇率，市值未折算，EV 相关指标不可用',
      price: snapshot.lastPrice,
      quoteCurrency,
      statementCurrency,
      asOf: snapshot.updateTime ?? null,
      pe: snapshot.pe ?? null,
      peTtm: snapshot.peTtm ?? null,
      ev: null,
      evEbit: null,
      pb: snapshot.pb ?? null,
      dividendYieldTtm: snapshot.dividendYieldTtm ?? null,
      high52w: snapshot.high52w ?? null,
      low52w: snapshot.low52w ?? null,
      offHighPct: offHigh(snapshot),
      marketCap: Number.isFinite(marketCapRaw) ? marketCapRaw / 1e6 : null,
      marketCapCurrency: quoteCurrency,
      fx: null
    }
  }
  if (fx && Number.isFinite(Number(fx.rate))) fxNote = fx.source ?? ''
  const marketCap = Number.isFinite(marketCapRaw) ? (marketCapRaw * rate) / 1e6 : null
  const balance = balanceOf(financial, settings)
  const ebit = ttmOf(financial, settings.ebitMetric)
  const debt = balance.debt
  const cash = balance.cash
  const ev = marketCap !== null && debt !== null && cash !== null ? marketCap + debt - cash : null
  const evEbit = ev !== null && ebit.value ? ev / ebit.value : null
  const fcf = ttmOf(financial, settings.fcfMetric)
  const fcfYield = fcf.value && marketCap ? (fcf.value / marketCap) * 100 : null
  const notes = []
  if (balance.mixedPeriods) notes.push('资产负债各科目来自不同期间（' + balance.period + '），EV 口径不一致')
  if (balance.missing?.length) notes.push('本地库无以下科目，按 0 计入：' + balance.missing.join('、'))
  if (!/^TTM/.test(ebit.basis)) notes.push('EBIT 口径：' + ebit.basis)
  return {
    available: true,
    note: notes.join('；'),
    asOf: snapshot.updateTime ?? null,
    price: snapshot.lastPrice ?? null,
    changeRate: snapshot.changeRate ?? null,
    quoteCurrency,
    statementCurrency,
    high52w: snapshot.high52w ?? null,
    low52w: snapshot.low52w ?? null,
    offHighPct: offHigh(snapshot),
    marketCap,
    marketCapCurrency: statementCurrency ?? quoteCurrency,
    pe: snapshot.pe ?? null,
    peTtm: snapshot.peTtm ?? null,
    pb: snapshot.pb ?? null,
    eyRatio: snapshot.eyRatio ?? null,
    dividendYieldTtm: snapshot.dividendYieldTtm ?? null,
    dividendTtm: snapshot.dividendTtm ?? null,
    ev,
    evCurrency: statementCurrency,
    evEbit: round(evEbit, 2),
    ebit: ebit.value,
    ebitBasis: ebit.basis,
    fcfYield: round(fcfYield, 2),
    fcf: fcf.value,
    fcfBasis: fcf.basis,
    debt,
    cash,
    balancePeriod: balance.period,
    fx: rate === 1 ? null : { rate: round(rate, 6), source: fxNote }
  }
}

/** How far below the 52-week high the price sits (percent, positive = drawdown). */
function offHigh(snapshot) {
  const price = Number(snapshot.lastPrice)
  const high = Number(snapshot.high52w)
  if (!Number.isFinite(price) || !Number.isFinite(high) || high <= 0) return null
  return round(((high - price) / high) * 100, 1)
}
