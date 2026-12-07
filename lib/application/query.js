/**
 * Query service (design M5): resolve names/periods, build the metric grid,
 * derive ratios/FCF at query time, and render the Markdown table.
 * @module lib/application/query
 */
import { createStore, closeStore } from '../infra/db/store.js'
import { ensureData, ensureMetricCoverage } from './orchestrator.js'
import { RATIO_RULES } from '../infra/base/catalog.js'
import {
  formatMoney,
  formatRatio,
  formatYoy,
  normalizeFyeMonth,
  normalizeTicker,
  parsePeriod,
  percentChange,
  periodSortKey,
  round,
  splitList,
  yearAgo
} from '../infra/base/util.js'

const SOURCE_PRIORITY = { FUTU_API: 0, EASTMONEY: 1, DERIVED: 2, KEYWORD: 3, RAG: 4, SEGMENT_PARSE: 5 }
const TYPE_LABEL = { SINGLE_Q: '单季', CUMULATIVE: '年内累计', FY: '年报', ADAPTIVE: '累计/年报自适应' }

/**
 * @param {import('../infra/base/config.js').InvestConfig} config
 * @param {string} inputTicker
 * @param {{metrics?:string|string[], periods?:string|string[], period_type?:string, limit?:number, store?:any}} [options]
 */
export async function financialDataQuery(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const store = options.store ?? createStore(config)
  const ownStore = !options.store
  const warnings = []
  const notes = []
  try {
    let company = store.getCompany(ticker)
    let backfilled = false
    const backfillResult = await ensureData(config, ticker, store)
    if (backfillResult.backfilled) {
      backfilled = true
      warnings.push('本地期间数不足，已自动补采一次')
    }
    company = store.getCompany(ticker) ?? company
    if (!company) {
      return failed('financial_data_query', `${ticker} 无本地数据，自动补采失败`)
    }
    const fyEndMonth = normalizeFyeMonth(company.fy_end_month)
    const allRows = store.listMetricValues(ticker)
    if (allRows.length === 0) return failed('financial_data_query', `${ticker} 库中无指标值`)

    const explicitType = normalizeType(options.period_type)
    const { periodType, adaptive } = choosePeriodType(allRows, explicitType, config.catalog)
    const index = buildIndex(allRows)
    const availableByType = new Map()
    for (const row of allRows) {
      if (!availableByType.has(row.period_type)) availableByType.set(row.period_type, new Set())
      availableByType.get(row.period_type).add(row.fiscal_period)
    }

    // --- metric selection ---
    const requested = splitList(options.metrics)
    const explicitMetrics = requested.length > 0
    const resolved = []
    for (const name of requested) {
      const code = config.catalog.resolveCode(name)
      if (!code) notes.push(`未识别指标：${name}`)
      else if (!resolved.includes(code)) resolved.push(code)
    }
    const selectedCodes = new Set()
    if (explicitMetrics) {
      for (const code of resolved) {
        selectedCodes.add(code)
        for (const ancestor of config.catalog.ancestors(code)) selectedCodes.add(ancestor)
      }
    }

    // --- period selection ---
    const requestedPeriods = splitList(options.periods)
    let periods
    if (requestedPeriods.length) {
      periods = []
      for (const text of requestedPeriods) {
        const parsed = parsePeriod(text)
        if (!parsed) {
          notes.push(`未识别期间：${text}`)
          continue
        }
        if (!periods.includes(parsed.label)) periods.push(parsed.label)
      }
      periods.sort((a, b) => periodSortKey(b, fyEndMonth) - periodSortKey(a, fyEndMonth))
    } else {
      const defaultLimit = Number(options.limit) || (config.query.defaultPeriods ?? 6)
      periods = defaultPeriods(
        allRows,
        periodType,
        adaptive,
        { ...config, query: { ...config.query, defaultPeriods: defaultLimit } },
        fyEndMonth
      )
    }

    // --- grid ---
    const values = new Map() // `${period}|${code}` -> {value, yoy, derived, source, unit, periodType}
    // Periods whose store only carries a different period_type than the one the
    // grid is displaying. They stay empty on purpose: a half-year cumulative
    // figure dropped into a single-quarter column is not a small error, it flips
    // the sign of derived cash flow (capex 107,163 read as a quarter while the
    // real quarter was 52,784). Reporting the gap is honest; filling it is not.
    const typeGaps = new Map() // `${period}|${code}` -> seen period_type
    const selectCell = (code, period, sourceIndex) => {
      const candidates = sourceIndex.get(`${code}|${period}`) ?? []
      if (candidates.length === 0) return null
      const def = config.catalog.get(code)
      const preferred =
        def?.value_type === 'STOCK' ? 'SINGLE_Q' : period.startsWith('FY') ? 'FY' : adaptive ? null : periodType
      const sorted = candidates
        .slice()
        .sort((a, b) => (SOURCE_PRIORITY[a.source] ?? 9) - (SOURCE_PRIORITY[b.source] ?? 9))
      if (preferred) {
        const typed = sorted.filter((r) => r.period_type === preferred)
        if (typed.length) return typed[0]
        // An annual column may legitimately fall back: FY is the only annual
        // type, so anything else there is the same year under another label.
        if (period.startsWith('FY')) return sorted[0]
        typeGaps.set(`${period}|${code}`, sorted[0].period_type)
        return null
      }
      if (adaptive) {
        const typed = sorted.filter((r) => r.period_type === 'CUMULATIVE' || r.period_type === 'FY')
        if (typed.length) return typed[0]
      }
      return sorted[0]
    }

    const allCodes = new Set(config.catalog.list.map((d) => d.code))
    for (const code of allCodes) {
      for (const period of periods) {
        const row = selectCell(code, period, index)
        if (row)
          values.set(`${period}|${code}`, {
            value: row.value,
            yoy: row.yoy,
            derived: false,
            source: row.source,
            unit: row.unit,
            periodType: row.period_type
          })
      }
    }

    // Query-time derived: FCF
    for (const period of periods) {
      const ocf = values.get(`${period}|OPERATING_CF`)
      const capex = values.get(`${period}|ICS_CAPEX`) ?? values.get(`${period}|CAPEX`)
      if (ocf?.value !== null && ocf?.value !== undefined && capex?.value !== null && capex?.value !== undefined) {
        const value = Number(ocf.value) - Math.abs(Number(capex.value))
        values.set(`${period}|FREE_CASH_FLOW`, { value, yoy: null, derived: true, source: 'DERIVED', unit: 'million' })
      }
    }
    // Query-time derived: ratios
    for (const [code, rule] of Object.entries(RATIO_RULES)) {
      for (const period of periods) {
        if (rule.fyOnly && !period.startsWith('FY')) continue
        const num = values.get(`${period}|${rule.num}`)
        const den = values.get(`${period}|${rule.den}`)
        if (num?.value === null || num?.value === undefined || den?.value === null || den?.value === undefined) continue
        if (Number(den.value) === 0) continue
        values.set(`${period}|${code}`, {
          value: (Number(num.value) / Number(den.value)) * 100,
          yoy: null,
          derived: true,
          source: 'DERIVED',
          unit: 'percent'
        })
      }
    }
    // Query-time derived YoY for FCF/ratios from year-ago values when available.
    for (const period of periods) {
      for (const code of [...Object.keys(RATIO_RULES), 'FREE_CASH_FLOW']) {
        const current = values.get(`${period}|${code}`)
        const prior = values.get(`${yearAgo(period)}|${code}`)
        if (current && prior && prior.value !== null && current.value !== null) {
          const yoy = percentChange(current.value, prior.value)
          if (yoy !== null) current.yoy = round(yoy, 1)
        }
      }
    }

    // --- targeted backfill: requested metrics / periods missing from local store ---
    if (explicitMetrics && options.autoBuild !== false) {
      const hasStoredValue = (code, period) => {
        const cell = values.get(`${period}|${code}`)
        return cell && cell.value !== null && cell.value !== undefined
      }
      const missingCount = resolved.reduce((n, code) => n + periods.filter((p) => !hasStoredValue(code, p)).length, 0)
      if (missingCount > 0) {
        const coverage = await ensureMetricCoverage({
          config,
          ticker,
          store,
          codes: resolved,
          periods,
          periodsToFetch: Number(options.limit) || 8
        })
        const result = coverage.result ?? { success: false, message: 'no build performed' }
        backfilled = backfilled || result.success
        if (result.success) {
          warnings.push(`本地缺少 ${missingCount} 个「指标×期间」数据点，已触发 invest_build 补采并入库`)
          const refreshedIndex = buildIndex(store.listMetricValues(ticker))
          for (const code of allCodes) {
            for (const period of periods) {
              const key = `${period}|${code}`
              const picked = selectCell(code, period, refreshedIndex)
              if (!picked) continue
              const current = values.get(key)
              // Query-time derived cells (FCF / ratios) already encode the
              // right arithmetic over the guarded grid. Overwriting them with a
              // stored row re-introduces whatever period_type the build wrote,
              // which is exactly the mixed-basis value the guard just rejected.
              if (current?.derived) continue
              values.set(key, {
                value: picked.value,
                yoy: picked.yoy,
                derived: false,
                source: picked.source,
                unit: picked.unit,
                periodType: picked.period_type
              })
            }
          }
        } else warnings.push(`自动补采失败：${result.message}`)
      }
    }

    // --- period-type gaps: name them instead of borrowing another basis ---
    if (typeGaps.size > 0) {
      const byType = new Map()
      for (const [key, seenType] of typeGaps) {
        const [period, code] = key.split('|')
        const cell = values.get(key)
        if (cell?.value !== null && cell?.value !== undefined) continue
        if (!byType.has(seenType)) byType.set(seenType, [])
        byType.get(seenType).push(`${period} ${code}`)
      }
      for (const [seenType, items] of byType) {
        warnings.push(
          `以下「期间×指标」在本地库只有 ${seenType} 口径、没有 ${TYPE_LABEL[periodType] ?? periodType} 值，已留空：` +
          items.join('、')
        )
      }
    }

    // --- row selection ---
    const hasValue = (code) =>
      periods.some((p) => values.get(`${p}|${code}`)?.value !== null && values.get(`${p}|${code}`)?.value !== undefined)
    let codes
    if (explicitMetrics) {
      codes = [...selectedCodes]
      for (const code of codes) {
        const def = config.catalog.get(code)
        if (def && !config.catalog.isAncestorOf(code, resolved[0] ?? '') && !resolved.includes(code)) {
          // Ancestors without any value are pruned; requested metrics are kept.
        }
      }
    } else {
      codes = []
      for (const def of config.catalog.list) {
        if (hasValue(def.code)) {
          codes.push(def.code)
          for (const ancestor of config.catalog.ancestors(def.code)) {
            if (!codes.includes(ancestor)) codes.push(ancestor)
          }
        }
      }
      // Also include ancestors that have values on their own.
      for (const def of config.catalog.list) {
        if (hasValue(def.code) && !codes.includes(def.code)) codes.push(def.code)
      }
    }
    // Prune rows with no values at all (including ancestors).
    codes = codes.filter((code) => (explicitMetrics && resolved.includes(code) ? true : hasValue(code)))
    // Canonical hierarchical order.
    const order = new Map(config.catalog.list.map((d, i) => [d.code, i]))
    codes.sort((a, b) => (order.get(a) ?? 9999) - (order.get(b) ?? 9999))
    if (requested.length && resolved.length === 0) notes.push('未匹配任何指标，可用 financial_data_metrics 查看目录')

    const currency = company.currency ?? inferCurrency(allRows) ?? ''
    const effectiveType = adaptive && !explicitType ? 'ADAPTIVE' : periodType
    const markdown = renderQuery({
      ticker,
      market: company.market ?? market,
      currency,
      periodType: effectiveType,
      periods,
      codes,
      values,
      catalog: config.catalog,
      notes,
      showDerived: !config.raw?.query?.hideDerived,
      showYoyColumn: requestedPeriods.length === 0 && config.raw?.query?.showYoyColumn !== false
    })
    return {
      markdown,
      ticker,
      market: company.market ?? market,
      currency,
      periodType: effectiveType,
      periods,
      codes,
      values: Object.fromEntries(values),
      warnings,
      notes,
      backfilled,
      adaptive
    }
  } catch (err) {
    return failed('financial_data_query', String(err?.message ?? err))
  } finally {
    if (ownStore) await closeStore(store)
  }
}

function normalizeType(value) {
  if (!value) return null
  const v = String(value).trim().toUpperCase()
  if (['SINGLE_Q', 'SINGLE', 'Q', '单季'].includes(v)) return 'SINGLE_Q'
  if (['CUMULATIVE', 'CUM', '累计', '年内累计'].includes(v)) return 'CUMULATIVE'
  if (['FY', 'ANNUAL', '年报', '年度'].includes(v)) return 'FY'
  return null
}

function choosePeriodType(rows, explicitType, catalog) {
  if (explicitType) return { periodType: explicitType, adaptive: false }
  // Only FLOW metrics decide the display mode; balance-sheet STOCK rows are
  // always SINGLE_Q and must not make a half-year-only issuer look like a
  // quarterly reporter.
  const singlePeriods = new Set(
    rows
      .filter((r) => r.period_type === 'SINGLE_Q' && catalog.get(r.metric_code)?.value_type === 'FLOW')
      .map((r) => r.fiscal_period)
  )
  if (singlePeriods.size > 0) return { periodType: 'SINGLE_Q', adaptive: false }
  return { periodType: 'CUMULATIVE', adaptive: true }
}

function buildIndex(rows) {
  const index = new Map()
  for (const row of rows) {
    const key = `${row.metric_code}|${row.fiscal_period}`
    if (!index.has(key)) index.set(key, [])
    index.get(key).push(row)
  }
  return index
}

function defaultPeriods(rows, periodType, adaptive, config, fyEndMonth) {
  const types = adaptive ? new Set(['CUMULATIVE', 'FY', 'SINGLE_Q']) : new Set([periodType])
  const labels = new Set(rows.filter((r) => types.has(r.period_type)).map((r) => r.fiscal_period))
  // For adaptive mode, prefer flow periods but keep year-end stock periods visible.
  return [...labels]
    .sort((a, b) => periodSortKey(b, fyEndMonth) - periodSortKey(a, fyEndMonth))
    .slice(0, config.query.defaultPeriods ?? 6)
}

function inferCurrency(rows) {
  return rows.find((r) => r.currency)?.currency ?? null
}

/**
 * @param {{ticker:string, market:string, currency:string, periodType:string, periods:string[], codes:string[], values:Map<string,any>, catalog:any, notes:string[], showDerived:boolean}} ctx
 */
function formatYoyChange(yoy) {
  if (yoy === null || yoy === undefined || !Number.isFinite(Number(yoy))) return '—'
  const n = Number(yoy)
  return (n > 0 ? '+' : '') + n.toFixed(1) + '%'
}

/** Latest available YoY among the displayed periods (newest first). */
function latestYoy(periods, values, code) {
  for (const period of periods) {
    const cell = values.get(`${period}|${code}`)
    if (cell && cell.yoy !== null && cell.yoy !== undefined) return cell.yoy
  }
  return null
}

export function renderQuery(ctx) {
  const { ticker, market, currency, periodType, periods, codes, values, catalog, notes, showDerived } = ctx
  const title = `### ${ticker}（${market}）财务数据 · ${TYPE_LABEL[periodType] ?? periodType}`
  const meta = `> 币种：${currency || '—'} · 单位：百万 · 期间：${periods.join(' / ')}`
  // When displaying the most recent N periods (no explicit period filter), add
  // a YoY column: the change vs. the same period one year earlier.
  const showYoyColumn = ctx.showYoyColumn === true
  const header = showYoyColumn ? ['指标', ...periods, '同比变化'] : ['指标', ...periods]
  const lines = []
  lines.push(title)
  lines.push('')
  lines.push(meta)
  lines.push('')
  lines.push('| ' + header.join(' | ') + ' |')
  lines.push('| ' + header.map(() => '---').join(' | ') + ' |')
  let shown = 0
  for (const code of codes) {
    const def = catalog.get(code)
    if (!def) continue
    if (!showDerived && def.statement === 'derived') continue
    const cells = periods.map((period) => {
      const cell = values.get(`${period}|${code}`)
      if (!cell || cell.value === null || cell.value === undefined) return '—'
      const text = def.unit === 'percent' ? formatRatio(cell.value) : formatMoney(cell.value)
      // Keep the compact parenthesized YoY only when a dedicated column is absent.
      return showYoyColumn ? text : text + formatYoy(cell.yoy)
    })
    const anyValue = periods.some((period) => {
      const cell = values.get(`${period}|${code}`)
      return cell && cell.value !== null && cell.value !== undefined
    })
    if (!anyValue && !ctx.codes.includes(code)) continue
    const indent = '　'.repeat(Math.max(0, catalog.levelOf(code) - 1))
    const derivedMark = def.derived ? ' [派生]' : ''
    const yoyCell = showYoyColumn ? [formatYoyChange(latestYoy(periods, values, code))] : []
    lines.push(`| ${indent}${def.name_cn}${derivedMark} | ${[...cells, ...yoyCell].join(' | ')} |`)
    shown += 1
  }
  lines.push('')
  const notesOut = []
  notesOut.push(
    `- 金额单位：百万（${currency || '原币种'}）；比率单位：%；${showYoyColumn ? '同比变化列为最近期间相对去年同期的变化。' : '括号内为同比 YoY（1 位小数）。'}`
  )
  notesOut.push('- [派生] 表示按公式在查询时计算：FCF=经营现金流−资本开支；比率=分子/分母×100；ROE/ROA 仅按 FY 口径。')
  notesOut.push(
    '- 口径：单季=SINGLE_Q，年内累计=CUMULATIVE（港股/A股披露口径），FY=年报；资产负债表时点数不受差分影响。'
  )
  if (notes.length) {
    lines.push('**注意**')
    for (const note of notes) lines.push(`- ${note}`)
    lines.push('')
  }
  lines.push(...notesOut)
  if (shown === 0) lines.push('\n（所选期间与指标无可用数值）')
  return lines.join('\n')
}

/** Contract-friendly failure string (result convention §5 of CLAUDE.md). */
export function failed(tool, message) {
  return { error: `${tool} failed: ${message}`, markdown: `${tool} failed: ${message}` }
}
