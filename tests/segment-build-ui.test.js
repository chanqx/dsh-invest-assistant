import test from 'node:test'
import assert from 'node:assert/strict'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'
import { requireDataHome, tempHome, routeContext } from './helpers/workspace.js'

test('section controls expose quarter inputs and builds', () => {
  const html = renderInteractivePage(null, 't')
  // Section panels are rendered client-side by render(), so the shipped shell
  // carries the range stepper plus the JS that emits the per-section controls.
  assert.ok(html.includes('id="rangeQ"'), 'missing global range input')
  assert.ok(html.includes('data-step-target="rangeQ"'), 'missing stepper buttons')
  assert.ok(html.includes('type="number"'), 'quarter control must be a number input')
  assert.ok(html.includes('data-step="-1"') && html.includes('data-step="1"'))
  for (const id of ['incomeQuarters', 'segQuarters', 'retQuarters', 'cashQuarters']) {
    assert.ok(html.includes("qstep('" + id + "'"), 'missing quarter control ' + id)
  }
  for (const id of [
    'segBuildBtn',
    'segForceBtn',
    'incomeBuildBtn',
    'incomeForceBtn',
    'retBuildBtn',
    'retForceBtn',
    'cashBuildBtn',
    'cashForceBtn'
  ]) {
    assert.ok(html.includes('id="' + id + '"'), 'missing build button ' + id)
  }
  assert.ok(html.includes('/invest/api/segments/build?ticker='))
  assert.ok(html.includes('强制构建'))
})

test('rebuildSegmentsOnly re-ingests segments from local filings', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const { loadConfig } = await import('../lib/infra/base/config.js')
  const { rebuildSegmentsOnly } = await import('../lib/application/profileData.js')
  const config = loadConfig({ home })
  const res = await rebuildSegmentsOnly(config, '00700')
  assert.equal(res.ok, true)
  assert.ok(res.segments > 0)
  assert.ok(res.values > 0)
  assert.ok(res.periods.length > 0)
})

// Regression: 强制构建 used to drop `force` on the way to ensureSegments, so the
// "store already has rows" gate returned cached data and no filing was ever parsed.
// A ticker without config/segment/extraction/<TICKER>.json keeps the forced path offline
// and fast: it reaches the extraction step and reports the missing config, which a
// non-forced call never does.
const UNCONFIGURED = 'ZZZZ'

test('ensureSegments: force bypasses the "already stored" gate', async (t) => {
  const home = tempHome()
  const { loadConfig } = await import('../lib/infra/base/config.js')
  const { ensureSegments } = await import('../lib/application/profileData.js')
  const config = loadConfig({ home })
  const stored = [{ ticker: UNCONFIGURED, segment_code: 'CORE' }]
  const storedValues = [{ ticker: UNCONFIGURED, fiscal_period: '2026Q3', value: 1 }]
  const store = {
    listSegments: () => stored,
    listSegmentValues: () => storedValues
  }

  const cached = await ensureSegments(config, UNCONFIGURED, store, { segmentOnly: true })
  assert.equal(cached.rebuilt, false)
  assert.deepEqual(cached.warnings, [], 'a non-force call must not consult filings')

  const forced = await ensureSegments(config, UNCONFIGURED, store, { segmentOnly: true, force: true })
  assert.equal(forced.rebuilt, false, 'nothing can be parsed without an extraction config')
  assert.ok(
    forced.warnings.some((w) => w.includes(`config/segment/extraction/${UNCONFIGURED}.json`)),
    `force must reach the extraction step, got: ${JSON.stringify(forced.warnings)}`
  )
})

test('webApi: segments/build forwards force and reports the parse outcome', async (t) => {
  const { routes, ctx } = routeContext()
  const { registerWebApi } = await import('../lib/interaction/api/webApi.js')
  const home = tempHome()
  registerWebApi(ctx, { home })

  // force=1 without an extraction config: the route itself succeeds (so the page
  // can still refresh), but the build must report failure instead of the previous
  // unconditional "✅ 完成".
  const forced = await routes
    .get('/invest/api/segments/build')
    .resource(new Request(`http://x/invest/api/segments/build?ticker=${UNCONFIGURED}&quarters=8&force=1`))
  assert.equal(forced.status, 200)
  const body = await forced.json()
  assert.equal(body.ok, true)
  assert.equal(body.skipped, false, 'force=1 is never a skip')
  assert.equal(body.rebuilt, false)
  assert.equal(body.build.success, false)
  assert.match(body.build.message, /分部|extraction/)
  assert.ok(Array.isArray(body.build.warnings))

  const missing = await routes
    .get('/invest/api/segments/build')
    .resource(new Request('http://x/invest/api/segments/build?force=1'))
  assert.equal(missing.status, 400)
})
