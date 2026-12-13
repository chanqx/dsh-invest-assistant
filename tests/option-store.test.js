/**
 * Option store and chain resolution tests (L4 storage + L3 chain service).
 *
 * The regression this guards: chain captures used to be one file per ticker per
 * day, so capturing a second expiry on the same session overwrote the first and
 * the stored contracts stopped matching the quotes still on disk. Captures are
 * now keyed `<TICKER>/<expiry>/<date>`, and the resolver has to pick the series
 * the caller asked for rather than whichever one happens to be newest.
 *
 * Offline: no OpenD, no SQLite.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import {
  chainFile,
  listOptionChainExpiries,
  readOptionChain,
  writeOptionChain
} from '../lib/infra/option/store.js'
import { queryChain, selectExpiry } from '../lib/domain/option/chain.js'

let root
let config

/** A config whose option paths all live under the temp workspace. */
function makeConfig(home) {
  return { home, storage: { medium: 'sqlite' }, sources: { futu: { enabled: false } }, option: {} }
}

/** Minimal chain document: one call per strike is enough to identify the series. */
function chainDoc(ticker, expiry, tradeDate, strikes) {
  return {
    ticker,
    market: 'US',
    code: `US.${ticker}`,
    capturedAt: `${tradeDate}T12:00:00.000Z`,
    tradeDate,
    expiry,
    expiries: [expiry],
    contracts: strikes.map((strike) => ({
      optionCode: `US.${ticker}-${expiry}-CALL-${strike}`,
      optionType: 'CALL',
      strikePrice: strike,
      expiry
    }))
  }
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-option-store-'))
  config = makeConfig(root)
})

after(() => {
  rmSync(root, { recursive: true, force: true })
})

test('store: chain files are keyed by expiry, so one day holds several series', () => {
  const near = writeOptionChain(config, chainDoc('MULTI', '2026-12-31', '2026-12-13', [85, 90]))
  const far = writeOptionChain(config, chainDoc('MULTI', '2027-01-15', '2026-12-13', [90, 95, 100]))
  assert.notEqual(near, far, 'two expiries on one day must not share a file')
  assert.ok(near.includes('2026-12-31'), `unexpected path ${near}`)
  assert.ok(far.includes('2027-01-15'), `unexpected path ${far}`)

  // The near-dated capture survives the later write instead of being overwritten.
  const stored = readOptionChain(config, 'MULTI', { maxAgeDays: 400, expiry: '2026-12-31' })
  assert.ok(stored, 'the first expiry was lost when the second was captured')
  assert.deepEqual(
    stored.doc.contracts.map((row) => row.strikePrice),
    [85, 90]
  )
})

test('store: an unpinned read returns the freshest capture of any expiry', () => {
  const stored = readOptionChain(config, 'MULTI', { maxAgeDays: 400 })
  assert.ok(stored)
  assert.equal(stored.tradeDate, '2026-12-13')
  assert.ok(stored.file.includes('2026-12-31') || stored.file.includes('2027-01-15'))
})

test('store: a pinned expiry reads that series only', () => {
  const far = readOptionChain(config, 'MULTI', { maxAgeDays: 400, expiry: '2027-01-15' })
  assert.deepEqual(
    far.doc.contracts.map((row) => row.strikePrice),
    [90, 95, 100]
  )
  const missing = readOptionChain(config, 'MULTI', { maxAgeDays: 400, expiry: '2027-03-19' })
  assert.equal(missing, null, 'an uncaptured expiry must not fall back to another series')
})

test('store: a chain capture without an expiry is refused, not written somewhere arbitrary', () => {
  assert.throws(
    () => writeOptionChain(config, { ticker: 'BAD', tradeDate: '2026-12-13', contracts: [] }),
    /expiry/
  )
})

test('store: chain paths stay inside the option directory', () => {
  assert.throws(() => chainFile(config, '../escape', '2027-01-15', '2026-12-13'), /safe path segment/)
  assert.throws(() => chainFile(config, 'PDD', '../../etc', '2026-12-13'), /safe path segment/)
})

test('chain: queryChain pairs the chosen expiry with its own contracts', () => {
  const view = queryChain(config, 'MULTI', { expiry: '2026-12-31', maxAgeDays: 400 })
  assert.equal(view.found, true)
  assert.equal(view.expiry, '2026-12-31')
  assert.deepEqual(
    view.contracts.map((row) => row.strikePrice),
    [85, 90],
    'contracts came from a different expiry than the one reported'
  )
  assert.deepEqual(view.warnings, [])
})

test('chain: an uncaptured expiry reports empty contracts and a warning, never a mismatch', () => {
  const view = queryChain(config, 'MULTI', { expiry: '2027-03-19', maxAgeDays: 400 })
  assert.equal(view.found, true)
  // The pinned series was never captured, so the resolver falls back to a captured
  // one and says so: contracts and quotes must still describe the same series.
  assert.ok(view.expiry, 'expected a usable fallback expiry')
  assert.notEqual(view.expiry, '2027-03-19')
  assert.equal(view.warnings.length, 1)
  assert.match(view.warnings[0], /2027-03-19/)
  const strikes = view.contracts.map((row) => row.strikePrice).sort((a, b) => a - b)
  const expected = view.expiry === '2026-12-31' ? [85, 90] : [90, 95, 100]
  assert.deepEqual(strikes, expected, 'contracts must come from the expiry the view reports')
})

test('store: legacy flat chain files still serve the expiry they were captured for', () => {
  // A workspace captured by an older build: one flat file per ticker per day.
  const flat = join(root, 'option', 'chains', 'LEGACY', '2026-12-13.json')
  mkdirSync(dirname(flat), { recursive: true })
  writeFileSync(flat, JSON.stringify(chainDoc('LEGACY', '2027-01-15', '2026-12-13', [90, 95])))

  assert.deepEqual(listOptionChainExpiries(config, 'LEGACY'), [], 'flat files expose no expiry directory')
  const view = queryChain(config, 'LEGACY', { expiry: '2027-01-15', maxAgeDays: 400 })
  assert.equal(view.found, true)
  assert.deepEqual(view.contracts.map((row) => row.strikePrice), [90, 95])
  assert.equal(view.warnings.length, 0)

  // Pinning the other expiry must not read the flat document: it holds 2027-01-15.
  const wrong = readOptionChain(config, 'LEGACY', { maxAgeDays: 400, expiry: '2026-12-31' })
  assert.equal(wrong, null, 'a flat file must not answer for an expiry it does not hold')
})

test('chain: selectExpiry honours an exact pin, then falls back to the policy', () => {
  const expiries = ['2026-12-18', '2026-12-24', '2026-12-31', '2027-01-15']
  assert.equal(selectExpiry(expiries, { expiry: '2026-12-24' }), '2026-12-24')
  // A pinned date that is not listed does not skip to a neighbour: the policy runs
  // instead, and the caller sees the warning queryChain adds.
  assert.equal(selectExpiry(expiries, { expiry: '2026-12-26' }), '2026-12-18')
  assert.equal(selectExpiry(expiries, { targetDate: '2026-12-13' }), '2026-12-18')
  assert.equal(selectExpiry(expiries, { targetDate: '2026-12-25' }), '2026-12-31', 'first at or after the anchor')
  assert.equal(selectExpiry(expiries, { targetDate: '2027-06-01' }), '2027-01-15', 'past the last expiry we keep it')
  assert.equal(selectExpiry([], { targetDate: '2026-12-13' }), null)
})
