/**
 * Storage abstraction (L4 infra): the {@link Store} interface plus a factory
 * {@link createStore} that selects an implementation from config.storage.medium
 * (sqlite or mysql).
 *
 * L3 domain / L2 application / L1 interaction layers must obtain a store via
 * {@link createStore} rather than constructing an implementation directly, so the
 * storage medium can be swapped (sqlite / mysql) through config only.
 * @module lib/infra/db/store
 */
import { SqliteStore } from './sqlite.js'
import { MysqlStore } from './mysql.js'

/**
 * @typedef {import('./sqlite.js').SqliteStore|import('./mysql.js').MysqlStore} Store
 *
 * The Store interface (implemented by {@link SqliteStore} and {@link MysqlStore}):
 * - company:   upsertCompany / getCompany / listCompanies
 * - metrics:   replaceMetricValues / upsertMetricValue / listMetricValues /
 *              listPeriods / countMetricValues / countDistinctPeriods
 * - segments:  upsertSegment / listSegments / upsertSegmentValues /
 *              deleteSegmentsByTicker / listSegmentValues
 * - batches:   insertBatch / listBatches
 * - cache:     cacheTicker / readTickerCache
 * - kline:     upsertKlines / listKlines / klineStats
 * - backtest:  upsertBacktestRun / getBacktestRun / listBacktestRuns
 * - misc:      raw / transaction / close
 */

/**
 * Create a Store for the effective config.
 * storage.medium selects the implementation; storage.path overrides the default
 * database location (config.paths.db) for sqlite; storage.url/user/password (or
 * host/port/database) configure mysql.
 * @param {any} config effective InvestConfig
 * @returns {Store}
 */
export function createStore(config) {
  const storage = config?.storage ?? {}
  const medium = (storage.medium ?? 'sqlite').toLowerCase()
  if (medium === 'sqlite') {
    const dbPath = storage.path || config?.paths?.db
    if (!dbPath) throw new Error('storage.path or config.paths.db is required')
    return new SqliteStore(dbPath)
  }
  if (medium === 'mysql') {
    return new MysqlStore({
      url: storage.url,
      user: storage.user,
      password: storage.password,
      host: storage.host,
      port: storage.port,
      database: storage.database
    })
  }
  throw new Error(`unsupported storage medium "${medium}" (supported: sqlite, mysql)`)
}

/**
 * Close a store without ever letting the close failure escape.
 *
 * SqliteStore.close() is synchronous; MysqlStore.close() returns a Promise that
 * ends the connection pool. A `finally { store.close() }` that ignores the
 * promise leaves a rejected promise in flight, and an unhandled rejection takes
 * down the whole DSH host (`dsh: fatal load failure`). This helper awaits the
 * promise when there is one and swallows every failure, so a close problem can
 * never abort activation or crash the host.
 *
 * Use `await closeStore(store)` inside async functions and `closeStore(store)`
 * inside synchronous ones.
 * @param {Store|null|undefined} store store to close
 * @returns {Promise<void>|undefined} promise when the implementation is async
 */
export function closeStore(store) {
  let closing
  try {
    closing = store?.close?.()
  } catch {
    return undefined
  }
  if (closing && typeof closing.then === 'function') {
    return Promise.resolve(closing).then(
      () => undefined,
      () => undefined
    )
  }
  return undefined
}

/** Re-export the SQLite implementation (backward-compatible escape hatch). */
export { SqliteStore }

/** Re-export the MySQL implementation. */
export { MysqlStore }
