import test from 'node:test'
import assert from 'node:assert/strict'
import { registerWebApi, buildAllData } from '../lib/interaction/api/webApi.js'
import { loadConfig } from '../lib/infra/base/config.js'

test('webApi: registers health, profile and ui routes', () => {
  const routes = new Map()
  const ctx = {
    webServer: {
      register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
    },
    effect(fn) { fn() },
    logger: { warn() {} },
  }
  const dispose = registerWebApi(ctx, { home: '../invest-assistant-workspace' })
  assert.deepEqual([...routes.keys()].sort(), ['/invest/api/health', '/invest/api/income/build', '/invest/api/key-metrics/build', '/invest/api/profile', '/invest/api/returns/build', '/invest/api/segments/build', '/invest/ui'])
  dispose()
  assert.equal(routes.size, 0)
})

test('webApi: health returns ok JSON', async () => {
  const routes = new Map()
  const ctx = {
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    effect() {},
    logger: { warn() {} },
  }
  registerWebApi(ctx, { home: '../invest-assistant-workspace' })
  const res = await routes.get('/invest/api/health').resource(new Request('http://x/invest/api/health'))
  const body = await res.json()
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
})

test('webApi: ui page includes ticker, quarter, search and section controls', async () => {
  const routes = new Map()
  const ctx = {
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    effect() {},
    logger: { warn() {} },
  }
  registerWebApi(ctx, { home: '../invest-assistant-workspace' })
  const res = await routes.get('/invest/ui').resource(new Request('http://x/invest/ui'))
  const html = await res.text()
  assert.match(html, /id="tickerInput"/)
  assert.match(html, /id="searchBtn"/)
  assert.match(html, /id="incomeBuildBtn"/)
  assert.match(html, /id="retBuildBtn"/)
  assert.match(html, /id="retForceBtn"/)
  assert.match(html, /id="cashBuildBtn"/)
  assert.match(html, /id="cashForceBtn"/)
  assert.match(html, /id="trendModal"/)
  assert.match(html, /echarts/)
})

test('webApi: profile route builds and returns full profile', async () => {
  const routes = new Map()
  const ctx = {
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    effect() {},
    logger: { warn() {} },
  }
  registerWebApi(ctx, { home: '../invest-assistant-workspace' })
  const res = await routes.get('/invest/api/profile').resource(
    new Request('http://x/invest/api/profile?ticker=00700&quarters=8'),
  )
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.ok(body.profile.revenueProfit.keyMetrics.length > 0)
  assert.ok(body.profile.cashDebt.keyMetrics.length > 0)
  assert.ok(body.profile.shareholderReturns.trend.length > 0)
})

test('webApi: ticker with no local data returns an empty dossier, not an error', async () => {
  const routes = new Map()
  const ctx = {
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    effect() {},
    logger: { warn() {} },
  }
  registerWebApi(ctx, { home: '../invest-assistant-workspace' })
  const res = await routes.get('/invest/api/profile').resource(
    new Request('http://x/invest/api/profile?ticker=03690&quarters=16'),
  )
  const body = await res.json()
  // A plain query never acquires data: it still succeeds so the page can render
  // every section (with its build button) above the empty states.
  assert.equal(res.status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.empty, true)
  assert.equal(body.build.message, '复用本地数据')
  assert.equal(body.profile.identity.ticker, '03690')
  assert.equal(body.profile.revenueProfit.keyMetrics.length, 6)
  assert.ok(Array.isArray(body.profile.cashDebt.keyMetrics))
  assert.ok(Array.isArray(body.profile.shareholderReturns.trend))
  assert.ok(Array.isArray(body.rich.periods) && body.rich.periods.length === 0)
  assert.match(body.markdown, /## 一、收入和利润/)
  assert.match(body.markdown, /## 三、股东回报/)
})

test('webApi: income/build answers with the same build shape as returns/build', async () => {
  const routes = new Map()
  const ctx = {
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    effect() {},
    logger: { warn() {} },
  }
  registerWebApi(ctx, { home: '../invest-assistant-workspace' })
  // force=0 goes through the local-data gate; whether the gate skips depends on
  // this workspace's fin.db, so only the response contract is asserted here.
  const res = await routes.get('/invest/api/income/build').resource(
    new Request('http://x/invest/api/income/build?ticker=00700&quarters=4&force=0'),
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.ticker, '00700')
  assert.equal(body.quarters, 4)
  assert.equal(typeof body.skipped, 'boolean')
  assert.equal(typeof body.build.success, 'boolean')
  assert.ok(Array.isArray(body.build.warnings))
  const missing = await routes.get('/invest/api/income/build').resource(
    new Request('http://x/invest/api/income/build'),
  )
  assert.equal(missing.status, 400)
})

test('webApi: missing ticker returns 400', async () => {
  const routes = new Map()
  const ctx = {
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    effect() {},
    logger: { warn() {} },
  }
  registerWebApi(ctx, { home: '../invest-assistant-workspace' })
  const res = await routes.get('/invest/api/profile').resource(new Request('http://x/invest/api/profile'))
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.ok, false)
})