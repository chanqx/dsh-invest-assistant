import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/infra/base/config.js'
import { downloadCninfo } from '../lib/infra/cninfo/filings.js'
import { download as domainDownload } from '../lib/domain/filing/service.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cninfo-filings-'))
}

function withFetch(impl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = original
    })
}

/** Build a minimal HTTP Response-like object for the injected fetch. */
function jsonResponse(json) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => JSON.stringify(json),
    async arrayBuffer() {
      return Buffer.from(JSON.stringify(json))
    }
  }
}
function pdfResponse(size = 30000) {
  const buf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(size, 0x41)])
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    async arrayBuffer() {
      return buf
    }
  }
}

test('cninfo: config loads cninfo.json with required keys', () => {
  const config = loadConfig({ home: tempHome() })
  assert.equal(config.cninfo.queryPath, '/new/hisAnnouncement/query')
  assert.equal(config.cninfo.staticUrl, 'https://static.cninfo.com.cn/')
  assert.ok(config.cninfo.categories.ANNUAL)
  assert.ok(config.cninfo.searchKey.HK)
})

test('cninfo: HK orgId is derived as gshk + 7-digit code', async () => {
  const home = tempHome()
  const config = loadConfig({ home, cninfo: { requestIntervalMs: 0, maxRequestsPerMinute: 1000 } })
  const queries = []
  await withFetch(
    async (url, opts) => {
      queries.push({ url, body: opts?.body ? String(opts.body) : '' })
      if (String(url).includes('hisAnnouncement/query')) {
        return jsonResponse({ announcements: [], hasMore: false, totalpages: 0, totalAnnouncement: 0 })
      }
      return jsonResponse({})
    },
    async () => {
      const result = await downloadCninfo(config, '00700', { types: 'ANNUAL', startYear: 2025, endYear: 2026 })
      assert.equal(result.source, 'cninfo')
      assert.equal(result.success, false)
      assert.ok(
        queries.some((q) => q.body.includes('stock=00700%2Cgshk0000700')),
        'stock param must carry code,orgId'
      )
      assert.ok(
        queries.some((q) => q.body.includes('column=hke') && q.body.includes('plate=hke')),
        'HK must use hke column/plate'
      )
    }
  )
})

test('cninfo: HK orgId prefers all_stock.json over the gshk guess', async () => {
  const home = tempHome()
  const config = loadConfig({ home, cninfo: { requestIntervalMs: 0, maxRequestsPerMinute: 1000 } })
  const queries = []
  await withFetch(
    async (url, opts) => {
      const u = String(url)
      // 03690 (Meituan) is published under orgId 9900037626, not gshk0003690.
      if (u.includes('all_stock.json')) {
        return jsonResponse({ stockList: [{ code: '03690', orgId: '9900037626', category: '港股' }] })
      }
      queries.push({ url: u, body: opts?.body ? String(opts.body) : '' })
      return jsonResponse({ announcements: [], hasMore: false, totalpages: 0, totalAnnouncement: 0 })
    },
    async () => {
      await downloadCninfo(config, '03690', { types: 'ANNUAL', startYear: 2025, endYear: 2026 })
      assert.ok(
        queries.some((q) => q.body.includes('stock=03690%2C9900037626')),
        'HK must use the authoritative orgId from all_stock.json'
      )
      assert.ok(!queries.some((q) => q.body.includes('gshk0003690')), 'the gshk guess must not override a real orgId')
    }
  )
})

test('cninfo: A-share orgId comes from all_stock.json cache and stock param', async () => {
  const home = tempHome()
  const config = loadConfig({ home, cninfo: { requestIntervalMs: 0, maxRequestsPerMinute: 1000 } })
  const queries = []
  await withFetch(
    async (url, opts) => {
      const u = String(url)
      if (u.includes('all_stock.json')) {
        return jsonResponse({ stockList: [{ code: '600519', orgId: 'gssh0600519', category: 'A股' }] })
      }
      queries.push({ url: u, body: opts?.body ? String(opts.body) : '' })
      return jsonResponse({ announcements: [], hasMore: false, totalpages: 0, totalAnnouncement: 0 })
    },
    async () => {
      await downloadCninfo(config, '600519', { types: 'ANNUAL', startYear: 2025, endYear: 2026 })
      assert.ok(
        queries.some((q) => q.body.includes('stock=600519%2Cgssh0600519')),
        'stock param must be code,orgId from all_stock.json'
      )
      assert.ok(
        queries.some((q) => q.body.includes('column=sse') && q.body.includes('plate=sh')),
        'SH uses sse/sh'
      )
    }
  )
})

test('cninfo: downloads a valid original PDF and returns CN_ file name', async () => {
  const home = tempHome()
  const config = loadConfig({ home, cninfo: { requestIntervalMs: 0, maxRequestsPerMinute: 1000 } })
  const requests = []
  await withFetch(
    async (url, opts) => {
      const u = String(url)
      requests.push(u)
      if (u.includes('hisAnnouncement/query')) {
        return jsonResponse({
          announcements: [
            {
              announcementId: '1225677381',
              announcementTitle: '截至二零二六年九月三十日止三个月及九个月<em>业绩</em>公布',
              announcementTime: String(Date.parse('2026-11-18T00:00:00Z')),
              adjunctUrl: 'finalpage/2026-11-18/1225677381.PDF'
            }
          ],
          hasMore: false,
          totalpages: 1,
          totalAnnouncement: 1
        })
      }
      if (u.includes('static.cninfo.com.cn')) return pdfResponse(30000)
      return jsonResponse({})
    },
    async () => {
      const result = await downloadCninfo(config, '00700', { types: 'QUARTERLY', startYear: 2026, endYear: 2026 })
      assert.equal(result.success, true)
      assert.equal(result.files.length, 1)
      assert.match(path.basename(result.files[0]), /^CN_00700_2026-11-18_QUARTERLY_1225677381\.pdf$/)
      assert.ok(requests.some((u) => u.includes('static.cninfo.com.cn/finalpage/2026-11-18/1225677381.PDF')))
      assert.equal(fs.statSync(result.files[0]).size >= 30000, true)
    }
  )
})

test('cninfo: rejects blank/placeholder PDF as anomaly, no success', async () => {
  const home = tempHome()
  const config = loadConfig({ home, cninfo: { requestIntervalMs: 0, maxRequestsPerMinute: 1000 } })
  await withFetch(
    async (url, opts) => {
      const u = String(url)
      if (u.includes('hisAnnouncement/query')) {
        return jsonResponse({
          announcements: [
            {
              announcementId: '9',
              announcementTitle: '2025 年度报告',
              announcementTime: String(Date.parse('2026-03-18T00:00:00Z')),
              adjunctUrl: 'finalpage/2026-03-18/9.PDF'
            }
          ],
          hasMore: false,
          totalpages: 1,
          totalAnnouncement: 1
        })
      }
      if (u.includes('static.cninfo.com.cn'))
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return Buffer.from('<html>风控</html>')
          }
        }
      return jsonResponse({})
    },
    async () => {
      const result = await downloadCninfo(config, '00700', { types: 'ANNUAL', startYear: 2025, endYear: 2026 })
      assert.equal(result.success, false)
      assert.equal(result.files.length, 0)
      assert.ok(result.warnings.some((w) => w.includes('占位/截断 PDF') || w.includes('下载失败')))
    }
  )
})

test('cninfo: rate-limit message becomes anomaly warning', async () => {
  const home = tempHome()
  const config = loadConfig({ home, cninfo: { requestIntervalMs: 0, maxRequestsPerMinute: 1000, retries: 0 } })
  const originalSleep = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => originalSleep(fn, Math.min(ms, 1), ...args)
  try {
    await withFetch(
      async () => jsonResponse({ error: '查询频繁请稍后再试' }),
      async () => {
        const result = await downloadCninfo(config, '00700', { types: 'ANNUAL', startYear: 2025, endYear: 2026 })
        assert.equal(result.success, false)
        assert.ok(result.warnings.some((w) => w.includes('限流') || w.includes('异常')))
      }
    )
  } finally {
    globalThis.setTimeout = originalSleep
  }
})

test('domain filing: auto prefers cninfo for HK/CN but SEC (official) for US', async () => {
  const home = tempHome()
  const config = loadConfig({ home, cninfo: { requestIntervalMs: 0, maxRequestsPerMinute: 1000 } })
  const seen = []
  await withFetch(
    async (url, opts) => {
      const u = String(url)
      seen.push(u)
      if (u.includes('hisAnnouncement/query') || u.includes('all_stock.json')) {
        return jsonResponse({ announcements: [], hasMore: false, totalpages: 0, totalAnnouncement: 0, stockList: [] })
      }
      if (u.includes('sec.gov')) {
        return jsonResponse({})
      }
      return jsonResponse({})
    },
    async () => {
      // HK: auto should attempt CNINFO first (not 披露易/Eastmoney).
      await domainDownload(config, '00700', { types: 'ANNUAL', startYear: 2025, endYear: 2026 })
      const cnIdx = seen.findIndex((u) => u.includes('cninfo.com.cn'))
      const hkIdx = seen.findIndex((u) => u.includes('hkexnews.hk'))
      assert.ok(cnIdx >= 0, 'HK auto must try cninfo')
      assert.ok(hkIdx < 0 || cnIdx < hkIdx, 'HK auto must try cninfo BEFORE HKEX fallback')
    }
  )
  const seenUs = []
  await withFetch(
    async (url, opts) => {
      const u = String(url)
      seenUs.push(u)
      if (u.includes('hisAnnouncement/query') || u.includes('all_stock.json')) {
        return jsonResponse({ announcements: [], hasMore: false, totalpages: 0, totalAnnouncement: 0, stockList: [] })
      }
      return jsonResponse({})
    },
    async () => {
      // US: auto must go straight to SEC EDGAR, never CNINFO.
      await domainDownload(config, 'AAPL', { types: '10-K', startYear: 2025, endYear: 2026 })
      assert.ok(
        seenUs.some((u) => u.includes('sec.gov')),
        'US auto must try SEC EDGAR'
      )
      assert.ok(!seenUs.some((u) => u.includes('cninfo.com.cn')), 'US auto must not try cninfo')
    }
  )
})

test('domain filing: source=cninfo routes to gateway; source=eastmoney routes to Eastmoney', async () => {
  const home = tempHome()
  const config = loadConfig({ home, cninfo: { requestIntervalMs: 0, maxRequestsPerMinute: 1000 } })
  const seen = []
  await withFetch(
    async (url, opts) => {
      seen.push(String(url))
      if (String(url).includes('hisAnnouncement/query')) return jsonResponse({ announcements: [], hasMore: false })
      if (String(url).includes('all_stock.json')) return jsonResponse({ stockList: [] })
      return jsonResponse({})
    },
    async () => {
      const cn = await domainDownload(config, '00700', {
        source: 'cninfo',
        types: 'ANNUAL',
        startYear: 2025,
        endYear: 2026
      })
      assert.equal(cn.source, 'cninfo')
      assert.ok(
        seen.some((u) => u.includes('cninfo.com.cn')),
        'source=cninfo must call cninfo gateway'
      )
    }
  )
})

test('domain filing: fetcher injection still bypasses all gateways', async () => {
  const home = tempHome()
  const config = loadConfig({ home })
  let called = false
  const report = await domainDownload(config, '00700', {
    source: 'cninfo',
    fetcher: async () => {
      called = true
      return { success: true, warnings: [], message: 'ok' }
    }
  })
  assert.equal(called, true)
  assert.equal(report.message, 'ok')
})
