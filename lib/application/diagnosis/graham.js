/**
 * L2 stock-diagnosis: Graham yardsticks.
 *
 * Two classic Benjamin Graham screens, computed over the same frozen statement
 * cells the valuation and forensic blocks read:
 *
 *   NCAV           current assets − total liabilities, optionally after applying
 *                  liquidation discounts to receivables and inventory
 *   Graham Number  sqrt(22.5 × EPS × BVPS), used here in its aggregate form
 *                  sqrt(22.5 × net income × equity) so it needs no share count
 *
 * Why the aggregate form: the local store carries no EPS metric and the quote
 * snapshot carries no EPS either, so a per-share formula would have to invent a
 * share count. Multiplying both factors by shares cancels the count exactly:
 *
 *   sqrt(22.5·EPS·BVPS) × shares = sqrt(22.5·(EPS·shares)·(BVPS·shares))
 *                                = sqrt(22.5·netIncome·equity)
 *
 * Both screens degrade to "unavailable" with the missing line named. A negative
 * NCAV is a real answer, not a failure: it says the company is nowhere near a
 * net-net, which is the normal case for anything still trading.
 * @module lib/application/diagnosis/graham
 */

/** Statement lines the two screens read, mapped to configurable codes. */
export const DEFAULT_METRICS = {
  currentAssets: 'TOTAL_CURRENT_ASSETS',
  totalLiabilities: 'TOTAL_LIABILITIES',
  receivables: 'ACCOUNTS_RECEIVABLE',
  inventory: 'INVENTORY'
}

/**
 * Defaults for the two configurable knobs. They live here as well as in the
 * shipped config so the module stays correct when called with an empty settings
 * object (tests, scripts, a user config that only overrides one field).
 */
export const DEFAULT_SETTINGS = {
  receivablesDiscount: 0.75,
  inventoryDiscount: 0.5,
  ncavBuyRatio: 2 / 3
}

/** Safe division: null instead of Infinity/NaN. */
function ratio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null
  return numerator / denominator
}

/** Round to \`digits\`, keeping null. */
function round(value, digits = 2) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null
}

/** One cell value, or null when the period/metric pair is blank. */
function valueAt(financial, period, code) {
  if (!code || !period) return null
  const cell = financial?.values?.[period + '|' + code]
  if (cell?.value === null || cell?.value === undefined) return null
  const value = Number(cell.value)
  return Number.isFinite(value) ? value : null
}

/**
 * Read a set of balance-sheet lines from ONE period.
 *
 * Graham's screens add a current asset to a liability, so mixing 2026Q3 current
 * assets with a 2026Q2 liability total would fabricate a net-net that never
 * existed. The anchor is the newest period where the two required lines are both
 * present; the optional lines are read from that same period or left null.
 */
function sheetOf(financial, codes) {
  const required = [codes.currentAssets, codes.totalLiabilities]
  for (const period of financial?.periods ?? []) {
    const currentAssets = valueAt(financial, period, codes.currentAssets)
    const totalLiabilities = valueAt(financial, period, codes.totalLiabilities)
    if (currentAssets === null || totalLiabilities === null) continue
    return {
      period,
      currentAssets,
      totalLiabilities,
      receivables: valueAt(financial, period, codes.receivables),
      inventory: valueAt(financial, period, codes.inventory)
    }
  }
  return null
}

/** Latest value of one metric with its period, or null. */
function latestOf(financial, code) {
  for (const period of financial?.periods ?? []) {
    const value = valueAt(financial, period, code)
    if (value !== null) return { period, value }
  }
  return null
}

/** First hit from an ordered list of candidate codes (consolidated equity first).
 *
 * 口径说明（对应 config/diagnosis/diagnosis.json → evidence.valuation.equityMetrics 的顺序）：
 * 默认 TOTAL_EQUITY 在前、EQUITY_PARENT 在后；与 netIncomeMetric 默认 NET_INCOME
 * （合并净利润）配对，分子分母同为合并口径，自洽。若改用归母权益，须同时把
 * 净利润换成 NET_INCOME_PARENT，否则 Graham Number 的口径会错配。
 */
function firstOf(financial, codes) {
  for (const code of codes ?? []) {
    const hit = latestOf(financial, code)
    if (hit) return { code, ...hit }
  }
  return null
}

/**
 * Trailing-twelve-month figure for a flow line, on the block's own basis.
 * Mirrors the valuation module: four consecutive single quarters, or one annual
 * period, never a silently annualised quarter.
 */
function ttmOf(financial, metric) {
  const rows = []
  for (const period of financial?.periods ?? []) {
    const value = valueAt(financial, period, metric)
    if (value !== null) rows.push({ period, value })
  }
  if (!rows.length) return { value: null, basis: '无 ' + metric + ' 数据' }
  const singleQuarter = String(financial?.periodType ?? '').toUpperCase() === 'SINGLE_Q'
  if (singleQuarter && rows.length >= 4) {
    const used = rows.slice(0, 4)
    return {
      value: used.reduce((total, row) => total + row.value, 0),
      basis: 'TTM（' + used.map((row) => row.period).reverse().join(' + ') + '）'
    }
  }
  const first = rows[0]
  return { value: first.value, basis: /^FY/.test(first.period) ? '年度 ' + first.period : '单期 ' + first.period + '（不足 4 个季度，未年化）' }
}

/**
 * Net current asset value.
 *
 * Graham's own definition is current assets minus ALL liabilities (including
 * preferred stock), and his buy rule is a market price below two thirds of it.
 * The liquidation discounts are optional and configurable: the defaults (75% on
 * receivables, 50% on inventory) are the conventional haircuts, applied only when
 * both the line and its discount are present.
 * @param {any} financial @param {any} M metric mapping @param {any} settings
 */
function ncavOf(financial, M, settings) {
  const sheet = sheetOf(financial, M)
  if (!sheet) {
    return { available: false, note: '缺流动资产合计或负债总计（同一期间），NCAV 不可计算' }
  }
  const arDiscount = Number.isFinite(Number(settings.receivablesDiscount)) ? Number(settings.receivablesDiscount) : null
  const invDiscount = Number.isFinite(Number(settings.inventoryDiscount)) ? Number(settings.inventoryDiscount) : null
  const applied = []
  let adjusted = sheet.currentAssets
  if (sheet.receivables !== null && arDiscount !== null) {
    adjusted -= sheet.receivables * (1 - arDiscount)
    applied.push('应收账款 × ' + arDiscount)
  }
  if (sheet.inventory !== null && invDiscount !== null) {
    adjusted -= sheet.inventory * (1 - invDiscount)
    applied.push('存货 × ' + invDiscount)
  }
  const ncav = sheet.currentAssets - sheet.totalLiabilities
  const ncavAdjusted = adjusted - sheet.totalLiabilities
  const buyRatio = Number.isFinite(Number(settings.ncavBuyRatio)) ? Number(settings.ncavBuyRatio) : 2 / 3
  const notes = []
  if (sheet.receivables === null) notes.push('缺应收账款，该项未打折')
  if (sheet.inventory === null) notes.push('缺存货，该项未打折')
  if (ncav <= 0) notes.push('NCAV 为负：流动资产不足以覆盖全部负债，格雷厄姆净净值标准不适用（这对持续经营的公司是常态）')
  return {
    available: true,
    period: sheet.period,
    currentAssets: sheet.currentAssets,
    totalLiabilities: sheet.totalLiabilities,
    receivables: sheet.receivables,
    inventory: sheet.inventory,
    discounts: { receivables: arDiscount, inventory: invDiscount, applied },
    ncav: round(ncav, 2),
    ncavAdjusted: round(ncavAdjusted, 2),
    buyRatio: round(buyRatio, 4),
    note: notes.join('；')
  }
}

/**
 * Graham Number in aggregate form, plus the market price expressed against it.
 * @param {any} financial @param {any} settings @param {{marketCap:number|null, currencyMatch:boolean}} market
 */
function grahamNumberOf(financial, settings, market) {
  const equity = firstOf(financial, settings.equityMetrics ?? [])
  const netIncome = ttmOf(financial, settings.netIncomeMetric ?? 'NET_INCOME')
  if (!equity) return { available: false, note: '缺股东权益，Graham Number 不可计算' }
  if (netIncome.value === null) return { available: false, note: '缺净利润，Graham Number 不可计算' }
  if (!(netIncome.value > 0)) {
    return { available: false, note: '净利润（' + netIncome.basis + '）非正，Graham Number 只对盈利公司有定义' }
  }
  if (!(equity.value > 0)) {
    return { available: false, note: '股东权益为负（' + equity.period + '），Graham Number 只对正权益有定义' }
  }
  const value = Math.sqrt(22.5 * netIncome.value * equity.value)
  const cap = Number.isFinite(market?.marketCap) && market.currencyMatch ? market.marketCap : null
  const priceToNumber = cap !== null ? cap / value : null
  const notes = []
  if (cap === null && Number.isFinite(market?.marketCap)) notes.push('市值与报表币种不一致，未折算，只给标尺市值绝对值')
  if (cap === null && !Number.isFinite(market?.marketCap)) notes.push('无市值，只给标尺市值绝对值')
  return {
    available: true,
    value: round(value, 2),
    netIncome: round(netIncome.value, 2),
    netIncomeBasis: netIncome.basis,
    equity: round(equity.value, 2),
    equityMetric: equity.code,
    equityPeriod: equity.period,
    marketCap: cap,
    priceToNumber: round(priceToNumber, 4),
    note: notes.join('；')
  }
}

/**
 * Compute both Graham screens.
 * @param {{financial:any, marketCap?:number|null, marketCapCurrency?:string|null, settings?:any}} input
 */
export function computeGraham({ financial, marketCap = null, marketCapCurrency = null, settings = {} }) {
  const M = { ...DEFAULT_METRICS, ...(settings.metrics ?? {}) }
  if (!financial?.periods?.length) {
    return { available: false, note: '本地无财务数据，格雷厄姆标尺不可用' }
  }
  const statementCurrency = financial.currency ?? null
  const currencyMatch = !marketCapCurrency || !statementCurrency || marketCapCurrency === statementCurrency
  // Number(null) is 0, which would report "market cap 0 → far below the Graham
  // Number". A missing cap must stay missing.
  const cap = marketCap === null || marketCap === undefined || marketCap === '' ? null : Number(marketCap)
  const market = { marketCap: Number.isFinite(cap) ? cap : null, currencyMatch }
  const cfg = { ...DEFAULT_SETTINGS, ...settings }
  const ncav = ncavOf(financial, M, cfg)
  const grahamNumber = grahamNumberOf(financial, cfg, market)
  return {
    available: ncav.available || grahamNumber.available,
    ncav,
    grahamNumber,
    notes: []
  }
}
