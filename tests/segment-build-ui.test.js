import test from 'node:test'
import assert from 'node:assert/strict'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'

test('section controls expose quarter ranges, builds and FCF inputs', () => {
  const html = renderInteractivePage(null, 't')
  assert.ok(html.includes('id="segQuarters"'))
  assert.ok(html.includes('id="segBuildBtn"'))
  assert.ok(html.includes('id="segForceBtn"'))
  assert.ok(html.includes('id="incomeQuarters"'))
  assert.ok(html.includes('id="incomeBuildBtn"'))
  assert.ok(html.includes('id="incomeForceBtn"'))
  assert.ok(html.includes('id="fcfQuarter"'))
  assert.ok(html.includes('id="fcfBuildBtn"'))
  assert.ok(html.includes('id="fcfForceBtn"'))
  assert.ok(html.includes('/invest/api/segments/build?ticker='))
  for (const label of ['1个季度', '4个季度', '8个季度', '16个季度']) {
    assert.ok(html.includes(label), 'missing quarter option ' + label)
  }
})

test('rebuildSegmentsOnly re-ingests segments from local filings', async () => {
  const { loadConfig } = await import('../lib/core/config.js')
  const { rebuildSegmentsOnly } = await import('../lib/application/profileData.js')
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const res = await rebuildSegmentsOnly(config, '00700')
  assert.equal(res.ok, true)
  assert.ok(res.segments > 0)
  assert.ok(res.values > 0)
  assert.ok(res.periods.length > 0)
})