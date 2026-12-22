/**
 * @module tests/whitelist
 * Web source whitelist: domain matching, region grouping, prompt injection,
 * post-hoc verification for both councils, and the report sections.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  SOURCE_STATE,
  annotateDiagnosis,
  annotateSources,
  classifySource,
  hostMatches,
  hostOf,
  normalizeDomain,
  urlsInText,
  webWhitelist,
  whitelistEmpty,
  whitelistPromptText
} from '../lib/application/whitelist.js'
import { systemPrompt as industryPrompt, normalizeModule as normalizeIndustryModule } from '../lib/application/industry/prompt.js'
import { runIndustry } from '../lib/application/industry/coordinator.js'
import { systemPrompt as diagnosisPrompt } from '../lib/application/diagnosis/prompt.js'
import { renderIndustry } from '../lib/interaction/view/industryMarkdown.js'
import { renderDiagnosis } from '../lib/interaction/view/diagnosisMarkdown.js'
import { loadConfig } from '../lib/infra/base/config.js'
import { tempHome } from './helpers/workspace.js'

const LIST = { domestic: ['eastmoney.com', 'stats.gov.cn'], global: ['sec.gov'] }

test('whitelist: domains normalize and subdomains match, lookalikes do not', () => {
  assert.equal(normalizeDomain('https://www.Example.com/path'), 'www.example.com')
  assert.equal(normalizeDomain('*.example.com'), 'example.com')
  assert.equal(normalizeDomain('example.com:8080'), 'example.com')
  assert.equal(normalizeDomain('  '), '')

  assert.equal(hostOf('https://data.sec.gov/x'), 'data.sec.gov')
  assert.equal(hostOf('ftp://sec.gov'), '')
  assert.equal(hostOf('not a url'), '')

  assert.equal(hostMatches('data.sec.gov', 'sec.gov'), true)
  assert.equal(hostMatches('www.stats.gov.cn', 'stats.gov.cn'), true)
  assert.equal(hostMatches('sec.gov.evil.com', 'sec.gov'), false)
  assert.equal(hostMatches('evilsec.gov', 'sec.gov'), false)
  assert.equal(hostMatches('notsec.gov', 'sec.gov'), false)
})

test('whitelist: grouping by network region and empty-config semantics', () => {
  const grouped = webWhitelist({
    network: { webWhitelist: { domestic: ['A.com', ' a.com ', 'https://stats.gov.cn/x'], global: ['sec.gov'] } }
  })
  assert.deepEqual(grouped.domestic, ['a.com', 'stats.gov.cn'])
  assert.deepEqual(grouped.global, ['sec.gov'])

  // A flat array is treated as global; missing config yields empty lists.
  assert.deepEqual(webWhitelist({ network: { webWhitelist: ['sec.gov'] } }).global, ['sec.gov'])
  const empty = webWhitelist({})
  assert.equal(whitelistEmpty(empty), true)
  assert.equal(whitelistEmpty(grouped), false)
})

test('whitelist: classifySource separates allowed / blocked / unlisted', () => {
  assert.deepEqual(classifySource({ url: 'https://data.eastmoney.com/a' }, LIST), {
    state: SOURCE_STATE.ALLOWED, host: 'data.eastmoney.com', region: 'domestic'
  })
  assert.deepEqual(classifySource({ url: 'https://www.sec.gov/b' }, LIST), {
    state: SOURCE_STATE.ALLOWED, host: 'www.sec.gov', region: 'global'
  })
  assert.equal(classifySource({ url: 'https://random.example/c' }, LIST).state, SOURCE_STATE.BLOCKED)
  assert.equal(classifySource({ url: '' }, LIST).state, SOURCE_STATE.UNLISTED)
  assert.equal(classifySource({ name: '无链接' }, LIST).state, SOURCE_STATE.UNLISTED)
})

test('whitelist: annotateSources marks every cited source and lists violations', () => {
  const config = { network: { webWhitelist: LIST } }
  const verdicts = [{
    agentId: 'market',
    name: '市场体量分析师',
    sources: [
      { name: '统计局', url: 'https://www.stats.gov.cn/x' },
      { name: 'SEC', url: 'https://data.sec.gov/y' },
      { name: '博客', url: 'https://random-blog.example/z' },
      { name: '无链接', url: '' }
    ]
  }]
  const result = annotateSources(verdicts, config)
  assert.equal(result.checked, true)
  assert.equal(result.violations.length, 2)
  assert.deepEqual(result.verdicts[0].sources.map((s) => s.whitelist), ['allowed', 'allowed', 'blocked', 'unlisted'])
  assert.equal(result.verdicts[0].sources[0].region, 'domestic')
  // The input objects are not mutated.
  assert.equal(verdicts[0].sources[0].whitelist, undefined)

  // No whitelist configured: nothing is checked and nothing is flagged.
  const off = annotateSources(verdicts, {})
  assert.equal(off.checked, false)
  assert.deepEqual(off.violations, [])
})

test('whitelist: prompt text lists regions and warns that global sites may need a proxy', () => {
  const text = whitelistPromptText(LIST)
  assert.ok(text.includes('境内') && text.includes('境外'))
  assert.ok(text.includes('eastmoney.com') && text.includes('sec.gov'))
  assert.ok(text.includes('代理'))
  assert.equal(whitelistPromptText({ domestic: [], global: [] }), '')
})

test('whitelist: URLs are recovered from diagnosis prose and checked', () => {
  assert.deepEqual(
    urlsInText('见 https://www.stats.gov.cn/a，以及 [x](https://sec.gov/b).'),
    ['https://www.stats.gov.cn/a', 'https://sec.gov/b']
  )
  const config = { network: { webWhitelist: LIST } }
  const verdicts = [{
    agentId: 'market',
    name: '市场体量分析师',
    thesis: '依据 https://www.stats.gov.cn/x',
    keyPoints: ['见 https://random.example/y'],
    risks: [],
    challenges: [],
    dimensions: [],
    dataReport: null
  }]
  const checked = annotateDiagnosis(verdicts, config)
  assert.equal(checked.checked, true)
  assert.equal(checked.violations.length, 1)
  assert.equal(checked.violations[0].host, 'random.example')
  assert.equal(checked.violations[0].state, SOURCE_STATE.BLOCKED)

  assert.equal(annotateDiagnosis(verdicts, {}).checked, false)
})

test('whitelist: shipped network.json has well-known domestic finance sites and no comment keys', () => {
  const config = loadConfig({ home: tempHome('invest-whitelist-') })
  const { domestic, global } = config.network.webWhitelist
  for (const domain of ['eastmoney.com', '10jqka.com.cn', 'stats.gov.cn', 'sse.com.cn', 'szse.cn', 'cninfo.com.cn']) {
    assert.ok(domestic.includes(domain), 'missing domestic whitelist entry: ' + domain)
  }
  assert.ok(global.includes('sec.gov'))
  assert.ok(Object.keys(config.network.webWhitelist).every((key) => !key.startsWith('_')), '_comment must be stripped')
  assert.equal(config.configSource.network, 'bundle')

  // Workspace override wins over the bundle copy.
  const home = tempHome('invest-whitelist-override-')
  const dir = path.join(home, 'config', 'infra')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'network.json'), JSON.stringify({ webWhitelist: { domestic: ['example.cn'], global: [] } }), 'utf8')
  const overridden = loadConfig({ home })
  assert.deepEqual(overridden.network.webWhitelist, { domestic: ['example.cn'], global: [] })
  assert.equal(overridden.configSource.network, 'user')
})

test('whitelist: both council system prompts carry the whitelist only when gap-fill is on', () => {
  const whitelistText = whitelistPromptText(LIST)
  const industry = industryPrompt(
    { id: 'market', name: '市场体量分析师', focus: '市场空间', persona: '你是分析师' },
    { webGapFill: true, whitelistText }
  )
  assert.ok(industry.includes('eastmoney.com') && industry.includes('sec.gov'))
  const industryOff = industryPrompt(
    { id: 'market', name: '市场体量分析师', focus: '市场空间', persona: '你是分析师' },
    { webGapFill: false, whitelistText }
  )
  assert.ok(!industryOff.includes('eastmoney.com'))

  const diagnosis = diagnosisPrompt({ id: 'market', name: '市场', focus: '市场', persona: '你是分析师', webGapFill: true, whitelistText })
  assert.ok(diagnosis.includes('eastmoney.com') && diagnosis.includes('sec.gov'))
  const diagnosisOff = diagnosisPrompt({ id: 'market', name: '市场', focus: '市场', persona: '你是分析师', webGapFill: false, whitelistText })
  assert.ok(!diagnosisOff.includes('eastmoney.com'))
})

test('whitelist: industry run reports source violations in its payload and report', async () => {
  const config = loadConfig({ home: tempHome('invest-whitelist-run-') })
  const calls = []
  const executor = {
    kind: 'stub',
    available: true,
    async run(request) {
      calls.push(request)
      const isAuditor = request.agentId === 'auditor'
      const verdict = normalizeIndustryModule({
        agentId: request.agentId,
        name: request.name,
        module: '### ' + request.agentId + ' 模块',
        keyPoints: ['结论'],
        sources: isAuditor
          ? [{ name: '统计局', url: 'https://www.stats.gov.cn/x', date: '2026-01-01' }]
          : [{ name: '博客', url: 'https://random.example/y', date: '2026-01-01' }],
        verification: isAuditor ? [{ item: '核验', verdict: 'verified', detail: 'ok' }] : [],
        gaps: []
      }, { agentId: request.agentId, name: request.name })
      return verdict ? { ok: true, verdict } : { ok: false, error: 'stub 返回无效模块' }
    }
  }
  const evidence = {
    industry: { id: 'coal', name: '煤炭开采', market: '中国', scope: {}, dataAnchors: {}, profitFunction: '', moatChecks: [], sensitivity: [], webQueries: [], tickers: ['601088'], outputTables: 4 },
    guidance: { text: '', dimensions: [] },
    tickers: ['601088'],
    companies: [],
    gatheredAt: new Date().toISOString(),
    warnings: []
  }
  const result = await runIndustry(config, { industry: 'coal' }, { executorOverride: executor, evidenceOverride: evidence })

  assert.equal(result.ok, true)
  assert.equal(result.whitelistChecked, true)
  assert.ok(result.sourceViolations.length > 0)
  assert.ok(result.sourceViolations.every((item) => item.host === 'random.example' && item.state === 'blocked'))
  assert.ok(calls[0].system.includes('eastmoney.com'), 'system prompt should carry the whitelist')
  assert.equal(result.verdicts.find((v) => v.agentId === 'market').sources[0].whitelist, 'blocked')

  const md = renderIndustry(result, {})
  assert.ok(md.includes('来源白名单校验') && md.includes('random.example'))
})

test('whitelist: diagnosis report renders the whitelist section only when checked', () => {
  const base = {
    ticker: '600519', market: 'CN', sessionId: 'dg_x', executor: 'stub', steps: 1, maxSteps: 50,
    rounds: 1, maxRounds: 2, verdicts: [], conflicts: [], consensus: null, failures: [], transcript: [],
    evidence: null, warnings: [], questions: [], whitelistChecked: true,
    sourceViolations: [{ agentId: 'market', name: '市场', source: 'random.example', url: 'https://random.example/y', host: 'random.example', state: 'blocked' }]
  }
  const md = renderDiagnosis(base, {})
  assert.ok(md.includes('来源白名单校验') && md.includes('random.example'))

  const unchecked = renderDiagnosis({ ...base, whitelistChecked: false, sourceViolations: [] }, {})
  assert.ok(!unchecked.includes('来源白名单校验'))
})
