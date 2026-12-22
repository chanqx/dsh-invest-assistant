import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkReadOnlySql } from '../lib/infra/db/readonlySql.js'
import { sqliteDdl, mysqlDdl, TABLES, tableColumns } from '../lib/infra/db/schema.js'

const POLICY = { enabled: true, tables: ['fin_company', 'fin_metric_value', 'fin_segment_value'] }

test('readonlySql: a plain SELECT against a whitelisted table is allowed', () => {
  const out = checkReadOnlySql('SELECT ticker FROM fin_company', POLICY)
  assert.equal(out.ok, true)
  assert.equal(out.sql, 'SELECT ticker FROM fin_company')
})

test('readonlySql: the tool stays off until a user config enables it', () => {
  assert.equal(checkReadOnlySql('SELECT 1', { enabled: false }).ok, false)
  assert.equal(checkReadOnlySql('SELECT 1', {}).ok, false)
})

test('readonlySql: writes and multi-statement payloads are rejected', () => {
  assert.equal(checkReadOnlySql('DELETE FROM fin_company', POLICY).ok, false)
  assert.equal(checkReadOnlySql('select 1; drop table fin_company', POLICY).ok, false)
  assert.equal(checkReadOnlySql('SELECT 1;', POLICY).ok, true, 'a trailing semicolon is harmless')
  assert.equal(checkReadOnlySql('   ', POLICY).ok, false)
})

test('readonlySql: database metadata is unreachable', () => {
  for (const probe of [
    'SELECT name FROM sqlite_master',
    'SELECT * FROM sqlite_schema',
    'SELECT table_name FROM information_schema.tables',
    'SELECT * FROM mysql.user'
  ])
    assert.equal(checkReadOnlySql(probe, POLICY).ok, false, probe)
})

test('readonlySql: tables outside the whitelist are rejected', () => {
  assert.equal(checkReadOnlySql('SELECT * FROM fin_segment', POLICY).ok, false)
  assert.equal(checkReadOnlySql('SELECT * FROM fin_company JOIN fin_segment USING (ticker)', POLICY).ok, false)
  assert.equal(checkReadOnlySql('SELECT * FROM fin_company JOIN fin_segment_value USING (ticker)', POLICY).ok, true)
})

test('readonlySql: an empty whitelist means "any non-metadata table"', () => {
  assert.equal(checkReadOnlySql('SELECT * FROM fin_segment', { enabled: true, tables: [] }).ok, true)
})

test('db schema: both dialects are generated from one declaration', () => {
  const lite = sqliteDdl()
  const my = mysqlDdl()
  assert.equal(my.length, TABLES.length)
  for (const table of TABLES) {
    assert.ok(lite.includes(`CREATE TABLE IF NOT EXISTS ${table.name} (`), table.name)
    assert.ok(
      my.some((sql) => sql.includes(`CREATE TABLE IF NOT EXISTS ${table.name} (`)),
      table.name
    )
    // Every declared column reaches both dialects.
    for (const column of table.columns) {
      const re = new RegExp(`\\b${column.name}\\b`)
      assert.match(
        lite.split(`CREATE TABLE IF NOT EXISTS ${table.name} (`)[1],
        re,
        `${table.name}.${column.name} sqlite`
      )
      const statement = my.find((sql) => sql.includes(`CREATE TABLE IF NOT EXISTS ${table.name} (`))
      assert.match(statement, re, `${table.name}.${column.name} mysql`)
    }
  }
})

test('db schema: the two media declare the same tables and columns', () => {
  // The point of schema.js is that adding a column to one medium adds it to both.
  assert.deepEqual(tableColumns('fin_metric_value'), [
    'id',
    'ticker',
    'fiscal_period',
    'period_type',
    'metric_code',
    'value',
    'yoy',
    'qoq',
    'currency',
    'unit',
    'source',
    'confidence',
    'document_id',
    'created_at',
    'updated_at'
  ])
  assert.deepEqual(tableColumns('fin_company'), [
    'ticker',
    'market',
    'name',
    'currency',
    'fy_end_month',
    'favorite',
    'updated_at'
  ])
  assert.equal(tableColumns('unknown_table').length, 0)
})

test('db schema: no MySQL column declares a literal default on an unbounded text type', () => {
  // MySQL rejects `TEXT DEFAULT 'x'` with ER_BLOB_CANT_HAVE_DEFAULT. Because the DDL
  // runs one statement per table at boot, one such column aborts schema creation for
  // every later table (fin_kline and fin_backtest_run silently never existed).
  // Bounded VARCHAR is the only legal home for a literal default.
  const unbounded = /^(TEXT|TINYTEXT|MEDIUMTEXT|LONGTEXT|BLOB|JSON|GEOMETRY)\b/i
  for (const sql of mysqlDdl()) {
    const table = sql.match(/CREATE TABLE IF NOT EXISTS (\w+)/)?.[1]
    for (const part of sql.split(',')) {
      if (!/DEFAULT\s+'/.test(part)) continue
      const type = part.trim().replace(/^\w+\s+/, '').split(/\s+/)[0]
      assert.ok(!unbounded.test(type), `${table}: "${part.trim()}" declares a default on ${type}`)
    }
  }
})

test('db schema: a real SQLite database accepts the generated DDL', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(sqliteDdl())
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    const names = rows.map((r) => r.name).filter((n) => n.startsWith('fin_'))
    assert.deepEqual(names, TABLES.map((t) => t.name).sort())
    // The unique keys from the original hand-written DDL survive the refactor.
    db.prepare(
      'INSERT INTO fin_metric_value (ticker, fiscal_period, period_type, metric_code, source) VALUES (?,?,?,?,?)'
    ).run('T', '2025Q1', 'SINGLE_Q', 'REVENUE', 'FUTU_API')
    assert.throws(
      () =>
        db
          .prepare(
            'INSERT INTO fin_metric_value (ticker, fiscal_period, period_type, metric_code, source) VALUES (?,?,?,?,?)'
          )
          .run('T', '2025Q1', 'SINGLE_Q', 'REVENUE', 'FUTU_API'),
      /UNIQUE/
    )
  } finally {
    db.close()
  }
})
