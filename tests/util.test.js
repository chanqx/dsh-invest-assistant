import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchText } from '../lib/infra/base/util.js'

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
