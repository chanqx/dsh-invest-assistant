/**
 * DCF valuation engine — ported from iagent dcf-model skill methodology.
 * CAPM WACC, 5-year FCF projection, mid-year discounting, Gordon terminal value,
 * EV→Equity bridge, sensitivity tables. All key parameters are user-overridable.
 * @module lib/application/dcf
 */
import { createStore, closeStore } from '../infra/db/store.js'
import { formatMoney, readJson } from '../infra/base/util.js'
/** Fetch live FX rate: 1 fromCurrency = X toCurrency. Sina Finance first, fallback to exchangerate.host. */
export async function fetchFxRate(fromCurrency, toCurrency) {
  const from = String(fromCurrency || '').toUpperCase(),
    to = String(toCurrency || '').toUpperCase()
  if (from === to) return { rate: 1, source: 'same currency' }
  // 1) Sina Finance: https://hq.sinajs.cn/list=fx_s{from}{to} (GBK encoded)
  try {
    const res = await fetch('https://hq.sinajs.cn/list=fx_s' + from.toLowerCase() + to.toLowerCase(), {
      headers: { Referer: 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000)
    })
    const buf = await res.arrayBuffer()
    const text = new TextDecoder('gbk').decode(buf)
    const m = text.match(/'([^']*)"/)
    if (m) {
      const parts = m[1].split(',')
      for (const idx of [1, 2, 3]) {
        const v = Number(parts[idx])
        if (Number.isFinite(v) && v > 0.0001 && v < 100000)
          return { rate: v, source: 'Sina 新浪财经 (' + from + '/' + to + ', ' + (parts[0] || '') + ')' }
      }
    }
  } catch (e) {
    /* try next */
  }
  // 2) Reverse Sina quote
  try {
    const res = await fetch('https://hq.sinajs.cn/list=fx_s' + to.toLowerCase() + from.toLowerCase(), {
      headers: { Referer: 'https://finance.sina.com.cn/', 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000)
    })
    const text = new TextDecoder('gbk').decode(await res.arrayBuffer())
    const m = text.match(/'([^']*)"/)
    if (m) {
      const parts = m[1].split(',')
      const v = Number(parts[1])
      if (Number.isFinite(v) && v > 0.0001) return { rate: 1 / v, source: 'Sina 新浪财经 (inverse)' }
    }
  } catch (e) {
    /* try next */
  }
  // 3) exchangerate.host fallback
  try {
    const res = await fetch('https://api.frankfurter.app/latest?from=' + from + '&to=' + to, {
      signal: AbortSignal.timeout(8000)
    })
    const j = await res.json()
    if (j.rates && j.rates[to]) return { rate: j.rates[to], source: 'Frankfurter (' + (j.date || '') + ')' }
  } catch (e) {
    /* fail */
  }
  return null
}

// Valuation assumptions live in config/dcf-defaults.json (review principle 4):
// changeable parameters belong to configuration, not to source code.
// `loadConfig` already resolves the bundle copy plus a <workspace>/config copy on
// top, so the bundled file is read here only as a fallback for callers that pass
// no config at all (and never for a caller whose config carries dcfDefaults).
const BUNDLED_DCF = (() => {
  try {
    return readJson(new URL('../../config/dcf-defaults.json', import.meta.url))
  } catch {
    return {}
  }
})()

/** Effective DCF defaults for a config object (user override already merged). */
function dcfDefaultsOf(config) {
  const fromConfig = config?.dcfDefaults
  return fromConfig && Object.keys(fromConfig).length ? fromConfig : BUNDLED_DCF
}

/** Baseline parameters before user overrides and local history are applied. */
function baseParams(cfg) {
  return {
    years: cfg.years ?? 5,
    riskFreeRate: null,
    erp: null,
    beta: cfg.beta ?? 1.2,
    preTaxKd: cfg.preTaxKd ?? 0.045,
    taxRate: cfg.taxRate ?? 0.25,
    revenueGrowth: null,
    ebitaMargin: null,
    daPct: null,
    capexPct: null,
    nwcPct: cfg.nwcPct ?? 0.01,
    terminalGrowth: cfg.terminalGrowth ?? 0.025,
    wacc: null,
    scenario: 'base',
    shares: null,
    stockPrice: null,
    netDebt: null,
    grossDebt: null,
    marketCap: null,
    fxRate: 1,
    currency: 'CNY',
    tradingCurrency: null
  }
}

/** Per-currency risk-free rate and equity risk premium table. */
function rfErpTable(cfg) {
  const riskFree = cfg.riskFreeRateByCurrency ?? { USD: 0 }
  const premium = cfg.equityRiskPremiumByCurrency ?? {}
  return Object.fromEntries(
    Object.keys(riskFree).map((ccy) => [ccy, { rf: riskFree[ccy], erp: premium[ccy] ?? 0.055 }])
  )
}

/** Parse percent input: 0.1, 10, '10%' all mean 10%. */
export function parsePercent(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback
  const text = String(value).trim()
  const hasPct = text.endsWith('%')
  const n = Number(text.replace('%', ''))
  if (!Number.isFinite(n)) return fallback
  return hasPct || Math.abs(n) > 1 ? n / 100 : n
}

function inferTradingCurrency(ticker) {
  if (/^\d{5}$/.test(ticker)) return 'HKD'
  if (/^\d{6}$/.test(ticker)) return 'CNY'
  return 'USD'
}

/** Extract latest annual historical ratios from the local metric store. */
export function extractHistorical(store, ticker) {
  const rows = store.listMetricValues(ticker)
  if (!rows.length) return null
  const years = [...new Set(rows.filter((r) => r.fiscal_period.startsWith('FY')).map((r) => r.fiscal_period))].sort()
  const latest = years.at(-1)
  if (!latest) return null
  const byCode = (code) => rows.find((r) => r.fiscal_period === latest && r.metric_code === code)?.value ?? null
  const revenue = byCode('REVENUE')
  const ebit = byCode('OPERATING_INCOME') ?? byCode('EBIT')
  const da = byCode('CF_DA') ?? byCode('DA_EXPENSE')
  const capex = byCode('CAPEX') ?? byCode('ICS_CAPEX')
  const tax = byCode('INCOME_TAX')
  const pretax = byCode('PRETAX_INCOME')
  const cash = byCode('CASH_AND_EQUIVALENTS') ?? byCode('CASH_END')
  const debt =
    (byCode('SHORT_TERM_BORROWING') ?? 0) + (byCode('LONG_TERM_BORROWING') ?? 0) + (byCode('BONDS_PAYABLE') ?? 0)
  let revenueGrowth = null
  if (years.length >= 2) {
    const prev = rows.find((r) => r.fiscal_period === years.at(-2) && r.metric_code === 'REVENUE')?.value
    if (revenue && prev) revenueGrowth = revenue / prev - 1
  }
  return {
    currency: rows.find((r) => r.currency)?.currency ?? null,
    latestFy: latest,
    revenue,
    revenueGrowth,
    ebitMargin: revenue && ebit ? ebit / revenue : null,
    daPct: revenue && da ? da / revenue : null,
    capexPct: revenue && capex ? Math.abs(capex) / revenue : null,
    taxRate: pretax && pretax > 0 && tax !== null ? tax / pretax : 0.25,
    grossDebt: debt || null,
    netDebt: (debt || 0) - (cash || 0),
    shares: null
  }
}

/** Resolve effective parameters from user overrides + local history. */
export function resolveParams(config, ticker, options = {}) {
  const options2 = { ...options }
  if (options2.interestRate !== undefined && options2.preTaxKd === undefined) {
    options2.preTaxKd = options2.interestRate
    delete options2.interestRate
  }
  const dcfCfg = dcfDefaultsOf(config)
  const p = baseParams(dcfCfg)
  for (const key of Object.keys(p)) {
    if (options2[key] !== undefined && options2[key] !== null) p[key] = options2[key]
  }
  const pctKeys = [
    'riskFreeRate',
    'erp',
    'preTaxKd',
    'taxRate',
    'revenueGrowth',
    'ebitaMargin',
    'daPct',
    'capexPct',
    'nwcPct',
    'terminalGrowth',
    'wacc'
  ]
  for (const key of pctKeys) p[key] = parsePercent(options2[key], p[key])
  if (options2.beta !== undefined && options2.beta !== null) p.beta = Number(options2.beta) || p.beta
  const store = options2.store ?? createStore(config)
  const ownStore = !options2.store
  let hist = null
  try {
    hist = extractHistorical(store, ticker)
  } finally {
    if (ownStore) closeStore(store)
  }
  p.currency = options2.currency ?? hist?.currency ?? p.currency
  p.tradingCurrency = options2.tradingCurrency ?? inferTradingCurrency(ticker)
  const rfErp = rfErpTable(dcfCfg)
  const rates = rfErp[p.currency] ?? rfErp.USD
  if (p.riskFreeRate === null) p.riskFreeRate = rates.rf
  if (p.erp === null) p.erp = rates.erp
  if (p.revenueGrowth === null) p.revenueGrowth = hist?.revenueGrowth ?? 0.08
  if (p.ebitaMargin === null) p.ebitaMargin = hist?.ebitMargin ?? 0.15
  if (p.daPct === null) p.daPct = hist?.daPct ?? 0.03
  if (p.capexPct === null) p.capexPct = hist?.capexPct ?? 0.05
  if (p.taxRate === 0.25 && hist?.taxRate) p.taxRate = hist.taxRate
  if (p.shares === null) p.shares = options2.shares ?? hist?.shares ?? null
  if (p.netDebt === null) p.netDebt = options2.netDebt ?? hist?.netDebt ?? 0
  if (p.grossDebt === null) p.grossDebt = options2.grossDebt ?? hist?.grossDebt ?? 0
  if (p.marketCap === null && p.shares && p.stockPrice) p.marketCap = p.shares * p.stockPrice * p.fxRate
  if (p.revenue === null || p.revenue === undefined) p.revenue = options2.revenue ?? hist?.revenue ?? null
  const scale = { bear: -1, base: 0, bull: 1 }[p.scenario] ?? 0
  p.growthSeries = Array.from({ length: p.years }, (_, i) => p.revenueGrowth + scale * 0.03 - 0.003 * i)
  p.marginSeries = Array.from(
    { length: p.years },
    (_, i) => p.ebitaMargin + scale * 0.03 + (scale === 1 ? 0.002 : scale === -1 ? -0.002 : 0) * i
  )
  if (p.scenario === 'bear') p.terminalGrowth = 0.02
  if (p.scenario === 'bull') p.terminalGrowth = 0.03
  p.waccOverride = p.wacc
  p.hist = hist
  return p
}

/** CAPM cost of equity + WACC. */
export function computeWacc(p) {
  const ke = p.riskFreeRate + p.beta * p.erp
  const kdAfterTax = p.preTaxKd * (1 - p.taxRate)
  const grossDebt = Math.max(0, p.grossDebt ?? 0)
  const marketCap = Math.max(0, p.marketCap ?? 0)
  const capital = Math.max(marketCap + grossDebt, marketCap * 0.5)
  let wacc = ke,
    we = 1,
    wd = 0
  if (capital > 0 && grossDebt > 0.001 * marketCap) {
    we = marketCap / capital
    wd = grossDebt / capital
    wacc = we * ke + wd * kdAfterTax
  }
  return { ke, kdAfterTax, we, wd, wacc, waccUsed: p.waccOverride ?? wacc }
}

/** Core DCF computation. */
export function computeDcf(p) {
  const w = computeWacc(p)
  const rate = w.waccUsed
  const tgr = p.terminalGrowth
  if (tgr >= rate) throw new Error('terminal growth must be < WACC')
  const revenue0 = p.revenue ?? p.baseRevenue
  if (!revenue0 || revenue0 <= 0) throw new Error('DCF requires base revenue: pass --revenue or build the ticker first')
  const rows = []
  let revenue = revenue0
  for (let i = 0; i < p.years; i++) {
    const prev = revenue
    revenue = revenue * (1 + p.growthSeries[i])
    const ebit = revenue * p.marginSeries[i]
    const taxes = ebit * p.taxRate
    const nopat = ebit - taxes
    const da = revenue * p.daPct
    const capex = revenue * p.capexPct
    const dnwc = (revenue - prev) * p.nwcPct
    const fcf = nopat + da - capex - dnwc
    const period = i + 0.5
    const df = 1 / Math.pow(1 + rate, period)
    rows.push({
      year: i + 1,
      revenue,
      growth: p.growthSeries[i],
      ebitMargin: p.marginSeries[i],
      ebit,
      taxes,
      nopat,
      da,
      capex,
      dnwc,
      fcf,
      period,
      df,
      pvFcf: fcf * df
    })
  }
  const sumPvFcf = rows.reduce((s, r) => s + r.pvFcf, 0)
  const terminalFcf = rows.at(-1).fcf * (1 + tgr)
  const terminalValue = terminalFcf / (rate - tgr)
  const pvTerminal = terminalValue / Math.pow(1 + rate, p.years - 0.5)
  const enterpriseValue = sumPvFcf + pvTerminal
  const equityValue = enterpriseValue - (p.netDebt ?? 0)
  const impliedPrice = p.shares ? equityValue / p.shares : null
  const impliedPriceTrading = impliedPrice === null ? null : impliedPrice / p.fxRate
  const currentReporting = p.stockPrice === null ? null : p.stockPrice * p.fxRate
  const upside = impliedPrice !== null && currentReporting ? impliedPrice / currentReporting - 1 : null
  const tvEv = enterpriseValue ? pvTerminal / enterpriseValue : null
  return {
    params: p,
    wacc: w,
    rows,
    sumPvFcf,
    terminalFcf,
    terminalValue,
    pvTerminal,
    enterpriseValue,
    netDebt: p.netDebt ?? 0,
    equityValue,
    impliedPrice,
    impliedPriceTrading,
    currentPrice: p.stockPrice,
    currentPriceReporting: currentReporting,
    upside,
    tvEv,
    sanity: {
      tgrLtWacc: tgr < rate,
      tvEvPct: tvEv === null ? null : tvEv * 100,
      tvEvFlag: tvEv === null ? 'unknown' : tvEv < 0.4 ? 'low' : tvEv > 0.75 ? 'high' : 'ok'
    }
  }
}

/** One sensitivity grid. */
function grid(p, rowKey, colKey, rowValues, colValues) {
  const out = []
  for (const rv of rowValues) {
    const cells = []
    for (const cv of colValues) {
      const q = { ...p, [rowKey]: rv, [colKey]: cv }
      if (rowKey === 'revenueGrowth' || colKey === 'revenueGrowth') {
        const dg = Number(q.revenueGrowth) - Number(p.revenueGrowth)
        if (Number.isFinite(dg)) q.growthSeries = p.growthSeries.map((g) => g + dg)
      }
      if (rowKey === 'ebitaMargin' || colKey === 'ebitaMargin') {
        const dm = Number(q.ebitaMargin) - Number(p.ebitaMargin)
        if (Number.isFinite(dm)) q.marginSeries = p.marginSeries.map((m) => m + dm)
      }
      if (rowKey === 'waccOverride' || colKey === 'waccOverride')
        q.waccOverride = q.waccOverride !== undefined ? q.waccOverride : p.waccOverride
      if (rowKey === 'beta' || colKey === 'beta') q.waccOverride = null
      try {
        cells.push(computeDcf(q).impliedPrice ?? null)
      } catch {
        cells.push(null)
      }
    }
    out.push({ axis: rv, values: cells })
  }
  return { rowKey, colKey, rowValues, colValues, grid: out }
}

export function buildSensitivityTables(p) {
  const axis = (base, delta) => [base - 2 * delta, base - delta, base, base + delta, base + 2 * delta]
  const rate = p.waccOverride ?? computeWacc(p).waccUsed
  return [
    grid(p, 'waccOverride', 'terminalGrowth', axis(rate, 0.005), axis(p.terminalGrowth, 0.005)),
    grid(p, 'revenueGrowth', 'ebitaMargin', axis(p.revenueGrowth, 0.02), axis(p.ebitaMargin, 0.02)),
    grid(p, 'beta', 'riskFreeRate', axis(p.beta, 0.15), axis(p.riskFreeRate, 0.005))
  ]
}

/** Render Markdown report. */
export function renderDcf(result) {
  const p = result.params,
    w = result.wacc
  const pct = (v, d = 1) => (v === null || v === undefined ? '—' : (v * 100).toFixed(d) + '%')
  const money = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : formatMoney(v))
  const L = []
  const caseName = p.scenario === 'bear' ? 'Bear' : p.scenario === 'bull' ? 'Bull' : 'Base'
  L.push('### ' + (p.ticker ?? '') + ' DCF 估值（' + caseName + '，' + p.years + ' 年）')
  L.push('')
  L.push(
    '> 报表币种：' +
      p.currency +
      ' · 交易币种：' +
      p.tradingCurrency +
      ' · FX：1 ' +
      p.tradingCurrency +
      ' = ' +
      p.fxRate +
      ' ' +
      p.currency
  )
  L.push('')
  L.push('## 资本成本（WACC）')
  L.push('')
  L.push('| 项目 | 数值 |')
  L.push('| --- | ---: |')
  L.push('| 无风险利率 Rf | ' + pct(p.riskFreeRate, 2) + ' |')
  L.push('| Beta | ' + p.beta.toFixed(2) + ' |')
  L.push('| 股权风险溢价 ERP | ' + pct(p.erp, 2) + ' |')
  L.push('| 股权成本 Ke = Rf + β×ERP | ' + pct(w.ke, 2) + ' |')
  L.push('| 税前债务成本 Kd（利率） | ' + pct(p.preTaxKd, 2) + ' |')
  L.push('| 税后债务成本 | ' + pct(w.kdAfterTax, 2) + ' |')
  L.push('| 税率 | ' + pct(p.taxRate, 2) + ' |')
  L.push('| 权益/债务权重 | ' + pct(w.we) + ' / ' + pct(w.wd) + ' |')
  L.push('| WACC（采用） | ' + pct(w.waccUsed, 2) + ' |')
  L.push('')
  L.push('## 预测与自由现金流（百万' + p.currency + '）')
  L.push('')
  L.push('| 年度 | 收入 | 增长 | EBITA率 | EBITA | NOPAT | D&A | CapEx | ΔNWC | UFCF | 折现因子 | PV |')
  L.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const r of result.rows) {
    L.push(
      '| FY' +
        r.year +
        ' | ' +
        money(r.revenue) +
        ' | ' +
        pct(r.growth) +
        ' | ' +
        pct(r.ebitMargin) +
        ' | ' +
        money(r.ebit) +
        ' | ' +
        money(r.nopat) +
        ' | ' +
        money(r.da) +
        ' | ' +
        money(r.capex) +
        ' | ' +
        money(r.dnwc) +
        ' | ' +
        money(r.fcf) +
        ' | ' +
        r.df.toFixed(4) +
        ' | ' +
        money(r.pvFcf) +
        ' |'
    )
  }
  L.push('')
  L.push('## 估值汇总')
  L.push('')
  L.push('| 项目 | 金额（百万' + p.currency + '） |')
  L.push('| --- | ---: |')
  L.push('| 明确期 FCF 现值合计 | ' + money(result.sumPvFcf) + ' |')
  L.push('| 终值 TV = FCFₙ×(1+g)/(WACC−g) | ' + money(result.terminalValue) + ' |')
  L.push('| 终值现值 PV(TV) | ' + money(result.pvTerminal) + ' |')
  L.push('| 企业价值 EV | ' + money(result.enterpriseValue) + ' |')
  L.push('| 减：净债务 | ' + money(result.netDebt) + ' |')
  L.push('| 股权价值 | ' + money(result.equityValue) + ' |')
  L.push('| 摊薄股本（百万股） | ' + (p.shares ? formatMoney(p.shares) : '—') + ' |')
  L.push(
    '| 每股价值（' + p.currency + '） | ' + (result.impliedPrice === null ? '—' : result.impliedPrice.toFixed(2)) + ' |'
  )
  if (result.impliedPriceTrading !== null && p.tradingCurrency !== p.currency)
    L.push('| 每股价值（' + p.tradingCurrency + '） | ' + result.impliedPriceTrading.toFixed(2) + ' |')
  if (result.currentPrice !== null && result.currentPrice !== undefined)
    L.push('| 当前股价（' + p.tradingCurrency + '） | ' + Number(result.currentPrice).toFixed(2) + ' |')
  if (result.upside !== null) L.push('| 隐含涨跌幅 | ' + (result.upside >= 0 ? '+' : '') + pct(result.upside, 1) + ' |')
  L.push('')
  L.push(
    '合理性检验：永续增长 < WACC = ' +
      (result.sanity.tgrLtWacc ? '通过' : '失败') +
      '；TV/EV = ' +
      pct(result.tvEv) +
      '（' +
      (result.sanity.tvEvFlag === 'ok' ? '合理区间 50–70%' : '注意：' + result.sanity.tvEvFlag) +
      '）'
  )
  if (p.sensitivityTables) {
    L.push('')
    L.push('## 敏感性分析：每股价值（' + p.currency + '）')
    for (const t of p.sensitivityTables) {
      L.push('')
      L.push('**' + t.rowKey + ' × ' + t.colKey + '**')
      const isPctCol = t.colKey !== 'beta'
      const head = [
        '',
        ...t.colValues.map((v) =>
          typeof v === 'number' && isPctCol && Math.abs(v) < 1
            ? pct(v, 1)
            : typeof v === 'number'
              ? v.toFixed(2)
              : String(v)
        )
      ]
      L.push('| ' + head.join(' | ') + ' |')
      L.push('| ' + head.map(() => '---').join(' | ') + ' |')
      for (const row of t.grid) {
        const isPercentAxis = t.rowKey !== 'beta'
        const label =
          typeof row.axis === 'number' && isPercentAxis && Math.abs(row.axis) < 1
            ? pct(row.axis, 1)
            : typeof row.axis === 'number'
              ? row.axis.toFixed(2)
              : String(row.axis)
        L.push('| ' + [label, ...row.values.map((v) => (v === null ? '—' : v.toFixed(2)))].join(' | ') + ' |')
      }
    }
  }
  L.push('')
  L.push('- 模型口径：UFCF = NOPAT + D&A − CapEx − ΔNWC；年中折现；Gordon 永续增长终值。')
  L.push('- 所有参数可通过工具参数覆盖；未提供的历史比率来自本地财务库最近财年。')
  return L.join('\n')
}

/** High-level entry. */
export function runDcf(config, ticker, options = {}) {
  const p = resolveParams(config, ticker, options)
  p.ticker = String(ticker).toUpperCase()
  p.baseRevenue = options.revenue ?? p.revenue ?? null
  const result = computeDcf(p)
  if (options.sensitivity !== false) p.sensitivityTables = buildSensitivityTables(p)
  result.markdown = renderDcf(result)
  return result
}
/** Async entry: resolve live FX when not user-provided, then run DCF. */
export async function runDcfWithLiveFx(config, ticker, options = {}) {
  const p0 = resolveParams(config, ticker, options)
  let fxRate = p0.fxRate,
    fxSource = 'user override'
  if (!options.fxRate && p0.tradingCurrency !== p0.currency) {
    const live = await fetchFxRate(p0.tradingCurrency, p0.currency)
    if (live) {
      fxRate = live.rate
      fxSource = live.source
    }
  }
  const p = resolveParams(config, ticker, { ...options, fxRate })
  p.ticker = String(ticker).toUpperCase()
  p.baseRevenue = options.revenue ?? p.revenue ?? null
  p.fxSource = fxSource
  const result = computeDcf(p)
  if (options.sensitivity !== false) p.sensitivityTables = buildSensitivityTables(p)
  result.markdown = renderDcf(result)
  result.markdown = result.markdown.replace('> 报表币种：', '> 汇率来源：' + fxSource + '\n> 报表币种：')
  result.fxRate = fxRate
  result.fxSource = fxSource
  return result
}
