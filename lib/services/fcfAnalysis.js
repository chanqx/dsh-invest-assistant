/**
 * FCF change-composition service: three-activity cash flows + balance-sheet articulation.
 * Works across US / HK / CN markets via normalized metrics plus per-market raw fixtures.
 * @module lib/services/fcfAnalysis
 */
import path from 'node:path'
import { Store } from '../store/db.js'
import { ensureData } from '../processing/orchestrator.js'
import { formatMoney, normalizeTicker, parsePeriod, periodSortKey, yearAgo, previousQuarter, round } from '../core/util.js'
import { roleMapFor, loadRawBalanceRoles } from '../acquisition/rawReports.js'

const CF_CODES = ['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF', 'CASH_NET_INCREASE', 'CASH_END', 'CAPEX', 'ICS_CAPEX']
const SOURCE_PRIORITY = { FUTU_API: 0, DERIVED: 1, KEYWORD: 2, RAG: 3, SEGMENT_PARSE: 4 }

function snapshotFor(snapshots, period) {
  const parsed = parsePeriod(period)
  if (!parsed || parsed.fy) return null
  const ym = parsed.year + '-' + String(parsed.quarter * 3).padStart(2, '0')
  const dates = [...snapshots.keys()].filter((d) => d.startsWith(ym)).sort()
  return dates.length ? dates[dates.length - 1] : null
}

function pickMetric(index, code, period, preferredType) {
  const candidates = index.get(code + '|' + period) || []
  if (!candidates.length) return null
  const sorted = candidates.slice().sort((a, b) =>
    (SOURCE_PRIORITY[a.source] || 9) - (SOURCE_PRIORITY[b.source] || 9))
  if (preferredType) {
    const typed = sorted.filter((r) => r.period_type === preferredType)
    if (typed.length) return typed[0]
  }
  return sorted[0]
}

function buildMetricIndex(rows) {
  const index = new Map()
  for (const row of rows) {
    const key = row.metric_code + '|' + row.fiscal_period
    if (!index.has(key)) index.set(key, [])
    index.get(key).push(row)
  }
  return index
}

function roleDeltas(snapshots, period, priorPeriod) {
  const end = snapshotFor(snapshots, period), start = snapshotFor(snapshots, priorPeriod)
  if (!end || !start) return null
  const e = snapshots.get(end), s = snapshots.get(start), out = {}
  for (const key of new Set([...e.keys(), ...s.keys()])) out[key] = (e.get(key) || 0) - (s.get(key) || 0)
  return { end, start, deltas: out }
}

function classify(change, sign) {
  if (!Number.isFinite(change) || Math.abs(change) < 1e-9) return 'flat'
  return change * sign > 0 ? 'source' : 'use'
}

function buildSourceUse(deltas, roles) {
  const rows = []
  for (const role of roles) {
    const change = deltas[role.key]
    if (change === undefined || change === null || Math.abs(change) < 1e-9) continue
    rows.push({ role: role.key, label: role.label, side: role.side, change: round(change, 2), kind: classify(change, role.cashSign) })
  }
  return rows.sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
}

/** Main service entry. */
export async function fcfAnalysis(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store || new Store(config.paths.db)
  const ownStore = !options.store
  const notes = []
  try {
    let company = store.getCompany(ticker)
    const backfill = await ensureData(config, ticker, store)
    if (backfill.backfilled) notes.push('本地期间数不足，已自动补采一次')
    company = store.getCompany(ticker) || company
    if (!company) return failed(ticker, '无本地数据，自动补采失败')
    const rows = store.listMetricValues(ticker)
    if (!rows.length) return failed(ticker, '库中无指标值')
    const index = buildMetricIndex(rows)
    const fyEndMonth = company.fy_end_month || 12
    const periods = store.listPeriods(ticker)
    const types = [...new Set(rows.map((r) => r.period_type))]
    const wanted = String(options.periodType || 'SINGLE_Q').toUpperCase()
    const type = types.includes(wanted) ? wanted : (types.includes('CUMULATIVE') ? 'CUMULATIVE' : types[0])
    const parsed = parsePeriod(options.period || '')
    let period, basePeriod
    if (parsed) {
      period = parsed.label
      basePeriod = (parsePeriod(options.basePeriod || '') || {}).label || yearAgo(period) || previousQuarter(period)
    } else {
      const sorted = periods.filter((p) => !p.startsWith('FY')).sort((a, b) => periodSortKey(b, fyEndMonth) - periodSortKey(a, fyEndMonth))
      period = sorted[0] || periods.slice().sort((a, b) => periodSortKey(b, fyEndMonth) - periodSortKey(a, fyEndMonth))[0]
      basePeriod = yearAgo(period) || previousQuarter(period)
    }
    if (!period) return failed(ticker, '无法确定分析期间')
    if (!basePeriod) return failed(ticker, '无法确定同比基期')
    if (options.previousPeriod) basePeriod = options.previousPeriod
    const cf = {}, priorCf = {}
    for (const code of CF_CODES) {
      cf[code] = (pickMetric(index, code, period, type) || {}).value ?? null
      priorCf[code] = (pickMetric(index, code, basePeriod, type) || {}).value ?? null
    }
    for (const code of ['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF']) {
      if (cf[code] === null) cf[code] = (pickMetric(index, code, period) || {}).value ?? null
      if (priorCf[code] === null) priorCf[code] = (pickMetric(index, code, basePeriod) || {}).value ?? null
    }
    if (['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF'].every((c) => cf[c] === null))
      return failed(ticker, period + ' 缺少三大活动现金流数据，请先执行 invest_build')
    const ni = ((pickMetric(index, 'NET_INCOME', period, type) || {}).value ?? (pickMetric(index, 'NET_INCOME_PARENT', period, type) || {}).value ?? null)
    const priorNi = ((pickMetric(index, 'NET_INCOME', basePeriod, type) || {}).value ?? (pickMetric(index, 'NET_INCOME_PARENT', basePeriod, type) || {}).value ?? null)
    const roles = roleMapFor(market)
    const raw = loadRawBalanceRoles(config, ticker, market, roles)
    const curQ = parsePeriod(period) && parsePeriod(period).quarter !== 4 ? previousQuarter(period) : null
    const baseQ = parsePeriod(basePeriod) && parsePeriod(basePeriod).quarter !== 4 ? previousQuarter(basePeriod) : null
    const curDelta = curQ ? roleDeltas(raw.snapshots, period, curQ) : null
    const baseDelta = baseQ ? roleDeltas(raw.snapshots, basePeriod, baseQ) : null
    let capex = (pickMetric(index, 'CAPEX', period, type) || {}).value ?? (pickMetric(index, 'ICS_CAPEX', period, type) || {}).value ?? null
    let priorCapex = (pickMetric(index, 'CAPEX', basePeriod, type) || {}).value ?? (pickMetric(index, 'ICS_CAPEX', basePeriod, type) || {}).value ?? null
    let capexProxy = false
    if (capex === null && curDelta) { capex = (curDelta.deltas.ppe || 0) + (curDelta.deltas.cip || 0); capexProxy = true }
    if (priorCapex === null && baseDelta) { priorCapex = (baseDelta.deltas.ppe || 0) + (baseDelta.deltas.cip || 0); capexProxy = true }
    const totalCF = ['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF'].reduce((s, c) => s + (cf[c] || 0), 0)
    const priorTotalCF = ['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF'].reduce((s, c) => s + (priorCf[c] || 0), 0)
    const inferredFcf = capex === null ? null : (cf.OPERATING_CF || 0) - Math.abs(capex)
    const priorInferredFcf = priorCapex === null ? null : (priorCf.OPERATING_CF || 0) - Math.abs(priorCapex)
    const signOf = (key) => roles.find((r) => r.key === key).cashSign
    const wcKeys = ['ar', 'prepay_cur', 'inventory', 'ap', 'apother', 'defrev', 'taxpay']
    const wcOf = (d) => d ? wcKeys.reduce((s, k) => s + (d.deltas[k] || 0) * signOf(k), 0) : null
    const prepayOf = (d) => d ? (d.deltas.prepay_nc || 0) * signOf('prepay_nc') : null
    const wc = wcOf(curDelta), priorWc = wcOf(baseDelta)
    const prepayNc = prepayOf(curDelta), priorPrepayNc = prepayOf(baseDelta)
    const residual = (ni !== null && wc !== null && prepayNc !== null) ? (cf.OPERATING_CF || 0) - ni - wc - prepayNc : null
    const priorResidual = (priorNi !== null && priorWc !== null && priorPrepayNc !== null) ? (priorCf.OPERATING_CF || 0) - priorNi - priorWc - priorPrepayNc : null
    const sourceUse = buildSourceUse(curDelta ? curDelta.deltas : {}, roles)
    const priorSourceUse = buildSourceUse(baseDelta ? baseDelta.deltas : {}, roles)
    const report = render({ company, ticker, market, period, basePeriod, type, cf, priorCf, totalCF, priorTotalCF,
      ni, priorNi, capex, priorCapex, capexProxy, inferredFcf, priorInferredFcf, wc, priorWc, prepayNc, priorPrepayNc,
      residual, priorResidual, sourceUse, priorSourceUse, roles, rawPath: raw.source, notes })
    return { ok: true, ticker, market, period, basePeriod, report, data: { cashFlows: cf, priorCashFlows: priorCf,
      sourceUse, priorSourceUse, operatingBridge: { netIncome: ni, priorNetIncome: priorNi, workingCapital: wc,
      priorWorkingCapital: priorWc, noncurrentPrepay: prepayNc, priorNoncurrentPrepay: priorPrepayNc, residual, priorResidual } } }
  } finally {
    if (ownStore) store.close()
  }
}

const fmt = (v, unit) => (v === null || v === undefined) ? '—' : formatMoney(v)
const sfmt = (v, unit) => (v === null || v === undefined) ? '—' : (v > 0 ? '+' : '') + fmt(v, unit)

function render(d) {
  const unit = d.company.currency || 'CNY', L = []
  const labels = { OPERATING_CF: '① 经营现金流 OCF', INVESTING_CF: '② 投资现金流 ICF', FINANCING_CF: '③ 融资现金流 FCF' }
  L.push('# ' + d.ticker + '（' + d.market + '）FCF 变化组成分析：' + d.period + ' vs ' + d.basePeriod)
  L.push('')
  L.push('口径：' + (d.type === 'SINGLE_Q' ? '单季' : d.type === 'CUMULATIVE' ? '年内累计' : d.type) + '；单位：' + unit + ' 百万（表中数字均省略单位）。')
  // Traceability: report the basename so the reference stays stable across machines,
  // and never depend on the current working directory.
  if (d.rawPath) L.push('科目明细来源：' + path.basename(d.rawPath))
  if (d.notes.length) L.push('注意：' + d.notes.join('；'))
  L.push('')
  L.push('## 一、自由现金流三部分：同比净额变化')
  L.push('')
  L.push('| 活动 | ' + d.basePeriod + ' | ' + d.period + ' | 同比净额变化 |')
  L.push('|---|---:|---:|---:|')
  for (const code of ['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF'])
    L.push('| ' + labels[code] + ' | ' + fmt(d.priorCf[code], unit) + ' | ' + fmt(d.cf[code], unit) + ' | ' + sfmt(d.cf[code] - d.priorCf[code], unit) + ' |')
  L.push('| 三活动合计 | ' + fmt(d.priorTotalCF, unit) + ' | ' + fmt(d.totalCF, unit) + ' | ' + sfmt(d.totalCF - d.priorTotalCF, unit) + ' |')
  L.push('| 现金净增加（含汇兑） | ' + fmt(d.priorCf.CASH_NET_INCREASE, unit) + ' | ' + fmt(d.cf.CASH_NET_INCREASE, unit) + ' | ' + (d.cf.CASH_NET_INCREASE === null || d.priorCf.CASH_NET_INCREASE === null ? '—' : sfmt(d.cf.CASH_NET_INCREASE - d.priorCf.CASH_NET_INCREASE, unit)) + ' |')
  L.push('')
  L.push('- 推导 FCF（OCF − |资本开支|）：' + d.basePeriod + ' ' + fmt(d.priorInferredFcf, unit) + ' → ' + d.period + ' ' + fmt(d.inferredFcf, unit) + (d.capexProxy ? '（资本开支用固定资产+在建工程增量代理）' : ''))
  if (d.capex !== null) L.push('- 资本开支：' + fmt(d.priorCapex, unit) + ' → ' + fmt(d.capex, unit))
  L.push('')
  L.push('## 二、经营现金流同比桥')
  L.push('')
  L.push('| 构成 | ' + d.basePeriod + ' | ' + d.period + ' | 对 OCF 同比贡献 | 资产负债表落点 |')
  L.push('|---|---:|---:|---:|---|')
  const bridge = [
    ['净利润', d.priorNi, d.ni, '留存收益 / 股东权益'],
    ['流动营运资本影响', d.priorWc, d.wc, '应收、存货、应付、预收、应付税项'],
    ['非流动预付款影响', d.priorPrepayNc, d.prepayNc, '预付款项（非流动）'],
    ['折旧摊销/非现金及其他（残差）', d.priorResidual, d.residual, '无形资产、联营权益、递延税项等'],
  ]
  for (const row of bridge) L.push('| ' + row[0] + ' | ' + fmt(row[1], unit) + ' | ' + fmt(row[2], unit) + ' | ' + sfmt(row[2] - row[1], unit) + ' | ' + row[3] + ' |')
  L.push('| **OCF 合计** | **' + fmt(d.priorCf.OPERATING_CF, unit) + '** | **' + fmt(d.cf.OPERATING_CF, unit) + '** | **' + (d.cf.OPERATING_CF === null || d.priorCf.OPERATING_CF === null ? '—' : sfmt(d.cf.OPERATING_CF - d.priorCf.OPERATING_CF, unit)) + '** | |')
  L.push('')
  L.push('## 三、现金来源与去向（资产负债表科目变动）')
  L.push('')
  L.push('规则：现金流出 → 资产增加或负债减少；现金流入 → 负债增加、资产减少或权益增加。')
  for (const pair of [['本期 ' + d.period, d.sourceUse], ['基期 ' + d.basePeriod, d.priorSourceUse]]) {
    L.push('')
    L.push('### ' + pair[0])
    L.push('')
    if (!pair[1].length) { L.push('（无可用科目变动数据）'); continue }
    L.push('| 类型 | 科目 | 报表侧 | 变动 |')
    L.push('|---|---|---|---:|')
    for (const r of pair[1]) {
      const tag = r.kind === 'source' ? '来源' : r.kind === 'use' ? '去向' : '持平'
      const side = r.side === 'asset' ? '资产' : r.side === 'liability' ? '负债' : '权益'
      L.push('| ' + tag + ' | ' + r.label + ' | ' + side + ' | ' + sfmt(r.change, unit) + ' |')
    }
  }
  L.push('')
  L.push('## 四、投资 / 融资活动科目映射')
  L.push('')
  for (const pair of [['投资活动', ['ppe', 'cip', 'intangibles', 'assoc', 'fvnca', 'deposit_st', 'deposit_lt', 'cash']],
                      ['融资活动', ['debt_st', 'debt_lt', 'bonds', 'lease', 'defrev', 'retained', 'shareprem', 'treasury']]]) {
    L.push('')
    L.push('### ' + pair[0])
    L.push('')
    L.push('| 科目 | 基期变动 | 本期变动 | 同比变化 | 方向 |')
    L.push('|---|---:|---:|---:|---|')
    for (const key of pair[1]) {
      const role = d.roles.find((r) => r.key === key)
      if (!role) continue
      const base = (d.priorSourceUse.find((r) => r.role === key) || {}).change || 0
      const cur = (d.sourceUse.find((r) => r.role === key) || {}).change || 0
      const kind = classify(cur, role.cashSign)
      const dir = kind === 'source' ? '现金流入' : kind === 'use' ? '现金流出' : '—'
      L.push('| ' + role.label + ' | ' + sfmt(base, unit) + ' | ' + sfmt(cur, unit) + ' | ' + sfmt(cur - base, unit) + ' | ' + dir + ' |')
    }
  }
  L.push('')
  L.push('## 五、结论提示')
  L.push('')
  const cfKeys = ['OPERATING_CF', 'INVESTING_CF', 'FINANCING_CF']
  if (cfKeys.some((k) => d.cf[k] === null || d.priorCf[k] === null)) {
    L.push('- 三大活动现金流存在缺失值，无法计算同比净额变化排序。')
    return L.join('\n')
  }
  const deltas = {
    OPERATING_CF: d.cf.OPERATING_CF - d.priorCf.OPERATING_CF,
    INVESTING_CF: d.cf.INVESTING_CF - d.priorCf.INVESTING_CF,
    FINANCING_CF: d.cf.FINANCING_CF - d.priorCf.FINANCING_CF,
  }
  const main = Object.keys(deltas).sort((a, b) => Math.abs(deltas[b]) - Math.abs(deltas[a]))[0]
  L.push('- 三活动中同比变化最大的是 **' + labels[main] + '**（' + sfmt(deltas[main], unit) + '）。')
  if (d.cf.OPERATING_CF < d.priorCf.OPERATING_CF) {
    const uses = d.sourceUse.filter((r) => r.kind === 'use' && r.side === 'asset')
    if (uses.length) {
      const biggest = uses[0]
      L.push('- 经营现金流下滑时最大的资产端现金去向为 **' + biggest.label + '**（' + sfmt(biggest.change, unit) + '），需结合性质判断是扩张性预付还是营运占款。')
    }
  }
  if (d.capexProxy) L.push('- 注意：资本开支使用固定资产+在建工程增量代理，可能与现金流量表口径不完全一致。')
  L.push('- 科目级钩稽依赖本地原始财报文件；若缺少对应市场原始文件，仅返回标准化指标层结果。')
  return L.join('\n')
}

function failed(ticker, message) {
  return { ok: false, ticker, error: ticker + ' FCF 分析失败：' + message }
}
