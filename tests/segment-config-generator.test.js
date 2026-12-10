import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { generateSegmentConfig } from '../lib/application/segmentConfigGenerator.js'
import { tempHome } from './helpers/workspace.js'

const NVDA_EXCERPT = `
Note 14 – Segment Information
Our two operating segments are "Compute & Networking" and "Graphics."
Compute & Networking: Data Center, Networking. Graphics: GeForce, Professional Visualization.
The accounting policies of the segments are the same as those described in the summary of significant accounting policies.
Revenues by segment were as follows (in millions):
Compute & Networking  100,000   90,000
Graphics  50,000   40,000
Total  150,000   130,000
Operating income by segment:
Compute & Networking  60,000
Graphics  20,000
`

function writeNvdaFixture(config) {
  const dir = path.join(config.paths.reports, 'NVDA')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'NVDA_2026-02-25_10-K.html')
  fs.writeFileSync(
    file,
    `<html><body><p>${NVDA_EXCERPT}</p><p>Fiscal year ended 1/26/2025. Amounts in millions of U.S. dollars.</p></body></html>`
  )
  return file
}

test('generateSegmentConfig: rule-only extraction from an HTML filing, no download', async () => {
  const config = loadConfig({ home: tempHome('seggen-') })
  writeNvdaFixture(config)
  const result = await generateSegmentConfig(config, 'NVDA', { download: false, save: false, chat: null })
  assert.equal(result.ok, true, result.error)
  assert.ok(result.config.segments.some((s) => s.segmentName.includes('Compute & Networking')))
  assert.ok(result.config.segments.some((s) => s.segmentName.includes('Graphics')))
  assert.ok(result.config.metricMappingRules.some((r) => r.standardMetricCode === 'REVENUE'))
  assert.equal(result.config.companyCode, 'NVDA')
  assert.equal(result.config.market, 'NASDAQ')
  assert.equal(result.config.defaultCurrency, 'USD')
  assert.equal(result.config.fiscalYearEndMonth, 12)
  assert.equal(result.engine, 'rules')
  assert.equal(result.file, null)
  assert.equal(result.config.needsReview, true)
})

test('generateSegmentConfig: save writes user config without overwriting by default', async () => {
  const config = loadConfig({ home: tempHome('seggen-save-') })
  writeNvdaFixture(config)
  const opts = { download: false, chat: null }
  const first = await generateSegmentConfig(config, 'NVDA', { ...opts, save: true })
  assert.equal(first.ok, true, first.error)
  assert.ok(fs.existsSync(first.file))
  const saved = JSON.parse(fs.readFileSync(first.file, 'utf8'))
  assert.equal(saved.companyCode, 'NVDA')
  const second = await generateSegmentConfig(config, 'NVDA', { ...opts, save: true })
  assert.equal(second.ok, true)
  assert.equal(second.file, null)
  assert.ok(second.warnings.some((w) => w.includes('未覆盖')))
  const third = await generateSegmentConfig(config, 'NVDA', { ...opts, save: true, replace: true })
  assert.equal(third.ok, true)
  assert.equal(third.file, first.file)
})

test('generateSegmentConfig: merges LLM proposal with rule evidence', async () => {
  const config = loadConfig({ home: tempHome('seggen-llm-') })
  writeNvdaFixture(config)
  const chat = async () =>
    JSON.stringify({
      segments: [
        { segmentName: 'Compute & Networking', segmentCode: 'compute_networking', aliases: ['计算与网络'] },
        { segmentName: 'Graphics', segmentCode: 'graphics' }
      ],
      metricMappingRules: [{ standardMetricCode: 'REVENUE', rawMetricNames: ['Revenues'] }],
      fiscalYearEndMonth: 1,
      defaultCurrency: 'USD'
    })
  const result = await generateSegmentConfig(config, 'NVDA', { download: false, save: false, chat })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.engine, 'rules+llm')
  assert.equal(result.config.fiscalYearEndMonth, 1)
  assert.ok(result.config.segments[0].aliases.includes('计算与网络'))
})

test('generateSegmentConfig: fails cleanly when no filing is available', async () => {
  const config = loadConfig({ home: tempHome('seggen-empty-') })
  const result = await generateSegmentConfig(config, 'NVDA', { download: false, chat: null })
  assert.equal(result.ok, false)
  assert.match(result.error, /no local filing/)
})
