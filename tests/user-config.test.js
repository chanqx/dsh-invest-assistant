/**
 * L1 user-config management: read/write the workspace overrides for
 * keyword-metrics and segment-extraction.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/core/config.js'
import { get, set, reset, summary, SECTIONS } from '../lib/interaction/config/userConfig.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'invest-cfg-'))
}

test('keyword metrics default to the bundle, then become a user override', () => {
  const home = tempHome()
  const config = loadConfig({ home })

  const before = get(config, { section: 'keyword-metrics', ticker: '00700' })
  assert.equal(before.ok, true)
  assert.equal(before.source, 'bundle')
  assert.ok(before.value.some((entry) => entry.code === 'DIVIDENDS_PAID'))

  const written = set(config, {
    section: 'keyword-metrics',
    ticker: '00700',
    value: [{ code: 'DIVIDENDS_PAID', keywords: '股息', hint: '自定义' }],
  })
  assert.equal(written.ok, true)
  assert.equal(written.source, 'user')
  assert.deepEqual(written.value, [{ code: 'DIVIDENDS_PAID', keywords: '股息', hint: '自定义' }])

  // The user file materializes the merged map, so the bundle's other companies
  // keep working after loadConfig() switches to the user copy.
  const raw = JSON.parse(fs.readFileSync(path.join(home, 'config', 'keyword-metrics.json'), 'utf8'))
  assert.deepEqual(Object.keys(raw.companies).sort(), ['00700', 'BABA', 'GOOG'])
  assert.deepEqual(raw.companies['00700'], [{ code: 'DIVIDENDS_PAID', keywords: '股息', hint: '自定义' }])
  // The merged user copy now shadows the bundle for every company, and the
  // untouched companies still carry their bundled rules.
  const other = get(config, { section: 'keyword-metrics', ticker: 'BABA' })
  assert.equal(other.source, 'user')
  assert.ok(other.value.some((entry) => entry.code === 'ICS_CAPEX'))
})

test('keyword metrics accept a whole companies map', () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const written = set(config, {
    section: 'keyword-metrics',
    value: { companies: { TEST: [{ code: 'REVENUE', keywords: '收入' }] } },
  })
  assert.equal(written.ok, true)
  assert.deepEqual(Object.keys(written.value.companies).sort(), ['00700', 'BABA', 'GOOG', 'TEST'])
})

test('segment extraction writes a per-ticker override and loadExtractionConfig sees it', async () => {
  const home = tempHome()
  const config = loadConfig({ home })

  const before = get(config, { section: 'segment-extraction', ticker: '00700' })
  assert.equal(before.source, 'bundle')

  const written = set(config, {
    section: 'segment-extraction',
    ticker: '00700',
    value: { segments: [{ segmentCode: 'NEW', segmentName: '新分部', aliases: ['新分部'] }] },
  })
  assert.equal(written.ok, true)
  assert.equal(written.source, 'user')
  const file = path.join(home, 'config', 'extraction', '00700.json')
  assert.ok(fs.existsSync(file))
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(stored.companyCode, '00700')
  assert.deepEqual(stored.segments.map((s) => s.segmentCode), ['NEW'])

  // loadExtractionConfig (the read path the segment domain uses) returns the override.
  const { loadExtractionConfig } = await import('../lib/core/config.js')
  const effective = loadExtractionConfig(config, '00700')
  assert.deepEqual(effective.segments.map((s) => s.segmentCode), ['NEW'])
  assert.equal(effective.companyName, '腾讯控股', 'bundle metadata is preserved by the merge')
})

test('reset removes the override and reverts to the bundle value', () => {
  const home = tempHome()
  const config = loadConfig({ home })
  set(config, { section: 'keyword-metrics', ticker: '00700', value: [{ code: 'REVENUE', keywords: 'x' }] })
  assert.equal(get(config, { section: 'keyword-metrics', ticker: '00700' }).source, 'user')
  const after = reset(config, { section: 'keyword-metrics', ticker: '00700' })
  assert.equal(after.removed, true)
  assert.equal(after.source, 'bundle')
})

test('unknown sections and missing tickers are rejected', () => {
  const config = loadConfig({ home: tempHome() })
  assert.throws(() => get(config, { section: 'nope' }), /unknown config section/)
  assert.throws(() => get(config, { section: 'segment-extraction' }), /requires a ticker/)
  assert.deepEqual(Object.keys(SECTIONS), ['keyword-metrics', 'segment-extraction'])
})

test('summary lists every writable section with its effective source', () => {
  const config = loadConfig({ home: tempHome() })
  const info = summary(config, { ticker: '00700' })
  assert.equal(info.ok, true)
  assert.deepEqual(info.sections.map((s) => s.section), ['keyword-metrics', 'segment-extraction'])
  assert.ok(info.sections.every((s) => s.source === 'bundle'))
})

test('summary without a ticker still reports every section', () => {
  // segment-extraction is ticker-scoped: summarizing it without a ticker must not
  // throw, otherwise the "what can I edit" call fails for the whole workspace.
  const config = loadConfig({ home: tempHome() })
  const info = summary(config, {})
  assert.equal(info.ok, true)
  const bySection = Object.fromEntries(info.sections.map((s) => [s.section, s]))
  assert.equal(bySection['keyword-metrics'].source, 'bundle')
  assert.equal(bySection['segment-extraction'].source, 'requires-ticker')
  assert.match(bySection['segment-extraction'].error, /requires a ticker/)
})
