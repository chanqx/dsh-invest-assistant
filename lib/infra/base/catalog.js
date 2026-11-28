/**
 * Standard metric catalog (schema.md §2): code/name/aliases/parent/level/order.
 * @module lib/infra/base/catalog
 */
import { readJson } from './util.js'

/** @typedef {{code: string, name_cn: string, name_en: string, statement: string, parent: string|null, sort_order: number, value_type: string, unit: string, derived?: boolean, aliases?: string[]}} MetricDef */

export class MetricCatalog {
  /** @param {MetricDef[]} defs */
  constructor(defs) {
    /** @type {MetricDef[]} */
    this.list = defs.slice().sort((a, b) => a.sort_order - b.sort_order)
    /** @type {Map<string, MetricDef>} */
    this.byCode = new Map(defs.map((d) => [d.code.toUpperCase(), d]))
    /** @type {Map<string, string>} lowercase alias/name -> code */
    this.aliasIndex = new Map()
    for (const def of defs) {
      this.aliasIndex.set(def.code.toLowerCase(), def.code)
      this.aliasIndex.set(def.name_cn.toLowerCase(), def.code)
      if (def.name_en) this.aliasIndex.set(def.name_en.toLowerCase(), def.code)
      for (const alias of def.aliases ?? []) this.aliasIndex.set(String(alias).trim().toLowerCase(), def.code)
    }
    /** @type {Map<string, MetricDef[]>} */
    this.childrenByParent = new Map()
    for (const def of this.list) {
      const key = def.parent ?? ''
      if (!this.childrenByParent.has(key)) this.childrenByParent.set(key, [])
      this.childrenByParent.get(key).push(def)
    }
  }

  /** @param {string} codeOrAlias */
  get(codeOrAlias) {
    if (!codeOrAlias) return undefined
    return this.byCode.get(String(codeOrAlias).trim().toUpperCase())
  }

  /**
   * Resolve a Chinese/English name, alias, or code to a metric code.
   * Code matching is case-insensitive; names/aliases match exactly after trim/lowercase.
   * @param {string} text
   * @returns {string|null}
   */
  resolveCode(text) {
    if (!text) return null
    const key = String(text).trim()
    const upper = key.toUpperCase()
    if (this.byCode.has(upper)) return upper
    return this.aliasIndex.get(key.toLowerCase()) ?? null
  }

  /** @param {string} code */
  children(code) {
    return this.childrenByParent.get(code) ?? []
  }

  /** Depth of a metric in the tree (top level = 1). @param {string} code */
  levelOf(code) {
    let level = 1
    let current = this.byCode.get(String(code).toUpperCase())
    const seen = new Set()
    while (current?.parent) {
      if (seen.has(current.code)) break
      seen.add(current.code)
      level += 1
      current = this.byCode.get(String(current.parent).toUpperCase())
    }
    return level
  }

  /** Ancestors from nearest parent to root. @param {string} code @returns {string[]} */
  ancestors(code) {
    const out = []
    let current = this.byCode.get(String(code).toUpperCase())
    const seen = new Set([code])
    while (current?.parent) {
      if (seen.has(current.parent)) break
      seen.add(current.parent)
      out.push(current.parent)
      current = this.byCode.get(String(current.parent).toUpperCase())
    }
    return out
  }

  /** @param {string} code */
  isAncestorOf(ancestor, code) {
    return this.ancestors(code).includes(ancestor)
  }

  /** @param {string} [statement] */
  byStatement(statement) {
    if (!statement) return this.list.slice()
    return this.list.filter((d) => d.statement === statement)
  }

  /** All codes in canonical order. */
  sortedCodes() {
    return this.list.map((d) => d.code)
  }

  /** Render the catalog as indented text (financial_data_metrics). @param {string} [statement] */
  render(statement) {
    const rows = []
    const labels = { income: '利润表', balance: '资产负债表', cashflow: '现金流量表', derived: '派生比率' }
    const filtered = this.byStatement(statement)
    let lastStatement = null
    for (const def of filtered) {
      if (def.statement !== lastStatement) {
        if (lastStatement !== null) rows.push('')
        rows.push(`## ${labels[def.statement] ?? def.statement}`)
        lastStatement = def.statement
      }
      const indent = '　'.repeat(this.levelOf(def.code) - 1)
      const aliases = (def.aliases ?? []).slice(0, 3).join(' / ')
      const suffix = aliases ? `（${aliases}）` : ''
      rows.push(`${indent}${def.code}: ${def.name_cn}${suffix}${def.derived ? ' [派生]' : ''}`)
    }
    return rows.join('\n')
  }
}

/** Load the catalog from a JSON file. @param {string} file */
export function loadCatalog(file) {
  const data = readJson(file)
  const metrics = Array.isArray(data) ? data : data.metrics
  if (!Array.isArray(metrics) || metrics.length === 0) throw new Error(`metric catalog is empty: ${file}`)
  const seen = new Set()
  for (const m of metrics) {
    if (!m.code) throw new Error('metric catalog entry without code')
    if (seen.has(m.code)) throw new Error(`duplicate metric code: ${m.code}`)
    seen.add(m.code)
    if (m.parent && !metrics.some((x) => x.code === m.parent)) throw new Error(`metric ${m.code} references missing parent ${m.parent}`)
  }
  return new MetricCatalog(metrics)
}

/** Derived ratio definitions (schema.md §2.1): numerator/denominator and FY-only flag. */
export const RATIO_RULES = {
  GROSS_MARGIN: { num: 'GROSS_PROFIT', den: 'REVENUE', fyOnly: false },
  OPERATING_EXPENSE_RATIO: { num: 'OPERATING_EXPENSES', den: 'REVENUE', fyOnly: false },
  OPERATING_MARGIN: { num: 'OPERATING_INCOME', den: 'REVENUE', fyOnly: false },
  EBITA_MARGIN: { num: 'ADJUSTED_EBITA', den: 'REVENUE', fyOnly: false },
  NET_MARGIN: { num: 'NET_INCOME', den: 'REVENUE', fyOnly: false },
  SELLING_EXPENSE_RATIO: { num: 'SELLING_EXPENSE', den: 'REVENUE', fyOnly: false },
  GA_EXPENSE_RATIO: { num: 'GA_EXPENSE', den: 'REVENUE', fyOnly: false },
  RD_EXPENSE_RATIO: { num: 'RD_EXPENSE', den: 'REVENUE', fyOnly: false },
  ROE: { num: 'NET_INCOME', den: 'EQUITY_PARENT', fyOnly: true },
  ROA: { num: 'NET_INCOME', den: 'TOTAL_ASSETS', fyOnly: true },
}
