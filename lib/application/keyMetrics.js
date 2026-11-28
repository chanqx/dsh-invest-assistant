/**
 * L2 key-metric extraction: business sequencing around the keywordMetrics domain
 * service. The domain extracts one value per metric from filing text; this layer
 * decides what to build, ensures filings exist, and renders the dossier view.
 * @module lib/application/keyMetrics
 */
import { normalizeTicker } from '../infra/base/util.js'
import { build as buildKeyMetrics, forceBuild as forceBuildKeyMetrics, query as queryKeyMetrics } from '../domain/keywordMetrics/service.js'

/** Human label for a metric code, preferring the catalog over raw codes. */
function labelOf(config, code) {
  return config.catalog?.get?.(code)?.name_cn ?? code
}

/** Markdown table of extracted rows grouped by metric. */
function renderRows(config, ticker, rows, targets) {
  const lines = ['## ' + ticker + ' 关键指标（非三大表口径）', '']
  if (rows.length === 0) {
    lines.push('本地暂无关键指标数据，可先执行构建（build=true）。')
    return lines.join('\n')
  }
  lines.push('| 指标 | 期间 | 数值（百万） | 来源 | 置信度 | 文件 |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const row of rows) {
    lines.push('| ' + labelOf(config, row.metric_code) + ' | ' + row.fiscal_period + ' | ' + row.value + ' | ' + row.source + ' | ' + (row.confidence ?? '') + ' | ' + (row.document_id ?? '') + ' |')
  }
  const missing = targets.filter((target) => !rows.some((row) => row.metric_code === target.code)).map((target) => target.code)
  if (missing.length > 0) lines.push('', '未提取到：' + missing.map((code) => labelOf(config, code)).join('、'))
  return lines.join('\n')
}

/**
 * Query stored key metrics, optionally building them first.
 * @param {any} config
 * @param {string} inputTicker
 * @param {{codes?:string[], build?:boolean, force?:boolean, download?:boolean, store?:any}} [options]
 */
export async function keyMetrics(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  const codes = Array.isArray(options.codes) && options.codes.length > 0 ? options.codes : undefined
  if (options.build === true) {
    const built = options.force === true
      ? await forceBuildKeyMetrics(config, ticker, { codes, download: options.download, store: options.store })
      : await buildKeyMetrics(config, ticker, { codes, download: options.download, store: options.store })
    if (!built.success && built.rows.length === 0) {
      return { ok: false, ticker, market, error: built.message, data: built }
    }
    const snapshot = queryKeyMetrics(config, ticker, { codes, store: options.store })
    return {
      ok: true,
      ticker,
      market,
      built,
      data: snapshot,
      report: renderRows(config, ticker, snapshot.rows, snapshot.targets),
    }
  }
  const snapshot = queryKeyMetrics(config, ticker, { codes, store: options.store })
  return {
    ok: true,
    ticker,
    market,
    data: snapshot,
    report: renderRows(config, ticker, snapshot.rows, snapshot.targets),
  }
}

/** Force build wrapper, mirroring the other application entry points. */
export async function forceKeyMetrics(config, inputTicker, options = {}) {
  return keyMetrics(config, inputTicker, { ...options, build: true, force: true })
}
