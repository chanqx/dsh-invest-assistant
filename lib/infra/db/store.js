/**
 * Storage abstraction (L4 infra): the {@link Store} interface plus a factory
 * {@link createStore} that selects an implementation from config.storage.medium.
 *
 * L3 domain / L2 application / L1 interaction layers must obtain a store via
 * {@link createStore} rather than constructing an implementation directly, so the
 * storage medium can be swapped (sqlite / future json, memory) through config only.
 * @module lib/infra/db/store
 */
import { SqliteStore } from './sqlite.js'

/**
 * @typedef {import('./sqlite.js').SqliteStore} Store
 *
 * The Store interface (implemented by {@link SqliteStore}):
 * - company:   upsertCompany / getCompany / listCompanies
 * - metrics:   replaceMetricValues / upsertMetricValue / listMetricValues /
 *              listPeriods / countMetricValues / countDistinctPeriods
 * - segments:  upsertSegment / listSegments / upsertSegmentValues /
 *              deleteSegmentsByTicker / listSegmentValues
 * - batches:   insertBatch / listBatches
 * - cache:     cacheTicker / readTickerCache
 * - misc:      raw / transaction / close
 */

/**
 * Create a Store for the effective config.
 * storage.medium selects the implementation; storage.path overrides the default
 * database location (config.paths.db) so the medium can be pointed anywhere.
 * @param {any} config effective InvestConfig
 * @returns {Store}
 */
export function createStore(config) {
  const storage = config?.storage ?? {}
  const medium = (storage.medium ?? 'sqlite').toLowerCase()
  if (medium !== 'sqlite') {
    throw new Error(`unsupported storage medium "${medium}" (supported: sqlite)`)
  }
  const dbPath = storage.path || config?.paths?.db
  if (!dbPath) throw new Error('storage.path or config.paths.db is required')
  return new SqliteStore(dbPath)
}

/** Re-export the SQLite implementation (backward-compatible escape hatch). */
export { SqliteStore }

/** Historical alias: older call sites imported the storage class as `Store`. */
export { SqliteStore as Store }
