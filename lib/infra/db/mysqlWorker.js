/**
 * Worker-thread side of the synchronous MySQL bridge (L4 infra).
 *
 * {@link import('./mysql.js').MysqlStore} must expose exactly the same synchronous
 * API as SqliteStore, because every caller in L2/L3 uses the store without await.
 * mysql2 is async-only, so the driver runs here, on its own thread, and the main
 * thread blocks on `Atomics.wait` until this side has posted the reply.
 *
 * Protocol: one request at a time, `{id, kind?, sql, params}`, answered with
 * `{id, ok, rows | error, code}`. After every reply the worker stores 1 into the
 * shared flag and notifies, which unblocks the waiting caller.
 * @module lib/infra/db/mysqlWorker
 */
import { workerData } from 'node:worker_threads'
import { createRequire } from 'node:module'

// Resolve mysql2 from this file's location, i.e. the same node_modules chain as
// lib/infra/db/mysql.js: the package is an optional dependency, so a profile
// without it must fail with a normal error instead of a module-load crash.
const require = createRequire(import.meta.url)

const { port, sab } = workerData
const flags = new Int32Array(sab)

function reply(message) {
  port.postMessage(message)
}

function unblock() {
  Atomics.store(flags, 0, 1)
  Atomics.notify(flags, 0)
}

// Codes that mean the socket is gone rather than the statement being wrong: a
// reconnect plus one retry is safe because every statement issued here is either
// a read or an idempotent upsert inside an already-rolled-back transaction.
const RETRYABLE = new Set(['PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'])
let mysql = null
let conn = null

async function connect() {
  conn = await mysql.createConnection(workerData.config)
  // Store every timestamp in UTC so DATETIME values read back with dateStrings
  // parse as UTC on the main thread (the schema defaults use CURRENT_TIMESTAMP,
  // which follows the session time zone).
  await conn.query("SET time_zone = '+00:00'")
}

function describe(err) {
  const message = String(err?.message ?? err)
  // mysql2 reports some server errors as "Unknown error 1045"; the code carries
  // the real reason (ER_ACCESS_DENIED_ERROR), so keep both.
  return err?.code ? `${message} (${err.code})` : message
}

try {
  mysql = require('mysql2/promise')
  await connect()
  reply({ id: 0, ok: true, rows: [] })
} catch (err) {
  reply({ id: 0, ok: false, error: describe(err), code: err?.code })
}
unblock()

port.on('message', async (req) => {
  if (req.kind === 'close') {
    try {
      await conn?.end()
    } catch {
      /* closing is best effort */
    }
    reply({ id: req.id, ok: true, rows: [] })
    unblock()
    return
  }
  try {
    const [rows] = await conn.query(req.sql, req.params ?? [])
    reply({ id: req.id, ok: true, rows })
  } catch (err) {
    if (RETRYABLE.has(err?.code) && !req.retried) {
      try {
        await connect()
        port.postMessage({ ...req, retried: true })
        return
      } catch (reconnectErr) {
        reply({ id: req.id, ok: false, error: describe(reconnectErr), code: reconnectErr?.code })
      }
    } else {
      reply({ id: req.id, ok: false, error: describe(err), code: err?.code })
    }
  }
  unblock()
})
