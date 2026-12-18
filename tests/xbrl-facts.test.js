import test from 'node:test'
import assert from 'node:assert/strict'
import { xbrlDurationFacts } from '../lib/infra/base/html.js'

const FACT =
  '<ix:nonFraction name="us-gaap:PaymentsToAcquirePropertyPlantAndEquipment" ' +
  'contextRef="c-1" scale="6" unitRef="usd">11,776</ix:nonFraction>'

function filing(period) {
  return `<xbrli:context id="c-1"><xbrli:startDate>${period.start}</xbrli:startDate>` +
    `<xbrli:endDate>${period.end}</xbrli:endDate></xbrli:context>` +
    FACT +
    '<ix:nonFraction name="us-gaap:Assets" contextRef="c-2" scale="6" unitRef="usd">9,999</ix:nonFraction>'
}

test('xbrlDurationFacts reads a duration fact, its period and its scale', () => {
  const facts = xbrlDurationFacts(
    filing({ start: '2025-08-29', end: '2026-02-26' }),
    /^us-gaap:PaymentsToAcquirePropertyPlantAndEquipment$/i
  )
  assert.deepEqual(facts, [
    { startDate: '2025-08-29', endDate: '2026-02-26', months: 6, value: 11776, currency: 'USD' }
  ])
})

test('xbrlDurationFacts ignores instant facts and a missing context', () => {
  const html =
    '<xbrli:context id="c-1"><xbrli:instant>2026-02-26</xbrli:instant></xbrli:context>' +
    FACT +
    '<ix:nonFraction name="us-gaap:PaymentsToAcquirePropertyPlantAndEquipment" contextRef="missing" scale="6">5</ix:nonFraction>'
  assert.deepEqual(
    xbrlDurationFacts(html, /^us-gaap:PaymentsToAcquirePropertyPlantAndEquipment$/i),
    []
  )
})
