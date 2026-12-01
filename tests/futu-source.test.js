import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// runFutuCommand is internal; exercise its output-parsing contract via a
// tiny fake provider script that mimics iagent's stdout summary + file write.
test('futu provider parses a stdout summary with an output file path', async () => {
  const { loadConfig } = await import('../lib/infra/base/config.js')
  const { fetchStatements } = await import('../lib/infra/futu/statements.js')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'futu-src-'))
  const outJson = path.join(tmp, 'tsm_statements.json')
  const script = path.join(tmp, 'fake_fetch.mjs')

  const statementsDoc = {
    ticker: 'TSM',
    code: 'US.TSM',
    market: 'US',
    currency: 'TWD',
    unit: 'million',
    financialType: 10,
    cumulative: false,
    statements: {
      income: {
        fields: [],
        reports: [
          {
            period: '2025-12-31',
            periodEnd: '2025-12-31',
            fiscalYear: 2025,
            ftype: 7,
            currency: 'TWD',
            items: [{ fieldId: 8002, value: 123 }]
          }
        ]
      },
      balance: { fields: [], reports: [] },
      cashflow: { fields: [], reports: [] }
    },
    errors: {}
  }
  fs.writeFileSync(outJson, JSON.stringify(statementsDoc))

  // The fake provider writes a JSON summary whose `output` points at the file.
  const docLiteral = JSON.stringify(JSON.stringify(statementsDoc))
  const outLiteral = JSON.stringify(outJson)
  fs.writeFileSync(
    script,
    [
      "import fs from 'node:fs'",
      'const out = ' + outLiteral,
      'fs.writeFileSync(out, ' + docLiteral + ')',
      "console.log(JSON.stringify({ status: 'ok', output: out, periods: { income: 1, balance: 0, cashflow: 0 }, errors: {} }))"
    ].join('\n')
  )

  const config = loadConfig({
    home: tmp,
    raw: { sources: { futu: { command: process.execPath, args: [script], timeoutMs: 60000 } } }
  })
  const res = await fetchStatements({ ticker: 'TSM', periods: 16, config, force: true })
  assert.equal(res.provider, 'futu')
  assert.equal(res.data.market, 'US')
  assert.equal(res.data.statements.income.reports.length, 1)
  fs.rmSync(tmp, { recursive: true, force: true })
})
