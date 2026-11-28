import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../lib/infra/base/config.js'
import { buildRichProfile } from '../lib/application/profileData.js'

test('buildRichProfile with force=true succeeds for an issuer with filings', async () => {
  const config = loadConfig({ home: process.env.INVEST_ASSISTANT_HOME || '../invest-assistant-workspace' })
  const rich = await buildRichProfile(config, 'BABA', { quarters: 36, years: 3, force: true })
  assert.equal(rich.ok, true)
  assert.ok(rich.periods.length > 0)
  assert.ok(rich.compositions.income.length > 0)
})
