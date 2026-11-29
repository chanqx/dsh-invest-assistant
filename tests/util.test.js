import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fetchText, readJson, stripBom } from '../lib/infra/base/util.js'

test('fetchText honours a case-insensitive User-Agent header', async () => {
  // Local HTTP server echoes the UA back; no external network involved.
  const http = await import('node:http')
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/plain')
    res.end(String(req.headers['user-agent']))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const { text } = await fetchText(`http://127.0.0.1:${port}/`, { headers: { 'User-Agent': 'custom-agent/1.0' } })
    assert.equal(text, 'custom-agent/1.0')
    const lower = await fetchText(`http://127.0.0.1:${port}/`, { headers: { 'user-agent': 'lower-agent/2.0' } })
    assert.equal(lower.text, 'lower-agent/2.0')
  } finally {
    server.close()
  }
})

test('stripBom removes a leading UTF-8 BOM and leaves other text intact', () => {
  assert.equal(stripBom('\uFEFF{"a":1}'), '{"a":1}')
  assert.equal(stripBom('{"a":1}'), '{"a":1}')
  // A BOM in the middle is content, not a marker.
  assert.equal(stripBom('{"a":"\uFEFF"}'), '{"a":"\uFEFF"}')
  assert.equal(stripBom(''), '')
})

test('readJson tolerates a BOM written by a Windows editor', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bom-'))
  const file = path.join(dir, 'cfg.json')
  // PowerShell 5.1 `Set-Content -Encoding UTF8` produces exactly these bytes.
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"medium":"sqlite"}\n', 'utf8')]))
  assert.deepEqual(readJson(file), { medium: 'sqlite' })
  // An ordinary file keeps working.
  fs.writeFileSync(file, '{"medium":"mysql"}\n', 'utf8')
  assert.deepEqual(readJson(file), { medium: 'mysql' })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('stored ignore/patch files carry no BOM', () => {
  // A BOM here is invisible in review but breaks the host's JSON.parse.
  const root = path.join(import.meta.dirname, '..')
  for (const rel of ['package.json', 'cordis.patch.yml']) {
    const file = path.join(root, rel)
    const head = fs.readFileSync(file).subarray(0, 3)
    assert.ok(!(head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf), rel + ' must not start with a UTF-8 BOM')
  }
})
