import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'

const futuEnv = await import('../lib/infra/futu/env.js')
const pdfEnv = await import('../lib/infra/pdf/env.js')
const { loadConfig } = await import('../lib/infra/base/config.js')
const { futuRequested } = await import('../lib/infra/futu/client.js')

const execFileAsync = promisify(execFile)

function findPython() {
  for (const candidate of ['python3', 'python']) {
    try {
      execFileSync(candidate, ['-c', 'print(1)'], { timeout: 20000, stdio: 'ignore' })
      return candidate
    } catch {
      /* next */
    }
  }
  return null
}

test('futuEnv: the bundled fetcher ships inside the package and is self-contained', () => {
  assert.equal(futuEnv.FUTU_SCRIPT, path.join(process.cwd(), 'scripts', 'fetch_statements_json.py'))
  assert.ok(fs.existsSync(futuEnv.FUTU_SCRIPT), 'scripts/fetch_statements_json.py must be bundled')
  const source = fs.readFileSync(futuEnv.FUTU_SCRIPT, 'utf8')
  // No dependency on the iagent skills tree, the futuapi subprocess layer, or common.py.
  assert.ok(!source.includes('iagent'), 'bundled script must not reference the iagent skills tree')
  assert.ok(!source.includes('futuapi'), 'bundled script must not shell out to the futuapi skill scripts')
  assert.ok(!source.includes('import common'), 'bundled script must not import the skill common.py')
  assert.ok(source.includes('get_financials_statements'), 'bundled script must call the futu SDK directly')
  assert.ok(source.includes('--check'), 'bundled script must support the --check environment probe')
})

test('futuEnv: managed venv paths live under the workspace', () => {
  const home = path.join(os.tmpdir(), 'invest-env-test')
  const config = loadConfig({ home })
  assert.equal(futuEnv.futuVenvDir(config), path.join(home, '.futu-venv'))
  assert.equal(pdfEnv.pdfVenvDir(config), path.join(home, '.filing-venv'))
  const python = futuEnv.venvPython(path.join(home, '.futu-venv'))
  assert.ok(python.startsWith(path.join(home, '.futu-venv')))
})

test('futuEnv: interpreter candidates skip missing absolute paths and keep PATH fallbacks', () => {
  const fake = path.join(os.tmpdir(), 'definitely-not-a-python-' + process.pid)
  const config = { home: '/tmp/invest-env-test', sources: { futu: { python: fake } }, download: {} }
  const list = futuEnv.interpreterCandidates({ config })
  assert.ok(!list.some((entry) => entry.python === fake), 'missing absolute interpreters must be dropped')
  assert.ok(list.some((entry) => entry.python === 'python3'))
  for (const entry of list) {
    if (entry.python.includes(path.sep)) assert.ok(fs.existsSync(entry.python), entry.python)
  }
})

test('futuEnv: parseLastJson reads the last standalone JSON line', () => {
  assert.deepEqual(futuEnv.parseLastJson('noise\n{"a":1}\nmore\n{"b":2}\n'), { b: 2 })
  assert.equal(futuEnv.parseLastJson('no json here'), null)
  assert.equal(futuEnv.parseLastJson(''), null)
})

test('futuEnv: versionLess compares dotted versions', () => {
  assert.equal(futuEnv.versionLess('10.4.6408', '10.12.7208'), true)
  assert.equal(futuEnv.versionLess('10.12.7208', '10.4.6408'), false)
  assert.equal(futuEnv.versionLess('10.4.6408', '10.4.6408'), false)
  assert.equal(futuEnv.versionLess('', '1.0'), false)
})

test('futuEnv: futuChildEnv forwards the OpenD endpoint', () => {
  const env = futuEnv.futuChildEnv({ home: '/tmp/ws', sources: { futu: { openDHost: '10.0.0.5', openDPort: 11112 } } })
  assert.equal(env.FUTU_OPEND_HOST, '10.0.0.5')
  assert.equal(env.FUTU_OPEND_PORT, '11112')
  assert.equal(env.INVEST_ASSISTANT_WORKSPACE, '/tmp/ws')
  assert.equal(env.PYTHONIOENCODING, 'utf-8')
})

test('futuEnv: an explicit command is used verbatim without probing', async () => {
  const config = loadConfig({
    home: '/tmp/invest-env-test',
    raw: { sources: { futu: { command: '/usr/bin/true', args: ['{code}'], timeoutMs: 1000 } } }
  })
  const resolved = await futuEnv.resolveFutuCommand({ config })
  assert.equal(resolved.command, '/usr/bin/true')
  assert.deepEqual(resolved.args, ['{code}'])
  assert.equal(resolved.source, 'config:sources.futu.command')
  assert.equal(resolved.report, null, 'explicit commands must not trigger interpreter probing')
})

test('futuEnv: futu is only required when a source explicitly opts into it', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'futu-req-'))
  const defaults = loadConfig({ home })
  assert.deepEqual(futuEnv.futuRequired(defaults), {
    statements: false,
    shareholderReturns: false,
    needed: false
  })
  const statements = loadConfig({ home, raw: { sources: { statements: { provider: 'futu' } } } })
  assert.equal(futuEnv.futuRequired(statements).needed, true)
  const returns = loadConfig({ home, raw: { sources: { shareholderReturns: { provider: 'futu' } } } })
  assert.deepEqual(futuEnv.futuRequired(returns), {
    statements: false,
    shareholderReturns: true,
    needed: true
  })
  // The optional-note names the current providers and the way back to futu.
  const note = futuEnv.futuOptionalText(defaults)
  assert.match(note, /东方财富/)
  assert.match(note, /无需安装/)
  assert.match(note, /sources\.statements\.provider/)
  fs.rmSync(home, { recursive: true, force: true })
})

test('futuEnv: futuStatusText explains each failure mode', () => {
  const missing = futuEnv.futuStatusText({
    ok: false,
    errorCode: 'FUTU_SDK_MISSING',
    attempts: [{ python: 'python3', errorCode: 'FUTU_SDK_MISSING' }]
  })
  assert.match(missing, /invest_env_check/)
  assert.match(missing, /python3/)
  const unreachable = futuEnv.futuStatusText({
    ok: false,
    errorCode: 'FUTU_OPEND_UNREACHABLE',
    openD: { host: '127.0.0.1', port: 11111 },
    attempts: []
  })
  assert.match(unreachable, /OpenD/)
  const noPython = futuEnv.futuStatusText({ ok: false, errorCode: 'PYTHON_MISSING', attempts: [] })
  assert.match(noPython, /python3/)
  const ready = futuEnv.futuStatusText({
    ok: true,
    python: '/venv/bin/python',
    sdkVersion: '10.12.7208',
    openD: { host: '127.0.0.1', port: 11111 }
  })
  assert.match(ready, /ready/)
})

test('futuEnv: pdfStatusText names the missing library and the repair path', () => {
  const none = pdfEnv.pdfStatusText({
    ok: false,
    usable: { tables: false, text: false },
    venv: '/ws/.filing-venv',
    attempts: [{ python: 'python3', source: 'path' }]
  })
  assert.match(none, /pdfplumber/)
  assert.match(none, /pypdf/)
  assert.match(none, /invest_env_check/)
  assert.match(none, /\/ws\/\.filing-venv/)
  // Half-installed: tables work, text does not — only the text library is named.
  const half = pdfEnv.pdfStatusText({
    ok: false,
    usable: { tables: true, text: false },
    venv: '/ws/.filing-venv',
    attempts: []
  })
  assert.ok(!half.includes('pdfplumber'), half)
  assert.match(half, /pypdf/)
  const ready = pdfEnv.pdfStatusText({
    ok: true,
    python: '/venv/bin/python',
    table: { version: '0.11.9' },
    text: { module: 'pypdf' }
  })
  assert.match(ready, /就绪/)
  // PDF stack complete but the HTML stack missing: the segment engine still
  // dies on `No module named 'bs4'` at import time, so say so explicitly.
  const noHtml = pdfEnv.pdfStatusText({
    ok: false,
    errorCode: 'HTML_DEPS_MISSING',
    usable: { tables: true, text: true, html: false },
    venv: '/ws/.filing-venv',
    attempts: []
  })
  assert.match(noHtml, /beautifulsoup4/)
  assert.match(noHtml, /bs4/)
  assert.ok(!noHtml.includes('pdfplumber'), noHtml)
  // Modules split across interpreters: no single python can run the engine.
  const split = pdfEnv.pdfStatusText({
    ok: false,
    errorCode: 'PDF_MODULES_SPLIT',
    usable: { tables: true, text: true, html: true },
    venv: '/ws/.filing-venv',
    attempts: []
  })
  assert.match(split, /同一个解释器|同时具备|散落/)
})

test('futuEnv: pdf dependency lists are shared with the extractors', async () => {
  const tables = await import('../lib/infra/pdf/tables.js')
  const text = await import('../lib/infra/pdf/text.js')
  assert.deepEqual(tables.TABLE_MODULES, pdfEnv.PDF_TABLE_MODULES)
  assert.deepEqual(text.PDF_MODULES, pdfEnv.PDF_TEXT_MODULES)
  // Wheels only, so the install never needs a Rust toolchain.
  assert.ok(pdfEnv.PDF_INSTALL_PACKAGES.includes('pdfplumber'))
  assert.ok(pdfEnv.PDF_INSTALL_PACKAGES.includes('pypdf'))
  // The segment engine imports bs4/lxml eagerly, so they must be installed too.
  assert.deepEqual(pdfEnv.PDF_HTML_MODULES, ['bs4', 'lxml'])
  assert.ok(pdfEnv.PDF_INSTALL_PACKAGES.includes('beautifulsoup4'))
  assert.ok(pdfEnv.PDF_INSTALL_PACKAGES.includes('lxml'))
})

test('source: futu is explicitly opt-in via config or $FUTU_PYTHON', () => {
  const saved = process.env.FUTU_PYTHON
  delete process.env.FUTU_PYTHON
  try {
    assert.equal(futuRequested(loadConfig({ home: '/tmp/invest-env-test' })), false)
    assert.equal(
      futuRequested(loadConfig({ home: '/tmp/invest-env-test', raw: { sources: { futu: { enabled: true } } } })),
      true
    )
    assert.equal(
      futuRequested(
        loadConfig({ home: '/tmp/invest-env-test', raw: { sources: { futu: { python: '/some/python' } } } })
      ),
      true
    )
    // $FUTU_PYTHON is an explicit opt-in too: it pins the interpreter for live data.
    process.env.FUTU_PYTHON = '/some/venv/bin/python'
    assert.equal(futuRequested(loadConfig({ home: '/tmp/invest-env-test' })), true)
  } finally {
    if (saved === undefined) delete process.env.FUTU_PYTHON
    else process.env.FUTU_PYTHON = saved
  }
})

test('bundled script: --check emits one machine-readable JSON line', async (t) => {
  const python = findPython()
  if (!python) return t.skip('no python3 on PATH')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'futu-check-'))
  let stdout = ''
  try {
    const res = await execFileAsync(python, [futuEnv.FUTU_SCRIPT, '--check'], {
      timeout: 60000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, INVEST_ASSISTANT_WORKSPACE: home }
    })
    stdout = res.stdout
  } catch (err) {
    // A non-zero exit is expected when the SDK/OpenD is unavailable; the payload
    // still arrives on stdout.
    stdout = String(err?.stdout ?? '')
  }
  const payload = futuEnv.parseLastJson(stdout)
  assert.ok(payload, 'expected a JSON payload on the last stdout line: ' + stdout.slice(0, 200))
  assert.equal(typeof payload.ok, 'boolean')
  assert.equal(typeof payload.python, 'string')
  assert.ok(payload.opend && typeof payload.opend.port === 'number')
  if (!payload.ok) assert.equal(typeof payload.errorCode, 'string')
  fs.rmSync(home, { recursive: true, force: true })
})

test('bundled script: an unsupported market fails with a structured error', async (t) => {
  const python = findPython()
  if (!python) return t.skip('no python3 on PATH')
  let stdout = ''
  try {
    const res = await execFileAsync(python, [futuEnv.FUTU_SCRIPT, 'XX.FOO'], {
      timeout: 60000,
      maxBuffer: 8 * 1024 * 1024
    })
    stdout = res.stdout
  } catch (err) {
    stdout = String(err?.stdout ?? '')
  }
  const payload = futuEnv.parseLastJson(stdout)
  assert.ok(payload, 'expected JSON error payload: ' + stdout.slice(0, 200))
  assert.equal(payload.errorCode, 'UNSUPPORTED_MARKET')
  assert.equal(typeof payload.error, 'string')
  assert.equal(typeof payload.hint, 'string')
})
