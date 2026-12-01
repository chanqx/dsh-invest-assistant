/**
 * Read-only SQL guard (L4 infra).
 *
 * `invest_sql` exists for acceptance checks and debugging, so it must not become
 * a way to read the database's own metadata (schema, other tickers' secrets in
 * `sqlite_master` dumps) or to touch anything outside the declared table list.
 * This module keeps that policy in one place, driven by the plugin config section
 * `sql` (`enabled` + `tables`) instead of hard-coding table names in the tool.
 *
 * The policy is off unless the user turns it on explicitly through that config
 * section; there is no config file for it.
 * @module lib/infra/db/readonlySql
 */

/** Catalog / metadata relations that are never readable through the tool. */
const BLOCKED = [
  'sqlite_master',
  'sqlite_schema',
  'sqlite_temp_master',
  'sqlite_temp_schema',
  'sqlite_sequence',
  'information_schema',
  'performance_schema',
  'mysql',
  'sys'
]

/** Table names referenced by FROM / JOIN clauses, including CTE-free subqueries. */
function referencedTables(sql) {
  const found = new Set()
  const re = /\b(?:from|join)\s+([A-Za-z_][A-Za-z0-9_$.]*)/gi
  let match
  while ((match = re.exec(sql)) !== null) found.add(match[1].toLowerCase())
  return found
}

/**
 * Validate a statement against the read-only policy.
 * @param {string} sql statement submitted to the tool
 * @param {{enabled?:boolean, tables?:string[]}} [policy] effective `sql` config
 * @returns {{ok:true, sql:string} | {ok:false, error:string}}
 */
export function checkReadOnlySql(sql, policy = {}) {
  if (policy.enabled !== true)
    return { ok: false, error: 'invest_sql is disabled; set sql.enabled=true in the invest-assistant plugin config to enable it' }
  const text = String(sql ?? '').trim()
  if (!text) return { ok: false, error: 'invest_sql failed: sql is empty' }
  // One statement only: a trailing semicolon is fine, an inner one is not.
  const body = text.replace(/;\s*$/, '')
  if (body.includes(';')) return { ok: false, error: 'invest_sql failed: only a single statement is allowed' }
  if (!/^(select|with)\b/i.test(body))
    return { ok: false, error: 'invest_sql failed: only SELECT/WITH statements are allowed' }
  const blocked = BLOCKED.find((name) => new RegExp(`\\b${name}\\b`, 'i').test(body))
  if (blocked) return { ok: false, error: `invest_sql failed: "${blocked}" is not readable through this tool` }
  const allowed = new Set((policy.tables ?? []).map((name) => String(name).toLowerCase()))
  if (allowed.size) {
    for (const table of referencedTables(body)) {
      if (!allowed.has(table)) {
        return { ok: false, error: `invest_sql failed: table "${table}" is not in the sql.tables allow-list` }
      }
    }
  }
  return { ok: true, sql: body }
}
