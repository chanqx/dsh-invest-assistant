import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { fetchStatements } from '../lib/infra/statements.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stmt-source-'))
}

/** Every East Money report answers with one annual HK income row. */
function stubFetch() {
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    const rows = [
      {
        SECUCODE: '00700.HK',
        REPORT_DATE: '2025-12-31 00:00:00',
        DATE_TYPE_CODE: '001',
        CURRENCY: '人民币',
        STD_ITEM_CODE: '004001999',
        AMOUNT: 751766000000
      }
    ]
    const body = JSON.stringify({ result: { data: rows, pages: 1, count: rows.length } })
    return { ok: true, status: 200, statusText: 'OK', text: async () => body }
  }
  return () => {
    globalThis.fetch = original
  }
}

test('statements source: unknown provider names fail loudly', async () => {
  await assert.rejects(
    () => fetchStatements({ ticker: '00700', periods: 4, config: { sources: { statements: { provider: 'bloomberg' } } } }),
    /unknown statements provider: bloomberg/
  )
})

test('statements source: East Money answers by default, with no futu dependency', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  assert.equal(config.sources.statements.provider, 'eastmoney', 'the free datacenter answers first')
  assert.equal(config.sources.statements.fallback, false, 'and OpenD is never probed behind it')
  fs.rmSync(home, { recursive: true, force: true })
})

test('statements source: the default build never probes futu', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const restore = stubFetch()
  try {
    const res = await fetchStatements({ ticker: '00700', periods: 4, config })
    assert.equal(res.provider, 'eastmoney')
    assert.equal(res.warnings, undefined, 'the primary answered, so nothing fell back')
  } finally {
    restore()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('statements source: futu can be opted into, and a missing OpenD degrades to East Money with a reason', async () => {
  const home = tempHome()
  // Futu is unreachable here (no SDK / OpenD), so the free datacenter must answer.
  const config = loadConfig({ home, raw: { sources: { statements: { provider: 'futu', fallback: true } } } })
  const restore = stubFetch()
  try {
    const res = await fetchStatements({ ticker: '00700', periods: 4, config })
    assert.equal(res.provider, 'eastmoney')
    assert.ok(res.warnings?.length, 'the fallback is recorded, not silent')
    assert.match(res.warnings.join(' '), /fell back to eastmoney after futu:/)
  } finally {
    restore()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('statements source: fallback can be switched off', async () => {
  const home = tempHome()
  const config = loadConfig({ home, raw: { sources: { statements: { provider: 'futu', fallback: false } } } })
  const restore = stubFetch()
  try {
    await assert.rejects(
      () => fetchStatements({ ticker: '00700', periods: 4, config }),
      /no statements provider succeeded \(futu:/
    )
  } finally {
    restore()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('statements source: an explicit eastmoney provider never probes futu', async () => {
  const home = tempHome()
  const config = loadConfig({ home, raw: { sources: { statements: { provider: 'eastmoney', fallback: true } } } })
  const restore = stubFetch()
  try {
    const res = await fetchStatements({ ticker: '00700', periods: 4, config })
    assert.equal(res.provider, 'eastmoney')
    assert.equal(res.warnings, undefined, 'the primary answered, so nothing fell back')
  } finally {
    restore()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('statements source: <workspace>/config/infra/sources.json overrides the default', () => {
  const home = tempHome()
  try {
    const first = loadConfig({ home })
    assert.equal(first.configSource.sources, 'bundle')
    fs.mkdirSync(path.join(first.paths.userConfig, 'infra'), { recursive: true })
    fs.writeFileSync(
      path.join(first.paths.userConfig, 'infra', 'sources.json'),
      JSON.stringify({ statements: { provider: 'futu', fallback: false } })
    )
    const second = loadConfig({ home })
    assert.equal(second.configSource.sources, 'user')
    assert.equal(second.sources.statements.provider, 'futu')
    // A key the user file does not name keeps its default.
    assert.equal(second.sources.shareholderReturns.provider, 'eastmoney')
    // Plugin config arguments still win over the workspace file.
    const third = loadConfig({ home, raw: { sources: { statements: { fallback: true } } } })
    assert.equal(third.sources.statements.provider, 'futu', 'provider comes from the user file')
    assert.equal(third.sources.statements.fallback, true, 'the argument only overrides what it names')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
