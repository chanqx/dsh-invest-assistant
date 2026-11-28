import test from 'node:test'
import assert from 'node:assert/strict'
import { parseTable, parseCellNumber, htmlToText, findTables, decodeEntities, mergeSplitParentheses } from '../lib/infra/base/html.js'

test('parseTable uses thead headers and merges split parentheses', () => {
  const table = `<table><thead><tr><th>Metric</th><th>2025 Q1</th><th>2024 Q1</th></tr></thead>
  <tbody><tr><td>Revenue</td><td>1,234</td><td>(1,200</td></tr><tr><td>Cost</td><td>-12.5</td><td>)</td></tr></tbody></table>`
  const { headers, rows } = parseTable(table)
  assert.deepEqual(headers, ['Metric', '2025 Q1', '2024 Q1'])
  assert.equal(rows[0].label, 'Revenue')
  assert.equal(rows[0].numeric[0], 1234)
  assert.equal(rows[1].numeric[0], -12.5)
})

test('first row becomes the header when there is no thead', () => {
  const table = '<table><tr><td>Segment</td><td>Revenue</td></tr><tr><td>Cloud</td><td>100</td></tr></table>'
  const { headers, rows } = parseTable(table)
  assert.deepEqual(headers, ['Segment', 'Revenue'])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].numeric[0], 100)
})

test('strict numeric parsing matches the documented matrix', () => {
  assert.equal(parseCellNumber('1,234'), 1234)
  assert.equal(parseCellNumber('(1,234)'), -1234)
  assert.equal(parseCellNumber('-12'), -12)
  assert.equal(parseCellNumber('(12'), null)
  assert.equal(parseCellNumber('5.2%'), 5.2)
  assert.equal(parseCellNumber('$1,234'), 1234)
  assert.equal(parseCellNumber('¥1,234'), 1234)
  assert.equal(parseCellNumber('RMB1,234'), 1234)
  assert.equal(parseCellNumber('HK$1,234'), 1234)
  assert.equal(parseCellNumber('—'), null)
  assert.equal(parseCellNumber('n/a'), null)
  assert.equal(parseCellNumber('1 234'), null)
  assert.equal(parseCellNumber('1234abc'), null)
})

test('split parentheses merge keeps the adjacent non-empty rule', () => {
  const cells = ['(1,234', '', ')', '42']
  mergeSplitParentheses(cells)
  assert.equal(cells[0], '(1,234)')
  assert.equal(cells[2], '')
})

test('findTables keeps nested tables inside the outer table', () => {
  const html = '<table><tr><td>outer<table><tr><td>inner</td></tr></table></td></tr></table><table><tr><td>x</td></tr></table>'
  assert.equal(findTables(html).length, 2)
})

test('htmlToText renders table rows with pipe separators', () => {
  const text = htmlToText('<p>Note</p><table><tr><td>Revenue</td><td>100</td></tr></table><p>After</p>')
  assert.ok(text.includes('Revenue | 100'))
  assert.ok(text.includes('Note'))
})

test('entities decode without breaking unknown names', () => {
  assert.equal(decodeEntities('A &amp; B&nbsp;C &#65; &bogus;'), 'A & B C A &bogus;')
})
