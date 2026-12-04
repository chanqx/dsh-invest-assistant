/**
 * Canonical storage schema (L4 infra): one declaration, two dialects.
 *
 * Every table, column, unique key and index is described once here, and
 * {@link sqliteDdl} / {@link mysqlDdl} render it for the two supported storage
 * media. Adding a column is therefore a single edit, and the two media can no
 * longer drift apart (tests/db-schema.test.js asserts they stay in step).
 *
 * Column types are semantic, not dialect specific:
 *   pk        auto-increment surrogate key
 *   id        short identifier (ticker, market)
 *   code      metric / segment / period / source code
 *   source    ingestion source label
 *   label     human readable name, document id
 *   short     currency code
 *   unit      unit label
 *   text      unbounded text (JSON payloads, period lists)
 *   int       integer
 *   real      floating point
 *   ts        creation timestamp, set once
 *   tsPlain   timestamp the writer must supply (no database default)
 *   tsUpd     timestamp refreshed on every write
 * @module lib/infra/db/schema
 */

/** Semantic type -> per-dialect SQL fragment. */
const TYPES = {
  pk: { sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT', mysql: 'BIGINT AUTO_INCREMENT PRIMARY KEY' },
  id: { sqlite: 'TEXT', mysql: 'VARCHAR(64)' },
  market: { sqlite: 'TEXT', mysql: 'VARCHAR(32)' },
  period: { sqlite: 'TEXT', mysql: 'VARCHAR(16)' },
  code: { sqlite: 'TEXT', mysql: 'VARCHAR(128)' },
  source: { sqlite: 'TEXT', mysql: 'VARCHAR(64)' },
  status: { sqlite: 'TEXT', mysql: 'VARCHAR(32)' },
  label: { sqlite: 'TEXT', mysql: 'VARCHAR(255)' },
  short: { sqlite: 'TEXT', mysql: 'VARCHAR(16)' },
  unit: { sqlite: 'TEXT', mysql: 'VARCHAR(32)' },
  text: { sqlite: 'TEXT', mysql: 'TEXT' },
  // Payloads that can exceed MySQL TEXT's 64 KB (equity curves, trade lists).
  longtext: { sqlite: 'TEXT', mysql: 'LONGTEXT' },
  int: { sqlite: 'INTEGER', mysql: 'INT' },
  real: { sqlite: 'REAL', mysql: 'DOUBLE' },
  ts: { sqlite: "TEXT NOT NULL DEFAULT (datetime('now'))", mysql: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' },
  tsPlain: { sqlite: 'TEXT NOT NULL', mysql: 'DATETIME NOT NULL' },
  tsUpd: {
    sqlite: "TEXT NOT NULL DEFAULT (datetime('now'))",
    mysql: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'
  }
}

/** @typedef {{name:string, type:keyof TYPES, primaryKey?:boolean, notNull?:boolean, default?:string|number}} Column */
/** @typedef {{name:string, columns:string[], inline?:boolean}} Key */

/**
 * The storage schema. `uniques` entries render as an inline table constraint on
 * SQLite (matching the original hand-written DDL) and as a named unique key on
 * MySQL, which has no unnamed form.
 * @type {{name:string, columns:Column[], uniques?:Key[], indexes?:Key[]}[]}
 */
export const TABLES = [
  {
    name: 'fin_company',
    columns: [
      { name: 'ticker', type: 'id', primaryKey: true },
      { name: 'market', type: 'market', notNull: true },
      { name: 'name', type: 'label' },
      { name: 'currency', type: 'short' },
      { name: 'fy_end_month', type: 'int', default: 12 },
      { name: 'updated_at', type: 'ts' }
    ]
  },
  {
    name: 'fin_metric_value',
    columns: [
      { name: 'id', type: 'pk' },
      { name: 'ticker', type: 'id', notNull: true },
      { name: 'fiscal_period', type: 'period', notNull: true },
      { name: 'period_type', type: 'period', notNull: true },
      { name: 'metric_code', type: 'code', notNull: true },
      { name: 'value', type: 'real' },
      { name: 'yoy', type: 'real' },
      { name: 'qoq', type: 'real' },
      { name: 'currency', type: 'short' },
      { name: 'unit', type: 'unit', notNull: true, default: 'million' },
      { name: 'source', type: 'source', notNull: true },
      { name: 'confidence', type: 'int' },
      { name: 'document_id', type: 'label' },
      { name: 'created_at', type: 'ts' },
      { name: 'updated_at', type: 'tsUpd' }
    ],
    uniques: [{ name: 'fin_mv_uk', columns: ['ticker', 'fiscal_period', 'period_type', 'metric_code', 'source'] }],
    indexes: [{ name: 'fin_mv_query_idx', columns: ['ticker', 'metric_code', 'fiscal_period'] }]
  },
  {
    name: 'fin_segment',
    columns: [
      { name: 'id', type: 'pk' },
      { name: 'ticker', type: 'id', notNull: true },
      { name: 'segment_code', type: 'code', notNull: true },
      { name: 'segment_name', type: 'label' },
      { name: 'parent_code', type: 'code' },
      { name: 'level', type: 'int', notNull: true, default: 1 },
      { name: 'sort_order', type: 'int', notNull: true, default: 0 },
      { name: 'updated_at', type: 'tsUpd' }
    ],
    uniques: [{ name: 'fin_segment_uk', columns: ['ticker', 'segment_code'], inline: true }]
  },
  {
    name: 'fin_segment_value',
    columns: [
      { name: 'id', type: 'pk' },
      { name: 'ticker', type: 'id', notNull: true },
      { name: 'fiscal_period', type: 'period', notNull: true },
      { name: 'segment_code', type: 'code', notNull: true },
      { name: 'metric_code', type: 'code', notNull: true },
      { name: 'value', type: 'real' },
      { name: 'yoy', type: 'real' },
      { name: 'currency', type: 'short' },
      { name: 'unit', type: 'unit', notNull: true, default: 'million' },
      { name: 'source', type: 'source', notNull: true, default: 'SEGMENT_PARSE' },
      { name: 'confidence', type: 'int' },
      { name: 'document_id', type: 'label' },
      { name: 'updated_at', type: 'tsUpd' }
    ],
    uniques: [{ name: 'fin_sv_uk', columns: ['ticker', 'fiscal_period', 'segment_code', 'metric_code'], inline: true }],
    indexes: [{ name: 'fin_sv_query_idx', columns: ['ticker', 'fiscal_period'] }]
  },
  {
    name: 'fin_ingest_batch',
    columns: [
      { name: 'id', type: 'pk' },
      { name: 'ticker', type: 'id', notNull: true },
      { name: 'source', type: 'source', notNull: true },
      { name: 'status', type: 'status', notNull: true },
      { name: 'periods', type: 'text' },
      { name: 'report', type: 'text' },
      { name: 'created_at', type: 'ts' }
    ]
  },
  {
    name: 'fin_ticker_cache',
    columns: [
      { name: 'query', type: 'label', primaryKey: true },
      { name: 'payload', type: 'text', notNull: true },
      { name: 'created_at', type: 'tsPlain' }
    ]
  },
  {
    // Daily (or other ktype) bars fetched from futu OpenD. The unique key lets a
    // window refetch upsert in place; trade_date is kept separately so date-window
    // queries never parse the full time_key.
    name: 'fin_kline',
    columns: [
      { name: 'id', type: 'pk' },
      { name: 'ticker', type: 'id', notNull: true },
      { name: 'market', type: 'market', notNull: true },
      { name: 'ktype', type: 'text', notNull: true, default: 'K_DAY' },
      { name: 'autype', type: 'text', notNull: true, default: 'QFQ' },
      { name: 'time_key', type: 'text', notNull: true },
      { name: 'trade_date', type: 'text', notNull: true },
      { name: 'open', type: 'real', notNull: true },
      { name: 'high', type: 'real', notNull: true },
      { name: 'low', type: 'real', notNull: true },
      { name: 'close', type: 'real', notNull: true },
      { name: 'volume', type: 'real' },
      { name: 'turnover', type: 'real' },
      { name: 'change_rate', type: 'real' },
      { name: 'last_close', type: 'real' },
      { name: 'source', type: 'source', notNull: true, default: 'futu' },
      { name: 'updated_at', type: 'tsUpd' }
    ],
    uniques: [{ name: 'fin_kline_uk', columns: ['ticker', 'ktype', 'autype', 'time_key'] }],
    indexes: [{ name: 'fin_kline_query_idx', columns: ['ticker', 'trade_date'] }]
  },
  {
    // One persisted backtest run. params_hash identifies the run; data_hash makes a
    // result reusable only while the underlying bars are unchanged.
    name: 'fin_backtest_run',
    columns: [
      { name: 'id', type: 'pk' },
      { name: 'run_id', type: 'code', notNull: true },
      { name: 'ticker', type: 'id', notNull: true },
      { name: 'market', type: 'market', notNull: true },
      { name: 'strategy', type: 'code', notNull: true },
      { name: 'ktype', type: 'text', notNull: true, default: 'K_DAY' },
      { name: 'autype', type: 'text', notNull: true, default: 'QFQ' },
      { name: 'start_date', type: 'text', notNull: true },
      { name: 'end_date', type: 'text', notNull: true },
      { name: 'capital', type: 'real', notNull: true },
      { name: 'params_json', type: 'text', notNull: true },
      { name: 'params_hash', type: 'code', notNull: true },
      { name: 'data_hash', type: 'code', notNull: true },
      { name: 'engine_version', type: 'int', notNull: true },
      { name: 'status', type: 'status', notNull: true, default: 'ok' },
      { name: 'metrics_json', type: 'text' },
      { name: 'equity_json', type: 'longtext' },
      { name: 'trades_json', type: 'longtext' },
      { name: 'warnings_json', type: 'text' },
      { name: 'created_at', type: 'ts' }
    ],
    uniques: [{ name: 'fin_backtest_run_uk', columns: ['run_id'] }],
    indexes: [{ name: 'fin_backtest_run_ticker_idx', columns: ['ticker', 'created_at'] }]
  }
]

/** Render one column for a dialect. */
function columnSql(column, dialect) {
  const type = TYPES[column.type]?.[dialect]
  if (!type) throw new Error(`unknown column type '${column.type}' in table '${column.name}'`)
  // `pk` already renders its own key syntax; other primary columns need it appended.
  if (column.type === 'pk') return `${column.name} ${type}`
  if (column.primaryKey) return `${column.name} ${type} PRIMARY KEY`
  let sql = `${column.name} ${type}`
  if (column.notNull) sql += ' NOT NULL'
  if (column.default !== undefined) sql += ` DEFAULT ${sqlLiteral(column.default)}`
  return sql
}

/** Quote a default value the same way for both dialects. */
function sqlLiteral(value) {
  return typeof value === 'number' ? String(value) : `'${String(value).replace(/'/g, "''")}'`
}

/** Render the SQLite DDL script (a single multi-statement string). */
export function sqliteDdl() {
  const statements = []
  for (const table of TABLES) {
    const body = table.columns.map((c) => '    ' + columnSql(c, 'sqlite'))
    for (const key of table.uniques ?? []) {
      if (key.inline) body.push(`    UNIQUE (${key.columns.join(', ')})`)
    }
    statements.push(`CREATE TABLE IF NOT EXISTS ${table.name} (\n${body.join(',\n')}\n);`)
    for (const key of table.uniques ?? []) {
      if (!key.inline)
        statements.push(
          `CREATE UNIQUE INDEX IF NOT EXISTS ${key.name}\n    ON ${table.name} (${key.columns.join(', ')});`
        )
    }
    for (const key of table.indexes ?? []) {
      statements.push(`CREATE INDEX IF NOT EXISTS ${key.name}\n    ON ${table.name} (${key.columns.join(', ')});`)
    }
  }
  return statements.join('\n')
}

/** Render the MySQL DDL as one statement per table. */
export function mysqlDdl() {
  return TABLES.map((table) => {
    const parts = table.columns.map((c) => columnSql(c, 'mysql'))
    for (const key of table.uniques ?? []) parts.push(`UNIQUE KEY ${key.name} (${key.columns.join(', ')})`)
    for (const key of table.indexes ?? []) parts.push(`KEY ${key.name} (${key.columns.join(', ')})`)
    return `CREATE TABLE IF NOT EXISTS ${table.name} ( ${parts.join(', ')} ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  })
}

/** Column names per table, used by tests and by the schema introspection helpers. */
export function tableColumns(tableName) {
  return (TABLES.find((t) => t.name === tableName)?.columns ?? []).map((c) => c.name)
}
