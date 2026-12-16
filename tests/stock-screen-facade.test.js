/**
 * Stock-screen facade tests: tool/CLI catalogs and the shared route handlers.
 * The OpenD chain is not exercised — `fieldsPayload` uses an injected catalog,
 * `runsPayload` reads a throwaway workspace. Runs offline with no OpenD.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { loadConfig } from '../lib/infra/base/config.js'
import { catalogPayload, runsPayload, screenPayload } from '../lib/application/stockScreen/routes.js'
import { STOCK_SCREEN_TOOL_SPECS } from '../lib/application/stockScreen/tools.js'
import { STOCK_SCREEN_CLI_COMMANDS } from '../lib/interaction/api/cli.js'
import { saveRun, listRuns, getRun } from '../lib/domain/stockScreen/service.js'

const homes = []
function tmpConfig() {
  const home = mkdtempSync(join(tmpdir(), 'ss-facade-'))
  homes.push(home)
  return loadConfig({ home })
}
after(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }) })

// ---------------------------------------------------------------- catalogs

test('STOCK_SCREEN_TOOL_SPECS: three tools with the expected names and params', () => {
  assert.deepEqual(STOCK_SCREEN_TOOL_SPECS.map(s => s.name), [
    'invest_stock_screen', 'invest_stock_screen_fields', 'invest_stock_screen_runs'
  ])
  const screen = STOCK_SCREEN_TOOL_SPECS[0]
  for (const key of ['description', 'market', 'filters', 'retrieve', 'sort', 'plan', 'request', 'pageFrom', 'pageCount', 'allPages']) {
    assert.ok(screen.parameters?.[key], `invest_stock_screen should declare ${key}`)
  }
  assert.ok(String(screen.description).includes('选股'))
})

test('STOCK_SCREEN_CLI_COMMANDS: names match tools and include usage', () => {
  assert.deepEqual(Object.keys(STOCK_SCREEN_CLI_COMMANDS).sort(), [
    'stock-screen', 'stock-screen-fields', 'stock-screen-runs'
  ])
  for (const [name, spec] of Object.entries(STOCK_SCREEN_CLI_COMMANDS)) {
    assert.ok(spec.usage?.includes(name), `${name} usage should mention itself`)
    assert.equal(typeof spec.run, 'function')
  }
})

test('catalogPayload: groups by class, filters by keyword and counts', () => {
  const catalog = {
    catalog: {
      SimpleProperty: [
        { name: 'PE_TTM', value: 301, comment: 'TTM市盈率' },
        { name: 'PB', value: 302, comment: '市净率' }
      ],
      Indicator: [{ name: 'MACD', value: 501, comment: 'MACD' }]
    },
    categories: ['SimpleProperty', 'Indicator']
  }
  const all = catalogPayload(catalog, null, null)
  assert.equal(all.ok, true)
  assert.equal(all.total, 3)
  assert.deepEqual(Object.keys(all.categories).sort(), ['Indicator', 'SimpleProperty'])
  const pe = catalogPayload(catalog, 'SimpleProperty', '市盈')
  assert.equal(pe.total, 1)
  assert.equal(pe.categories.SimpleProperty[0].name, 'PE_TTM')
  assert.deepEqual(catalogPayload(catalog, 'Indicator', 'nomatch').categories, {})
})

// ---------------------------------------------------------------- runs

test('runs: save, list and get a stored run; missing id returns error envelope', () => {
  const config = tmpConfig()
  const run = { id: 'ss_abcdef0123456789', createdAt: new Date().toISOString(), status: 'ok', result: { count: 1, items: [] } }
  saveRun(config, run)
  const list = listRuns(config, 10)
  assert.equal(list.length, 1)
  assert.equal(list[0].id, run.id)
  assert.equal(getRun(config, run.id).status, 'ok')
  assert.equal(getRun(config, 'ss_missing'), null)
})

test('runsPayload: by runId reads detail; otherwise lists summaries; missing id errors', async () => {
  const config = tmpConfig()
  saveRun(config, { id: 'ss_1234567890abcdef', createdAt: new Date().toISOString(), status: 'ok', result: { count: 0, items: [] } })
  const detail = await runsPayload(config, { runId: 'ss_1234567890abcdef' })
  assert.equal(detail.ok, true)
  assert.equal(detail.run.id, 'ss_1234567890abcdef')
  const listing = await runsPayload(config, { limit: 5 })
  assert.equal(listing.ok, true)
  assert.equal(listing.count, 1)
  const missing = await runsPayload(config, { runId: 'nope' })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /run 不存在/)
})

test('screenPayload: needs_input envelope for ambiguous natural language', async () => {
  const config = tmpConfig()
  const result = await screenPayload(config, { description: '港股好股票' })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'needs_input')
  assert.ok(Array.isArray(result.unresolved))
  assert.ok(result.hint)
})
