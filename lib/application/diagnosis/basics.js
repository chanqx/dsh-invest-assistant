/**
 * L2 stock-diagnosis: five-year basic-data report block for the fundamental analyst.
 *
 * The fundamental persona must output a compact base report (income statement,
 * cash flow, operating efficiency, shareholder returns) covering the last five
 * fiscal years with YoY changes. This module builds that block from stored
 * metric rows so every role sees the same frozen numbers: a fiscal year is read
 * from its `FY` row when present, otherwise summed from its four quarterly rows
 * (a fiscal window is the twelve months ending in `fy_end_month`). A year with
 * fewer than four quarters is marked partial; ROE / ROIC / PE / PB use the
 * current valuation snapshot only, because the store carries no historical
 * price series.
 * @module lib/application/diagnosis/basics
 */
import { createStore, closeStore } from '../../infra/db/store.js'
import {
  formatMoney,
  normalizeFyeMonth,
  percentChange,
  round
} from '../../infra/base/util.js'

const FIN_CODES = [
  'REVENUE',
  'GROSS_PROFIT',
  'OPERATING_INCOME',
  'NET_INCOME',
  'OPERATING_CF',
  'CAPEX',
  'ICS_CAPEX',
  'FREE_CASH_FLOW',
  'DIVIDENDS_PAID',
  'FIN_DIVIDEND',
  'SHARE_BUYBACK'
]

const RETURN_CODES = ['DIVIDENDS_PAID', 'FIN_DIVIDEND', 'SHARE_BUYBACK']

/** End-month index (year*12 + month) of a calendar quarter label, or null. */
function monthEndOfQuarter(period) {
  const match = String(period ?? '').match(/^(\d{4})Q([1-4])$/)
  if (!match) return null
  return (Number(match[1]) - 1) * 12 + Number(match[2]) * 3
}

/** The calendar quarter label whose end month is `monthIndex`. */
function quarterAt(monthIndex) {
  const year = Math.ceil(monthIndex / 12)
  const quarter = Math.round((monthIndex - (year - 1) * 12) / 3)
  return year + 'Q' + Math.max(1, Math.min(4, quarter))
}

/** Fiscal year label a calendar quarter belongs to, given the FY end month. */
function fiscalYearOfQuarter(period, fyEndMonth) {
  const end = monthEndOfQuarter(period)
  if (end === null) return null
  return Math.floor((end + 11 - fyEndMonth) / 12) + 1
}

/** The four calendar-quarter labels in one fiscal year, oldest first. */
function quarterWindow(fiscalYear, fyEndMonth) {
  const end = (fiscalYear - 1) * 12 + fyEndMonth
  return [-9, -6, -3, 0].map((offset) => quarterAt(end + offset))
}

/** Round a yoy to one decimal; null when not computable. */
function yoyOf(current, previous) {
  const value = percentChange(current, previous)
  return value === null ? null : round(value, 1)
}

/** One stored row of `code` in `period`/`periodType` matching the report currency. */
function pickRow(rows, code, period, periodType, currency) {
  const candidates = rows.filter(
    (row) =>
      row.metric_code === code &&
      row.fiscal_period === period &&
      row.period_type === periodType &&
      row.value !== null &&
      row.value !== undefined
  )
  if (candidates.length === 0) return null
  if (currency) {
    const same = candidates.find((row) => !row.currency || row.currency === currency)
    if (same) return same
    return null
  }
  return candidates[0]
}

/** Sum one code over a slice of quarter labels. */
function sumQuarters(rows, code, quarters, currency) {
  let sum = 0
  const found = []
  for (const quarter of quarters) {
    const row = pickRow(rows, code, quarter, 'SINGLE_Q', currency)
    if (!row) continue
    sum += Number(row.value)
    found.push(quarter)
  }
  return { value: found.length > 0 ? sum : null, found }
}

/**
 * Compute the basic-data block from stored rows.
 * @param {{rows:Array<any>, company?:any, valuation?:any, limit?:number}} input
 */
export function computeBasics(input = {}) {
  const rows = Array.isArray(input.rows) ? input.rows : []
  const company = input.company ?? {}
  const valuation = input.valuation?.computed ?? {}
  const limit = Math.max(1, Number(input.limit) || 5)
  const fyEndMonth = normalizeFyeMonth(company.fy_end_month)
  const currency =
    company.currency ||
    rows.find((row) => row.currency && row.period_type === 'FY')?.currency ||
    rows.find((row) => row.currency)?.currency ||
    null

  // Candidate fiscal years: every FY row plus every fiscal year with a quarter
  // carrying a core flow metric in the report currency.
  const fiscalYears = new Set()
  const CORE = ['REVENUE', 'GROSS_PROFIT', 'OPERATING_INCOME', 'NET_INCOME', 'OPERATING_CF', 'CAPEX']
  for (const row of rows) {
    if (row.period_type === 'FY') {
      const match = String(row.fiscal_period ?? '').match(/^FY(\d{4})$/)
      if (match) fiscalYears.add(Number(match[1]))
      continue
    }
    if (row.period_type !== 'SINGLE_Q') continue
    if (!CORE.includes(row.metric_code)) continue
    if (row.value === null || row.value === undefined) continue
    if (currency && row.currency && row.currency !== currency) continue
    const fiscalYear = fiscalYearOfQuarter(row.fiscal_period, fyEndMonth)
    if (fiscalYear) fiscalYears.add(fiscalYear)
  }
  const years = [...fiscalYears].sort((a, b) => a - b).slice(-limit)

  const hasFYLabel = (fiscalYear) =>
    rows.some((row) => row.period_type === 'FY' && row.fiscal_period === 'FY' + fiscalYear)
  const coverageFor = (fiscalYear) => {
    const quarters = quarterWindow(fiscalYear, fyEndMonth)
    let covered = 0
    for (const quarter of quarters) {
      const hit = CORE.some((code) => Boolean(pickRow(rows, code, quarter, 'SINGLE_Q', currency)))
      if (hit) covered += 1
    }
    const full = hasFYLabel(fiscalYear)
    return { covered: full ? 4 : covered, partial: !full && covered > 0 && covered < 4 }
  }

  const periods = years.map((year) => {
    const coverage = coverageFor(year)
    return { year, label: 'FY' + year, partial: coverage.partial, covered: coverage.covered }
  })
  if (periods.length === 0) {
    return { available: false, note: '本地无年度财务数据', currency, fyEndMonth, periods: [], rows: [], notes: [] }
  }
  const periodByYear = new Map(periods.map((item) => [item.year, item]))

  // Historical fiscal-year value: the FY row wins; otherwise sum the quarter window.
  const valueOf = (code, fiscalYear) => {
    const fyRow = pickRow(rows, code, 'FY' + fiscalYear, 'FY', currency)
    if (fyRow) return { value: Number(fyRow.value), found: quarterWindow(fiscalYear, fyEndMonth) }
    return sumQuarters(rows, code, quarterWindow(fiscalYear, fyEndMonth), currency)
  }

  /**
   * One metric across the displayed years. A partial year compares against the
   * same leading quarters of the previous year, not the whole previous FY.
   */
  const series = (code, options = {}) => {
    const out = []
    for (const period of periods) {
      const current = valueOf(code, period.year)
      let yoy = null
      if (options.noYoy !== true && current.value !== null) {
        const previousPeriod = periodByYear.get(period.year - 1)
        if (previousPeriod) {
          let previousValue = null
          if (!period.partial) {
            previousValue = valueOf(code, period.year - 1).value
          } else {
            const prevQuarters = quarterWindow(period.year - 1, fyEndMonth)
            const curWindow = quarterWindow(period.year, fyEndMonth)
            const positions = current.found.map((quarter) => curWindow.indexOf(quarter)).filter((index) => index >= 0)
            const sliced = prevQuarters.filter((_, index) => positions.includes(index))
            previousValue = sumQuarters(rows, code, sliced, currency).value
          }
          if (options.absYoy) {
            yoy = yoyOf(Math.abs(current.value), previousValue === null ? null : Math.abs(previousValue))
          } else {
            yoy = yoyOf(current.value, previousValue)
          }
        }
      }
      out.push({ value: current.value, yoy, yoyUnit: options.ratio ? 'pp' : 'pct' })
    }
    return out
  }

  const ratioSeries = (numerator, denominator, options = {}) => {
    const num = series(numerator, { noYoy: true })
    const den = series(denominator, { noYoy: true })
    const cells = periods.map((_, index) => {
      const a = num[index].value
      const b = den[index].value
      if (a === null || b === null || b === 0) return { value: null, yoy: null, yoyUnit: 'pp' }
      return { value: round((a / b) * 100, 2), yoy: null, yoyUnit: 'pp' }
    })
    if (options.ppYoy) {
      for (let index = 1; index < cells.length; index += 1) {
        if (cells[index].value === null || cells[index - 1].value === null) continue
        cells[index].yoy = round(cells[index].value - cells[index - 1].value, 2)
      }
    }
    return cells
  }

  const ocf = series('OPERATING_CF')
  const capex = series('CAPEX', { absYoy: true })
  const icsCapex = series('ICS_CAPEX', { absYoy: true })
  for (let index = 0; index < capex.length; index += 1) {
    if ((capex[index].value === null || capex[index].value === 0) && icsCapex[index].value !== null) {
      capex[index] = icsCapex[index]
    }
  }
  const fcfStored = series('FREE_CASH_FLOW')
  const fcfCells = periods.map((period, index) => {
    const derived = ocf[index].value !== null && capex[index].value !== null
      ? round(ocf[index].value - Math.abs(capex[index].value), 2)
      : null
    const value = fcfStored[index].value !== null ? fcfStored[index].value : derived
    let yoy = null
    if (index > 0 && !period.partial) {
      const prev = fcfStored[index - 1].value !== null
        ? fcfStored[index - 1].value
        : ocf[index - 1].value !== null && capex[index - 1].value !== null
          ? round(ocf[index - 1].value - Math.abs(capex[index - 1].value), 2)
          : null
      yoy = yoyOf(value, prev)
    }
    return { value, yoy, yoyUnit: 'pct' }
  })

  const returnSeries = (codes) => {
    const cells = []
    const ignored = new Set()
    for (const period of periods) {
      const quarters = quarterWindow(period.year, fyEndMonth)
      let value = null
      for (const code of codes) {
        const fyRow = pickRow(rows, code, 'FY' + period.year, 'FY', currency)
        if (fyRow) {
          value = Math.abs(Number(fyRow.value))
          break
        }
      }
      if (value === null) {
        for (const code of codes) {
          const summed = sumQuarters(rows, code, quarters, currency)
          if (summed.value !== null) {
            value = Math.abs(summed.value)
            break
          }
        }
      }
      for (const quarter of quarters) {
        for (const code of codes) {
          for (const row of rows) {
            if (row.metric_code !== code || row.fiscal_period !== quarter || row.period_type !== 'SINGLE_Q') continue
            if (row.currency && currency && row.currency !== currency) ignored.add(row.currency)
          }
        }
      }
      let yoy = null
      if (value !== null && cells.length > 0 && !period.partial && !periods[cells.length - 1].partial) {
        yoy = yoyOf(value, cells[cells.length - 1].value)
      }
      cells.push({ value, yoy, yoyUnit: 'pct' })
    }
    return { cells, ignored: [...ignored] }
  }
  const dividends = returnSeries(['DIVIDENDS_PAID', 'FIN_DIVIDEND'])
  const buyback = returnSeries(['SHARE_BUYBACK'])

  const latestOnly = (value) =>
    periods.map((_, index) =>
      index === periods.length - 1
        ? { value: value ?? null, yoy: null, yoyUnit: null }
        : { value: null, yoy: null, yoyUnit: null }
    )

  const blockRows = [
    { group: '利润表', metric: '收入', kind: 'money', values: series('REVENUE') },
    { group: '利润表', metric: '毛利', kind: 'money', values: series('GROSS_PROFIT') },
    { group: '利润表', metric: '运营利润', kind: 'money', values: series('OPERATING_INCOME') },
    { group: '利润表', metric: '运营利润率', kind: 'percent', values: ratioSeries('OPERATING_INCOME', 'REVENUE', { ppYoy: true }) },
    { group: '利润表', metric: '净利润', kind: 'money', values: series('NET_INCOME') },
    { group: '现金流', metric: 'OCF', kind: 'money', values: ocf },
    { group: '现金流', metric: '资本开支 CapEx', kind: 'money', values: capex },
    { group: '现金流', metric: 'FCF', kind: 'money', values: fcfCells },
    { group: '运营效率', metric: 'ROE', kind: 'percent', values: latestOnly(valuation.roe ?? null) },
    { group: '运营效率', metric: 'ROIC', kind: 'percent', values: latestOnly(valuation.roic ?? null) },
    { group: '运营效率', metric: 'PE(TTM)', kind: 'multiple', values: latestOnly(valuation.peTtm ?? null) },
    { group: '运营效率', metric: 'PB', kind: 'multiple', values: latestOnly(valuation.pb ?? null) },
    { group: '股东回报', metric: '股息', kind: 'money', values: dividends.cells },
    { group: '股东回报', metric: '回购', kind: 'money', values: buyback.cells }
  ]

  const notes = []
  if (dividends.ignored.length > 0) {
    notes.push('股息：按报告币种 ' + currency + ' 汇总，已排除 ' + dividends.ignored.join('/') + ' 币种的季度记录')
  }
  if (buyback.ignored.length > 0) {
    notes.push('回购：按报告币种 ' + currency + ' 汇总，已排除 ' + buyback.ignored.join('/') + ' 币种的季度记录')
  }
  for (const item of periods.filter((period) => period.partial)) {
    notes.push(item.label + ' 不满一年：仅有 ' + item.covered + '/4 个季度')
  }
  notes.push('ROE / ROIC / PE(TTM) / PB 为最新估值时点值，无同比，仅列于最新一期。')
  notes.push('CapEx 同比按绝对值计算；利润率同比为百分点（pp）变化。')

  return {
    available: blockRows.some((row) => row.values.some((cell) => cell?.value !== null && cell?.value !== undefined)),
    note: '',
    currency,
    fyEndMonth,
    periods,
    rows: blockRows,
    notes
  }
}

/**
 * Build the basic-data block for one diagnosis from the local store.
 * @param {any} config runtime config
 * @param {string} ticker
 * @param {any} valuation the valuation block (its `computed` supplies ROE/PE/PB)
 */
export function basicsBlock(config, ticker, valuation) {
  let store = null
  try {
    store = createStore(config)
    const company = store.getCompany(ticker) ?? {}
    const rows = store.listMetricValues(ticker, { metricCodes: FIN_CODES })
    return computeBasics({ rows, company, valuation })
  } catch (err) {
    return { available: false, note: String(err?.message ?? err), periods: [], rows: [], notes: [] }
  } finally {
    if (store) closeStore(store)
  }
}

/** Render one basic-data cell for prompts and reports. */
export function formatBasicsCell(cell, kind) {
  if (!cell || cell.value === null || cell.value === undefined) return '-'
  let text
  if (kind === 'percent') text = Number(cell.value).toFixed(2) + '%'
  else if (kind === 'multiple') text = Number(cell.value).toFixed(2)
  else text = formatMoney(cell.value)
  if (cell.yoy === null || cell.yoy === undefined) return text
  const sign = cell.yoy > 0 ? '+' : ''
  return text + '（' + sign + Number(cell.yoy).toFixed(1) + (cell.yoyUnit === 'pp' ? 'pp' : '%') + '）'
}

/** Plain-text rendering for the evidence pack embedded in every prompt. */
export function basicsText(block) {
  if (!block?.available) return '（基础数据不可用：' + (block?.note || '未知原因') + '）'
  const periods = block.periods ?? []
  const label = (item) =>
    item.partial ? item.label + '（不满一年 ' + item.covered + '/4季）' : item.label
  const lines = ['单位 百万 ' + (block.currency ?? ''), '指标 | ' + periods.map(label).join(' | ')]
  for (const row of block.rows) {
    const cells = row.values.map((cell) => formatBasicsCell(cell, row.kind))
    lines.push(row.group + '/' + row.metric + ' | ' + cells.join(' | '))
  }
  for (const note of block.notes ?? []) lines.push('注：' + note)
  return lines.join('\n')
}
