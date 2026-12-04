/**
 * SQLite storage implementation. Uses the built-in node:sqlite module.
 * All writes are idempotent upserts; a full statement refresh deletes the
 * company's API/derived rows before re-inserting them.
 *
 * This is the default {@link import('./store.js').SqliteStore} implementation,
 * selected by config.storage.medium === 'sqlite'.
 * @module lib/infra/db/sqlite
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sqliteDdl } from './schema.js'

const DDL = sqliteDdl()

/** WHERE clause shared by K-line reads: ticker plus the optional ktype / autype / date window. */
function klineWhere(ticker, filter = {}) {
  const clauses = ['ticker = ?']
  const args = [ticker]
  if (filter.ktype) {
    clauses.push('ktype = ?')
    args.push(filter.ktype)
  }
  if (filter.autype) {
    clauses.push('autype = ?')
    args.push(filter.autype)
  }
  if (filter.start) {
    clauses.push('trade_date >= ?')
    args.push(filter.start)
  }
  if (filter.end) {
    clauses.push('trade_date <= ?')
    args.push(filter.end)
  }
  return { where: clauses.join(' AND '), args }
}

/** Parameter tuple of one fin_kline row for the shared upsert. */
function klineParams(ticker, market, ktype, autype, b) {
  return [
    ticker,
    market,
    ktype,
    autype,
    b.timeKey,
    b.date,
    b.open,
    b.high,
    b.low,
    b.close,
    b.volume ?? null,
    b.turnover ?? null,
    b.changeRate ?? null,
    b.lastClose ?? null,
    b.source ?? 'futu'
  ]
}

/** Parameter tuple of one fin_backtest_run row for the shared upsert. */
function backtestParams(r) {
  return [
    r.runId,
    r.ticker,
    r.market,
    r.strategy,
    r.ktype,
    r.autype,
    r.startDate,
    r.endDate,
    r.capital,
    r.paramsJson,
    r.paramsHash,
    r.dataHash,
    r.engineVersion,
    r.status ?? 'ok',
    r.metricsJson ?? null,
    r.equityJson ?? null,
    r.tradesJson ?? null,
    r.warningsJson ?? null
  ]
}

/**
 * Sources a statement refresh owns: every statement provider plus the values
 * derived from them. Other sources (keyword, segment, news) survive a rebuild.
 * @type {string[]}
 */
export const STATEMENT_SOURCES = ['FUTU_API', 'EASTMONEY', 'DERIVED']

/** @typedef {{ticker:string, fiscal_period:string, period_type:string, metric_code:string, value:number|null, yoy?:number|null, qoq?:number|null, currency?:string|null, unit?:string, source:string, confidence?:number|null, document_id?:string|null}} MetricRow */

export class SqliteStore {
  /** @param {string} dbPath */
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    this.dbPath = dbPath
    this.db = new DatabaseSync(dbPath)
    // busy_timeout first: it is what turns a concurrent writer into a wait instead
    // of an immediate "database is locked" (parallel test files share one fin.db).
    this.db.exec('PRAGMA busy_timeout = 15000;')
    // Switching the journal mode needs an exclusive handle, so it can still lose a
    // race against another connection that is opening the same file at the same
    // moment. That is harmless: the mode is a persistent property of the database,
    // so whoever wins has already put the file in WAL.
    try {
      this.db.exec('PRAGMA journal_mode = WAL;')
    } catch {
      // keep whatever mode the file already has
    }
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec(DDL)
    this.db.exec(DDL)
  }

  close() {
    try {
      this.db.close()
    } catch {
      // already closed
    }
  }

  /** @param {{ticker:string, market:string, name?:string|null, currency?:string|null, fy_end_month?:number|null}} c */
  upsertCompany(c) {
    this.db
      .prepare(
        `INSERT INTO fin_company (ticker, market, name, currency, fy_end_month, updated_at)
                VALUES (?, ?, ?, ?, ?, datetime('now'))
                ON CONFLICT(ticker) DO UPDATE SET
                  market=excluded.market,
                  name=COALESCE(excluded.name, fin_company.name),
                  currency=COALESCE(excluded.currency, fin_company.currency),
                  fy_end_month=COALESCE(excluded.fy_end_month, fin_company.fy_end_month),
                  updated_at=datetime('now')`
      )
      .run(c.ticker, c.market, c.name ?? null, c.currency ?? null, c.fy_end_month ?? 12)
  }

  /** @param {string} ticker */
  getCompany(ticker) {
    return this.db.prepare('SELECT * FROM fin_company WHERE ticker = ?').get(ticker) ?? null
  }

  /** @param {string} ticker */
  listCompanies() {
    return this.db.prepare('SELECT * FROM fin_company ORDER BY ticker').all()
  }

  /**
   * Full statement refresh. Deletes the rows of the statement providers plus
   * their derived values (other sources are preserved), then inserts every row
   * in one transaction.
   * @param {string} ticker
   * @param {MetricRow[]} rows
   * @param {{allSources?: boolean, sources?: string[]}} [options]
   */
  replaceMetricValues(ticker, rows, options = {}) {
    const sources = options.sources ?? STATEMENT_SOURCES
    const del = options.allSources
      ? this.db.prepare('DELETE FROM fin_metric_value WHERE ticker = ?')
      : this.db.prepare(
          `DELETE FROM fin_metric_value WHERE ticker = ? AND source IN (${sources.map(() => '?').join(',')})`
        )
    const ins = this.db.prepare(`INSERT INTO fin_metric_value
      (ticker, fiscal_period, period_type, metric_code, value, yoy, qoq, currency, unit, source, confidence, document_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticker, fiscal_period, period_type, metric_code, source) DO UPDATE SET
        value=excluded.value, yoy=excluded.yoy, qoq=excluded.qoq, currency=excluded.currency,
        unit=excluded.unit, confidence=excluded.confidence, document_id=excluded.document_id,
        updated_at=datetime('now')`)
    this.transaction(() => {
      del.run(ticker, ...(options.allSources ? [] : sources))
      for (const r of rows) {
        ins.run(
          ticker,
          r.fiscal_period,
          r.period_type,
          r.metric_code,
          r.value ?? null,
          r.yoy ?? null,
          r.qoq ?? null,
          r.currency ?? null,
          r.unit ?? 'million',
          r.source,
          r.confidence ?? null,
          r.document_id ?? null
        )
      }
    })
  }

  /**
   * Delete matching metric rows (used to retire superseded data, e.g. legacy
   * annual KEYWORD shareholder returns once quarterly corporate-action rows
   * exist for the same codes).
   * @param {string} ticker
   * @param {{metricCodes?: string[], sources?: string[], periods?: string[], excludePeriods?: string[]}} [filter]
   * @returns {number} rows removed
   */
  deleteMetricValues(ticker, filter = {}) {
    const clauses = ['ticker = ?']
    const args = [ticker]
    if (filter.metricCodes?.length) {
      clauses.push(`metric_code IN (${filter.metricCodes.map(() => '?').join(',')})`)
      args.push(...filter.metricCodes)
    }
    if (filter.sources?.length) {
      clauses.push(`source IN (${filter.sources.map(() => '?').join(',')})`)
      args.push(...filter.sources)
    }
    if (filter.periods?.length) {
      clauses.push(`fiscal_period IN (${filter.periods.map(() => '?').join(',')})`)
      args.push(...filter.periods)
    }
    if (filter.excludePeriods?.length) {
      clauses.push(`fiscal_period NOT IN (${filter.excludePeriods.map(() => '?').join(',')})`)
      args.push(...filter.excludePeriods)
    }
    const res = this.db.prepare(`DELETE FROM fin_metric_value WHERE ${clauses.join(' AND ')}`).run(...args)
    return Number(res.changes ?? 0)
  }

  /** @param {string} ticker @param {MetricRow} r */
  upsertMetricValue(ticker, r) {
    this.db
      .prepare(
        `INSERT INTO fin_metric_value
        (ticker, fiscal_period, period_type, metric_code, value, yoy, qoq, currency, unit, source, confidence, document_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ticker, fiscal_period, period_type, metric_code, source) DO UPDATE SET
          value=excluded.value, yoy=excluded.yoy, qoq=excluded.qoq, currency=excluded.currency,
          unit=excluded.unit, confidence=excluded.confidence, document_id=excluded.document_id,
          updated_at=datetime('now')`
      )
      .run(
        ticker,
        r.fiscal_period,
        r.period_type,
        r.metric_code,
        r.value ?? null,
        r.yoy ?? null,
        r.qoq ?? null,
        r.currency ?? null,
        r.unit ?? 'million',
        r.source,
        r.confidence ?? null,
        r.document_id ?? null
      )
  }

  /**
   * @param {string} ticker
   * @param {{periodType?: string, source?: string, metricCodes?: string[]}} [filter]
   * @returns {MetricRow[]}
   */
  listMetricValues(ticker, filter = {}) {
    const clauses = ['ticker = ?']
    const args = [ticker]
    if (filter.periodType) {
      clauses.push('period_type = ?')
      args.push(filter.periodType)
    }
    if (filter.source) {
      clauses.push('source = ?')
      args.push(filter.source)
    }
    if (filter.metricCodes?.length) {
      clauses.push(`metric_code IN (${filter.metricCodes.map(() => '?').join(',')})`)
      args.push(...filter.metricCodes)
    }
    const rows = this.db
      .prepare(
        `SELECT ticker, fiscal_period, period_type, metric_code, value, yoy, qoq, currency, unit, source, confidence, document_id
      FROM fin_metric_value WHERE ${clauses.join(' AND ')}`
      )
      .all(...args)
    return rows.map((r) => ({
      ...r,
      value: r.value === null ? null : Number(r.value),
      yoy: r.yoy === null ? null : Number(r.yoy),
      qoq: r.qoq === null ? null : Number(r.qoq)
    }))
  }

  /** Distinct stored periods for a ticker (optionally by type). @param {string} ticker @param {string} [periodType] */
  listPeriods(ticker, periodType) {
    const rows = periodType
      ? this.db
          .prepare('SELECT DISTINCT fiscal_period FROM fin_metric_value WHERE ticker = ? AND period_type = ?')
          .all(ticker, periodType)
      : this.db.prepare('SELECT DISTINCT fiscal_period FROM fin_metric_value WHERE ticker = ?').all(ticker)
    return rows.map((r) => r.fiscal_period)
  }

  /** @param {string} ticker */
  countMetricValues(ticker) {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM fin_metric_value WHERE ticker = ?').get(ticker)?.n ?? 0)
  }

  /** @param {string} ticker */
  countDistinctPeriods(ticker) {
    return Number(
      this.db.prepare('SELECT COUNT(DISTINCT fiscal_period) AS n FROM fin_metric_value WHERE ticker = ?').get(ticker)
        ?.n ?? 0
    )
  }

  /** @param {{ticker:string, segmentCode?:string, segment_code?:string, segmentName?:string|null, segment_name?:string|null, parentCode?:string|null, parent_code?:string|null, level?:number, sort_order?:number}} s */
  upsertSegment(s) {
    const code = s.segmentCode ?? s.segment_code
    if (!code) throw new Error('segment upsert requires segmentCode')
    this.db
      .prepare(
        `INSERT INTO fin_segment (ticker, segment_code, segment_name, parent_code, level, sort_order, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(ticker, segment_code) DO UPDATE SET
          segment_name=COALESCE(excluded.segment_name, fin_segment.segment_name),
          parent_code=COALESCE(excluded.parent_code, fin_segment.parent_code),
          level=excluded.level,
          sort_order=CASE WHEN fin_segment.sort_order = 0 THEN excluded.sort_order ELSE fin_segment.sort_order END,
          updated_at=datetime('now')`
      )
      .run(
        s.ticker,
        code,
        s.segmentName ?? s.segment_name ?? null,
        s.parentCode ?? s.parent_code ?? null,
        s.level ?? 1,
        s.sort_order ?? 0
      )
  }

  /** @param {string} ticker @returns {Array<{segment_code:string, segment_name:string, parent_code:string|null, level:number, sort_order:number}>} */
  listSegments(ticker) {
    return this.db.prepare('SELECT * FROM fin_segment WHERE ticker = ? ORDER BY sort_order, id').all(ticker)
  }

  /** @param {string} ticker @param {Array<{fiscal_period:string, segment_code:string, metric_code:string, value:number|null, yoy?:number|null, currency?:string|null, unit?:string, confidence?:number|null, document_id?:string|null}>} rows */
  upsertSegmentValues(ticker, rows) {
    const stmt = this.db.prepare(`INSERT INTO fin_segment_value
      (ticker, fiscal_period, segment_code, metric_code, value, yoy, currency, unit, source, confidence, document_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(ticker, fiscal_period, segment_code, metric_code) DO UPDATE SET
        value=excluded.value, yoy=excluded.yoy, currency=excluded.currency, unit=excluded.unit,
        source=excluded.source, confidence=excluded.confidence, document_id=excluded.document_id,
        updated_at=datetime('now')`)
    this.transaction(() => {
      for (const r of rows) {
        stmt.run(
          ticker,
          r.fiscal_period,
          r.segment_code,
          r.metric_code,
          r.value ?? null,
          r.yoy ?? null,
          r.currency ?? null,
          r.unit ?? 'million',
          r.source ?? 'SEGMENT_PARSE',
          r.confidence ?? null,
          r.document_id ?? null
        )
      }
    })
  }

  /** Delete all segment definitions and values for a ticker (full refresh). @param {string} ticker */
  deleteSegmentsByTicker(ticker) {
    this.db.prepare('DELETE FROM fin_segment_value WHERE ticker = ?').run(ticker)
    this.db.prepare('DELETE FROM fin_segment WHERE ticker = ?').run(ticker)
  }

  /** @param {string} ticker @param {string[]} periods @returns {Array<any>} */
  listSegmentValues(ticker, periods) {
    let sql = 'SELECT * FROM fin_segment_value WHERE ticker = ?'
    const args = [ticker]
    if (periods?.length) {
      sql += ` AND fiscal_period IN (${periods.map(() => '?').join(',')})`
      args.push(...periods)
    }
    sql += ' ORDER BY fiscal_period DESC, segment_code, metric_code'
    return this.db.prepare(sql).all(...args)
  }

  /** @param {{ticker:string, source:string, status:string, periods?:string, report?:string}} b */
  insertBatch(b) {
    this.db
      .prepare('INSERT INTO fin_ingest_batch (ticker, source, status, periods, report) VALUES (?, ?, ?, ?, ?)')
      .run(b.ticker, b.source, b.status, b.periods ?? null, b.report ?? null)
  }

  /** @param {string} ticker */
  listBatches(ticker) {
    return this.db.prepare('SELECT * FROM fin_ingest_batch WHERE ticker = ? ORDER BY id DESC LIMIT 20').all(ticker)
  }

  /** @param {string} query @param {string} payload */
  cacheTicker(query, payload) {
    this.db
      .prepare(
        `INSERT INTO fin_ticker_cache (query, payload, created_at) VALUES (?, ?, datetime('now'))
                ON CONFLICT(query) DO UPDATE SET payload=excluded.payload, created_at=datetime('now')`
      )
      .run(query, payload)
  }

  /** @param {string} query @param {number} ttlMs */
  readTickerCache(query, ttlMs) {
    const row = this.db.prepare('SELECT * FROM fin_ticker_cache WHERE query = ?').get(query)
    if (!row) return null
    const age = Date.now() - new Date(row.created_at + 'Z').getTime()
    return age <= ttlMs ? JSON.parse(row.payload) : null
  }

  /**
   * Upsert K-line bars: one row per (ticker, ktype, autype, time_key), so refetching
   * an overlapping window updates instead of duplicating.
   * @param {string} ticker @param {string} market @param {string} ktype @param {string} autype
   * @param {Array<any>} bars
   * @returns {{written:number}}
   */
  upsertKlines(ticker, market, ktype, autype, bars) {
    if (!bars?.length) return { written: 0 }
    const stmt = this.db.prepare(
      `INSERT INTO fin_kline (ticker, market, ktype, autype, time_key, trade_date,
         open, high, low, close, volume, turnover, change_rate, last_close, source, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
       ON CONFLICT(ticker, ktype, autype, time_key) DO UPDATE SET
         market=excluded.market, trade_date=excluded.trade_date,
         open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
         volume=excluded.volume, turnover=excluded.turnover, change_rate=excluded.change_rate,
         last_close=excluded.last_close, source=excluded.source, updated_at=datetime('now')`
    )
    this.transaction(() => {
      for (const bar of bars) stmt.run(...klineParams(ticker, market, ktype, autype, bar))
    })
    return { written: bars.length }
  }

  /** @param {string} ticker @param {{ktype?:string,autype?:string,start?:string,end?:string}} [filter] */
  listKlines(ticker, filter = {}) {
    const { where, args } = klineWhere(ticker, filter)
    return this.db
      .prepare(`SELECT * FROM fin_kline WHERE ${where} ORDER BY trade_date, time_key`)
      .all(...args)
  }

  /** Row count and date span of the stored bars; used to decide whether a refetch is needed. */
  klineStats(ticker, filter = {}) {
    const { where, args } = klineWhere(ticker, filter)
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n, MIN(trade_date) AS first_date, MAX(trade_date) AS last_date,
                MAX(updated_at) AS updated_at FROM fin_kline WHERE ${where}`
      )
      .get(...args)
    return {
      count: Number(row?.n ?? 0),
      firstDate: row?.first_date ?? null,
      lastDate: row?.last_date ?? null,
      updatedAt: row?.updated_at ?? null
    }
  }

  /** @param {any} run Normalized backtest run (see typedef in store.js). */
  upsertBacktestRun(run) {
    this.db
      .prepare(
        `INSERT INTO fin_backtest_run (run_id, ticker, market, strategy, ktype, autype,
           start_date, end_date, capital, params_json, params_hash, data_hash, engine_version,
           status, metrics_json, equity_json, trades_json, warnings_json, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
         ON CONFLICT(run_id) DO UPDATE SET
           ticker=excluded.ticker, market=excluded.market, strategy=excluded.strategy,
           ktype=excluded.ktype, autype=excluded.autype, start_date=excluded.start_date,
           end_date=excluded.end_date, capital=excluded.capital, params_json=excluded.params_json,
           params_hash=excluded.params_hash, data_hash=excluded.data_hash,
           engine_version=excluded.engine_version, status=excluded.status,
           metrics_json=excluded.metrics_json, equity_json=excluded.equity_json,
           trades_json=excluded.trades_json, warnings_json=excluded.warnings_json,
           created_at=datetime('now')`
      )
      .run(...backtestParams(run))
    return run.runId
  }

  /** @param {string} runId @returns {any|null} */
  getBacktestRun(runId) {
    return this.db.prepare('SELECT * FROM fin_backtest_run WHERE run_id = ?').get(runId) ?? null
  }

  /** @param {{ticker?:string, limit?:number}} [filter] */
  listBacktestRuns(filter = {}) {
    const limit = Math.max(1, Math.min(Number(filter.limit ?? 20), 200))
    if (filter.ticker) {
      return this.db
        .prepare('SELECT * FROM fin_backtest_run WHERE ticker = ? ORDER BY created_at DESC, id DESC LIMIT ?')
        .all(filter.ticker, limit)
    }
    return this.db.prepare('SELECT * FROM fin_backtest_run ORDER BY created_at DESC, id DESC LIMIT ?').all(limit)
  }

  /** Run a raw read-only query. @param {string} sql */
  raw(sql) {
    return this.db.prepare(sql).all()
  }

  /**
   * Run fn inside a transaction. Nested calls become SAVEPOINTs so composite
   * operations (segment refresh) can reuse single-purpose writers.
   * @param {() => void} fn
   */
  transaction(fn) {
    const depth = this._txDepth ?? 0
    const savepoint = `sp_${depth}`
    if (depth === 0) this.db.exec('BEGIN')
    else this.db.exec(`SAVEPOINT ${savepoint}`)
    this._txDepth = depth + 1
    try {
      fn()
      if (depth === 0) this.db.exec('COMMIT')
      else this.db.exec(`RELEASE ${savepoint}`)
    } catch (err) {
      try {
        if (depth === 0) this.db.exec('ROLLBACK')
        else this.db.exec(`ROLLBACK TO ${savepoint}`)
      } catch {
        // ignore rollback failure
      }
      throw err
    } finally {
      this._txDepth = depth
    }
  }
}
