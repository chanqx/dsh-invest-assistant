import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { renderInteractivePage } from '../lib/interaction/view/interactiveHtml.js'

function renderer() {
  const html = renderInteractivePage(null, 't')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  let main = scripts[scripts.length - 1]
  main += '\n;globalThis.__T={renderMarkdown};'
  const noop = () => {}
  const el = () => ({ style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, addEventListener: noop, innerHTML: '', textContent: '', value: '', querySelector: () => null, dataset: {} })
  const ctx = { document: { querySelector: () => el(), querySelectorAll: () => [], addEventListener: noop }, window: { addEventListener: noop }, location: { protocol: 'http:', origin: 'x' }, fetch: noop, console, setTimeout }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  new vm.Script(main).runInContext(ctx)
  return { md: ctx.__T.renderMarkdown, html }
}

test('FCF section renders markdown in a md-body container, not <pre>', () => {
  const { html } = renderer()
  assert.ok(!html.includes('<pre'))
  assert.ok(html.includes('class="md-body"'))
  assert.ok(html.includes('renderMarkdown(fcfMd)'))
  assert.ok(html.includes('.md-table'))
})

test('renderMarkdown handles headings, tables, lists, bold and inline code', () => {
  const { md } = renderer()
  const src = ['# Title', '', '## Section', '', '| A | B |', '|---:|---:|', '| 1 | 2 |', '', '- first', '- second', '', 'Value **up** and `code`'].join('\n')
  const out = md(src)
  assert.match(out, /<h1>Title<\/h1>/)
  assert.match(out, /<h2>Section<\/h2>/)
  assert.match(out, /<table class="md-table">/)
  assert.match(out, /<th style="text-align:right">A<\/th>/)
  assert.match(out, /<ul><li>first<\/li><li>second<\/li><\/ul>/)
  assert.match(out, /<strong>up<\/strong>/)
  assert.match(out, /<code>code<\/code>/)
  assert.ok(!out.includes('|---'))
  assert.ok(!out.includes('**'))
})

test('renderMarkdown escapes HTML and handles empty input', () => {
  const { md } = renderer()
  assert.equal(md(''), '')
  assert.equal(md('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>')
})

test('renderMarkdown respects table column alignment', () => {
  const { md } = renderer()
  const out = md('| L | C | R |\n|:---|:---:|---:|\n| 1 | 2 | 3 |')
  assert.match(out, /text-align:left/)
  assert.match(out, /text-align:center/)
  assert.match(out, /text-align:right/)
  assert.equal((out.match(/<th[ >]/g) || []).length, 3)
  assert.equal((out.match(/<td[ >]/g) || []).length, 3)
})
