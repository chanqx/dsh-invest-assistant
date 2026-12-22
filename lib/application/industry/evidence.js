/**
 * L2 industry-analysis: evidence gathering.
 *
 * Like the diagnosis council, every participant argues from one frozen pack:
 * the industry's own configuration (scope, data anchors, method hints) plus the
 * same three structured blocks for every member company. Industry-level metrics
 * such as concentration or price anchors are declared in the config; this layer
 * does not crawl the web — roles gap-fill with cited public data and the
 * auditor verifies it. Each block degrades to `available: false` with a note.
 * @module lib/application/industry/evidence
 */
import { financialDataQuery } from '../query.js'
import { financialSegmentQuery } from '../../domain/segment/service.js'
import { keyMetrics } from '../keyMetrics.js'
import { normalizeTicker } from '../../infra/base/util.js'
import { readIndustryGuidance } from '../../infra/base/config.js'
import { splitPersonaDimensions } from '../diagnosis/roles.js'
import { gatherWebEvidence, webEvidenceText } from './webEvidence.js'

/** Financial metric codes a company block falls back to when the industry config names none. */
const DEFAULT_METRICS = [
  'REVENUE',
  'GROSS_PROFIT',
  'OPERATING_INCOME',
  'NET_INCOME',
  'OPERATING_CF',
  'CAPEX',
  'FREE_CASH_FLOW',
  'TOTAL_ASSETS',
  'TOTAL_LIABILITIES',
  'TOTAL_EQUITY',
  'GROSS_MARGIN',
  'OPERATING_MARGIN',
  'NET_MARGIN',
  'ROE',
  'SHORT_TERM_BORROWING',
  'LONG_TERM_BORROWING'
]

/** Company blocks gathered concurrently; keeps a large watch-list bounded. */
const DEFAULT_TICKER_LIMIT = 12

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

/** Financial statements block for one company. */
async function financialBlock(config, ticker, settings) {
  try {
    const result = await financialDataQuery(config, ticker, {
      metrics: settings.metrics?.length ? settings.metrics : DEFAULT_METRICS,
      limit: settings.limit ?? 8,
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
      rows
    }
  } catch (err) {
    return { available: false, note: String(err?.message ?? err) }
  }
}

/** Business-segment block for one company. */
async function segmentBlock(config, ticker, settings) {
  if (settings.enabled === false) return { available: false, note: '未启用分部数据' }
  try {
    const result = await financialSegmentQuery(config, ticker, { limit: settings.limit ?? 4, autoBuild: true })
    if (result?.error) return { available: false, note: String(result.error) }
    const markdown = String(result?.markdown ?? '')
    const available = result?.empty !== true && markdown.length > 0
    return { available, note: available ? '' : '本地无分部数据', markdown, periods: result?.periods ?? [] }
  } catch (err) {
    return { available: false, note: String(err?.message ?? err) }
  }
}

/** Filing-text key-metric block (capex, buy-backs, dividends) for one company. */
async function keyMetricBlock(config, ticker, settings) {
  if (settings.enabled === false) return { available: false, note: '未启用关键指标提取' }
  try {
    const result = await keyMetrics(config, ticker, { build: false })
    const rows = result?.data?.rows ?? []
    return { available: rows.length > 0, note: rows.length > 0 ? '' : '本地无关键指标数据', rows: rows.slice(0, 24) }
  } catch (err) {
    return { available: false, note: String(err?.message ?? err) }
  }
}

/** Strip the `id/source` bookkeeping before the industry config enters the prompt. */
function publicIndustry(industryCfg) {
  return {
    id: industryCfg.id,
    name: industryCfg.name ?? industryCfg.id,
    market: industryCfg.market ?? '',
    scope: industryCfg.scope ?? {},
    dataAnchors: industryCfg.dataAnchors ?? {},
    profitFunction: industryCfg.profitFunction ?? '',
    moatChecks: Array.isArray(industryCfg.moatChecks) ? industryCfg.moatChecks : [],
    sensitivity: Array.isArray(industryCfg.sensitivity) ? industryCfg.sensitivity : [],
    webQueries: Array.isArray(industryCfg.webQueries) ? industryCfg.webQueries : [],
    outputTables: industryCfg.outputTables
  }
}

/**
 * Freeze the evidence pack for one industry run.
 * @param {any} config runtime config
 * @param {any} industryCfg loaded per-industry config
 * @param {{tickers?:string[], web?:any, signal?:AbortSignal, webSettings?:any}} [options]
 */
export async function gatherIndustryEvidence(config, industryCfg, options = {}) {
  const settings = config?.industry?.evidence ?? {}
  const warnings = []
  const rawTickers = options.tickers?.length ? options.tickers : (industryCfg.tickers ?? [])
  const seen = new Set()
  const tickers = []
  const markets = new Map()
  for (const raw of rawTickers) {
    try {
      const { ticker, market } = normalizeTicker(raw)
      if (seen.has(ticker)) continue
      seen.add(ticker)
      tickers.push(ticker)
      markets.set(ticker, market)
    } catch (err) {
      warnings.push('成员代码无效：' + raw + '（' + String(err?.message ?? err) + '）')
    }
  }
  const limited = tickers.slice(0, DEFAULT_TICKER_LIMIT)
  if (tickers.length > limited.length) warnings.push('成员公司超过 ' + DEFAULT_TICKER_LIMIT + ' 家，仅取前 ' + DEFAULT_TICKER_LIMIT + ' 家')
  if (limited.length === 0) warnings.push('该行业没有配置对标公司（tickers 为空）')

  const guidanceRead = readIndustryGuidance(config, industryCfg.id)
  const guidance = guidanceRead ? splitPersonaDimensions(guidanceRead.text) : { text: '', dimensions: [] }

  // Centralized web gap-fill: one bounded search pass for the whole run, frozen
  // into the pack. Members (especially the inline executor) read it instead of
  // each fetching the web themselves. Off when webGapFill is disabled.
  const webBlock = config?.industry?.webGapFill === true
    ? await gatherWebEvidence(config, industryCfg, {
        web: options.web,
        signal: options.signal,
        settings: options.webSettings ?? config?.industry?.webEvidence ?? {}
      })
    : { available: false, note: '联网补齐未启用', sources: [], cached: false, warnings: [] }
  warnings.push(...(webBlock.warnings ?? []))

  const segmentSettings = settings.segment ?? {}
  const keyMetricSettings = settings.keyMetrics ?? {}
  const companies = await Promise.all(limited.map(async (ticker) => {
    const [financial, segment, keyMetricsBlock] = await Promise.all([
      financialBlock(config, ticker, settings),
      segmentBlock(config, ticker, segmentSettings),
      keyMetricBlock(config, ticker, keyMetricSettings)
    ])
    return { ticker, market: markets.get(ticker) ?? '', financial, segment, keyMetrics: keyMetricsBlock }
  }))

  return {
    industry: publicIndustry(industryCfg),
    guidance: { text: guidance.text, dimensions: guidance.dimensions ?? [] },
    webEvidence: webBlock,
    tickers: limited,
    companies,
    gatheredAt: new Date().toISOString(),
    warnings
  }
}

/** Explain a stored basis tag in Chinese. */
function basisTag(periodType) {
  if (!periodType) return ''
  return { SINGLE_Q: '单季', CUMULATIVE: '累计', FY: '年报' }[periodType] ?? periodType
}

/** Render one company's financial table as plain text (agents read text, not Markdown). */
function financialText(block) {
  if (!block?.available) return '（财务数据不可用：' + (block?.note ?? '无数据') + '）'
  const periods = block.periods ?? []
  const lines = ['口径 ' + block.periodType + '，单位 百万 ' + (block.currency ?? ''), '指标 | ' + periods.join(' | ')]
  let offBasis = false
  for (const row of block.rows ?? []) {
    const isFlow = row.cells[periods[0]]?.valueType === 'FLOW' || periods.some((p) => row.cells[p]?.valueType === 'FLOW')
    const cells = periods.map((period) => {
      const cell = row.cells[period]
      if (!cell) return '-'
      const text = cell.unit === 'percent' ? Number(cell.value).toFixed(2) + '%' : Number(cell.value).toFixed(2)
      if (isFlow && cell.periodType && cell.periodType !== block.periodType) {
        offBasis = true
        return text + '(' + basisTag(cell.periodType) + ')'
      }
      return text
    })
    lines.push(row.label + ' | ' + cells.join(' | '))
  }
  if (offBasis) lines.push('注：带括号的数值不是本表口径，不可与同列其它数值直接相减或相加。')
  const blanks = (block.rows ?? []).some((row) => periods.some((period) => !row.cells[period]))
  if (blanks) lines.push('注："-" 表示本地库没有该期间该口径的数值（缺失，不是 0）。')
  return lines.join('\n')
}

/** Segment markdown, capped like the diagnosis pack. */
function segmentText(block) {
  if (!block?.available) return '（分部数据不可用：' + (block?.note ?? '无数据') + '）'
  return String(block.markdown ?? '').split('\n').slice(0, 30).join('\n')
}

/** Key-metric rows as plain lines. */
function keyMetricText(block) {
  if (!block?.available) return '（关键指标不可用：' + (block?.note ?? '无数据') + '）'
  return (block.rows ?? [])
    .map((row) => row.metric_code + ' ' + row.fiscal_period + ' = ' + row.value + ' ' + (row.currency ?? ''))
    .join('\n')
}

/** Render the industry's own configuration block. */
function industryProfileText(industry, guidance) {
  const scope = industry?.scope ?? {}
  const lines = ['行业：' + (industry?.name ?? industry?.id ?? '') + '（' + (industry?.id ?? '') + '）' + (industry?.market ? ' · 市场 ' + industry.market : '')]
  if (scope.units) lines.push('计量单位：' + scope.units)
  if (Array.isArray(scope.metrics) && scope.metrics.length) {
    lines.push('口径边界（测算前先核对）：')
    for (const item of scope.metrics) lines.push('- ' + String(item))
  }
  for (const item of scope.exclusions ?? []) lines.push('- 口径互斥：' + String(item))
  if (industry?.profitFunction) lines.push('利润函数（行业等价恒等式）：' + String(industry.profitFunction))
  const anchors = industry?.dataAnchors ?? {}
  const anchorKeys = Object.keys(anchors)
  if (anchorKeys.length) {
    lines.push('数据锚（优先取数方向，数值一律以证据包或联网核实后的来源为准）：')
    for (const key of anchorKeys) {
      const value = anchors[key]
      if (value && typeof value === 'object') {
        lines.push('- ' + key + '：' + [value.label, value.source, value.hint].filter(Boolean).join(' · '))
      } else {
        lines.push('- ' + key + '：' + String(value))
      }
    }
  }
  for (const item of industry?.moatChecks ?? []) lines.push('- 护城河核验：' + String(item))
  for (const item of industry?.sensitivity ?? []) lines.push('- 敏感性/失效情景：' + String(item))
  const queries = industry?.webQueries ?? []
  if (queries.length) {
    lines.push('联网补齐检索锚（证据包缺失时按此检索，务必标注来源）：')
    for (const query of queries) lines.push('- [' + (query.id ?? '') + '] ' + (query.query ?? '') + (query.expected ? '（期望：' + query.expected + '）' : ''))
  }
  const dimensions = guidance?.dimensions ?? []
  if (dimensions.length) {
    lines.push('行业分析维度（各角色在各自模块范围内覆盖）：')
    for (const dimension of dimensions) lines.push('- ' + dimension.name + (dimension.hint ? '：' + dimension.hint : ''))
  }
  if (guidance?.text) lines.push('', '【行业分析指引】', String(guidance.text))
  return lines.join('\n')
}

/**
 * Render the frozen pack as text; every prompt embeds this same string.
 * @param {any} evidence
 */
export function renderIndustryEvidenceText(evidence) {
  const lines = [
    '【行业配置与口径】',
    industryProfileText(evidence.industry, evidence.guidance),
    '',
    '【联网补齐证据】',
    webEvidenceText(evidence.webEvidence),
    '',
    '【成员公司数量】' + (evidence.companies ?? []).length + ' 家 · 采集于 ' + String(evidence.gatheredAt ?? '')
  ]
  for (const company of evidence.companies ?? []) {
    lines.push(
      '',
      '【公司 ' + company.ticker + (company.market ? '（' + company.market + '）' : '') + '】',
      '财务数据：',
      financialText(company.financial),
      '业务分部：',
      segmentText(company.segment),
      '资本配置关键指标：',
      keyMetricText(company.keyMetrics)
    )
  }
  if (evidence.warnings?.length) {
    lines.push('', '【数据提示】')
    for (const warning of evidence.warnings) lines.push('- ' + warning)
  }
  return lines.join('\n')
}
