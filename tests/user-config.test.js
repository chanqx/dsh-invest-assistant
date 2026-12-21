/**
 * L1 user-config management: read/write the workspace override for
 * segment-extraction.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { get, set, reset, summary, SECTIONS } from '../lib/interaction/config/userConfig.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'invest-cfg-'))
}

test('segment extraction writes a per-ticker override and loadExtractionConfig sees it', async () => {
  const home = tempHome()
  const config = loadConfig({ home })

  const before = get(config, { section: 'segment-extraction', ticker: '00700' })
  assert.equal(before.source, 'bundle')

  const written = set(config, {
    section: 'segment-extraction',
    ticker: '00700',
    value: { segments: [{ segmentCode: 'NEW', segmentName: '新分部', aliases: ['新分部'] }] }
  })
  assert.equal(written.ok, true)
  assert.equal(written.source, 'user')
  const file = path.join(home, 'config', 'segment', 'extraction', '00700.json')
  assert.ok(fs.existsSync(file))
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(stored.companyCode, '00700')
  assert.deepEqual(
    stored.segments.map((s) => s.segmentCode),
    ['NEW']
  )

  // loadExtractionConfig (the read path the segment domain uses) returns the override.
  const { loadExtractionConfig } = await import('../lib/infra/base/config.js')
  const effective = loadExtractionConfig(config, '00700')
  assert.deepEqual(
    effective.segments.map((s) => s.segmentCode),
    ['NEW']
  )
  assert.equal(effective.companyName, '腾讯控股', 'bundle metadata is preserved by the merge')
})

test('reset removes the override and reverts to the bundle value', () => {
  const home = tempHome()
  const config = loadConfig({ home })
  set(config, {
    section: 'segment-extraction',
    ticker: '00700',
    value: { segments: [{ segmentCode: 'X', segmentName: 'x' }] }
  })
  assert.equal(get(config, { section: 'segment-extraction', ticker: '00700' }).source, 'user')
  const after = reset(config, { section: 'segment-extraction', ticker: '00700' })
  assert.equal(after.removed, true)
  assert.equal(after.source, 'bundle')
})

test('unknown sections and missing tickers are rejected', () => {
  const config = loadConfig({ home: tempHome() })
  assert.throws(() => get(config, { section: 'nope' }), /unknown config section/)
  assert.throws(() => get(config, { section: 'segment-extraction' }), /requires a ticker/)
  assert.deepEqual(Object.keys(SECTIONS), ['segment-extraction'])
})

test('summary lists every writable section with its effective source', () => {
  const config = loadConfig({ home: tempHome() })
  const info = summary(config, { ticker: '00700' })
  assert.equal(info.ok, true)
  assert.deepEqual(
    info.sections.map((s) => s.section),
    ['segment-extraction']
  )
  assert.ok(info.sections.every((s) => s.source === 'bundle'))
})

test('summary without a ticker still reports every section', () => {
  // segment-extraction is ticker-scoped: summarizing it without a ticker must not
  // throw, otherwise the "what can I edit" call fails for the whole workspace.
  const config = loadConfig({ home: tempHome() })
  const info = summary(config, {})
  assert.equal(info.ok, true)
  const bySection = Object.fromEntries(info.sections.map((s) => [s.section, s]))
  assert.equal(bySection['segment-extraction'].source, 'requires-ticker')
  assert.match(bySection['segment-extraction'].error, /requires a ticker/)
})
