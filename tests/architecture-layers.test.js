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
// The trading-strategy domain is a vertical slice: lib/strategy/<layer>/ maps to
// the same four ranks, so its internal direction is checked by the same rule.
const STRATEGY_RANK = { infra: 4, engine: 3, experiment: 2, facade: 1 }
const STRATEGY_LABEL = {
  infra: 'strategy L4 infra',
  engine: 'strategy L3 engine',
  experiment: 'strategy L2 experiment',
  facade: 'strategy L1 facade'
}
const STRATEGY_TOP_LEVELS = ['application', 'domain', 'infra', 'interaction', 'strategy']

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

/** Layer rank of a lib-relative path, including the strategy slice; null when outside. */
function rankOf(target) {
  const rel = path.relative(LIB, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  const parts = rel.split(path.sep)
  if (parts[0] === 'strategy') return STRATEGY_RANK[parts[1]] ?? null
  return RANK[parts[0]] ?? null
}

/** Human label for a path inside lib/ (used in violation messages). */
function labelOf(target) {
  const rel = path.relative(LIB, target)
  const parts = rel.split(path.sep)
  if (parts[0] === 'strategy') return STRATEGY_LABEL[parts[1]] ?? 'strategy'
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

test('architecture: lib only contains the four layers plus the strategy slice', () => {
  const dirs = fs
    .readdirSync(LIB, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
  assert.deepEqual(dirs, [...STRATEGY_TOP_LEVELS].sort())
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
  segment: { module: 'segment/service.js', roles: { query: 'query', build: 'build', forceBuild: 'forceBuild' } },
  keywordMetrics: {
    module: 'keywordMetrics/service.js',
    roles: { query: 'query', build: 'build', forceBuild: 'forceBuild' }
  },
  filing: { module: 'filing/service.js', roles: { query: 'query', build: 'ensure' } },
  earningsCall: { module: 'earningsCall/service.js', roles: { query: 'query', build: 'build', forceBuild: 'forceBuild' } },
  filingQa: { module: 'filingQa/service.js', roles: { query: 'filingQa' } }
}
/** Domains that own a stored dataset and therefore owe the full lifecycle. */
const LIFECYCLE_DOMAINS = ['statement', 'shareholderReturn', 'segment', 'keywordMetrics', 'earningsCall']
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
 * The strategy slice has one extra rule the rank check cannot express: the engine
 * is pure computation and may only import its own files (node built-ins aside),
 * so it can never reach storage, network or rendering. The experiment layer, not
 * the engine, owns the stored-run lifecycle.
 */
test('architecture: strategy engine stays pure and experiment owns the lifecycle', async () => {
  const engineDir = path.join(LIB, 'strategy', 'engine')
  const offenders = []
  for (const file of jsFiles(engineDir)) {
    for (const spec of specifiers(fs.readFileSync(file, 'utf8'))) {
      if (!spec.startsWith('.')) continue
      const target = path.resolve(path.dirname(file), spec)
      if (path.relative(engineDir, target).startsWith('..')) {
        offenders.push(path.relative(LIB, file) + ' -> ' + spec)
      }
    }
  }
  assert.deepEqual(offenders, [], 'engine imports outside lib/strategy/engine:\n' + offenders.join('\n'))
  const mod = await import('../lib/strategy/experiment/backtest.js')
  for (const role of ['build', 'query', 'forceBuild']) {
    assert.equal(typeof mod[role], 'function', 'experiment must export ' + role)
  }
})
