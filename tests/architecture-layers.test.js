import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const LIB = path.join(import.meta.dirname, '..', 'lib')
// Higher number = deeper layer. A module may import its own layer, anything
// deeper, and never anything above it — that is what keeps the split honest.
const RANK = { core: 4, infra: 4, domain: 3, application: 2, interaction: 1 }
const LAYER_LABEL = { core: 'L4 core', infra: 'L4 infra', domain: 'L3 domain', application: 'L2 application', interaction: 'L1 interaction' }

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
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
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

test('architecture: modules only depend downwards through the four layers', () => {
  const violations = []
  for (const file of jsFiles(LIB)) {
    const own = layerOf(file)
    for (const spec of specifiers(fs.readFileSync(file, 'utf8'))) {
      if (!spec.startsWith('.')) continue
      const target = path.resolve(path.dirname(file), spec)
      const other = layerOf(target)
      if (!other) continue
      if (RANK[other] < RANK[own]) {
        violations.push(`${path.relative(LIB, file)} (${LAYER_LABEL[own]}) -> ${path.relative(LIB, target)} (${LAYER_LABEL[other]})`)
      }
    }
  }
  assert.deepEqual(violations, [], 'upward layer imports:\n' + violations.join('\n'))
})

test('architecture: lib only contains the four layers', () => {
  const dirs = fs.readdirSync(LIB, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
  assert.deepEqual(dirs, ['application', 'core', 'domain', 'infra', 'interaction'])
})

test('architecture: every domain service exposes query / build / forceBuild', async () => {
  for (const name of ['statement', 'shareholderReturn', 'segment', 'keywordMetrics']) {
    const mod = await import('../lib/domain/' + name + '/service.js')
    for (const hook of ['query', 'build', 'forceBuild']) {
      assert.equal(typeof mod[hook], 'function', name + '.' + hook + ' must be a function')
    }
  }
  const filing = await import('../lib/domain/filing/service.js')
  assert.equal(typeof filing.query, 'function')
  assert.equal(typeof filing.download, 'function')
  const qa = await import('../lib/domain/filingQa/service.js')
  assert.equal(typeof qa.filingQa, 'function')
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
