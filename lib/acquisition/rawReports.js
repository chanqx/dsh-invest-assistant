/**
 * Unified raw-report reading layer (design: fetch/rawReports).
 * The single place that reads downloaded raw fixture JSON (balance / cashflow)
 * and maps per-market account names to canonical roles, always attaching
 * source / document_id for traceability (review principle 3).
 * @module lib/acquisition/rawReports
 */
import fs from 'node:fs'
import path from 'node:path'
import { parsePeriod, readJson, round } from '../core/util.js'

// Market -> raw fixture suffix (fixtures are stored under paths.fixtures/raw).
const SUFFIX = { US: 'us', HK: 'hk', CN: 'cn' }

/**
 * Canonical balance-sheet roles. cashSign = +1 when an account increase is cash inflow.
 * names[market] holds the raw ITEM_NAME values as they appear in that market's filing.
 */
export const BALANCE_ROLES = [
  { key: 'prepay_nc', label: '预付款项（非流动）', side: 'asset', cashSign: -1, names: { HK: ['预付款项'], US: ['预付款项(非流动)'], CN: ['PREPAYMENT'] } },
  { key: 'prepay_cur', label: '预付款按金及其他应收款（流动）', side: 'asset', cashSign: -1, names: { HK: ['预付款按金及其他应收款'], US: ['预付款项(流动)', '其他应收款'], CN: ['OTHER_CURRENT_ASSET', 'ADVANCE_RECEIVABLES'] } },
  { key: 'ar', label: '应收账款', side: 'asset', cashSign: -1, names: { HK: ['应收帐款'], US: ['其他应收款'], CN: ['ACCOUNTS_RECE', 'NOTE_ACCOUNTS_RECE'] } },
  { key: 'inventory', label: '存货', side: 'asset', cashSign: -1, names: { HK: ['存货'], US: ['存货'], CN: ['INVENTORY'] } },
  { key: 'ppe', label: '物业厂房及设备 / 固定资产', side: 'asset', cashSign: -1, names: { HK: ['物业厂房及设备'], US: ['物业、厂房及设备'], CN: ['FIXED_ASSET'] } },
  { key: 'cip', label: '在建工程', side: 'asset', cashSign: -1, names: { HK: ['在建工程'], US: ['在建工程'], CN: ['CONSTRUCTION_IN_PROGRESS', 'CIP'] } },
  { key: 'intangibles', label: '无形资产', side: 'asset', cashSign: -1, names: { HK: ['无形资产'], US: ['无形资产'], CN: ['INTANGIBLE_ASSET'] } },
  { key: 'assoc', label: '联营公司权益', side: 'asset', cashSign: -1, names: { HK: ['联营公司权益'], US: ['其他投资'], CN: ['LONG_EQUITY_INVEST'] } },
  { key: 'fvnca', label: '公允价值金融资产（非流动）', side: 'asset', cashSign: -1, names: { HK: ['指定以公允价值记账之金融资产'], US: ['有价证券投资(非流动)'], CN: ['FVTPL_FINASSET', 'FVTOCI_FINASSET', 'OTHER_NONCURRENT_FINASSET'] } },
  { key: 'deposit_st', label: '短期存款', side: 'asset', cashSign: -1, names: { HK: ['短期存款'], US: ['短期投资'], CN: ['OTHER_CURRENT_ASSET'] } },
  { key: 'deposit_lt', label: '中长期存款', side: 'asset', cashSign: -1, names: { HK: ['中长期存款'], US: ['其他投资'], CN: ['OTHER_NONCURRENT_ASSET'] } },
  { key: 'cash', label: '现金及现金等价物', side: 'asset', cashSign: -1, names: { HK: ['现金及等价物'], US: ['现金及现金等价物'], CN: ['MONETARY_FUNDS', 'CASH'] } },
  { key: 'ap', label: '应付账款', side: 'liability', cashSign: 1, names: { HK: ['应付帐款'], US: ['应付账款'], CN: ['ACCOUNTS_PAYABLE', 'NOTE_ACCOUNTS_PAYABLE'] } },
  { key: 'apother', label: '其他应付款及应计费用', side: 'liability', cashSign: 1, names: { HK: ['其他应付款及应计费用'], US: ['其他应付款及应计费用'], CN: ['OTHER_PAYABLE'] } },
  { key: 'defrev', label: '递延收入 / 合同负债（预收）', side: 'liability', cashSign: 1, names: { HK: ['递延收入(流动)', '递延收入(非流动)'], US: ['递延收入(流动)', '递延收入(非流动)'], CN: ['CONTRACT_LIAB', 'DEFER_INCOME'] } },
  { key: 'taxpay', label: '应付税项', side: 'liability', cashSign: 1, names: { HK: ['应付税项'], US: ['应付税项(流动)'], CN: ['TAX_PAYABLE'] } },
  { key: 'debt_st', label: '短期借款 / 短期债务', side: 'liability', cashSign: 1, names: { HK: ['短期贷款'], US: ['短期债务'], CN: ['SHORT_LOAN', 'SHORT_BOND_PAYABLE'] } },
  { key: 'debt_lt', label: '长期借款', side: 'liability', cashSign: 1, names: { HK: ['长期贷款'], US: ['长期负债'], CN: ['LONG_LOAN'] } },
  { key: 'bonds', label: '应付票据 / 债券', side: 'liability', cashSign: 1, names: { HK: ['应付票据(非流动)'], US: ['可转换票据及债券'], CN: ['BOND_PAYABLE', 'NOTE_PAYABLE'] } },
  { key: 'lease', label: '融资租赁负债', side: 'liability', cashSign: 1, names: { HK: ['融资租赁负债(流动)', '融资租赁负债(非流动)'], US: ['租赁负债'], CN: ['LEASE_LIAB'] } },
  { key: 'retained', label: '留存收益', side: 'equity', cashSign: 1, names: { HK: ['保留溢利(累计亏损)'], US: ['留存收益'], CN: ['UNASSIGNED_PROFIT'] } },
  { key: 'shareprem', label: '股本溢价', side: 'equity', cashSign: 1, names: { HK: ['股本溢价'], US: ['股本溢价'], CN: ['CAPITAL_RESERVE'] } },
  { key: 'treasury', label: '库存股', side: 'equity', cashSign: -1, names: { HK: ['库存股'], US: ['库存股'], CN: ['TREASURY_STOCK'] } },
]

/** Return role map for a market. */
export function roleMapFor(market) {
  return BALANCE_ROLES.map((r) => ({ ...r, names: [...(r.names[market] || [])] }))
}

/** Locate a raw fixture file in paths.fixtures/raw (fallback paths.raw for backward compat). */
export function rawFixturePath(config, ticker, market, statement) {
  const suffix = SUFFIX[market] || 'us'
  const wanted = ticker.toLowerCase() + '_' + suffix + '_' + statement + '.json'
  const dirs = [config.paths.fixturesRaw, config.paths.raw].filter(Boolean)
  for (const dir of dirs) {
    try {
      const file = fs.readdirSync(dir).find((f) => f.toLowerCase() === wanted)
      if (file) return { file: path.join(dir, file), dir }
    } catch { /* skip */ }
  }
  return null
}

/** Read raw rows of a statement, or null. */
export function readRawRows(config, ticker, market, statement) {
  const found = rawFixturePath(config, ticker, market, statement)
  if (!found) return null
  const json = readJson(found.file)
  return { rows: Array.isArray(json?.rows) ? json.rows : [], documentId: found.file }
}

/**
 * Load balance snapshots keyed by report date -> roleKey -> value (million).
 * Returns { snapshots, source } where source is the resolved fixture path (for traceability).
 */
export function loadRawBalanceRoles(config, ticker, market, roles = roleMapFor(market)) {
  const found = rawFixturePath(config, ticker, market, 'balance')
  if (!found) return { snapshots: new Map(), source: null }
  const json = readJson(found.file)
  const rows = Array.isArray(json?.rows) ? json.rows : []
  const nameIndex = new Map()
  for (const role of roles) for (const name of role.names) nameIndex.set(name, role.key)
  const snapshots = new Map()
  for (const row of rows) {
    const date = String(row.REPORT_DATE ?? '').slice(0, 10)
    const key = nameIndex.get(row.ITEM_NAME ?? row.STD_ITEM_NAME ?? '')
    const amt = Number(row.AMOUNT)
    if (!date || !key || !Number.isFinite(amt)) continue
    if (!snapshots.has(date)) snapshots.set(date, new Map())
    snapshots.get(date).set(key, (snapshots.get(date).get(key) ?? 0) + amt / 1e6)
  }
  return { snapshots, source: found.file }
}

/**
 * Annual buyback / dividend series from the raw cash-flow fixture.
 * Returns rows [{period: 'FY2025', buyback, dividend, buybackYoy, dividendYoy, source, documentId}].
 */
export function annualReturnsRaw(config, ticker, market, years = 8) {
  const found = rawFixturePath(config, ticker, market, 'cashflow')
  if (!found) return { rows: [], source: null }
  const json = readJson(found.file)
  const rows = Array.isArray(json?.rows) ? json.rows : []
  const by = new Map()
  for (const row of rows) {
    const date = String(row.REPORT_DATE ?? '').slice(0, 10)
    const isAnnual = row.DATE_TYPE_CODE === '001' || String(row.REPORT_TYPE ?? '').includes('年报')
    if (!date || !isAnnual) continue
    if (market === 'CN') {
      // A-share cash flow is wide-format: dividend paid is a dedicated column.
      const label = 'FY' + date.slice(0, 4)
      const div = Number(row.ASSIGN_DIVIDEND_PORFIT)
      if (!Number.isFinite(div)) continue
      if (!by.has(label)) by.set(label, { period: label, buyback: null, dividend: null })
      const entry = by.get(label)
      if (entry.dividend == null) entry.dividend = round(Math.abs(div) / 1e6, 2)
      continue
    }
    const name = String(row.ITEM_NAME ?? row.STD_ITEM_NAME ?? '')
    // Exclude inflows (received dividends/interest are investing activities, not shareholder returns).
    if (/已收|收到|RECEIVED|RECEIVE/i.test(name)) continue
    let kind = null
    if (/回购|REPURCHASE|BUYBACK/i.test(name)) kind = 'buyback'
    else if (/已付股息|已付股利|派息|股息|股利|DIVIDEND/i.test(name)) kind = 'dividend'
    if (!kind) continue
    const amount = Number(row.AMOUNT)
    if (!Number.isFinite(amount)) continue
    const label = 'FY' + date.slice(0, 4)
    if (!by.has(label)) by.set(label, { period: label, buyback: null, dividend: null })
    const e = by.get(label)
    if (e[kind] == null) e[kind] = round(Math.abs(amount) / 1e6, 2)
  }
  const sorted = [...by.values()].sort((a, b) => Number(b.period.slice(2)) - Number(a.period.slice(2))).slice(0, years)
  for (let i = 0; i < sorted.length; i++) {
    const prior = sorted[i + 1]
    for (const key of ['buyback', 'dividend']) {
      const v = sorted[i][key]
      sorted[i][key + 'Yoy'] = (v == null || !prior || prior[key] == null || prior[key] === 0) ? null : round(((v - prior[key]) / Math.abs(prior[key])) * 100, 1)
    }
  }
  for (const row of sorted) { row.source = 'FUTU_API'; row.documentId = found.file }
  return { rows: sorted, source: found.file }
}


/** Backwards-compatible alias: annual returns from the raw cash-flow fixture. */
export function annualReturns(config, ticker, market, years = 8) {
  return annualReturnsRaw(config, ticker, market, years)
}

/**
 * PPE + CIP quarter delta from raw balance (CAPEX proxy), keyed by period label.
 * Returns { series: [{period, value}], source, note }.
 */
export function capexProxyFromBalance(config, ticker, market, periods) {
  const roles = market === 'HK'
    ? { ppe: ['物业厂房及设备'], cip: ['在建工程'] }
    : market === 'US'
      ? { ppe: ['物业、厂房及设备'], cip: ['在建工程'] }
      : { ppe: ['FIXED_ASSET'], cip: ['CONSTRUCTION_IN_PROGRESS', 'CIP'] }
  const found = rawFixturePath(config, ticker, market, 'balance')
  if (!found) return { series: [], source: null, note: '缺少原始资产负债表文件' }
  const json = readJson(found.file)
  const rows = Array.isArray(json?.rows) ? json.rows : []
  const snaps = new Map()
  for (const row of rows) {
    const date = String(row.REPORT_DATE ?? '').slice(0, 10)
    const name = String(row.ITEM_NAME ?? row.STD_ITEM_NAME ?? '')
    const key = Object.keys(roles).find((k) => roles[k].includes(name))
    const amt = Number(row.AMOUNT)
    if (!date || !key || !Number.isFinite(amt)) continue
    if (!snaps.has(date)) snaps.set(date, {})
    snaps.get(date)[key] = (snaps.get(date)[key] ?? 0) + amt / 1e6
  }
  const snapFor = (period) => {
    const p = parsePeriod(period)
    if (!p || p.fy) return null
    const ym = p.year + '-' + String(p.quarter * 3).padStart(2, '0')
    return [...snaps.keys()].filter((d) => d.startsWith(ym)).sort().at(-1) ?? null
  }
  const series = []
  for (const period of periods) {
    const p = parsePeriod(period)
    const prior = p ? (p.quarter > 1 ? p.year + 'Q' + (p.quarter - 1) : (p.year - 1) + 'Q4') : null
    const end = snapFor(period), start = prior ? snapFor(prior) : null
    if (!end || !start) continue
    const capex = ((snaps.get(end).ppe ?? 0) - (snaps.get(start).ppe ?? 0)) + ((snaps.get(end).cip ?? 0) - (snaps.get(start).cip ?? 0))
    if (Number.isFinite(capex)) series.push({ period, value: round(capex, 2) })
  }
  return { series, source: found.file, note: '固定资产 + 在建工程 期初期末增量代理' }
}