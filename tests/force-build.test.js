import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRichProfile } from '../lib/application/profileData.js'
import { loadConfig } from '../lib/infra/base/config.js'
import { requireDataHome } from './helpers/workspace.js'

test('buildRichProfile with force=true succeeds for an issuer with filings', async (t) => {
  const home = requireDataHome(t)
  if (!home) return
  const config = loadConfig({ home })
  const rich = await buildRichProfile(config, 'BABA', { quarters: 36, force: true })
  assert.equal(rich.ok, true)
  assert.ok(rich.periods.length > 0)
  assert.ok(rich.compositions.income.length > 0)
})
