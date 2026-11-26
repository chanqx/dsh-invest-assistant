/**
 * Ingestion orchestration (design.md M3): fetch -> map -> full refresh -> audit row.
 * Segment extraction and keyword supplements are best-effort and never fail the build.
 * @module lib/processing/ingest
 */
import path from 'node:path'
import fs from 'node:fs'
import { mapStatements } from './mapper.js'
import { fetchStatements } from '../acquisition/source.js'
import { loadExtractionConfig } from '../core/config.js'
import { Store } from '../store/db.js'
import { filingDir, normalizeTicker, periodSortKey } from '../core/util.js'

/**
 * @param {import('../core/config.js').InvestConfig} config
 * @param {string} inputTicker
 * @param {{periods?:number, withSegments?:boolean, withKeyword?:boolean, store?:Store}} [options]
 * @returns {Promise<{ticker:string, market:string, success:boolean, message:string, periodCount:number, metricCount:number, warnings:string[]}>}
 */
export async function build(config, inputTicker, options = {}) {
  const { ticker, market } = normalizeTicker(inputTicker)
  // Warnings describe this build only; never inherit a previous run's messages.
  const warnings = []
  const store = options.store ?? new Store(config.paths.db)
  const ownStore = !options.store
  const periodsRequested = options.periods ?? config.query.maxPeriods ?? 16
  try {
    const fetched = await fetchStatements({ ticker, periods: periodsRequested, config, force: options.force === true })
    const existing = store.getCompany(ticker)
    const mapped = mapStatements(fetched.data, {
      fieldMapping: config.fieldMapping,
      market: fetched.data.market ?? market,
      ticker,
      fyEndMonth: existing?.fy_end_month ?? undefined,
      applyDerived: true,
    })
    warnings.push(...mapped.warnings)
    const currency = mapped.currency ?? fetched.data.currency ?? null

    store.upsertCompany({
      ticker,
      market,
      name: fetched.data.name ?? existing?.name ?? null,
      currency,
      fy_end_month: mapped.fyEndMonth,
    })
    store.replaceMetricValues(ticker, mapped.rows)

    const periodCount = new Set(mapped.rows.map((r) => r.fiscal_period)).size
    const metricCount = mapped.rows.length

    if (options.withSegments !== false) {
      const segmentResult = await bestEffortSegments(config, ticker, store)
      warnings.push(...segmentResult.warnings)
    }
    if (options.withKeyword === true) {
      try {
        const { supplementKeywords } = await import('../services/qa.js')
        const kw = await supplementKeywords(config, ticker, store)
        warnings.push(...kw.warnings)
      } catch (err) {
        warnings.push(`关键字补充提取失败: ${String(err?.message ?? err)}`)
      }
    }

    const batchStatus = 'SUCCESS'
    store.insertBatch({
      ticker,
      source: fetched.provider.toUpperCase(),
      status: batchStatus,
      periods: [...new Set(mapped.rows.map((r) => r.fiscal_period))].sort((a, b) => periodSortKey(a, mapped.fyEndMonth) - periodSortKey(b, mapped.fyEndMonth)).join(','),
      report: JSON.stringify({ provider: fetched.provider, fixture: fetched.path ?? null, warnings, periodCount, metricCount }),
    })

    const message = `${ticker} (${market})：${periodCount} 期，${metricCount} 个指标值，币种 ${currency ?? '未知'}，财年结束月 ${mapped.fyEndMonth}`
    return { ticker, market, success: true, message, periodCount, metricCount, warnings }
  } catch (err) {
    const msg = String(err?.message ?? err)
    warnings.push(msg)
    try {
      store.insertBatch({ ticker, source: 'BUILD', status: 'FAILED', report: JSON.stringify({ error: msg, warnings }) })
    } catch {
      // ignore audit failures
    }
    return { ticker, market, success: false, message: `${ticker} 采集失败: ${msg}`, periodCount: 0, metricCount: 0, warnings }
  } finally {
    if (ownStore) store.close()
  }
}

/**
 * Query-time auto backfill: build once when the local store has too few periods.
 * @param {import('../core/config.js').InvestConfig} config
 * @param {string} ticker
 * @param {Store} store
 */
export async function ensureBackfill(config, ticker, store) {
  const threshold = config.query.autoBackfillThreshold ?? 4
  const count = store.countDistinctPeriods(ticker)
  if (count >= threshold) return { backfilled: false, periodCount: count, warnings: [] }
  const result = await build(config, ticker, { store, withSegments: false })
  return { backfilled: result.success, periodCount: result.periodCount, warnings: result.warnings, result }
}

/**
 * @param {import('../core/config.js').InvestConfig} config
 * @param {string} ticker
 * @param {Store} store
 */
async function bestEffortSegments(config, ticker, store) {
  const warnings = []
  try {
    const extractionConfig = loadExtractionConfig(config, ticker)
    if (!extractionConfig) return { warnings }
    const files = listFilingFiles(config, ticker)
    if (files.length === 0) {
      warnings.push(`分部提取跳过：${filingDir(config.paths, ticker)} 下没有 ${ticker} 的财报文件`)
      return { warnings }
    }
    // When a TXT sidecar exists the PDF is redundant: segment extraction reads the
    // flattened text and the PDF would only produce a "PDF 抽取不可用" warning.
    const txtStems = new Set(files.filter((f) => /\.txt$/i.test(f)).map((f) => path.basename(f).replace(/\.txt$/i, '')))
    const usable = files.filter((f) => !/\.pdf$/i.test(f) || !txtStems.has(path.basename(f).replace(/\.pdf$/i, '')))
    if (usable.length === 0) return { warnings }
    const { ingestSegments } = await import('../segment/segment.js')
    const result = await ingestSegments({ config, ticker, files: usable, store })
    warnings.push(...(result.warnings ?? []))
  } catch (err) {
    warnings.push(`分部提取失败（不阻断主流程）: ${String(err?.message ?? err)}`)
  }
  return { warnings }
}

/** List filing files for a ticker under the market directory. @param {import('../core/config.js').InvestConfig} config @param {string} ticker */
export function listFilingFiles(config, ticker) {
  const { market } = normalizeTicker(ticker)
  const dir = filingDir(config.paths, ticker)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => /\.(pdf|html?|txt)$/i.test(name))
    .map((name) => path.join(dir, name))
}
