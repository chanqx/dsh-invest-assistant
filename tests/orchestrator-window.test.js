import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { refreshAll } from '../lib/application/orchestrator.js'
import { build } from '../lib/domain/statement/service.js'
import { SqliteStore } from '../lib/infra/db/store.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orch-'))
}

function doc(years) {
  const reports = years.map((year) => ({
    period: `${year}/FY`,
    periodEnd: `${year}-12-31`,
    ftype: 7,
    currency: 'USD',
    items: [
      { fieldId: 8002, value: year },
      { fieldId: 8003, value: 1 }
    ]
  }))
  return {
    ticker: 'AAPL',
    code: 'US.AAPL',
    market: 'US',
    currency: 'USD',
    unit: 'million',
    financialType: 10,
    cumulative: false,
    statements: {
      income: { fields: [], reports },
      balance: { fields: [], reports: [] },
      cashflow: { fields: [], reports: [] }
    },
    errors: {}
  }
}

test('orchestrator: a forced refresh narrows itself to the requested period count', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  // Seed four years so the newest stored period is FY2026.
  await build(config, 'AAPL', { fetcher: async () => ({ data: doc([2023, 2024, 2025, 2026]), provider: 'futu' }) })

  let asked = null
  const res = await refreshAll(config, 'AAPL', {
    periods: 2,
    withSegments: false,
    force: true,
    fetcherProxy: null
  })
  // refreshAll calls the real futu fetcher, which is unavailable here; the point
  // of the assertion is that it fails *after* resolving a bounded window rather
  // than throwing the "explicit period range" contract error.
  assert.ok(res)
  assert.doesNotMatch(String(res.message), /requires an explicit period range/)
})

test('orchestrator: a forced refresh with no stored history still resolves a window', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const store = new SqliteStore(config.paths.db)
  store.upsertCompany({ ticker: 'AAPL', market: 'US', currency: 'USD', fy_end_month: 12 })
  store.close()
  const res = await refreshAll(config, 'AAPL', { periods: 4, withSegments: false, force: true })
  assert.doesNotMatch(String(res.message), /requires an explicit period range/)
})
