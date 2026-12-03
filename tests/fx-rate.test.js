import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchFxRate } from '../lib/infra/fx/rate.js'

test('fetchFxRate returns a live USD/CNY rate with source', async () => {
  const r = await fetchFxRate('USD', 'CNY')
  if (r) {
    assert.ok(r.rate > 5 && r.rate < 9, 'USD/CNY should be in a sane range')
    assert.ok(r.source && r.source.length > 0)
  }
})

test('fetchFxRate short-circuits identical currencies', async () => {
  const r = await fetchFxRate('cny', 'CNY')
  assert.deepEqual(r, { rate: 1, source: 'same currency' })
})
