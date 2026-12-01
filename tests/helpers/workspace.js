/**
 * @module tests/helpers/workspace
 * Test-only workspace fixtures.
 *
 * Two kinds of test needs are covered:
 *
 * - `tempHome()` — a throwaway workspace. Use it for anything that only needs a
 *   writable home directory (route wiring, rendering, path resolution). It is
 *   removed when the test file finishes, so a clean clone needs no setup.
 * - `dataHome()` — a workspace that already holds ingested data
 *   (`data/fin.db`, `financial_reports/`). Such data cannot be synthesised here,
 *   so those tests point `INVEST_ASSISTANT_HOME` at a prepared workspace and
 *   skip when it is absent. That keeps `npm test` green on a fresh clone while
 *   staying fully exercisable for maintainers.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Removes a directory tree, ignoring an already-gone path. */
function removeQuietly(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // A leftover temp dir is harmless; never fail a test over cleanup.
  }
}

/**
 * Creates a throwaway workspace under the OS temp dir.
 *
 * The directory is deleted on process exit; tests that finish inside a single
 * file do not need to call anything.
 *
 * @param {string} [prefix] mkdtemp prefix, useful when debugging leftovers
 * @returns {string} absolute path usable as `config.home`
 */
export function tempHome(prefix = 'invest-test-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  process.once('exit', () => removeQuietly(home))
  return home
}

/**
 * Returns a workspace already holding ingested data, or `null`.
 *
 * `INVEST_ASSISTANT_HOME` is the documented runtime workspace override, so
 * maintainers point it at their real workspace to exercise data-dependent
 * tests. Both `data/fin.db` and `financial_reports/` must exist.
 *
 * @returns {string|null}
 */
export function dataHome() {
  const home = process.env.INVEST_ASSISTANT_HOME
  if (!home) return null
  if (!fs.existsSync(path.join(home, 'data', 'fin.db'))) return null
  if (!fs.existsSync(path.join(home, 'financial_reports'))) return null
  return path.resolve(home)
}

/**
 * Skips the current test when no data workspace is configured.
 *
 * Call at the top of a test body and bail out when it returns `null`:
 *
 * ```js
 * const home = requireDataHome(t)
 * if (!home) return
 * ```
 *
 * @param {import('node:test').TestContext} t current test context
 * @returns {string|null} resolved workspace path
 */
export function requireDataHome(t) {
  const home = dataHome()
  if (home) return home
  if (!process.env.INVEST_ASSISTANT_HOME) {
    t.skip('set INVEST_ASSISTANT_HOME to a prepared workspace to run this test')
  } else {
    t.skip(`INVEST_ASSISTANT_HOME lacks data/fin.db or financial_reports: ${process.env.INVEST_ASSISTANT_HOME}`)
  }
  return null
}

/**
 * Captures the routes a plugin registers, mimicking the host web server.
 *
 * @returns {{ routes: Map<string, object>, ctx: object }}
 */
export function routeContext() {
  const routes = new Map()
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      }
    },
    effect() {},
    logger: { warn() {}, info() {}, debug() {} }
  }
  return { routes, ctx }
}
