/**
 * @module tests/cdn-fallback
 * ECharts mirror chain: domestic CDNs first, jsdelivr as the global fallback,
 * and the client waits for the async load instead of reporting failure early.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ECHARTS_CDNS, buildUiHtml } from '../lib/interaction/view/interactiveHtml.js'
import { PAGE_SCRIPT } from '../lib/interaction/view/ui/interactiveClient.js'

test('cdn: ECharts mirrors start domestic and end with jsdelivr', () => {
  assert.ok(ECHARTS_CDNS.length >= 2)
  assert.ok(ECHARTS_CDNS[0].includes('staticfile.net') || ECHARTS_CDNS[0].includes('bootcdn.net'))
  assert.ok(ECHARTS_CDNS.at(-1).includes('cdn.jsdelivr.net'))
  assert.ok(ECHARTS_CDNS.every((url) => url.startsWith('https://') && url.includes('5.5.1')))
  assert.equal(new Set(ECHARTS_CDNS).size, ECHARTS_CDNS.length)
})

test('cdn: page loads ECharts through the fallback loader, not one fixed script tag', () => {
  const html = buildUiHtml('t')
  assert.ok(html.includes('window.__ECHARTS_READY__'))
  assert.ok(html.includes('typeof echarts'))
  // A mirror can answer 200 with an error page, so onload must re-check the global.
  assert.ok(html.includes('s.onload=next'))
  assert.ok(html.includes('s.onerror=next'))
  assert.ok(!/<script src="https:\/\/cdn\.jsdelivr[^"]*"[^>]*><\/script>/.test(html))
})

test('cdn: trend chart waits for the async ECharts load before reporting failure', () => {
  assert.ok(PAGE_SCRIPT.includes('__ECHARTS_READY__'))
  assert.ok(PAGE_SCRIPT.includes('showEchartsMissing'))
  assert.ok(PAGE_SCRIPT.includes('正在加载图表库'))
  // The wait branch must guard the immediate "echarts undefined" failure:
  // locate the async wait and the direct failure branch inside drawTrend.
  const wait = PAGE_SCRIPT.indexOf("typeof echarts==='undefined'&&window.__ECHARTS_READY__")
  const fail = PAGE_SCRIPT.indexOf("if(typeof echarts==='undefined'){showEchartsMissing()")
  assert.ok(wait > 0 && fail > wait, 'wait branch must precede the unconditional failure branch')
})
