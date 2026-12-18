import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { extractFromFiles } from '../lib/domain/keywordMetrics/service.js'

const TAG = 'us-gaap:PaymentsToAcquirePropertyPlantAndEquipment'

function filing(dir, name, facts, tag = TAG) {
  const contexts = facts
    .map(
      (f, i) =>
        `<xbrli:context id="c-${i + 1}"><xbrli:startDate>${f.start}</xbrli:startDate>` +
        `<xbrli:endDate>${f.end}</xbrli:endDate></xbrli:context>`
    )
    .join('')
  const values = facts
    .map(
      (f, i) =>
        `<ix:nonFraction name="${tag}" contextRef="c-${i + 1}" scale="6" unitRef="usd">${f.value}</ix:nonFraction>`
    )
    .join('')
  fs.writeFileSync(path.join(dir, name), `<html><body>${contexts}${values}</body></html>`)
  return { name, file: path.join(dir, name) }
}

test('capex prefers inline-XBRL facts over prose and derives quarters from durations', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xbrl-capex-'))
  const config = loadConfig({ home })
  const dir = path.join(config.paths.reports, 'MU')
  fs.mkdirSync(dir, { recursive: true })
  const files = [
    filing(dir, 'MU_2026-03-19_10-Q.html', [
      { start: '2025-08-29', end: '2026-02-26', value: '11,776' },
      { start: '2024-08-30', end: '2025-02-27', value: '7,261' }
    ]),
    filing(dir, 'MU_2025-12-18_10-Q.html', [
      { start: '2025-08-29', end: '2025-11-27', value: '5,389' }
    ])
  ]
  // A misleading prose figure in the same filing must not overlay the XBRL fact.
  fs.appendFileSync(
    files[0].file,
    '<p>During the quarter, capital expenditures of US$51 million were disclosed.</p>'
  )

  const { rows } = await extractFromFiles(config, 'MU', files, 9, 'USD', ['ICS_CAPEX'])
  const byPeriod = Object.fromEntries(rows.map((row) => [row.fiscal_period, row.value]))
  assert.equal(byPeriod['2025Q4'], 5389)
  assert.equal(byPeriod['2026Q1'], 6387) // 11776 - 5389, not the prose 51
  // 2025Q1 needs the 2024Q4 base from a 3-month filing; no such filing here.
  assert.equal(byPeriod['2025Q1'], undefined)
})

test('META-style PaymentsOfDividendsCommonStock is recognised as a dividend tag', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbrl-meta-div-'))
  const config = loadConfig({ home: dir })
  const metaDir = path.join(config.paths.reports, 'META')
  fs.mkdirSync(metaDir, { recursive: true })
  // META splits each quarter into two component facts (class A + class B) plus
  // a total that shares the same context and a different tag.
  const divTag = 'us-gaap:PaymentsOfDividendsCommonStock'
  const div = filing(metaDir, 'META_2026-04-30_10-Q.html', [
    { start: '2026-01-01', end: '2026-03-31', value: '1346' }
  ], divTag)
  // Also emit a non-matching tag in the same file to guard per-tag cache keys.
  fs.appendFileSync(
    div.file,
    '<ix:nonFraction name="us-gaap:DividendsCommonStock" contextRef="c-1" scale="6" unitRef="usd">1370</ix:nonFraction>'
  )
  return import('../lib/domain/keywordMetrics/service.js').then(async ({ extractFromFiles }) => {
    const { rows } = await extractFromFiles(config, 'META', [div], 12, 'USD', ['DIVIDENDS_PAID'])
    const byPeriod = Object.fromEntries(rows.map((r) => [r.fiscal_period, r.value]))
    assert.equal(byPeriod['2026Q1'], 1346)
  })
})

test('buyback and dividend facts are read by their own tags, not a shared cache', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xbrl-returns-'))
  const config = loadConfig({ home })
  const dir = path.join(config.paths.reports, 'GOOG')
  fs.mkdirSync(dir, { recursive: true })
  // Both metrics appear in the SAME filing with different values. A file-keyed
  // cache would reuse the first tag's facts for the second metric.
  const rep = '<ix:nonFraction name="us-gaap:PaymentsForRepurchaseOfCommonStock" contextRef="c-1" scale="6" unitRef="usd">15,000</ix:nonFraction>'
  const div = '<ix:nonFraction name="us-gaap:PaymentsOfDividends" contextRef="c-1" scale="6" unitRef="usd">2,500</ix:nonFraction>'
  const ctx = '<xbrli:context id="c-1"><xbrli:startDate>2026-01-01</xbrli:startDate><xbrli:endDate>2026-03-31</xbrli:endDate></xbrli:context>'
  const file = path.join(dir, 'GOOG_2026-04-30_10-Q.html')
  fs.writeFileSync(file, `<html><body>${ctx}${rep}${div}</body></html>`)

  const { rows } = await extractFromFiles(config, 'GOOG', [{ name: path.basename(file), file }], 12, 'USD', [
    'SHARE_BUYBACK',
    'DIVIDENDS_PAID'
  ])
  const byCode = Object.fromEntries(rows.map((row) => [row.metric_code, row.value]))
  assert.equal(byCode['SHARE_BUYBACK'], 15000)
  assert.equal(byCode['DIVIDENDS_PAID'], 2500)
})
