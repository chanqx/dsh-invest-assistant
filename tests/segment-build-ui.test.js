import test from 'node:test'
import assert from 'node:assert/strict'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'
import { requireDataHome } from './helpers/workspace.js'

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
