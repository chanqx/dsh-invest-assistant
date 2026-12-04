/**
 * Cash-flow metric tree contract: the shipped field mapping and metric catalog
 * must describe the same three-level tree. Guards against adding a mapping code
 * without a catalog entry (the value would be stored but never rendered).
 * @module tests/cashflow-tree
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-tree-'))
const cfg = loadConfig({ home })

test('every cashflow mapping code exists in the catalog under the cashflow statement', () => {
  const byCode = new Map(cfg.catalog.list.map((m) => [m.code, m]))
  for (const market of ['us', 'hk', 'cn']) {
    for (const code of Object.keys(cfg.fieldMapping.markets[market].cashflow)) {
      const def = byCode.get(code)
      assert.ok(def, `${market}.cashflow maps ${code} but the catalog has no such metric`)
      assert.equal(def.statement, 'cashflow', `${code} is mapped as cashflow but catalogued as ${def.statement}`)
    }
  }
})

test('the cashflow tree is at most three levels deep', () => {
  for (const def of cfg.catalog.list.filter((m) => m.statement === 'cashflow')) {
    assert.ok(cfg.catalog.levelOf(def.code) <= 3, `${def.code} is nested deeper than three levels`)
  }
})

test('the three activity totals and the cash bridge are root metrics', () => {
  for (const code of [
    'OPERATING_CF',
    'INVESTING_CF',
    'FINANCING_CF',
    'CASH_BEGIN',
    'FX_EFFECT',
    'CASH_NET_INCREASE',
    'CASH_END',
    'FREE_CASH_FLOW'
  ]) {
    assert.equal(cfg.catalog.get(code).parent ?? null, null, `${code} must stay a root metric`)
  }
})

test('CAPEX children sit under CAPEX so the sign convention is shared', () => {
  for (const code of ['CAPEX_PPE', 'CAPEX_INTANGIBLE']) {
    assert.equal(cfg.catalog.get(code).parent, 'CAPEX')
  }
  assert.equal(cfg.catalog.get('CAPEX').parent, 'INVESTING_CF')
})

test('legacy dividend and buyback codes survive for the shareholder-return pipeline', () => {
  for (const code of ['DIVIDENDS_PAID', 'SHARE_BUYBACK']) {
    const def = cfg.catalog.get(code)
    assert.ok(def, `${code} is referenced by derivePersist/shareholderReturns and must stay catalogued`)
    assert.equal(def.statement, 'cashflow')
  }
})
