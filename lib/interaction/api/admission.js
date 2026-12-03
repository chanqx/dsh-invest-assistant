/**
 * Admission fence for the interactive page's HTTP routes.
 *
 * Two carriers serve these routes:
 *   - the host Web server (`registerWebApi(ctx)`), where a `connection` service
 *     exists and mints the browser login cookie. There the fence delegates to
 *     `connection.requestRejection(request)`, so a route gets exactly the same
 *     Host/Origin checks and browser authentication as `/api` itself.
 *   - the plugin's own fixed port (`startWebServer`), where no cookie is
 *     available because the authority differs from the host origin. There the
 *     fence applies the Host/Origin rules of `isTrustedApiRequest` locally:
 *     an explicit `sec-fetch-site: cross-site` marker is refused, and an
 *     attached Origin must be this listener's own authority (the opaque
 *     `null` origin — sandboxed iframes and file: pages — is refused).
 *
 * A request without Origin, Fetch-Metadata or Cookie is indistinguishable from
 * curl on the same machine and is allowed: the Host/Origin fence only stops a
 * browser from acting as a confused deputy for a page the user happens to have
 * open.
 * @module lib/interaction/api/admission
 */

/** Fetch-Metadata marker a browser attaches to a cross-site request. */
const CROSS_SITE = 'cross-site'

/**
 * Read one header from Fetch `Headers` or a plain Node header bag.
 * @param {Headers|object|undefined} headers
 * @param {string} name lower-case header name
 * @returns {string|undefined}
 */
function headerValue(headers, name) {
  if (!headers) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return value == null ? undefined : String(value)
  }
  const raw = headers[name] ?? headers[name.toLowerCase()]
  if (raw == null) return undefined
  if (Array.isArray(raw)) return raw.length ? String(raw[0]) : undefined
  return String(raw)
}

/**
 * The host's `connection` service, read without declaring it as a required
 * inject so the plugin still activates on a host that has no Web carrier.
 * @param {object} ctx Cordis context
 * @returns {{requestRejection?: Function}|undefined}
 */
function connectionOf(ctx) {
  if (typeof ctx?.get !== 'function') return undefined
  const connection = ctx.get('connection')
  return connection && typeof connection.requestRejection === 'function' ? connection : undefined
}

/**
 * Normalize `scheme://host` into `{hostname, port}` for authority comparison.
 * @param {string} value e.g. `127.0.0.1:18888`
 * @param {string} [scheme]
 * @returns {{hostname: string, port: string}|undefined}
 */
function authorityOf(value, scheme = 'http') {
  try {
    const url = new URL(`${scheme}://${value}`)
    return { hostname: url.hostname, port: url.port || (url.protocol === 'https:' ? '443' : '80') }
  } catch {
    return undefined
  }
}

/**
 * True when the Origin is exactly this request's own authority.
 * @param {string} origin verbatim Origin header
 * @param {string} host verbatim Host header
 * @returns {boolean}
 */
function isSameAuthorityOrigin(origin, host) {
  if (origin === 'null') return false
  let originUrl
  try {
    originUrl = new URL(origin)
  } catch {
    return false
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false
  const own = authorityOf(host)
  if (!own) return false
  const originPort = originUrl.port || (originUrl.protocol === 'https:' ? '443' : '80')
  return originUrl.hostname === own.hostname && originPort === own.port
}

/**
 * Local fence used on the plugin's own port (no DSH login cookie there).
 * @param {Request} request incoming request
 * @returns {401|403|undefined}
 */
function localRejection(request) {
  const headers = request?.headers
  if (headerValue(headers, 'sec-fetch-site') === CROSS_SITE) return 403
  const origin = headerValue(headers, 'origin')
  if (origin === undefined) return undefined
  const host = headerValue(headers, 'host')
  // A browser always sends Host, so an Origin without one never comes from the
  // page we served and is refused rather than guessed at.
  if (host === undefined) return 403
  return isSameAuthorityOrigin(origin, host) ? undefined : 403
}

/**
 * Decide whether a page route may serve this request.
 * @param {object} ctx Cordis context (real on the host, a stub on the fixed port)
 * @param {Request} request incoming request
 * @returns {401|403|undefined} HTTP status to reply with, or undefined to serve
 */
export function admitRequest(ctx, request) {
  const connection = connectionOf(ctx)
  if (connection) {
    try {
      const rejection = connection.requestRejection(request)
      return rejection === undefined ? undefined : rejection
    } catch {
      // A throwing admission service must fail closed, never open.
      return 403
    }
  }
  return localRejection(request)
}

/**
 * Reply for a refused request. Deliberately carries no CORS headers: a page
 * that is not this origin must not be able to read even the refusal.
 * @param {401|403} status
 * @returns {Response}
 */
export function rejectionResponse(status) {
  return new Response(
    JSON.stringify({ ok: false, error: status === 401 ? 'authentication required' : 'request rejected' }, null, 2),
    {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    }
  )
}
