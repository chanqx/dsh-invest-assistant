/**
 * MySQL storage implementation, API-compatible with {@link SqliteStore}.
 *
 * The interface is intentionally **synchronous**: L2/L3 callers use the store
 * without `await` (65 call sites), exactly like they do for SQLite. mysql2 is
 * async-only, so the driver itself lives on a worker thread
 * ({@link module:lib/infra/db/mysqlWorker}) and every call blocks the main thread
 * on `Atomics.wait` until the worker posts its reply. Queries therefore cost a
 * thread round-trip (~0.8 ms measured) instead of a promise tick.
 *
 * Connection is configured via storage.url (JDBC-style
 * `jdbc:mysql://host:port/database`) plus storage.user / storage.password, or via
 * storage.host / storage.port / storage.database.
 * @module lib/infra/db/mysql
 */
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads'
import { mysqlDdl } from './schema.js'
import { STATEMENT_SOURCES } from './sqlite.js'

/** Default bound for one statement round-trip. Overridable through `storage.timeoutMs`. */
const DEFAULT_TIMEOUT_MS = 30000

export function parseJdbcUrl(url) {
  // The database is optional in the URL: `jdbc:mysql://host:3306/` is valid and
  // the schema then comes from storage.database.
  const m = /^jdbc:mysql:\/\/([^\/:?#]+)(?::(\d+))?(?:\/([^?]*))?$/.exec(String(url ?? ''))
  if (!m) throw new Error('invalid MySQL JDBC URL (expected jdbc:mysql://host:port/database): ' + url)
  return { host: m[1], port: Number(m[2] || 3306), database: m[3] || null }
}

const DDL = mysqlDdl()

function placeholders(n) {
  return new Array(n).fill('?').join(',')
}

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

export class MysqlStore {
  constructor(opts) {
    const fromUrl = opts?.url ? parseJdbcUrl(opts.url) : null
    const host = fromUrl?.host ?? opts?.host
    // storage.database wins over the path of the JDBC URL, so both
    // `jdbc:mysql://localhost:3306/` + database and `.../invest` work.
    const database = opts?.database || fromUrl?.database
    if (!host || !database)
      throw new Error('storage.url (jdbc:mysql://host:port) or storage.host, and storage.database, are required for medium=mysql')
    this.config = {
      host,
      port: fromUrl?.port ?? opts?.port ?? 3306,
      database,
      user: opts?.user ?? 'root',
      password: opts?.password ?? '',
      charset: 'utf8mb4',
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: false
    }
    this._timeoutMs = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS
    this._txDepth = 0
    this._seq = 0
    this._closed = false
    this._worker = null
    this._port = null
    this._flags = null
    this._boot()
  }

  /**
   * Start the driver thread and wait for the connection plus the DDL to finish.
   * A failure here is thrown from the constructor, so `createStore` reports a
   * normal tool error (bad credentials, unknown database) instead of a later,
   * unexplained `undefined` result.
   */
  _boot() {
    const { port1, port2 } = new MessageChannel()
    const sab = new SharedArrayBuffer(4)
    this._port = port1
    this._flags = new Int32Array(sab)
    this._worker = new Worker(new URL('./mysqlWorker.js', import.meta.url), {
      workerData: { config: this.config, port: port2, sab },
      transferList: [port2]
    })
    // A dead worker would block every later call, so surface its error here.
    this._worker.on('error', (err) => {
      this._workerError = err
      Atomics.store(this._flags, 0, 1)
      Atomics.notify(this._flags, 0)
    })
    this._worker.unref()
    const boot = this._receive(0)
    if (!boot.ok) {
      this._terminate()
      throw new Error('mysql connect failed: ' + boot.error)
    }
    for (const sql of DDL) {
      try {
        this._call(sql)
      } catch (err) {
        // DDL runs one statement per table, so a rejected column aborts every table
        // after it and the failure looks like "missing table" much later. Name the
        // table here, and drop the half-initialised worker instead of leaving it.
        const table = /CREATE TABLE IF NOT EXISTS (\w+)/.exec(sql)?.[1] ?? 'schema'
        this._terminate()
        throw new Error(`mysql ddl failed for ${table}: ${err.message}`)
      }
    }
    this._ensureFavoriteColumn()
  }

  /** Add the favorite flag to databases created before the company list had favorites. */
  _ensureFavoriteColumn() {
    const existing = this._rows(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'fin_company' AND COLUMN_NAME = 'favorite'",
      [this.config.database]
    )
    if (existing.length) return
    try {
      this._call('ALTER TABLE fin_company ADD COLUMN favorite INT NOT NULL DEFAULT 0')
    } catch (err) {
      // Another connection may have migrated the same database in between.
      if (err?.code !== 'ER_DUP_FIELDNAME') {
        this._terminate()
        throw new Error('mysql ddl failed for fin_company.favorite: ' + err.message)
      }
    }
  }

  /** Send one request and block until its reply arrives. */
  _call(sql, params, kind) {
    if (this._closed) throw new Error('mysql store is closed')
    if (this._workerError) throw new Error('mysql worker failed: ' + String(this._workerError?.message ?? this._workerError))
    const id = ++this._seq
    Atomics.store(this._flags, 0, 0)
    this._port.postMessage({ id, kind, sql, params: params ?? [] })
    const reply = this._receive(id)
    if (!reply.ok) {
      const err = new Error(reply.error)
      if (reply.code) err.code = reply.code
      throw err
    }
    return reply.rows
  }

  /** Await the shared-flag handshake, then pull the matching reply. */
  _receive(id) {
    const status = Atomics.wait(this._flags, 0, 0, this._timeoutMs)
    if (status === 'timed-out') {
      throw new Error(`mysql statement timed out after ${this._timeoutMs} ms`)
    }
    let message = null
    while (!message) {
      const received = receiveMessageOnPort(this._port)
      if (!received) break
      if (received.message?.id === id) message = received.message
    }
    if (!message) {
      if (this._workerError)
        throw new Error('mysql worker failed: ' + String(this._workerError?.message ?? this._workerError))
      throw new Error('mysql worker returned no reply')
    }
    return message
  }

  _rows(sql, params) {
    const rows = this._call(sql, params)
    return Array.isArray(rows) ? rows : []
  }

  /** Close the connection and stop the driver thread. Safe to call twice. */
  close() {
    if (this._closed) return
    // Ask the worker to end the connection while the store is still usable; only
    // then mark it closed, otherwise _call would reject its own close request.
    try {
      this._call('close', [], 'close')
    } catch {
      /* a broken pipe during shutdown is not an error worth surfacing */
    }
    this._closed = true
    this._terminate()
  }

  _terminate() {
    const worker = this._worker
    this._worker = null
    this._port = null
    if (!worker) return
    try {
      void worker.terminate()
    } catch {
      /* already gone */
    }
  }

  upsertCompany(c) {
    this._call(
      'INSERT INTO fin_company (ticker, market, name, currency, fy_end_month, updated_at) VALUES (?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE market=VALUES(market), name=COALESCE(VALUES(name), fin_company.name), currency=COALESCE(VALUES(currency), fin_company.currency), fy_end_month=COALESCE(VALUES(fy_end_month), fin_company.fy_end_month), updated_at=NOW()',
      [c.ticker, c.market, c.name ?? null, c.currency ?? null, c.fy_end_month ?? 12]
    )
  }

  getCompany(ticker) {
    const rows = this._rows('SELECT * FROM fin_company WHERE ticker = ?', [ticker])
    return rows[0] ?? null
  }

  /** Store a company's favorite flag on fin_company. @param {string} ticker @param {boolean} favorite */
  setCompanyFavorite(ticker, favorite) {
    const result = this._call('UPDATE fin_company SET favorite = ?, updated_at = NOW() WHERE ticker = ?', [
      favorite ? 1 : 0,
      ticker
    ])
    return Number(result?.affectedRows ?? 0) > 0
  }

  listCompanies() {
    return this._rows('SELECT * FROM fin_company ORDER BY ticker')
  }

  replaceMetricValues(ticker, rows, options = {}) {
    this.transaction(() => {
      if (options.allSources) this._call('DELETE FROM fin_metric_value WHERE ticker = ?', [ticker])
      else {
        const sources = options.sources ?? STATEMENT_SOURCES
        this._call(
          `DELETE FROM fin_metric_value WHERE ticker = ? AND source IN (${sources.map(() => '?').join(',')})`,
          [ticker, ...sources]
        )
      }
      const sql =
        'INSERT INTO fin_metric_value (ticker, fiscal_period, period_type, metric_code, value, yoy, qoq, currency, unit, source, confidence, document_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value), yoy=VALUES(yoy), qoq=VALUES(qoq), currency=VALUES(currency), unit=VALUES(unit), confidence=VALUES(confidence), document_id=VALUES(document_id), updated_at=NOW()'
      for (const r of rows) this._call(sql, metricParams(ticker, r))
    })
  }

  deleteMetricValues(ticker, filter = {}) {
    const clauses = ['ticker = ?'],
      args = [ticker]
    if (filter.metricCodes?.length) {
      clauses.push('metric_code IN (' + placeholders(filter.metricCodes.length) + ')')
      args.push(...filter.metricCodes)
    }
    if (filter.sources?.length) {
      clauses.push('source IN (' + placeholders(filter.sources.length) + ')')
      args.push(...filter.sources)
    }
    if (filter.periods?.length) {
      clauses.push('fiscal_period IN (' + placeholders(filter.periods.length) + ')')
      args.push(...filter.periods)
    }
    if (filter.excludePeriods?.length) {
      clauses.push('fiscal_period NOT IN (' + placeholders(filter.excludePeriods.length) + ')')
      args.push(...filter.excludePeriods)
    }
    const res = this._call('DELETE FROM fin_metric_value WHERE ' + clauses.join(' AND '), args)
    return Number(res?.affectedRows ?? 0)
  }

  upsertMetricValue(ticker, r) {
    this._call(
      'INSERT INTO fin_metric_value (ticker, fiscal_period, period_type, metric_code, value, yoy, qoq, currency, unit, source, confidence, document_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value), yoy=VALUES(yoy), qoq=VALUES(qoq), currency=VALUES(currency), unit=VALUES(unit), confidence=VALUES(confidence), document_id=VALUES(document_id), updated_at=NOW()',
      metricParams(ticker, r)
    )
  }

  listMetricValues(ticker, filter = {}) {
    const clauses = ['ticker = ?'],
      args = [ticker]
    if (filter.periodType) {
      clauses.push('period_type = ?')
      args.push(filter.periodType)
    }
    if (filter.source) {
      clauses.push('source = ?')
      args.push(filter.source)
    }
    if (filter.metricCodes?.length) {
      clauses.push('metric_code IN (' + placeholders(filter.metricCodes.length) + ')')
      args.push(...filter.metricCodes)
    }
    const rows = this._rows(
      'SELECT ticker, fiscal_period, period_type, metric_code, value, yoy, qoq, currency, unit, source, confidence, document_id FROM fin_metric_value WHERE ' +
        clauses.join(' AND '),
      args
    )
    return rows.map((r) => ({
      ...r,
      value: r.value === null ? null : Number(r.value),
      yoy: r.yoy === null ? null : Number(r.yoy),
      qoq: r.qoq === null ? null : Number(r.qoq)
    }))
  }

  listPeriods(ticker, periodType) {
    const rows = periodType
      ? this._rows('SELECT DISTINCT fiscal_period FROM fin_metric_value WHERE ticker = ? AND period_type = ?', [
          ticker,
          periodType
        ])
      : this._rows('SELECT DISTINCT fiscal_period FROM fin_metric_value WHERE ticker = ?', [ticker])
    return rows.map((r) => r.fiscal_period)
  }

  countMetricValues(ticker) {
    const rows = this._rows('SELECT COUNT(*) AS n FROM fin_metric_value WHERE ticker = ?', [ticker])
    return Number(rows[0]?.n ?? 0)
  }

  countDistinctPeriods(ticker) {
    const rows = this._rows('SELECT COUNT(DISTINCT fiscal_period) AS n FROM fin_metric_value WHERE ticker = ?', [ticker])
    return Number(rows[0]?.n ?? 0)
  }

  upsertSegment(s) {
    const code = s.segmentCode ?? s.segment_code
    if (!code) throw new Error('segment upsert requires segmentCode')
    this._call(
      'INSERT INTO fin_segment (ticker, segment_code, segment_name, parent_code, level, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE segment_name=COALESCE(VALUES(segment_name), fin_segment.segment_name), parent_code=COALESCE(VALUES(parent_code), fin_segment.parent_code), level=VALUES(level), sort_order=CASE WHEN fin_segment.sort_order = 0 THEN VALUES(sort_order) ELSE fin_segment.sort_order END, updated_at=NOW()',
      [
        s.ticker,
        code,
        s.segmentName ?? s.segment_name ?? null,
        s.parentCode ?? s.parent_code ?? null,
        s.level ?? 1,
        s.sort_order ?? 0
      ]
    )
  }

  listSegments(ticker) {
    return this._rows('SELECT * FROM fin_segment WHERE ticker = ? ORDER BY sort_order, id', [ticker])
  }

  upsertSegmentValues(ticker, rows) {
    this.transaction(() => {
      const sql =
        "INSERT INTO fin_segment_value (ticker, fiscal_period, segment_code, metric_code, value, yoy, currency, unit, source, confidence, document_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE value=VALUES(value), yoy=VALUES(yoy), currency=VALUES(currency), unit=VALUES(unit), source=VALUES(source), confidence=VALUES(confidence), document_id=VALUES(document_id), updated_at=NOW()"
      for (const r of rows)
        this._call(sql, [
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
        ])
    })
  }

  deleteSegmentsByTicker(ticker) {
    this.transaction(() => {
      this._call('DELETE FROM fin_segment_value WHERE ticker = ?', [ticker])
      this._call('DELETE FROM fin_segment WHERE ticker = ?', [ticker])
    })
  }

  listSegmentValues(ticker, periods) {
    let sql = 'SELECT * FROM fin_segment_value WHERE ticker = ?'
    const args = [ticker]
    if (periods?.length) {
      sql += ' AND fiscal_period IN (' + placeholders(periods.length) + ')'
      args.push(...periods)
    }
    sql += ' ORDER BY fiscal_period DESC, segment_code, metric_code'
    return this._rows(sql, args)
  }

  upsertKlines(ticker, market, ktype, autype, bars) {
    if (!bars?.length) return { written: 0 }
    const sql = `INSERT INTO fin_kline (ticker, market, ktype, autype, time_key, trade_date,
        open, high, low, close, volume, turnover, change_rate, last_close, source, updated_at)
      VALUES (${placeholders(15)}, NOW())
      ON DUPLICATE KEY UPDATE market=VALUES(market), trade_date=VALUES(trade_date),
        open=VALUES(open), high=VALUES(high), low=VALUES(low), close=VALUES(close),
        volume=VALUES(volume), turnover=VALUES(turnover), change_rate=VALUES(change_rate),
        last_close=VALUES(last_close), source=VALUES(source), updated_at=NOW()`
    this.transaction(() => {
      for (const bar of bars) this._call(sql, klineParams(ticker, market, ktype, autype, bar))
    })
    return { written: bars.length }
  }

  listKlines(ticker, filter = {}) {
    const { where, args } = klineWhere(ticker, filter)
    return this._rows(`SELECT * FROM fin_kline WHERE ${where} ORDER BY trade_date, time_key`, args)
  }

  klineStats(ticker, filter = {}) {
    const { where, args } = klineWhere(ticker, filter)
    const row =
      this._rows(
        `SELECT COUNT(*) AS n, MIN(trade_date) AS first_date, MAX(trade_date) AS last_date,
                MAX(updated_at) AS updated_at FROM fin_kline WHERE ${where}`,
        args
      )[0] ?? {}
    return {
      count: Number(row.n ?? 0),
      firstDate: row.first_date ?? null,
      lastDate: row.last_date ?? null,
      updatedAt: row.updated_at ?? null
    }
  }

  upsertBacktestRun(run) {
    this._call(
      `INSERT INTO fin_backtest_run (run_id, ticker, market, strategy, ktype, autype,
          start_date, end_date, capital, params_json, params_hash, data_hash, engine_version,
          status, metrics_json, equity_json, trades_json, warnings_json, created_at)
        VALUES (${placeholders(18)}, NOW())
        ON DUPLICATE KEY UPDATE ticker=VALUES(ticker), market=VALUES(market), strategy=VALUES(strategy),
          ktype=VALUES(ktype), autype=VALUES(autype), start_date=VALUES(start_date),
          end_date=VALUES(end_date), capital=VALUES(capital), params_json=VALUES(params_json),
          params_hash=VALUES(params_hash), data_hash=VALUES(data_hash),
          engine_version=VALUES(engine_version), status=VALUES(status),
          metrics_json=VALUES(metrics_json), equity_json=VALUES(equity_json),
          trades_json=VALUES(trades_json), warnings_json=VALUES(warnings_json), created_at=NOW()`,
      backtestParams(run)
    )
    return run.runId
  }

  getBacktestRun(runId) {
    return this._rows('SELECT * FROM fin_backtest_run WHERE run_id = ?', [runId])[0] ?? null
  }

  listBacktestRuns(filter = {}) {
    const limit = Math.max(1, Math.min(Number(filter.limit ?? 20), 200))
    if (filter.ticker) {
      return this._rows(
        'SELECT * FROM fin_backtest_run WHERE ticker = ? ORDER BY created_at DESC, id DESC LIMIT ?',
        [filter.ticker, limit]
      )
    }
    return this._rows('SELECT * FROM fin_backtest_run ORDER BY created_at DESC, id DESC LIMIT ?', [limit])
  }

  raw(sql) {
    return this._rows(sql)
  }

  /**
   * Run fn inside a transaction. Nested calls become SAVEPOINTs, matching the
   * SQLite implementation, so composite writers can be reused as-is.
   * @param {() => void} fn
   */
  transaction(fn) {
    const depth = this._txDepth ?? 0
    const savepoint = `sp_${depth}`
    if (depth === 0) this._call('START TRANSACTION')
    else this._call(`SAVEPOINT ${savepoint}`)
    this._txDepth = depth + 1
    try {
      fn()
      if (depth === 0) this._call('COMMIT')
      else this._call(`RELEASE SAVEPOINT ${savepoint}`)
    } catch (err) {
      try {
        if (depth === 0) this._call('ROLLBACK')
        else this._call(`ROLLBACK TO SAVEPOINT ${savepoint}`)
      } catch {
        // ignore rollback failure
      }
      throw err
    } finally {
      this._txDepth = depth
    }
  }
}

/** Parameter tuple of one fin_metric_value row (shared by both writers). */
function metricParams(ticker, r) {
  return [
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
  ]
}
