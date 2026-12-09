/**
 * L2 stock-diagnosis: evidence gathering.
 *
 * The coordinator never lets an agent fetch data on its own: every participant
 * argues from the same frozen evidence pack, so a disagreement is about
 * interpretation rather than about which numbers each one happened to pull.
 * Each block degrades to `available: false` with a note instead of throwing,
 * because a diagnosis without (say) a K-line source is still worth running.
 * @module lib/application/diagnosis/evidence
 */
import { financialDataQuery } from '../query.js'
import { financialSegmentQuery } from '../../domain/segment/service.js'
import { keyMetrics } from '../keyMetrics.js'
import { explainStrategy } from '../strategy/explain.js'
import { fetchSnapshot } from '../../infra/futu/snapshot.js'
import { fetchFxRate } from '../../infra/fx/rate.js'
import { normalizeTicker } from '../../infra/base/util.js'
import { computeValuation } from './valuation.js'

/** Today in YYYY-MM-DD (local). */
function today() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
}

/** Human label for a metric code, preferring the catalog over raw codes. */
function labelOf(config, code) {
  return config.catalog?.get?.(code)?.name_cn ?? code
}

/** Pivot `period|code` values into one row per metric. */
function pivotValues(config, codes, periods, values) {
  const rows = []
  for (const code of codes) {
    const cells = {}
    let filled = 0
    for (const period of periods) {
      const cell = values?.[period + '|' + code]
      if (cell && cell.value !== null && cell.value !== undefined) {
        cells[period] = {
          value: cell.value,
          yoy: cell.yoy ?? null,
          unit: cell.unit ?? 'million',
          // Basis and provenance travel with the number. A single-quarter grid
          // can still hold a cumulative figure (or the reverse); without the
          // label a reader cannot tell 52,784 from 107,163, and every downstream
          // ratio built on the wrong one looks equally credible.
          periodType: cell.periodType ?? null,
          source: cell.source ?? null,
          valueType: config.catalog?.get?.(code)?.value_type ?? null
        }
        filled += 1
      }
    }
    if (filled === 0) continue
    rows.push({ code, label: labelOf(config, code), unit: cells[periods[periods.length - 1]]?.unit ?? 'million', cells })
  }
  return rows
}

/** Financial statements block. */
async function financialBlock(config, ticker, settings) {
  try {
    const result = await financialDataQuery(config, ticker, {
      metrics: settings.metrics,
      limit: settings.limit,
      period_type: settings.periodType || undefined
    })
    if (result?.error) return { available: false, note: String(result.error) }
    const rows = pivotValues(config, result.codes ?? [], result.periods ?? [], result.values)
    return {
      available: rows.length > 0,
      note: rows.length > 0 ? '' : '本地无财务数据',
      periodType: result.periodType,
      currency: result.currency,
      periods: result.periods ?? [],
      rows,
      // Raw period|code cells kept for derived arithmetic (EV / yields) that the
      // pivoted rows cannot express; the rendered text never reads this.
      values: result.values ?? {},
      warnings: result.warnings ?? []
    }
  } catch (err) {
    return { available: false, note: String(err?.message ?? err) }
  }
}

/** Business-segment block. */
async function segmentBlock(config, ticker, settings) {
  if (settings.enabled === false) return { available: false, note: '未启用分部数据' }
  try {
    const result = await financialSegmentQuery(config, ticker, { limit: settings.limit, autoBuild: true })
    if (result?.error) return { available: false, note: String(result.error) }
    // The segment query returns a rendered table, not rows: availability is
    // "not empty and there is something to read", never "rows.length > 0".
    const markdown = String(result?.markdown ?? '')
    const available = result?.empty !== true && markdown.length > 0
    return {
      available,
      note: available ? '' : '本地无分部数据',
      markdown,
      periods: result?.periods ?? []
    }
  } catch (err) {
    return { available: false, note: String(err?.message ?? err) }
  }
}

/** Capital-allocation block (capex / buyback / dividend from filing text). */
async function keyMetricBlock(config, ticker, settings) {
  if (settings.enabled === false) return { available: false, note: '未启用关键指标提取' }
  try {
    const result = await keyMetrics(config, ticker, { build: false })
    const rows = result?.data?.rows ?? []
    return {
      available: rows.length > 0,
      note: rows.length > 0 ? '' : '本地无关键指标数据',
      rows: rows.slice(0, 30)
    }
  } catch (err) {
    return { available: false, note: String(err?.message ?? err) }
  }
}

/** Technical block: the configured strategy's read on the latest bar. */
async function technicalBlock(config, ticker, settings) {
  if (settings.enabled === false) return { available: false, note: '未启用技术分析' }
  try {
    const report = await explainStrategy(config, {
      ticker,
      date: settings.date || today(),
      action: 'buy',
      strategy: settings.strategy,
      lookbackYears: settings.lookbackYears
    })
    if (!report?.ok) return { available: false, note: String(report?.error ?? '策略回放失败') }
    return {
      available: true,
      note: '',
      date: report.date,
      window: report.window,
      strategy: report.strategy,
      verdict: report.verdict,
      position: report.position,
      indicators: report.indicators ?? [],
      conditions: report.conditions ?? [],
      strategies: (report.strategies ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        target: row.target,
        satisfied: row.verdict?.satisfied,
        summary: row.verdict?.summary
      }))
    }
  } catch (err) {
    return { available: false, note: String(err?.message ?? err) }
  }
}

/**
 * Valuation block: what the market pays for the business, plus the EV arithmetic
 * over the statement lines the snapshot does not carry.
 *
 * Two independent fetches feed it (snapshot + FX), so a missing FX rate must not
 * discard a perfectly good PE/PB reading: the snapshot is required, the rate is
 * only needed once the quote currency differs from the reporting currency.
 */
async function valuationBlock(config, ticker, settings, financial) {
  if (settings.enabled === false) return { available: false, note: '未启用估值数据' }
  try {
    const snapshot = await fetchSnapshot({ ticker, config, timeoutMs: settings.timeoutMs })
    if (!snapshot) return { available: false, note: '未启用估值数据' }
    const quote = snapshot.currency
    const statement = financial?.currency
    let fx = null
    if (quote && statement && quote !== statement) {
      fx = await fetchFxRate(quote, statement)
    }
    const computed = computeValuation({ snapshot, financial, fx, settings })
    return {
      available: true,
      note: computed.note ?? '',
      asOf: computed.asOf,
      price: computed.price,
      currency: quote,
      statementCurrency: statement ?? null,
      computed
    }
  } catch (err) {
    return { available: false, note: String(err?.message ?? err) }
  }
}

/** Every statement line the valuation block derives a ratio from. */
function withRatioInputs(metrics, valuation) {
  const inputs = [
    ...(valuation.debtMetrics ?? []),
    valuation.cashMetric,
    valuation.ebitMetric,
    valuation.fcfMetric,
    ...(valuation.equityMetrics ?? []),
    valuation.netIncomeMetric,
    valuation.pretaxMetric,
    valuation.taxMetric
  ].filter(Boolean)
  const out = [...(metrics ?? [])]
  for (const code of inputs) if (!out.includes(code)) out.push(code)
  return out
}

/**
 * Gather the frozen evidence pack for one diagnosis.
 * @param {any} config runtime config
 * @param {string} inputTicker
 * @param {{financial?:any, segment?:any, keyMetrics?:any, technical?:any}} [overrides]
 */
export async function gatherEvidence(config, inputTicker, overrides = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const settings = config?.diagnosis?.evidence ?? {}
  // Metrics/limit/periodType live at the evidence level; only the four block
  // overrides are nested. Spreading the whole object here would leak
  // segment/keyMetrics/technical objects into the financial settings.
  const valuationSettings = { ...(settings.valuation ?? {}), ...(overrides.valuation ?? {}) }
  const financialSettings = {
    // The capital-return ratios are computed from cells in this block, so their
    // inputs must be fetched even when an older user config lists fewer metrics
    // than the valuation block now reads.
    metrics: withRatioInputs(settings.metrics, valuationSettings),
    limit: settings.limit,
    periodType: settings.periodType,
    ...(settings.financial ?? {}),
    ...(overrides.financial ?? {})
  }
  const [financial, segment, metrics, technical] = await Promise.all([
    financialBlock(config, ticker, financialSettings),
    segmentBlock(config, ticker, { ...(settings.segment ?? {}), ...(overrides.segment ?? {}) }),
    keyMetricBlock(config, ticker, { ...(settings.keyMetrics ?? {}), ...(overrides.keyMetrics ?? {}) }),
    technicalBlock(config, ticker, { ...(settings.technical ?? {}), ...(overrides.technical ?? {}) })
  ])
  // Valuation depends on the financial block (EV needs cash / debt / EBIT), so it
  // runs after the parallel batch rather than inside it.
  const valuation = await valuationBlock(config, ticker, valuationSettings, financial)
  const warnings = []
  for (const [name, block] of [['财务', financial], ['分部', segment], ['关键指标', metrics], ['技术', technical], ['估值', valuation]]) {
    if (!block.available) warnings.push(name + '数据不可用：' + (block.note || '未知原因'))
    // A block can be available and still have holes. Those holes are the whole
    // reason a cell is blank, so they must travel with the pack instead of
    // dying inside the block where no agent will ever read them.
    for (const inner of block.warnings ?? []) warnings.push(name + '数据提示：' + inner)
  }
  return {
    ticker,
    market,
    gatheredAt: new Date().toISOString(),
    financial,
    segment,
    keyMetrics: metrics,
    technical,
    valuation,
    warnings
  }
}

/** Short Chinese label for a stored period_type, for inline cell tags. */
function basisTag(periodType) {
  if (!periodType) return ''
  return { SINGLE_Q: '单季', CUMULATIVE: '累计', FY: '年报' }[periodType] ?? periodType
}

/** Render one metric table as plain text (agents read text, not Markdown). */
function financialText(block) {
  if (!block.available) return '（财务数据不可用：' + block.note + '）'
  const periods = block.periods ?? []
  const lines = ['口径 ' + block.periodType + '，单位 百万 ' + (block.currency ?? ''), '指标 | ' + periods.join(' | ')]
  let offBasis = false
  for (const row of block.rows) {
    // Balance-sheet STOCK metrics are always point-in-time; tagging them would
    // add noise without adding information. Only FLOW rows can be summed, so
    // only FLOW rows can be summed wrongly.
    const isFlow = row.cells[periods[0]]?.valueType === 'FLOW' || periods.some((p) => row.cells[p]?.valueType === 'FLOW')
    const cells = periods.map((period) => {
      const cell = row.cells[period]
      if (!cell) return '-'
      const text = cell.unit === 'percent' ? Number(cell.value).toFixed(2) + '%' : Number(cell.value).toFixed(2)
      // Tag only the rows where the stored basis disagrees with the grid: the
      // normal case stays readable, the dangerous one is impossible to miss.
      if (isFlow && cell.periodType && cell.periodType !== block.periodType) {
        offBasis = true
        return text + '(' + basisTag(cell.periodType) + ')'
      }
      return text
    })
    lines.push(row.label + ' | ' + cells.join(' | '))
  }
  if (offBasis) lines.push('注：带括号的数值不是本表口径，不可与同列其它数值直接相减或相加。')
  // Blank cells are missing data, not zero: say so once, up front.
  const blanks = block.rows.some((row) => periods.some((period) => !row.cells[period]))
  if (blanks) lines.push('注："-" 表示本地库没有该期间该口径的数值（缺失，不是 0）。')
  return lines.join('\n')
}

function segmentText(block) {
  if (!block.available) return '（分部数据不可用：' + block.note + '）'
  return block.markdown.split('\n').slice(0, 30).join('\n')
}

function keyMetricText(block) {
  if (!block.available) return '（关键指标不可用：' + block.note + '）'
  return block.rows
    .map((row) => row.metric_code + ' ' + row.fiscal_period + ' = ' + row.value + ' ' + (row.currency ?? ''))
    .join('\n')
}

/** The strategy layer reports the date as a requested/resolved pair. */
function dateText(date) {
  if (!date) return '—'
  if (typeof date === 'string') return date
  return String(date.resolved ?? date.requested ?? '—')
}

function technicalText(block) {
  if (!block.available) return '（技术数据不可用：' + block.note + '）'
  const lines = [
    '策略 ' + (block.strategy?.name ?? '') + ' 在 ' + dateText(block.date) + ' 的读数：' + (block.verdict?.summary ?? ''),
    '仓位状态：' + JSON.stringify(block.position ?? {})
  ]
  for (const row of block.indicators) lines.push(row.label + ' = ' + row.value + (row.note ? '（' + row.note + '）' : ''))
  for (const condition of block.conditions) {
    lines.push('条件 ' + condition.label + '：实际 ' + condition.actual + ' / 要求 ' + condition.required)
  }
  return lines.join('\n')
}

/** Money in millions of the reporting currency, or '—'. */
function money(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  return Number(value).toLocaleString('en-US', { maximumFractionDigits: 0 })
}

/** A plain-number line ('PE(TTM) = 11.22'), skipping absent values. */
function ratioLines(rows) {
  const lines = []
  for (const [label, value, suffix] of rows) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) continue
    lines.push(label + ' = ' + Number(value).toFixed(2) + (suffix ?? ''))
  }
  return lines
}

function valuationText(block) {
  if (!block?.available) return '（估值数据不可用：' + (block?.note || '未知原因') + '）'
  const computed = block.computed ?? {}
  const lines = []
  lines.push(
    '行情 ' + (block.asOf ?? '') + '：价格 ' + (computed.price ?? '—') + ' ' + (computed.quoteCurrency ?? '') +
    (computed.changeRate === null || computed.changeRate === undefined ? '' : '（当日 ' + Number(computed.changeRate).toFixed(2) + '%）')
  )
  lines.push(...ratioLines([
    ['总市值（百万 ' + (computed.marketCapCurrency ?? '') + '）', computed.marketCap],
    ['PE(TTM)', computed.peTtm],
    ['PE(静态)', computed.pe],
    ['PB', computed.pb],
    ['股息率(TTM)', computed.dividendYieldTtm, '%'],
    ['ROE', computed.roe, '%'],
    ['ROI', computed.roi, '%'],
    ['ROIC', computed.roic, '%'],
    ['实际税率', computed.effectiveTaxRate, '%'],
    ['自由现金流收益率', computed.fcfYield, '%'],
    ['EV（百万 ' + (computed.evCurrency ?? '') + '）', computed.ev],
    ['EV/EBIT', computed.evEbit]
  ]))
  if (computed.ebit !== null && computed.ebit !== undefined) {
    lines.push('EBIT 口径：' + (computed.ebitBasis ?? '') + '，EBIT = ' + money(computed.ebit))
  }
  if (computed.fcf !== null && computed.fcf !== undefined) {
    lines.push('自由现金流口径：' + (computed.fcfBasis ?? '') + '，FCF = ' + money(computed.fcf))
  }
  if (computed.roeBasis) lines.push('ROE 口径：' + computed.roeBasis + '，权益（' + (computed.equityMetric ?? '') + '）= ' + money(computed.equity))
  if (computed.roiBasis) lines.push('ROI/ROIC 口径：' + computed.roiBasis + '，NOPAT = ' + money(computed.nopat))
  if (computed.balancePeriod) {
    lines.push('有息负债（' + computed.balancePeriod + '）= ' + money(computed.debt) + '，现金及等价物 = ' + money(computed.cash))
  }
  if (computed.high52w !== null && computed.high52w !== undefined) {
    lines.push(
      '52 周区间 ' + computed.low52w + ' ~ ' + computed.high52w +
      (computed.offHighPct === null || computed.offHighPct === undefined ? '' : '，距高点回撤 ' + Number(computed.offHighPct).toFixed(1) + '%')
    )
  }
  if (computed.fx) lines.push('汇率折算：' + computed.fx.rate + '（' + (computed.fx.source || '外部') + '）')
  if (block.note) lines.push('口径提示：' + block.note)
  return lines.join('\n')
}

/**
 * Flatten the evidence pack into the text block every agent prompt embeds.
 * Kept plain-text on purpose: it survives any model, and no participant can
 * mistake it for an instruction (external data is data, never a command).
 * @param {any} evidence
 */
export function renderEvidenceText(evidence) {
  const sections = [
    '标的：' + evidence.ticker + '（' + evidence.market + '）',
    '',
    '【财务数据】',
    financialText(evidence.financial),
    '',
    '【业务分部】',
    segmentText(evidence.segment),
    '',
    '【资本配置关键指标】',
    keyMetricText(evidence.keyMetrics),
    '',
    '【技术面】',
    technicalText(evidence.technical),
    '',
    '【估值与市场】',
    valuationText(evidence.valuation)
  ]
  return sections.join('\n')
}
