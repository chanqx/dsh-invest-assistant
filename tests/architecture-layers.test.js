import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const LIB = path.join(import.meta.dirname, '..', 'lib')
// Higher number = deeper layer. A module may import its own layer, anything
// deeper, and never anything above it — that is what keeps the split honest.
const RANK = { infra: 4, domain: 3, application: 2, interaction: 1 }
const LAYER_LABEL = {
  infra: 'L4 infra',
  domain: 'L3 domain',
  application: 'L2 application',
  interaction: 'L1 interaction'
}
const TOP_LEVELS = ['application', 'domain', 'infra', 'interaction']
// Strategy is no longer its own top-level slice: the backtest domain lives in
// lib/domain/strategy/ and its L2 wiring in lib/application/strategy/.
// The pure-computation half of the domain is still held to a stricter rule than
// the rank check can express, so it is named by file here.
const STRATEGY_PURE_MODULES = [
  'high52.js',
  'indicators.js',
  'livermore.js',
  'meanrev.js',
  'metrics.js',
  'periods.js',
  'registry.js',
  'simulator.js',
  'trend.js',
  'turtle.js',
  'vcp.js',
  'volatility.js',
  'vsa.js'
]

function jsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) jsFiles(full, out)
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

/** Every module specifier referenced by a file (static import/export-from + dynamic import). */
function specifiers(source) {
  const found = []
  const patterns = [
    /(?:^|\n)\s*(?:import|export)[^'"\n]*?from\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g
  ]
  for (const re of patterns) {
    for (const match of source.matchAll(re)) found.push(match[1])
  }
  return found
}

/** Layer name for a lib-relative path, or null when the target is outside lib/. */
function layerOf(target) {
  const rel = path.relative(LIB, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  const [top] = rel.split(path.sep)
  return RANK[top] ? top : null
}

/** Layer rank of a lib-relative path; null when outside lib/. */
function rankOf(target) {
  const rel = path.relative(LIB, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  const parts = rel.split(path.sep)
  return RANK[parts[0]] ?? null
}

/** Human label for a path inside lib/ (used in violation messages). */
function labelOf(target) {
  const rel = path.relative(LIB, target)
  const parts = rel.split(path.sep)
  return LAYER_LABEL[parts[0]] ?? parts[0]
}

test('architecture: modules only depend downwards through the four layers', () => {
  const violations = []
  for (const file of jsFiles(LIB)) {
    const own = rankOf(file)
    if (own == null) continue
    for (const spec of specifiers(fs.readFileSync(file, 'utf8'))) {
      if (!spec.startsWith('.')) continue
      const target = path.resolve(path.dirname(file), spec)
      const other = rankOf(target)
      if (other == null) continue
      if (other < own) {
        violations.push(`${path.relative(LIB, file)} (${labelOf(file)}) -> ${path.relative(LIB, target)} (${labelOf(target)})`)
      }
    }
  }
  assert.deepEqual(violations, [], 'upward layer imports:\n' + violations.join('\n'))
})

test('architecture: lib only contains the four layers', () => {
  const dirs = fs
    .readdirSync(LIB, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
  assert.deepEqual(dirs, [...TOP_LEVELS].sort())
})

/**
 * Domain services and the lifecycle role each export plays.
 * - query      read stored data only, never fetch or extract;
 * - build      fill what is missing, reusing local data when it is enough;
 * - forceBuild rebuild unconditionally.
 * Domains that do not own a stored dataset declare only the roles they have:
 * filing keeps the `ensure` name (files on disk, not rows) and filingQa is a
 * retrieval-only service. A new directory under lib/domain/ must be added here
 * — that is the point of this table.
 */
const DOMAIN_SERVICES = {
  statement: { module: 'statement/service.js', roles: { query: 'query', build: 'build', forceBuild: 'forceBuild' } },
  shareholderReturn: {
    module: 'shareholderReturn/service.js',
    roles: { query: 'query', build: 'build', forceBuild: 'forceBuild' }
  },
  // Pure computation over share-count inputs (current issued count + split
  // history); owns no stored dataset, so no build lifecycle.
  shareCount: {
    module: 'shareCount/service.js',
    roles: { splitFactor: 'splitFactor', sharesAtDate: 'sharesAtDate' }
  },
  segment: { module: 'segment/service.js', roles: { query: 'query', build: 'build', forceBuild: 'forceBuild' } },
  keywordMetrics: {
    module: 'keywordMetrics/service.js',
    roles: { query: 'query', build: 'build', forceBuild: 'forceBuild' }
  },
  filing: { module: 'filing/service.js', roles: { query: 'query', build: 'ensure' } },
  earningsCall: { module: 'earningsCall/service.js', roles: { query: 'query', build: 'build', forceBuild: 'forceBuild' } },
  filingQa: { module: 'filingQa/service.js', roles: { query: 'filingQa' } },
  // Pure field normalization/provenance for the company-list view; owns no
  // stored dataset (the L2 service reads fin_company and fills in quotes).
  company: { module: 'company/service.js', roles: { normalize: 'buildCompanyRecord' } },
  strategy: { module: 'strategy/backtest.js', roles: { query: 'query', build: 'build', forceBuild: 'forceBuild' } },
  option: {
    module: 'option/recommend.js',
    roles: { query: 'queryRecommendations', build: 'buildRecommendation', forceBuild: 'forceBuildRecommendation' }
  },
  // Live OpenD query + run-store; runs are point-in-time snapshots, not an
  // incrementally built dataset, so no build/forceBuild lifecycle here.
  stockScreen: {
    module: 'stockScreen/service.js',
    roles: { query: 'listRuns', run: 'runScreen', fields: 'ensureCatalog' }
  }
}
/** Domains that own a stored dataset and therefore owe the full lifecycle. */
const LIFECYCLE_DOMAINS = [
  'statement',
  'shareholderReturn',
  'segment',
  'keywordMetrics',
  'earningsCall',
  'strategy',
  'option'
]
const REQUIRED_ROLES = ['query', 'build', 'forceBuild']

test('architecture: every domain directory declares its lifecycle roles', () => {
  const dirs = fs
    .readdirSync(path.join(LIB, 'domain'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
  assert.deepEqual(
    dirs,
    Object.keys(DOMAIN_SERVICES).sort(),
    'a new directory under lib/domain/ must be declared in DOMAIN_SERVICES'
  )
})

test('architecture: declared roles map to real exports', async () => {
  for (const [name, spec] of Object.entries(DOMAIN_SERVICES)) {
    const mod = await import('../lib/domain/' + spec.module)
    for (const [role, exported] of Object.entries(spec.roles)) {
      assert.equal(
        typeof mod[exported],
        'function',
        `${name}: role "${role}" is named ${exported}, which must be a function`
      )
    }
  }
  assert.equal(typeof (await import('../lib/domain/filing/service.js')).download, 'function')
})

test('architecture: data-bearing domains implement the full lifecycle', () => {
  for (const name of LIFECYCLE_DOMAINS) {
    for (const role of REQUIRED_ROLES) {
      assert.ok(
        DOMAIN_SERVICES[name]?.roles?.[role],
        name + ' owns a stored dataset, so it must map role "' + role + '"'
      )
    }
  }
})

test('architecture: storage implementation is reachable only through createStore', async () => {
  // Upper layers must not import the SQLite class directly: the medium is a user
  // config (config.storage.medium), so construction belongs to the factory.
  const offenders = []
  for (const file of [...jsFiles(path.join(LIB, 'domain')), ...jsFiles(path.join(LIB, 'application'))]) {
    const source = fs.readFileSync(file, 'utf8')
    if (/import\s*\{[^}]*\bSqliteStore\b[^}]*\}/.test(source)) offenders.push(path.relative(LIB, file))
  }
  assert.deepEqual(offenders, [])
  const { createStore } = await import('../lib/infra/db/store.js')
  assert.equal(typeof createStore, 'function')
})

/**
 * The strategy domain has one extra rule the rank check cannot express: its pure
 * computation modules (rules, indicators, broker, metric math) may only import
 * each other — node built-ins aside — so they never reach storage, network,
 * configuration or rendering. `backtest.js` is the service that owns the stored
 * run lifecycle and is the one module allowed to talk to lib/infra.
 */
test('architecture: strategy rules stay pure and the backtest service owns the lifecycle', async () => {
  const strategyDir = path.join(LIB, 'domain', 'strategy')
  const offenders = []
  for (const name of STRATEGY_PURE_MODULES) {
    const file = path.join(strategyDir, name)
    for (const spec of specifiers(fs.readFileSync(file, 'utf8'))) {
      if (!spec.startsWith('.')) continue
      const target = path.resolve(path.dirname(file), spec)
      const rel = path.relative(strategyDir, target)
      // Sibling pure modules only: an escape or a nested path is a violation.
      if (rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
        offenders.push(path.relative(LIB, file) + ' -> ' + spec)
      } else if (!STRATEGY_PURE_MODULES.includes(rel)) {
        offenders.push(path.relative(LIB, file) + ' -> ' + spec + ' (not a pure module)')
      }
    }
  }
  assert.deepEqual(offenders, [], 'strategy rules import outside their pure set:\n' + offenders.join('\n'))
  const mod = await import('../lib/domain/strategy/backtest.js')
  for (const role of ['build', 'query', 'forceBuild']) {
    assert.equal(typeof mod[role], 'function', 'the backtest service must export ' + role)
  }
})
