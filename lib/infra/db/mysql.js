/**
 * MySQL storage implementation (schema.md 3), API-compatible with SqliteStore.
 * Uses mysql2/promise. Connection is configured via storage.url (JDBC-style
 * jdbc:mysql://host:port/db) plus storage.user / storage.password.
 * @module lib/infra/db/mysql
 */
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
let _mysql = null
/**
 * Resolve mysql2 lazily, on first use rather than at module load.
 * mysql2 is an optional dependency: a profile where it failed to install must
 * still be able to start the host and use the default SQLite medium. Only a
 * session that actually selects `storage.medium=mysql` reports the missing
 * package, and it does so as a normal tool error.
 */
function mysql() {
  if (!_mysql) {
    try { _mysql = require("mysql2/promise") }
    catch (err) {
      throw new Error("storage.medium=mysql requires the mysql2 package (npm install mysql2 in the profile): " + String(err?.message ?? err))
    }
  }
  return _mysql
}

export function parseJdbcUrl(url) {
  const m = /^jdbc:mysql:\/\/([^\/:?#]+)(?::(\d+))?\/([^?]+)$/.exec(String(url ?? ""))
  if (!m) throw new Error("invalid MySQL JDBC URL (expected jdbc:mysql://host:port/database): " + url)
  return { host: m[1], port: Number(m[2] || 3306), database: m[3] }
}

const DDL = [
  "CREATE TABLE IF NOT EXISTS fin_company ( ticker VARCHAR(64) PRIMARY KEY, market VARCHAR(32) NOT NULL, name VARCHAR(255), currency VARCHAR(16), fy_end_month INT DEFAULT 12, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
  "CREATE TABLE IF NOT EXISTS fin_metric_value ( id BIGINT AUTO_INCREMENT PRIMARY KEY, ticker VARCHAR(64) NOT NULL, fiscal_period VARCHAR(16) NOT NULL, period_type VARCHAR(16) NOT NULL, metric_code VARCHAR(128) NOT NULL, value DOUBLE, yoy DOUBLE, qoq DOUBLE, currency VARCHAR(16), unit VARCHAR(32) NOT NULL DEFAULT 'million', source VARCHAR(64) NOT NULL, confidence INT, document_id VARCHAR(255), created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, UNIQUE KEY fin_mv_uk (ticker, fiscal_period, period_type, metric_code, source), KEY fin_mv_query_idx (ticker, metric_code, fiscal_period) ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
  "CREATE TABLE IF NOT EXISTS fin_segment ( id BIGINT AUTO_INCREMENT PRIMARY KEY, ticker VARCHAR(64) NOT NULL, segment_code VARCHAR(128) NOT NULL, segment_name VARCHAR(255), parent_code VARCHAR(128), level INT NOT NULL DEFAULT 1, sort_order INT NOT NULL DEFAULT 0, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, UNIQUE KEY fin_segment_uk (ticker, segment_code) ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
  "CREATE TABLE IF NOT EXISTS fin_segment_value ( id BIGINT AUTO_INCREMENT PRIMARY KEY, ticker VARCHAR(64) NOT NULL, fiscal_period VARCHAR(16) NOT NULL, segment_code VARCHAR(128) NOT NULL, metric_code VARCHAR(128) NOT NULL, value DOUBLE, yoy DOUBLE, currency VARCHAR(16), unit VARCHAR(32) NOT NULL DEFAULT 'million', source VARCHAR(64) NOT NULL DEFAULT 'SEGMENT_PARSE', confidence INT, document_id VARCHAR(255), updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, UNIQUE KEY fin_sv_uk (ticker, fiscal_period, segment_code, metric_code), KEY fin_sv_query_idx (ticker, fiscal_period) ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
  "CREATE TABLE IF NOT EXISTS fin_ingest_batch ( id BIGINT AUTO_INCREMENT PRIMARY KEY, ticker VARCHAR(64) NOT NULL, source VARCHAR(64) NOT NULL, status VARCHAR(32) NOT NULL, periods TEXT, report TEXT, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
  "CREATE TABLE IF NOT EXISTS fin_ticker_cache ( query VARCHAR(255) PRIMARY KEY, payload TEXT NOT NULL, created_at DATETIME NOT NULL ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
]

function placeholders(n) { return new Array(n).fill("?").join(",") }

export class MysqlStore {
  constructor(opts) {
    this._pool = null; this._txDepth = 0; this._initPromise = null; this._closed = false
    let conn = {}
    if (opts?.url) conn = parseJdbcUrl(opts.url)
    else if (opts?.host && opts?.database) conn = { host: opts.host, port: opts.port ?? 3306, database: opts.database }
    else throw new Error("storage.url (jdbc:mysql://host:port/database) is required for medium=mysql")
    this.config = { host: conn.host, port: conn.port, database: conn.database, user: opts?.user ?? "root", password: opts?.password ?? "", charset: "utf8mb4", waitForConnections: true, connectionLimit: 5, namedPlaceholders: false, dateStrings: true }
  }
  /**
   * Create the pool once and finish the DDL before publishing it.
   * `_initPromise` keeps concurrent callers on the same initialisation, so a
   * second caller can never observe a half-created pool (`Pool is closed.` /
   * `Can't add new command when connection is in closed state`).
   */
  async init() {
    if (this._closed) throw new Error("mysql store is closed")
    if (this._pool) return this
    if (!this._initPromise) {
      this._initPromise = (async () => {
        const pool = mysql().createPool(this.config)
        try {
          for (const sql of DDL) await pool.query(sql)
        } catch (err) {
          try { await pool.end() } catch {}
          throw err
        }
        this._pool = pool
      })().finally(() => { this._initPromise = null })
    }
    await this._initPromise
    if (!this._pool) throw new Error("mysql store is closed")
    return this
  }
  async _conn() { await this.init(); return this._pool.getConnection() }
  /**
   * Idempotent close: ending an already-ended pool is a no-op, and a closed
   * store never resurrects its pool. Both matter because a resurrected or
   * half-closed pool used to surface as `Pool is closed.` on a later query.
   */
  async close() {
    this._closed = true
    const pool = this._pool
    this._pool = null
    if (!pool) return
    await pool.end()
  }
  async upsertCompany(c) {
    const conn = await this._conn()
    try {
      await conn.query("INSERT INTO fin_company (ticker, market, name, currency, fy_end_month, updated_at) VALUES (?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE market=VALUES(market), name=COALESCE(VALUES(name), fin_company.name), currency=COALESCE(VALUES(currency), fin_company.currency), fy_end_month=COALESCE(VALUES(fy_end_month), fin_company.fy_end_month), updated_at=NOW()",
        [c.ticker, c.market, c.name ?? null, c.currency ?? null, c.fy_end_month ?? 12])
    } finally { conn.release() }
  }
  async getCompany(ticker) {
    const [rows] = await (await this.init())._pool.query("SELECT * FROM fin_company WHERE ticker = ?", [ticker])
    return rows[0] ?? null
  }
  async listCompanies() {
    const [rows] = await (await this.init())._pool.query("SELECT * FROM fin_company ORDER BY ticker")
    return rows
  }
  async replaceMetricValues(ticker, rows, options = {}) {
    const conn = await this._conn()
    try {
      await conn.beginTransaction()
      if (options.allSources) await conn.query("DELETE FROM fin_metric_value WHERE ticker = ?", [ticker])
      else await conn.query("DELETE FROM fin_metric_value WHERE ticker = ? AND source IN ('FUTU_API','DERIVED')",
        [ticker])
      const sql = "INSERT INTO fin_metric_value (ticker, fiscal_period, period_type, metric_code, value, yoy, qoq, currency, unit, source, confidence, document_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value), yoy=VALUES(yoy), qoq=VALUES(qoq), currency=VALUES(currency), unit=VALUES(unit), confidence=VALUES(confidence), document_id=VALUES(document_id), updated_at=NOW()"
      for (const r of rows) {
        await conn.query(sql, [ticker, r.fiscal_period, r.period_type, r.metric_code, r.value ?? null, r.yoy ?? null, r.qoq ?? null, r.currency ?? null, r.unit ?? "million", r.source, r.confidence ?? null, r.document_id ?? null])
      }
      await conn.commit()
    } catch (err) { await conn.rollback(); throw err } finally { conn.release() }
  }
  async deleteMetricValues(ticker, filter = {}) {
    const clauses = ["ticker = ?"], args = [ticker]
    if (filter.metricCodes?.length) { clauses.push("metric_code IN ("+placeholders(filter.metricCodes.length)+")"); args.push(...filter.metricCodes) }
    if (filter.sources?.length) { clauses.push("source IN ("+placeholders(filter.sources.length)+")"); args.push(...filter.sources) }
    const [res] = await (await this.init())._pool.query("DELETE FROM fin_metric_value WHERE "+clauses.join(" AND "), args)
    return Number(res.affectedRows ?? 0)
  }
  async upsertMetricValue(ticker, r) {
    const conn = await this._conn()
    try {
      await conn.query("INSERT INTO fin_metric_value (ticker, fiscal_period, period_type, metric_code, value, yoy, qoq, currency, unit, source, confidence, document_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE value=VALUES(value), yoy=VALUES(yoy), qoq=VALUES(qoq), currency=VALUES(currency), unit=VALUES(unit), confidence=VALUES(confidence), document_id=VALUES(document_id), updated_at=NOW()",
        [ticker, r.fiscal_period, r.period_type, r.metric_code, r.value ?? null, r.yoy ?? null, r.qoq ?? null, r.currency ?? null, r.unit ?? "million", r.source, r.confidence ?? null, r.document_id ?? null])
    } finally { conn.release() }
  }
  async listMetricValues(ticker, filter = {}) {
    const clauses = ["ticker = ?"], args = [ticker]
    if (filter.periodType) { clauses.push("period_type = ?"); args.push(filter.periodType) }
    if (filter.source) { clauses.push("source = ?"); args.push(filter.source) }
    if (filter.metricCodes?.length) { clauses.push("metric_code IN ("+placeholders(filter.metricCodes.length)+")"); args.push(...filter.metricCodes) }
    const [rows] = await (await this.init())._pool.query("SELECT ticker, fiscal_period, period_type, metric_code, value, yoy, qoq, currency, unit, source, confidence, document_id FROM fin_metric_value WHERE "+clauses.join(" AND "), args)
    return rows.map((r) => ({ ...r, value: r.value === null ? null : Number(r.value), yoy: r.yoy === null ? null : Number(r.yoy), qoq: r.qoq === null ? null : Number(r.qoq) }))
  }
  async listPeriods(ticker, periodType) {
    const [rows] = periodType
      ? await (await this.init())._pool.query("SELECT DISTINCT fiscal_period FROM fin_metric_value WHERE ticker = ? AND period_type = ?", [ticker, periodType])
      : await (await this.init())._pool.query("SELECT DISTINCT fiscal_period FROM fin_metric_value WHERE ticker = ?", [ticker])
    return rows.map((r) => r.fiscal_period)
  }
  async countMetricValues(ticker) {
    const [rows] = await (await this.init())._pool.query("SELECT COUNT(*) AS n FROM fin_metric_value WHERE ticker = ?", [ticker])
    return Number(rows[0]?.n ?? 0)
  }
  async countDistinctPeriods(ticker) {
    const [rows] = await (await this.init())._pool.query("SELECT COUNT(DISTINCT fiscal_period) AS n FROM fin_metric_value WHERE ticker = ?", [ticker])
    return Number(rows[0]?.n ?? 0)
  }
  async upsertSegment(s) {
    const code = s.segmentCode ?? s.segment_code
    if (!code) throw new Error("segment upsert requires segmentCode")
    const conn = await this._conn()
    try {
      await conn.query("INSERT INTO fin_segment (ticker, segment_code, segment_name, parent_code, level, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE segment_name=COALESCE(VALUES(segment_name), fin_segment.segment_name), parent_code=COALESCE(VALUES(parent_code), fin_segment.parent_code), level=VALUES(level), sort_order=CASE WHEN fin_segment.sort_order = 0 THEN VALUES(sort_order) ELSE fin_segment.sort_order END, updated_at=NOW()",
        [s.ticker, code, s.segmentName ?? s.segment_name ?? null, s.parentCode ?? s.parent_code ?? null, s.level ?? 1, s.sort_order ?? 0])
    } finally { conn.release() }
  }
  async listSegments(ticker) {
    const [rows] = await (await this.init())._pool.query("SELECT * FROM fin_segment WHERE ticker = ? ORDER BY sort_order, id", [ticker])
    return rows
  }
  async upsertSegmentValues(ticker, rows) {
    const conn = await this._conn()
    try {
      await conn.beginTransaction()
      const sql = "INSERT INTO fin_segment_value (ticker, fiscal_period, segment_code, metric_code, value, yoy, currency, unit, source, confidence, document_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SEGMENT_PARSE', ?, ?, NOW()) ON DUPLICATE KEY UPDATE value=VALUES(value), yoy=VALUES(yoy), currency=VALUES(currency), unit=VALUES(unit), confidence=VALUES(confidence), document_id=VALUES(document_id), updated_at=NOW()"
      for (const r of rows) await conn.query(sql, [ticker, r.fiscal_period, r.segment_code, r.metric_code, r.value ?? null, r.yoy ?? null, r.currency ?? null, r.unit ?? "million", r.confidence ?? null, r.document_id ?? null])
      await conn.commit()
    } catch (err) { await conn.rollback(); throw err } finally { conn.release() }
  }
  async deleteSegmentsByTicker(ticker) {
    const conn = await this._conn()
    try {
      await conn.beginTransaction()
      await conn.query("DELETE FROM fin_segment_value WHERE ticker = ?", [ticker])
      await conn.query("DELETE FROM fin_segment WHERE ticker = ?", [ticker])
      await conn.commit()
    } catch (err) { await conn.rollback(); throw err } finally { conn.release() }
  }
  async listSegmentValues(ticker, periods) {
    let sql = "SELECT * FROM fin_segment_value WHERE ticker = ?"
    const args = [ticker]
    if (periods?.length) { sql += " AND fiscal_period IN ("+placeholders(periods.length)+")"; args.push(...periods) }
    sql += " ORDER BY fiscal_period DESC, segment_code, metric_code"
    const [rows] = await (await this.init())._pool.query(sql, args)
    return rows
  }
  async insertBatch(b) {
    const conn = await this._conn()
    try { await conn.query("INSERT INTO fin_ingest_batch (ticker, source, status, periods, report) VALUES (?, ?, ?, ?, ?)", [b.ticker, b.source, b.status, b.periods ?? null, b.report ?? null]) } finally { conn.release() }
  }
  async listBatches(ticker) {
    const [rows] = await (await this.init())._pool.query("SELECT * FROM fin_ingest_batch WHERE ticker = ? ORDER BY id DESC LIMIT 20", [ticker])
    return rows
  }
  async cacheTicker(query, payload) {
    const conn = await this._conn()
    try { await conn.query("INSERT INTO fin_ticker_cache (query, payload, created_at) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE payload=VALUES(payload), created_at=NOW()",
        [query, payload]) } finally { conn.release() }
  }
  async readTickerCache(query, ttlMs) {
    const [rows] = await (await this.init())._pool.query("SELECT * FROM fin_ticker_cache WHERE query = ?", [query])
    const row = rows[0]
    if (!row) return null
    const created = row.created_at instanceof Date ? row.created_at.getTime() : Date.parse(String(row.created_at).replace(" ", "T") + "Z")
    const age = Date.now() - created
    return age <= ttlMs ? JSON.parse(row.payload) : null
  }
  async raw(sql) {
    const [rows] = await (await this.init())._pool.query(sql)
    return rows
  }
  async transaction(fn) {
    const conn = await this._conn()
    const depth = this._txDepth
    try {
      if (depth === 0) await conn.beginTransaction()
      else await conn.query("SAVEPOINT sp_"+depth)
      this._txDepth = depth + 1
      await fn()
      if (depth === 0) await conn.commit()
      else await conn.query("RELEASE SAVEPOINT sp_"+depth)
    } catch (err) {
      try {
        if (depth === 0) await conn.rollback()
        else await conn.query("ROLLBACK TO SAVEPOINT sp_"+depth)
      } catch {}
      throw err
    } finally { this._txDepth = depth; conn.release() }
  }
}
