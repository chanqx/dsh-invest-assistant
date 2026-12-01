import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { download, ensure, query } from '../lib/domain/filing/service.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'filing-domain-'))
}

/** Persist fake filing files for a ticker; names mirror the Eastmoney output. */
function seedFilings(home, ticker, names) {
  const config = loadConfig({ home })
  const dir = path.join(config.paths.reports, ticker)
  fs.mkdirSync(dir, { recursive: true })
  for (const name of names) fs.writeFileSync(path.join(dir, name), 'dummy')
  return config
}

test('filing: query lists local files newest first and never downloads', () => {
  const home = tempHome()
  const config = seedFilings(home, '00700', [
    'EM_20240401_100.pdf',
    'EM_20260401_300.pdf',
    'EM_20250401_200.txt',
    'notes.md'
  ])

  const result = query(config, '00700')
  assert.equal(result.ticker, '00700')
  assert.equal(result.market, 'HK')
  assert.equal(result.fileCount, 3, '.md files are not filings')
  assert.deepEqual(
    result.files.map((f) => f.name),
    ['EM_20260401_300.pdf', 'EM_20250401_200.txt', 'EM_20240401_100.pdf']
  )
  assert.deepEqual(
    result.files.map((f) => f.period),
    ['2026Q2', '2025Q2', '2024Q2']
  )
})

test('filing: query reports an empty directory instead of throwing', () => {
  const home = tempHome()
  const config = loadConfig({ home })
  const result = query(config, 'BABA')
  assert.equal(result.fileCount, 0)
  assert.deepEqual(result.files, [])
  assert.match(result.message, /没有财报文件/)
})

test('filing: download only downloads — statement build belongs to L2', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  let calls = 0
  const report = await download(config, '00700', {
    build: true,
    fetcher: async () => {
      calls += 1
      return { ticker: '00700', success: true, message: '下载了 2 份财报', warnings: [], fileCount: 2 }
    }
  })
  assert.equal(calls, 1)
  assert.equal(report.success, true)
  assert.equal(report.build, undefined, 'the L3 filing service must not chain a statement build')
})

test('filing: ensure reuses local files and downloads only when absent', async () => {
  const home = tempHome()
  const config = seedFilings(home, '00700', ['EM_20260401_300.pdf'])
  const reused = await ensure(config, '00700', {
    fetcher: async () => {
      throw new Error('must not download')
    }
  })
  assert.equal(reused.downloaded, false)
  assert.equal(reused.fileCount, 1)

  let calls = 0
  const fetched = await ensure(config, 'BABA', {
    fetcher: async () => {
      calls += 1
      return { ticker: 'BABA', success: true, message: '下载完成', warnings: [], fileCount: 1 }
    }
  })
  assert.equal(calls, 1)
  assert.equal(fetched.downloaded, true)
})
