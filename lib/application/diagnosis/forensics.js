/**
 * L2 stock-diagnosis: accounting-quality forensics.
 *
 * Four classic screening scores over the same statement block the valuation
 * module reads, so the council can separate "the business is improving" from
 * "the reported numbers are manufactured":
 *
 *   Piotroski F    nine binary fundamental signals, 0-9, year-over-year
 *   Altman Z       bankruptcy distance (public-manufacturer form)
 *   Beneish M      earnings-manipulation probability, M > -1.78 is a red flag
 *   Sloan accruals the share of earnings that no cash backs; one-sided red flag
 *       (Sloan 1996): only a POSITIVE accrual > +10% is weak earnings quality —
 *       a large negative accrual is strong cash conversion / conservative accounting
 *
 * Every score degrades to "unavailable" with the exact missing line named. A
 * number invented from a neutral assumption would be worse than no number: the
 * whole point of the block is to be evidence, not decoration. The one deliberate
 * exception is the Beneish ratio indices, which are centred on 1.0 by
 * construction — a missing one is neutralised to 1.0 and listed as such, while a
 * missing TATA / LVGI / SGI disables the score outright because those carry the
 * sign of the answer.
 * @module lib/application/diagnosis/forensics
 */

/** Statement lines the four scores read, mapped to configurable codes. */
export const DEFAULT_METRICS = {
  revenue: 'REVENUE',
  grossProfit: 'GROSS_PROFIT',
  netIncome: 'NET_INCOME',
  operatingCf: 'OPERATING_CF',
  totalAssets: 'TOTAL_ASSETS',
  totalLiabilities: 'TOTAL_LIABILITIES',
  currentAssets: 'TOTAL_CURRENT_ASSETS',
  currentLiabilities: 'TOTAL_CURRENT_LIABILITIES',
  retainedEarnings: 'RETAINED_EARNINGS',
  ebit: 'OPERATING_INCOME',
  receivables: 'ACCOUNTS_RECEIVABLE',
  ppe: 'PPE',
  depreciation: 'DEPRECIATION_AMORTIZATION',
  sga: 'SGA_EXPENSE',
  longTermDebt: 'LONG_TERM_BORROWING',
  shareCapital: 'SHARE_CAPITAL'
}

/** Safe division: null instead of Infinity/NaN. */
function ratio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null
  return numerator / denominator
}

/** Ratio to a percentage number (0.1234 -> 12.34), or null. */
function toPct(value, digits = 2) {
  return Number.isFinite(value) ? Number((value * 100).toFixed(digits)) : null
}

/** Round to `digits`, keeping null. */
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

/** Parse a period label into {kind:'Q'|'FY', year, quarter}. */
function periodOf(label) {
  const text = String(label ?? '')
  const fy = /^FY(\d{4})$/.exec(text)
  if (fy) return { kind: 'FY', year: Number(fy[1]), quarter: 0 }
  const q = /^(\d{4})Q([1-4])$/.exec(text)
  if (q) return { kind: 'Q', year: Number(q[1]), quarter: Number(q[2]) }
  return null
}

/** The label one year earlier, in the same reporting granularity. */
function priorLabelOf(label) {
  const parsed = periodOf(label)
  if (!parsed) return null
  return parsed.kind === 'FY' ? 'FY' + (parsed.year - 1) : parsed.year - 1 + 'Q' + parsed.quarter
}

/**
 * Pick the comparison pair: the newest period that actually carries data, and
 * the same period one year back. Comparing 2026Q3 with 2025Q3 keeps seasonality
 * out of every year-over-year signal; a bare "../previous period" comparison
 * would read a seasonal swing as a trend.
 */
function pairOf(financial, codes) {
  const periods = financial?.periods ?? []
  for (const period of periods) {
    if (!codes.some((code) => valueAt(financial, period, code) !== null)) continue
    const prior = priorLabelOf(period)
    const priorHasData = prior && codes.some((code) => valueAt(financial, prior, code) !== null)
    return { current: period, prior: priorHasData ? prior : null }
  }
  return { current: null, prior: null }
}

/**
 * Piotroski F-score: nine pass/fail signals, each with the numbers behind it so
 * a reader can see WHY a point was awarded or withheld.
 * @param {any} financial @param {any} M metric mapping
 */
function piotroskiOf(financial, M) {
  const { current, prior } = pairOf(financial, [M.totalAssets, M.netIncome, M.operatingCf, M.revenue])
  if (!current) return { available: false, note: '无可用报表期间' }
  const at = (period, code) => valueAt(financial, period, code)
  const cur = (code) => at(current, code)
  const pre = (code) => at(prior, code)

  const assetsNow = cur(M.totalAssets)
  const assetsPrior = pre(M.totalAssets)
  const netIncomeNow = cur(M.netIncome)
  const netIncomePrior = pre(M.netIncome)
  const cfoNow = cur(M.operatingCf)
  const revenueNow = cur(M.revenue)
  const revenuePrior = pre(M.revenue)
  const grossNow = cur(M.grossProfit)
  const grossPrior = pre(M.grossProfit)
  const caNow = cur(M.currentAssets)
  const caPrior = pre(M.currentAssets)
  const clNow = cur(M.currentLiabilities)
  const clPrior = pre(M.currentLiabilities)
  const debtNow = cur(M.longTermDebt) ?? cur(M.totalLiabilities)
  const debtPrior = pre(M.longTermDebt) ?? pre(M.totalLiabilities)
  const sharesNow = cur(M.shareCapital)
  const sharesPrior = pre(M.shareCapital)

  const roaNow = ratio(netIncomeNow, assetsNow)
  const roaPrior = ratio(netIncomePrior, assetsPrior)
  const cfoToAssets = ratio(cfoNow, assetsNow)
  const currentRatioNow = ratio(caNow, clNow)
  const currentRatioPrior = ratio(caPrior, clPrior)
  const leverageNow = ratio(debtNow, assetsNow)
  const leveragePrior = ratio(debtPrior, assetsPrior)
  const marginNow = ratio(grossNow, revenueNow)
  const marginPrior = ratio(grossPrior, revenuePrior)
  const turnoverNow = ratio(revenueNow, assetsNow)
  const turnoverPrior = ratio(revenuePrior, assetsPrior)

  /** Build one signal row; `passed` stays null when its inputs are absent. */
  const signal = (id, label, passed, actual, detail = '') => ({
    id,
    label,
    passed: passed === null || passed === undefined ? null : Boolean(passed),
    actual: typeof actual === 'number' ? round(actual, 4) : actual,
    detail
  })

  const signals = [
    signal('roaPositive', '资产回报为正', roaNow === null ? null : roaNow > 0, roaNow, '净利润 / 总资产'),
    signal('cfoPositive', '经营现金流为正', cfoNow === null ? null : cfoNow > 0, cfoNow, '经营现金流净额'),
    signal(
      'roaRising',
      '资产回报同比改善',
      roaNow === null || roaPrior === null ? null : roaNow > roaPrior,
      roaNow,
      '本期 ' + round(roaNow, 4) + ' vs 去年 ' + round(roaPrior, 4)
    ),
    signal(
      'accrualQuality',
      '现金流优于账面利润',
      cfoToAssets === null || roaNow === null ? null : cfoToAssets > roaNow,
      cfoToAssets,
      '经营现金流/总资产 ' + round(cfoToAssets, 4) + ' vs ROA ' + round(roaNow, 4)
    ),
    signal(
      'leverageDown',
      '杠杆下降',
      leverageNow === null || leveragePrior === null ? null : leverageNow < leveragePrior,
      leverageNow,
      '本期 ' + round(leverageNow, 4) + ' vs 去年 ' + round(leveragePrior, 4)
    ),
    signal(
      'currentRatioUp',
      '流动比率改善',
      currentRatioNow === null || currentRatioPrior === null ? null : currentRatioNow > currentRatioPrior,
      currentRatioNow,
      '本期 ' + round(currentRatioNow, 4) + ' vs 去年 ' + round(currentRatioPrior, 4)
    ),
    signal(
      'noNewShares',
      '未增发摊薄',
      sharesNow === null || sharesPrior === null ? null : sharesNow <= sharesPrior,
      sharesNow,
      '以股本科目作代理：本期 ' + round(sharesNow, 4) + ' vs 去年 ' + round(sharesPrior, 4)
    ),
    signal(
      'marginUp',
      '毛利率改善',
      marginNow === null || marginPrior === null ? null : marginNow > marginPrior,
      marginNow,
      '本期 ' + toPct(marginNow) + '% vs 去年 ' + toPct(marginPrior) + '%'
    ),
    signal(
      'turnoverUp',
      '资产周转改善',
      turnoverNow === null || turnoverPrior === null ? null : turnoverNow > turnoverPrior,
      turnoverNow,
      '本期 ' + round(turnoverNow, 4) + ' vs 去年 ' + round(turnoverPrior, 4)
    )
  ]

  const evaluable = signals.filter((row) => row.passed !== null)
  const score = evaluable.filter((row) => row.passed).length
  const notes = []
  if (!prior) notes.push('本地库缺 ' + (current ? priorLabelOf(current) : '上年同期') + ' 数据，同比类信号无法评估')
  // Share capital is a real share count for CN filings but paid-in capital for
  // US/HK ones; the signal survives as a proxy, and the caveat travels with it.
  notes.push('「未增发摊薄」以股本科目（' + M.shareCapital + '）作代理，美股/港股报表该科目含资本公积，只能反映增减方向')
  return {
    available: evaluable.length > 0,
    score,
    maxScore: signals.length,
    evaluable: evaluable.length,
    signals,
    basis: { current, prior },
    note: notes.join('；')
  }
}

/**
 * Altman Z-score (public manufacturer). X4 wants the MARKET value of equity, so
 * the score is unavailable without a market cap rather than falling back to book
 * equity — the book variant is a different score with different cut-offs.
 */
function altmanOf(financial, marketCap, M) {
  const { current } = pairOf(financial, [M.totalAssets, M.retainedEarnings, M.ebit, M.revenue])
  if (!current) return { available: false, note: '无可用报表期间' }
  const at = (code) => valueAt(financial, current, code)
  const assets = at(M.totalAssets)
  const x1 = ratio((at(M.currentAssets) ?? NaN) - (at(M.currentLiabilities) ?? NaN), assets)
  const x2 = ratio(at(M.retainedEarnings), assets)
  const x3 = ratio(at(M.ebit), assets)
  const x4 = ratio(marketCap, at(M.totalLiabilities))
  const x5 = ratio(at(M.revenue), assets)
  const components = { x1, x2, x3, x4, x5 }
  const missing = Object.entries(components)
    .filter(([, value]) => value === null)
    .map(([key]) => key.toUpperCase())
  if (missing.length > 0) {
    return {
      available: false,
      components,
      period: current,
      note:
        '缺 ' +
        missing.join('、') +
        (missing.includes('X4') ? '（X4 需市值，无法取得市值时不用账面权益替代）' : '') +
        '，Z 值不可计算'
    }
  }
  const z = 1.2 * x1 + 1.4 * x2 + 3.3 * x3 + 0.6 * x4 + 1.0 * x5
  return {
    available: true,
    z: round(z, 2),
    zone: z > 2.99 ? 'safe' : z >= 1.81 ? 'grey' : 'distress',
    components: Object.fromEntries(Object.entries(components).map(([key, value]) => [key, round(value, 4)])),
    period: current,
    note: ''
  }
}

/**
 * Beneish M-score. Ratio indices are neutralised to 1.0 when their inputs are
 * missing (1.0 is the index's own "no change" point) and listed as such; TATA,
 * LVGI and SGI disable the score when absent because they carry its sign.
 */
function beneishOf(financial, M) {
  const { current, prior } = pairOf(financial, [M.revenue, M.receivables, M.totalAssets])
  if (!current || !prior) return { available: false, note: '缺上年同期数据，同比指数不可计算' }
  const now = (code) => valueAt(financial, current, code)
  const before = (code) => valueAt(financial, prior, code)
  const assetsNow = now(M.totalAssets)
  const assetsPrior = before(M.totalAssets)
  const salesNow = now(M.revenue)
  const salesPrior = before(M.revenue)

  const dsri = ratio(ratio(now(M.receivables), salesNow), ratio(before(M.receivables), salesPrior))
  const gmNow = ratio(now(M.grossProfit), salesNow)
  const gmPrior = ratio(before(M.grossProfit), salesPrior)
  const gmi = gmNow && gmPrior ? gmPrior / gmNow : null
  const aqNow = ratio((assetsNow ?? NaN) - ((now(M.currentAssets) ?? NaN) + (now(M.ppe) ?? NaN)), assetsNow)
  const aqPrior = ratio((assetsPrior ?? NaN) - ((before(M.currentAssets) ?? NaN) + (before(M.ppe) ?? NaN)), assetsPrior)
  const aqi = aqNow && aqPrior ? aqNow / aqPrior : null
  const sgi = ratio(salesNow, salesPrior)
  const depRateNow = ratio(now(M.depreciation), (now(M.depreciation) ?? NaN) + (now(M.ppe) ?? NaN))
  const depRatePrior = ratio(before(M.depreciation), (before(M.depreciation) ?? NaN) + (before(M.ppe) ?? NaN))
  const depi = depRateNow && depRatePrior ? depRatePrior / depRateNow : null
  const sgai = ratio(ratio(now(M.sga), salesNow), ratio(before(M.sga), salesPrior))
  // LVGI wants (current liabilities + long-term debt) / total assets. Some filers
  // (notably HK) carry no current-liability line at all; total liabilities is a
  // wider but honest stand-in, and the swap is reported rather than hidden.
  const leverageInput = (get) => {
    const current = get(M.currentLiabilities)
    const longTerm = get(M.longTermDebt)
    if (current !== null && longTerm !== null) return { value: current + longTerm, proxy: false }
    const total = get(M.totalLiabilities)
    return total === null ? { value: null, proxy: false } : { value: total, proxy: true }
  }
  const lvNow = leverageInput(now)
  const lvPrior = leverageInput(before)
  const lvgiNow = ratio(lvNow.value, assetsNow)
  const lvgiPrior = ratio(lvPrior.value, assetsPrior)
  const lvgi = lvgiNow && lvgiPrior ? lvgiNow / lvgiPrior : null
  const tata = ratio(now(M.netIncome) - now(M.operatingCf), assetsNow)

  const core = { sgi, tata, lvgi }
  const missingCore = Object.entries(core)
    .filter(([, value]) => value === null || value === undefined)
    .map(([key]) => key.toUpperCase())
  if (missingCore.length > 0) {
    return {
      available: false,
      period: current,
      note: '缺 ' + missingCore.join('、') + '，M 值不可计算（这三项决定符号，不做中性化）'
    }
  }
  const indexParts = { dsri, gmi, aqi, depi, sgai }
  const neutralised = Object.entries(indexParts)
    .filter(([, value]) => value === null || value === undefined)
    .map(([key]) => key.toUpperCase())
  const pick = (value) => (value === null || value === undefined ? 1 : value)
  const m =
    -4.84 +
    0.92 * pick(dsri) +
    0.528 * pick(gmi) +
    0.404 * pick(aqi) +
    0.892 * sgi +
    0.115 * pick(depi) -
    0.172 * pick(sgai) +
    4.679 * tata -
    0.327 * lvgi
  return {
    available: true,
    m: round(m, 3),
    flag: m > -1.78,
    period: current,
    components: {
      DSRI: round(dsri, 4),
      GMI: round(gmi, 4),
      AQI: round(aqi, 4),
      SGI: round(sgi, 4),
      DEPI: round(depi, 4),
      SGAI: round(sgai, 4),
      LVGI: round(lvgi, 4),
      TATA: round(tata, 4)
    },
    neutralised,
    note: [
      neutralised.length > 0 ? '以下指数缺输入，按中性值 1 代入：' + neutralised.join('、') : '',
      lvNow.proxy || lvPrior.proxy ? 'LVGI 缺流动负债或长期借款，改用负债总计作杠杆代理' : ''
    ].filter(Boolean).join('；')
  }
}

/**
 * Sloan accrual ratio: the part of earnings with no cash behind it.
 *
 * Sloan (1996) is ONE-SIDED. Only a positive accrual (net income > operating
 * cash flow) predicts weaker earnings persistence; a large negative accrual
 * means cash conversion is strong and accounting is conservative — it is not a
 * red flag. The old `Math.abs(value) > 0.1` treated the safest filers as
 * manipulation suspects. The fixed 10% cut is an engineering convention, not
 * Sloan's own cross-sectional percentile ranking.
 */
function accrualOf(financial, M) {
  const { current } = pairOf(financial, [M.netIncome, M.operatingCf, M.totalAssets])
  if (!current) return { available: false, note: '无可用报表期间' }
  const netIncome = valueAt(financial, current, M.netIncome)
  const cfo = valueAt(financial, current, M.operatingCf)
  const assets = valueAt(financial, current, M.totalAssets)
  const value = ratio(netIncome - cfo, assets)
  if (value === null) return { available: false, period: current, note: '缺净利润、经营现金流或总资产' }
  const high = value > 0.1 // 单侧红旗：只有正应计 > +10% 才是盈余质量偏弱
  const conservative = value < -0.1 // 大幅负应计：现金转化好 / 会计稳健
  return {
    available: true,
    ratio: round(value, 4),
    pct: toPct(value),
    high,
    conservative,
    period: current,
    note: value > 0
      ? '利润高于现金流，正应计（盈余质量偏弱）'
      : '现金流高于利润，负应计（现金转化好 / 会计稳健，非红旗）'
  }
}

/**
 * Compute every forensic score for one evidence pack.
 * @param {{financial:any, marketCap?:number|null, settings?:any}} input
 */
export function computeForensics({ financial, marketCap = null, settings = {} }) {
  const codes = settings.metrics ?? {}
  const merged = { ...DEFAULT_METRICS, ...codes }
  if (!financial || !(financial.periods ?? []).length) {
    return { available: false, note: '本地无财务数据，会计质量评分不可用' }
  }
  const piotroski = piotroskiOf(financial, merged)
  const altman = altmanOf(financial, Number.isFinite(marketCap) ? marketCap : null, merged)
  const beneish = beneishOf(financial, merged)
  const accruals = accrualOf(financial, merged)
  const notes = []
  if (!altman.available && !/需市值/.test(altman.note ?? '')) notes.push('Altman Z：' + altman.note)
  if (!beneish.available) notes.push('Beneish M：' + beneish.note)
  return {
    available: piotroski.available || altman.available || beneish.available || accruals.available,
    piotroski,
    altman,
    beneish,
    accruals,
    notes
  }
}
