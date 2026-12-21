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
export function seriesOf(financial, code) {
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
 * Latest equity figure, preferring the consolidated total over the parent-only line.
 *
 * 口径说明（对应 config/diagnosis/diagnosis.json → evidence.valuation.equityMetrics 的顺序）：
 * 列表按「合并优先」排列，默认 TOTAL_EQUITY 在前、EQUITY_PARENT 在后。ROE 分子
 * 取 NET_INCOME（合并净利润），分母取合并权益 —— 分子分母同为合并口径，自洽；
 * 若把分母改成归母权益，必须同时把分子换成 NET_INCOME_PARENT，否则口径错配。
 * 同理 NCAV / Graham Number 的权益与净利润也来自同一套 equityMetrics 顺序。
 */
function equityOf(financial, settings) {
  for (const code of settings.equityMetrics ?? []) {
    const hit = latestOf(financial, code)
    if (hit) return { code, ...hit }
  }
  return null
}

/**
 * ROE over the same TTM net-income / latest-equity definition used by the
 * diagnosis valuation block. This pure helper is also shared by the company
 * list; a missing or non-positive equity denominator yields an unavailable
 * reading instead of a misleading percentage. @param {object} financial
 * @param {object} [settings] diagnosis evidence.valuation settings
 */
export function computeRoe(financial, settings = {}) {
  const options = {
    equityMetrics: settings.equityMetrics?.length ? settings.equityMetrics : ['TOTAL_EQUITY', 'EQUITY_PARENT'],
    netIncomeMetric: settings.netIncomeMetric ?? 'NET_INCOME'
  }
  const equity = equityOf(financial, options)
  const netIncome = ttmOf(financial, options.netIncomeMetric)
  const valid = netIncome.value !== null && Number.isFinite(netIncome.value) && equity && equity.value > 0
  return {
    roe: valid ? round((netIncome.value / equity.value) * 100, 2) : null,
    roeBasis: valid ? netIncome.basis + ' / 权益 ' + equity.period : null,
    periodType: financial?.periodType ?? null,
    equityPeriod: equity ? equity.period : null
  }
}

/**
 * Capital-return ratios over the same statement lines the valuation block reads.
 *
 * ROE  = net income (TTM) / equity
 * ROI  = EBIT / (interest-bearing debt + equity)
 * ROIC = NOPAT / (interest-bearing debt + equity − cash), NOPAT = EBIT × (1 − effective tax rate)
 *
 * Every equity read comes from the block's own periods, so the flow and the stock
 * already share one basis (FY with FY, quarter with quarter); the only remaining
 * mismatch is the balance-sheet lines, which the debt/cash fetch pins to their own
 * period and which is reported rather than silently averaged away.
 */
function capitalReturns({ financial, settings, balance, ebit, notes }) {
  const equity = equityOf(financial, settings)
  const netIncome = ttmOf(financial, settings.netIncomeMetric ?? 'NET_INCOME')
  const pretax = ttmOf(financial, settings.pretaxMetric ?? 'PRETAX_INCOME')
  const tax = ttmOf(financial, settings.taxMetric ?? 'INCOME_TAX')
  const debt = balance.debt
  const cash = balance.cash
  const invested = debt !== null && equity ? debt + equity.value : null
  const roe = netIncome.value && equity && equity.value ? (netIncome.value / equity.value) * 100 : null
  const roi = ebit.value && invested ? (ebit.value / invested) * 100 : null
  // A profit before tax of zero or a refund-style negative rate cannot produce a
  // meaningful NOPAT: report ROIC as unavailable rather than inventing one.
  const taxRate =
    pretax.value && tax.value !== null && pretax.value > 0 ? tax.value / pretax.value : null
  const usableRate = taxRate !== null && taxRate > -1 && taxRate < 1
  const nopat = usableRate && ebit.value ? ebit.value * (1 - taxRate) : null
  const capital = invested !== null && cash !== null ? invested - cash : null
  const roic = nopat !== null && capital ? (nopat / capital) * 100 : null
  // Only explain what is missing when there is a statement block to explain it
  // against; an empty financial block already says so through its own note.
  const hasStatements = (financial?.periods ?? []).length > 0
  if (hasStatements && roe === null) notes.push('ROE 不可用：缺净利润或股东权益')
  if (hasStatements && roi === null) notes.push('ROI 不可用：缺 EBIT 或（有息负债 + 股东权益）')
  if (hasStatements && roic === null) {
    // Name the real cause: a loss-making year has the tax line but no
    // meaningful rate, which is a different hole from a missing number.
    const why = !usableRate
      ? (taxRate === null ? '税前利润非正或缺失，实际税率无法计算' : '实际税率为负或超过 100%')
      : '缺 EBIT 或（有息负债 + 股东权益 − 现金）'
    notes.push('ROIC 不可用：' + why)
  }
  if (equity && balance.period && equity.period !== balance.period) {
    notes.push('ROE/ROI/ROIC 的权益取 ' + equity.period + '，有息负债取 ' + balance.period + '，期间不一致')
  }
  return {
    roe: round(roe, 2),
    roi: round(roi, 2),
    roic: round(roic, 2),
    nopat: round(nopat, 2),
    effectiveTaxRate: usableRate ? round(taxRate * 100, 2) : null,
    equity: equity ? equity.value : null,
    equityMetric: equity ? equity.code : null,
    equityPeriod: equity ? equity.period : null,
    investedCapital: round(invested, 2),
    roeBasis: netIncome.value && equity ? netIncome.basis + ' / 权益 ' + equity.period : null,
    roiBasis: ebit.value && equity ? ebit.basis + ' / （有息负债 + 权益 ' + equity.period + '）' : null
  }
}

/**
 * Compute every valuation figure the council sees.
 * @param {{snapshot:any, financial:any, fx?:any, settings?:any}} input
 */
export function computeValuation({ snapshot, financial, fx, settings = {} }) {
  if (!snapshot) return { available: false, note: '无行情快照' }
  const quoteCurrency = snapshot.currency ?? null
  const statementCurrency = financial?.currency ?? null
  const marketCapRaw = Number(snapshot.totalMarketVal)
  // Capital-return ratios are statement-only: they never touch the market cap,
  // so a missing FX rate must not take them down with EV.
  const balance = balanceOf(financial, settings)
  const ebit = ttmOf(financial, settings.ebitMetric)
  const returnNotes = []
  const returns = capitalReturns({ financial, settings, balance, ebit, notes: returnNotes })
  // The market cap is quoted in the listing currency; EV must use the currency
  // the statements are reported in, otherwise debt and cash cannot be added.
  let rate = 1
  let fxNote = ''
  if (quoteCurrency && statementCurrency && quoteCurrency !== statementCurrency) {
    if (fx && Number.isFinite(Number(fx.rate))) rate = Number(fx.rate)
    else return {
      available: true,
      note: ['缺少 ' + quoteCurrency + '/' + statementCurrency + ' 汇率，市值未折算，EV 相关指标不可用', ...returnNotes].join('；'),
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
      ...returns,
      fx: null
    }
  }
  if (fx && Number.isFinite(Number(fx.rate))) fxNote = fx.source ?? ''
  const marketCap = Number.isFinite(marketCapRaw) ? (marketCapRaw * rate) / 1e6 : null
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
  notes.push(...returnNotes)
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
    ...returns,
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
