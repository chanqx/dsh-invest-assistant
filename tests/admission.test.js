import test from 'node:test'
import assert from 'node:assert/strict'
import { registerWebApi } from '../lib/interaction/api/webApi.js'
import { admitRequest, rejectionResponse } from '../lib/interaction/api/admission.js'
import { tempHome, routeContext } from './helpers/workspace.js'

/** A stub host context that provides the Connection service. */
function connectionContext(requestRejection) {
  const routes = new Map()
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      }
    },
    connection: { requestRejection },
    effect() {},
    logger: { warn() {}, info() {}, debug() {} }
  }
  // Cordis reads services through ctx.get; the stub mirrors that surface.
  ctx.get = (name) => (name === 'webServer' ? ctx.webServer : name === 'connection' ? ctx.connection : undefined)
  return { routes, ctx }
}

/** Call one route with explicit request headers. */
function call(routes, path, headers) {
  return routes.get(path).resource(new Request('http://127.0.0.1:18888' + path, { headers }))
}

test('admission: a cross-site fetch is refused on the plugin port', async () => {
  const { routes, ctx } = routeContext()
  registerWebApi(ctx, { home: tempHome() })
  const res = await call(routes, '/invest/api/health', {
    host: '127.0.0.1:18888',
    origin: 'https://evil.example',
    'sec-fetch-site': 'cross-site'
  })
  assert.equal(res.status, 403)
  const body = await res.json()
  assert.equal(body.ok, false)
})

test('admission: a foreign Origin is refused even without the cross-site marker', async () => {
  const { routes, ctx } = routeContext()
  registerWebApi(ctx, { home: tempHome() })
  const res = await call(routes, '/invest/api/health', {
    host: '127.0.0.1:18888',
    origin: 'https://evil.example'
  })
  assert.equal(res.status, 403)
})

test('admission: the opaque "null" origin (file: page, sandboxed iframe) is refused', async () => {
  const { routes, ctx } = routeContext()
  registerWebApi(ctx, { home: tempHome() })
  const res = await call(routes, '/invest/api/health', { host: '127.0.0.1:18888', origin: 'null' })
  assert.equal(res.status, 403)
})

test('admission: the page own origin is served, and no CORS grant is issued', async () => {
  const { routes, ctx } = routeContext()
  registerWebApi(ctx, { home: tempHome() })
  const res = await call(routes, '/invest/api/health', {
    host: '127.0.0.1:18888',
    origin: 'http://127.0.0.1:18888',
    'sec-fetch-site': 'same-origin'
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).ok, true)
  assert.equal(res.headers.get('access-control-allow-origin'), null)
})

test('admission: a request with no browser markers is served (curl on the same machine)', async () => {
  const { routes, ctx } = routeContext()
  registerWebApi(ctx, { home: tempHome() })
  const res = await call(routes, '/invest/api/health', {})
  assert.equal(res.status, 200)
})

test('admission: a preflight from a foreign origin is refused, a same-origin one is answered', async () => {
  const { routes, ctx } = routeContext()
  registerWebApi(ctx, { home: tempHome() })
  const foreign = await routes
    .get('/invest/api/health')
    .resource(
      new Request('http://127.0.0.1:18888/invest/api/health', {
        method: 'OPTIONS',
        headers: { host: '127.0.0.1:18888', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }
      })
    )
  assert.equal(foreign.status, 403)
  const same = await routes
    .get('/invest/api/health')
    .resource(
      new Request('http://127.0.0.1:18888/invest/api/health', {
        method: 'OPTIONS',
        headers: { host: '127.0.0.1:18888', origin: 'http://127.0.0.1:18888' }
      })
    )
  assert.equal(same.status, 204)
})

test('admission: on the host carrier the Connection service decides', async () => {
  const { routes, ctx } = connectionContext(() => 401)
  registerWebApi(ctx, { home: tempHome() })
  const res = await call(routes, '/invest/api/health', { host: '127.0.0.1:3080' })
  assert.equal(res.status, 401)

  const allowed = connectionContext(() => undefined)
  registerWebApi(allowed.ctx, { home: tempHome() })
  const ok = await call(allowed.routes, '/invest/api/health', { host: '127.0.0.1:3080' })
  assert.equal(ok.status, 200)
})

test('admission: the Connection service receives the request itself', () => {
  const seen = []
  const { ctx } = connectionContext((request) => {
    seen.push(request.headers.get('host'))
    return undefined
  })
  const request = new Request('http://127.0.0.1:3080/invest/api/health', { headers: { host: '127.0.0.1:3080' } })
  assert.equal(admitRequest(ctx, request), undefined)
  assert.deepEqual(seen, ['127.0.0.1:3080'])
})

test('admission: a throwing Connection service fails closed', () => {
  const { ctx } = connectionContext(() => {
    throw new Error('boom')
  })
  const request = new Request('http://127.0.0.1:3080/invest/api/health', { headers: { host: '127.0.0.1:3080' } })
  assert.equal(admitRequest(ctx, request), 403)
})

test('admission: a refusal carries no CORS grant', () => {
  const res = rejectionResponse(403)
  assert.equal(res.status, 403)
  assert.equal(res.headers.get('access-control-allow-origin'), null)
})
