/**
 * @module tests/industry
 * Industry-analysis council: conflict detection, module parsing, role roster,
 * coordinator sequencing (analysts → auditor → bounded discussion), pause and
 * resume, the tool facade, and both Markdown views.
 *
 * No network and no LLM: every executor is a stub returning canned modules and
 * every evidence pack is injected, so these tests pin the orchestration rules.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { detectIndustryConflicts } from '../lib/application/industry/conflict.js'
import {
  COMMON_RULES,
  auditPrompt,
  discussionPrompt,
  firstRoundPrompt,
  normalizeModule,
  parseModule,
  systemPrompt
} from '../lib/application/industry/prompt.js'
import { personaWarnings, resolveRoles } from '../lib/application/industry/roles.js'
import { runIndustry } from '../lib/application/industry/coordinator.js'
import { loadSession } from '../lib/application/industry/session.js'
import { industry, industrySession, listRoles } from '../lib/application/industry/tools.js'
import { createHostSubagentExecutor } from '../lib/application/industry/executors/hostSubagent.js'
import { createInlineRoleExecutor } from '../lib/application/industry/executors/inlineRole.js'
import { renderIndustry, renderIndustryPause } from '../lib/interaction/view/industryMarkdown.js'
import { renderIndustryReportLink, saveIndustryReport } from '../lib/interaction/view/industryReport.js'
import { listIndustries, loadConfig, loadIndustryConfig, readIndustryGuidance } from '../lib/infra/base/config.js'
import { gatherWebEvidence, webEvidenceText } from '../lib/application/industry/webEvidence.js'
import { tempHome } from './helpers/workspace.js'

/** Throwaway workspace plus the shipped industry defaults and raw overrides. */
function testConfig(overrides = {}) {
  return loadConfig({ home: tempHome('invest-industry-'), raw: { industry: overrides } })
}

/** Injected evidence pack shaped exactly like gatherIndustryEvidence's return. */
function stubEvidence(industryId = 'coal') {
  const name = industryId === 'coal' ? '煤炭开采' : '集装箱班轮运输（集运）'
  return {
    industry: {
      id: industryId, name, market: '中国', scope: {}, dataAnchors: {}, profitFunction: '', moatChecks: [],
      sensitivity: [], webQueries: [], tickers: ['601088', '601225'], outputTables: 4
    },
    guidance: { text: '行业指引：先看成本曲线。', dimensions: [] },
    tickers: ['601088', '601225'],
    companies: [
      { ticker: '601088', market: 'CN', financial: { available: false, note: 'stub' }, segment: { available: false, note: 'stub' }, keyMetrics: { available: false, note: 'stub' } },
      { ticker: '601225', market: 'CN', financial: { available: false, note: 'stub' }, segment: { available: false, note: 'stub' }, keyMetrics: { available: false, note: 'stub' } }
    ],
    gatheredAt: new Date().toISOString(),
    warnings: []
  }
}

/** A canned module for one role; extra fields override the defaults. */
function mod(role, extra = {}) {
  return {
    module: '### ' + role + ' 模块\n\n| 指标 | 值 |\n| --- | --- |\n| 收入 | 100 |',
    keyPoints: [role + ' 核心结论'],
    sources: [{ name: role + ' 年报', url: 'https://example.com/' + role, date: '2025-12-31', note: '测试' }],
    challenges: [],
    gaps: [],
    ...extra
  }
}

/** Detect which coordinator phase a request belongs to from its prompt text. */
function phaseOf(request) {
  if (request.user.includes('请以独立审计师身份审阅')) return 'audit'
  if (request.user.includes('尚未解决的冲突')) return 'discussion'
  return 'opening'
}

/**
 * Stub executor: the responder decides each member's answer per phase.
 * Returning `{ok:false, error}` simulates an unparsable/failed member.
 */
function stubExecutor(responder) {
  return {
    kind: 'stub',
    available: true,
    calls: [],
    async run(request) {
      const phase = phaseOf(request)
      this.calls.push({ agentId: request.agentId, phase, system: request.system, user: request.user })
      const raw = await responder(request.agentId, phase, request)
      if (raw && raw.ok === false) return raw
      const verdict = normalizeModule({ ...raw, agentId: request.agentId }, { agentId: request.agentId, name: request.name })
      return verdict ? { ok: true, verdict } : { ok: false, error: 'stub 返回无效模块' }
    }
  }
}

/** Standard responder: every role answers cleanly; hooks can override per phase. */
function cleanResponder(hooks = {}) {
  return (agentId, phase, request) => {
    if (hooks[agentId] && phase in hooks[agentId]) return hooks[agentId][phase](agentId, phase, request)
    if (agentId === 'auditor') {
      return mod('auditor', {
        verification: [{ item: '核心数据口径', verdict: 'verified', detail: '可在证据包核对' }],
        gaps: ['缺口A：行业集中度缺少最新时点']
      })
    }
    return mod(agentId, { gaps: ['缺口A：行业集中度缺少最新时点'] })
  }
}

const run = (config, input, deps) => runIndustry(config, input, deps)

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('industry: challenge conflicts need a real peer; verification conflicts count', () => {
  const verdicts = [
    { agentId: 'market', name: '市场体量分析师', challenges: [
      { target: 'moat', point: '成本判断忽略区位' },
      { target: 'market', point: '自指无效' },
      { target: 'ghost', point: '未知对象无效' }
    ] },
    { agentId: 'moat', name: '竞争优势分析师', challenges: [] },
    { agentId: 'profit', name: '利润分析师', challenges: [] },
    { agentId: 'company', name: '个股分析师', challenges: [] },
    { agentId: 'auditor', name: '审计师', verification: [
      { item: '收入口径', verdict: 'conflict', detail: '两模块不一致' },
      { item: '来源', verdict: 'verified', detail: '' },
      { item: '缺口', verdict: 'missing', detail: '' }
    ] }
  ]
  const detected = detectIndustryConflicts(verdicts)
  assert.equal(detected.conflicted, true)
  assert.equal(detected.items.length, 2)
  assert.deepEqual(detected.items.map((item) => item.kind).sort(), ['challenge', 'verification'])
  assert.ok(detected.items.some((item) => item.kind === 'challenge' && item.kindLabel === '论点质疑' && item.detail.includes('成本判断忽略区位')))
  assert.ok(detected.items.some((item) => item.kind === 'verification' && item.kindLabel === '审计矛盾' && item.detail.includes('收入口径')))
  // Involved members first (in order of involvement), then the rest in roster order.
  assert.deepEqual(detected.speakers, ['market', 'moat', 'auditor', 'profit', 'company'])

  const quiet = detectIndustryConflicts(verdicts.map((verdict) => ({ ...verdict, challenges: [], verification: [] })))
  assert.equal(quiet.conflicted, false)
  assert.deepEqual(quiet.items, [])
  assert.deepEqual(quiet.speakers, ['market', 'moat', 'profit', 'company', 'auditor'])
  // Missing input never throws.
  assert.deepEqual(detectIndustryConflicts([]), { conflicted: false, items: [], speakers: [] })
})

test('industry: module parsing recovers fenced JSON and prose, rejects junk', () => {
  const role = { agentId: 'market', name: '市场体量分析师' }
  const payload = {
    module: '### 市场体量\n\n正文',
    keyPoints: ['结论1', '结论2', '结论3', '结论4'],
    sources: [
      { name: '年报', url: 'https://example.com/a', date: '2025-12-31', note: '口径' },
      { name: '年报', url: 'https://example.com/dup', date: '', note: '' },
      { name: '   ', url: 'x' }
    ],
    challenges: [{ target: 'MOAT', point: '成本锚偏高' }, { point: '缺 target' }],
    verification: [{ item: '收入', verdict: 'CONFLICT', detail: '不一致' }, { item: '利润', verdict: 'weird', detail: '' }, { item: '' }],
    gaps: ['缺1', '', '缺2'],
    extra: 'ignored'
  }
  const fenced = '先给结论草稿 {"module":"草稿"}\n```json\n' + JSON.stringify(payload) + '\n```\n尾巴'
  const fromFence = parseModule(fenced, role)
  assert.equal(fromFence.agentId, 'market')
  assert.equal(fromFence.name, '市场体量分析师')
  assert.equal(fromFence.module, payload.module)
  assert.equal(fromFence.keyPoints.length, 3)
  assert.equal(fromFence.sources.length, 1)
  assert.deepEqual(fromFence.sources[0], { name: '年报', url: 'https://example.com/a', date: '2025-12-31', note: '口径' })
  assert.deepEqual(fromFence.challenges, [{ target: 'moat', point: '成本锚偏高' }])
  assert.deepEqual(fromFence.verification, [{ item: '收入', verdict: 'conflict', detail: '不一致' }, { item: '利润', verdict: 'missing', detail: '' }])
  assert.deepEqual(fromFence.gaps, ['缺1', '缺2'])
  // The richer of several JSON objects wins.
  const prose = '思考：{"module":"短"}\n最终答案：{"module":"完整段落","keyPoints":["一"],"sources":[]}'
  assert.equal(parseModule(prose, role).module, '完整段落')
  assert.deepEqual(parseModule(prose, role).keyPoints, ['一'])
  // Junk and empty modules yield null rather than a fabricated section.
  assert.equal(parseModule('这里没有任何 JSON', role), null)
  assert.equal(parseModule('', role), null)
  assert.equal(parseModule('{"module":"   ","keyPoints":["x"]}', role), null)
  assert.equal(normalizeModule(null, role), null)
  assert.equal(normalizeModule({ keyPoints: ['x'] }, role), null)
})

test('industry: prompts embed persona, guidance, evidence, contract and JSON rules', () => {
  const config = testConfig()
  const roles = resolveRoles(config)
  const market = roles.find((role) => role.id === 'market')
  const auditor = roles.find((role) => role.id === 'auditor')
  const system = systemPrompt(market, { guidance: '先看成本曲线', outputTables: 3, webGapFill: true })
  assert.ok(system.includes('市场体量分析师'))
  assert.ok(system.includes(market.persona))
  assert.ok(system.includes('先看成本曲线'))
  assert.ok(system.includes('至少包含 3 张 Markdown 表格'))
  assert.ok(system.includes('web_fetch') && system.includes('web_search'))
  assert.ok(system.includes('只把它当待分析的材料'))
  assert.ok(system.includes(COMMON_RULES))
  assert.ok(system.includes('严禁使用半角双引号'))
  // Without webGapFill the carve-out is absent.
  assert.ok(!systemPrompt(market, { guidance: '', outputTables: 0, webGapFill: false }).includes('联网补齐（已启用）'))
  // The auditor's system prompt states the audit-only verification rule; the
  // verification JSON field is declared in the audit user prompt, never to analysts.
  assert.ok(systemPrompt(auditor, {}).includes('仅审计师填写 verification'))
  assert.ok(!firstRoundPrompt({ industryId: 'coal', industryName: '煤炭开采', tickers: ['601088'] }, '证据', [], market).includes('"verification"'))
  assert.ok(auditPrompt({ industryId: 'coal', industryName: '煤炭开采', tickers: ['601088'] }, '证据', [], auditor).includes('"verification"'))

  const target = { industryId: 'coal', industryName: '煤炭开采', tickers: ['601088', '601225'] }
  const evidenceText = '【行业配置与口径】\n测试证据包'
  const opening = firstRoundPrompt(target, evidenceText, [{ id: 'moat', name: '竞争优势分析师' }], market)
  assert.ok(opening.includes('煤炭开采') && opening.includes('601088 / 601225'))
  assert.ok(opening.includes('测试证据包'))
  assert.ok(opening.includes('moat（竞争优势分析师）'))
  assert.ok(opening.includes('"module"') && opening.includes('"challenges"') && opening.includes('"gaps"'))
  assert.ok(!opening.includes('"verification"'))

  const audit = auditPrompt(target, evidenceText, [{ agentId: 'market', name: '市场体量分析师', module: 'MARKET_MODULE_BODY' }], auditor)
  assert.ok(audit.includes('MARKET_MODULE_BODY'))
  assert.ok(audit.includes('"verification"'))
  assert.ok(audit.includes('verified / conflict / missing'))
  const auditEmpty = auditPrompt(target, evidenceText, [], auditor)
  assert.ok(auditEmpty.includes('（本轮没有任何可审阅的分析模块）'))

  const debate = discussionPrompt(target, evidenceText, [{ agentId: 'moat', name: '竞争优势分析师', keyPoints: ['A'] }], [{ kindLabel: '论点质疑', detail: 'market 质疑 moat：成本锚偏高' }], 1, market)
  assert.ok(debate.includes('第 1 轮讨论'))
  assert.ok(debate.includes('market 质疑 moat：成本锚偏高'))
  assert.ok(debate.includes('- moat（竞争优势分析师）：A'))
  assert.ok(debate.includes('如果你修正了本模块，请重写完整的 module'))
})

// ---------------------------------------------------------------------------
// Config + roster
// ---------------------------------------------------------------------------

test('industry: shipped configs load; role roster comes from config with file personas', () => {
  const config = testConfig()
  assert.deepEqual(listIndustries(config), ['chipdesign', 'coal', 'hotel', 'liner', 'oil', 'payment'])
  for (const id of ['coal', 'liner', 'chipdesign', 'hotel', 'oil', 'payment']) {
    const industryCfg = loadIndustryConfig(config, id)
    assert.equal(industryCfg.id, id)
    assert.ok(industryCfg.name && industryCfg.profitFunction)
    assert.ok(Array.isArray(industryCfg.tickers) && industryCfg.tickers.length > 0 && industryCfg.tickers.length <= 12)
    assert.ok(industryCfg.tickers.every((ticker) => typeof ticker === 'string' && ticker.length > 0))
    assert.ok(industryCfg.scope.metrics.length > 0 && industryCfg.moatChecks.length > 0 && industryCfg.webQueries.length > 0)
    const guidance = readIndustryGuidance(config, id)
    assert.ok(guidance && guidance.text.includes('# '), id + ' narrative guidance should load')
  }
  assert.equal(loadIndustryConfig(config, 'nope'), null)
  assert.equal(loadIndustryConfig(config, '../escape'), null)
  assert.match(loadIndustryConfig(config, 'coal').source, /config\/industry\/sectors\/coal\.json$/)
  assert.match(loadIndustryConfig(config, 'liner').source, /config\/industry\/sectors\/liner\.json$/)

  const roster = listRoles(config)
  assert.equal(roster.ok, true)
  assert.equal(roster.count, 5)
  assert.deepEqual(roster.roles.map((role) => role.id), ['market', 'moat', 'profit', 'company', 'auditor'])
  assert.ok(roster.roles.every((role) => role.personaSource === 'file'))
  assert.deepEqual(roster.warnings, [])
  assert.deepEqual(roster.industries, ['chipdesign', 'coal', 'hotel', 'liner', 'oil', 'payment'])
  assert.equal(roster.settings.maxRounds, 2)

  // Config roles override the roster; inline personas need no file.
  const custom = testConfig({ roles: [{ id: 'solo', name: '独立分析师', kind: 'analyst', focus: '只看一件事', persona: '你是独立分析师。' }] })
  const roles = resolveRoles(custom)
  assert.equal(roles.length, 1)
  assert.equal(roles[0].id, 'solo')
  assert.equal(roles[0].personaSource, 'inline')
  assert.deepEqual(personaWarnings(roles), [])
  assert.equal(resolveRoles(custom, { exclude: ['solo'] }).length, 0)

  // A missing persona file is a warning, never a crash.
  const broken = testConfig({ roles: [{ id: 'x', name: 'X', personaFile: 'does-not-exist.md' }] })
  const brokenRoles = resolveRoles(broken)
  assert.equal(brokenRoles.length, 1)
  assert.equal(brokenRoles[0].personaSource, 'missing')
  assert.ok(personaWarnings(brokenRoles)[0].includes('personaFile 未找到'))
})

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

test('industry: web gap-fill is centralized, whitelist-filtered, deduped and cached', async () => {
  const config = testConfig({ webGapFill: true, webEvidence: { maxSources: 3, maxResults: 5 } })
  const cfg = {
    id: 'liner',
    webQueries: [{ id: 'CR', query: 'CR10' }, { id: 'rate', query: 'SCFI' }]
  }
  const good = 'https://www.sse.net.cn/index/singleIndex?indexType=scfi'
  const allowed = 'https://www.alphaliner.com/top100/'
  const blocked = 'https://evil.example.com/data'
  const web = {
    search: async (req) => ({
      content: '',
      sources: req.query === 'CR10'
        ? [
            { url: allowed, title: 'Alphaliner', snippet: 'CR10 84.5%', publishedAt: '2026-12-21' },
            { url: good, title: 'SCFI', snippet: '3800 点', publishedAt: '2026-12-18' },
            { url: blocked, title: '恶站', snippet: 'x' },
            { url: allowed, title: '重复', snippet: 'y' }
          ]
        : [{ url: good, title: '重复跨查询', snippet: 'z' }]
    })
  }
  const first = await gatherWebEvidence(config, cfg, { web, settings: config.industry.webEvidence })
  assert.equal(first.cached, false)
  assert.equal(first.available, true)
  // Blocked domain dropped, duplicate URLs collapsed, whitelist ones kept.
  assert.deepEqual(first.sources.map((s) => s.url), [allowed, good])
  assert.ok(first.sources[0].date.startsWith('2026-12-21'))
  assert.ok(webEvidenceText(first).includes('alphaliner.com'))

  // A second call in the same UTC day reads the cache: no search calls.
  let calls = 0
  const web2 = { search: async () => { calls += 1; return { sources: [] } } }
  const second = await gatherWebEvidence(config, cfg, { web: web2, settings: config.industry.webEvidence })
  assert.equal(second.cached, true)
  assert.equal(calls, 0)
  assert.deepEqual(second.sources.map((s) => s.url), [allowed, good])

  // No web service → explicit degradation, never a stall.
  const config2 = testConfig({ webGapFill: true })
  const offline = await gatherWebEvidence(config2, cfg, { web: null })
  assert.equal(offline.available, false)
  assert.ok(offline.warnings[0].includes('web.search'))
})

test('industry: gather freezes web evidence into the pack for every member', async () => {
  const config = testConfig({
    webGapFill: true,
    webEvidence: { maxSources: 5 },
    evidence: { metrics: [], segment: { enabled: false }, keyMetrics: { enabled: false } }
  })
  const source = 'https://www.sse.net.cn/index/singleIndex?indexType=scfi'
  const web = { search: async () => ({ sources: [{ url: source, title: 'SCFI', snippet: '3812 点', publishedAt: '2026-12-18' }] }) }
  const cfg = loadIndustryConfig(config, 'liner')
  const { gatherIndustryEvidence, renderIndustryEvidenceText } = await import('../lib/application/industry/evidence.js')
  const pack = await gatherIndustryEvidence(config, cfg, { web })
  assert.equal(pack.webEvidence.available, true)
  assert.deepEqual(pack.webEvidence.sources.map((s) => s.url), [source])
  const text = renderIndustryEvidenceText(pack)
  assert.ok(text.includes('【联网补齐证据】'))
  assert.ok(text.includes('sse.net.cn'))
  assert.ok(text.includes('3812 点'))
})

test('industry: coordinator runs analysts in parallel, then the auditor; clean run converges without discussion', async () => {
  const config = testConfig()
  const executor = stubExecutor(cleanResponder())
  const result = await run(config, { industry: 'coal' }, { executorOverride: executor, evidenceOverride: stubEvidence('coal') })

  assert.equal(result.ok, true)
  assert.equal(result.status, 'completed')
  assert.equal(result.industryId, 'coal')
  assert.equal(result.industryName, '煤炭开采')
  assert.deepEqual(result.tickers, ['601088', '601225'])
  assert.equal(result.executor, 'stub')
  assert.equal(result.steps, 5)
  assert.equal(result.maxSteps, 50)
  assert.equal(result.discussionRound, 0)
  assert.equal(result.maxRounds, 2)
  assert.equal(result.consensus, null)
  assert.deepEqual(result.conflicts, [])
  assert.equal(result.verdicts.length, 5)
  assert.deepEqual(result.verdicts.map((verdict) => verdict.agentId).sort(), ['auditor', 'company', 'market', 'moat', 'profit'])
  assert.ok(result.verdicts.every((verdict) => verdict.module.includes(verdict.agentId + ' 模块')))
  assert.ok(result.warnings.every((warning) => !warning.includes('未给出结论')))
  assert.deepEqual(result.transcript.map((entry) => entry.kind), ['opening', 'audit'])
  assert.equal(result.transcript[0].round, 0)
  assert.equal(result.transcript[1].round, 1)
  assert.equal(result.transcript[1].speakers[0], 'auditor')

  // Order: four analyst openings first, then exactly one auditor call.
  assert.deepEqual(executor.calls.map((call) => call.phase), ['opening', 'opening', 'opening', 'opening', 'audit'])
  assert.deepEqual(executor.calls.slice(0, 4).map((call) => call.agentId).sort(), ['company', 'market', 'moat', 'profit'])
  assert.equal(executor.calls[4].agentId, 'auditor')
  // Every opening call sees the same frozen evidence pack and its own persona.
  for (const call of executor.calls.slice(0, 4)) {
    assert.ok(call.user.includes('煤炭开采') && call.user.includes('行业指引：先看成本曲线。'))
    assert.ok(call.system.includes('工作准则'))
    assert.ok(!call.user.includes('待审阅的模块'))
  }
  // The auditor sees the analysts' module bodies it is reviewing.
  for (const agentId of ['market', 'moat', 'profit', 'company']) {
    assert.ok(executor.calls[4].user.includes('--- ' + agentId + '（'))
    assert.ok(executor.calls[4].user.includes(agentId + ' 模块'))
  }

  // The session is durable and replayable.
  const saved = loadSession(config, result.sessionId)
  assert.ok(saved)
  assert.equal(saved.status, 'completed')
  assert.equal(saved.steps, 5)
  assert.ok(existsSync(path.join(config.paths.industry, result.sessionId + '.json')))
  assert.ok(result.sessionId.startsWith('ix_'))
})

test('industry: an audit verification conflict opens a bounded discussion that stops early when nobody revises', async () => {
  const config = testConfig()
  const executor = stubExecutor(cleanResponder({
    auditor: {
      audit: () => mod('auditor', { verification: [{ item: '收入口径', verdict: 'conflict', detail: '两模块不一致' }] }),
      discussion: () => mod('auditor', { verification: [{ item: '收入口径', verdict: 'conflict', detail: '两模块不一致' }] })
    }
  }))
  const result = await run(config, { industry: 'coal' }, { executorOverride: executor, evidenceOverride: stubEvidence() })

  assert.equal(result.ok, true)
  assert.equal(result.status, 'completed')
  // 4 openings + 1 audit + 4 speakers (auditor first, then three analysts; capped by maxSpeakersPerRound).
  assert.equal(result.steps, 9)
  assert.equal(result.discussionRound, 1)
  assert.equal(result.maxRounds, 2)
  const discussionCalls = executor.calls.filter((call) => call.phase === 'discussion')
  assert.deepEqual(discussionCalls.map((call) => call.agentId), ['auditor', 'market', 'moat', 'profit'])
  assert.ok(discussionCalls.every((call) => call.user.includes('第 1 轮讨论') && call.user.includes('审计师 核验未通过：收入口径 — 两模块不一致')))
  assert.ok(result.warnings.some((warning) => warning.includes('第 1 轮讨论无人修改模块，已提前收敛')))
  assert.deepEqual(result.transcript.map((entry) => entry.kind), ['opening', 'audit', 'discussion'])
  assert.equal(result.transcript[2].round, 2)
  assert.deepEqual(result.transcript[2].speakers, ['auditor', 'market', 'moat', 'profit'])
  // Four speakers held round 2; the member left outside the speaker cap keeps the opening record.
  assert.equal(result.verdicts.filter((verdict) => verdict.round === 2).length, 4)
  assert.equal(result.verdicts.find((verdict) => verdict.agentId === 'company').round, 0)
  // The conflict is still on record because the auditor did not withdraw it.
  assert.equal(result.conflicts.length, 1)
  assert.equal(result.conflicts[0].kind, 'verification')
  // History keeps 4 openings + 1 audit + 4 discussion entries.
  assert.equal(result.history.length, 9)
  assert.ok(result.history.filter((entry) => entry.round === 2).every((entry) => entry.changed === false))
})

test('industry: a challenger who withdraws in discussion clears the conflict; history keeps both versions', async () => {
  const config = testConfig()
  const openingCompany = mod('company', { challenges: [{ target: 'moat', point: '煤炭成本优势被高估' }] })
  const executor = stubExecutor(cleanResponder({
    company: {
      opening: () => openingCompany,
      discussion: () => mod('company', { challenges: [], module: '### company 修正后的模块\n\n承认成本优势。' })
    }
  }))
  const result = await run(config, { industry: 'coal' }, { executorOverride: executor, evidenceOverride: stubEvidence() })

  assert.equal(result.ok, true)
  assert.equal(result.status, 'completed')
  assert.equal(result.discussionRound, 1)
  assert.equal(result.steps, 9)
  assert.equal(result.conflicts.length, 0)
  // Challenge involves company + moat; the remaining speakers fill the round up to maxSpeakersPerRound.
  const discussionCalls = executor.calls.filter((call) => call.phase === 'discussion')
  assert.deepEqual(discussionCalls.map((call) => call.agentId), ['company', 'moat', 'market', 'profit'])
  const companyCall = discussionCalls.find((call) => call.agentId === 'company')
  assert.ok(companyCall.user.includes('个股分析师 质疑 竞争优势分析师：煤炭成本优势被高估'))
  assert.ok(!result.warnings.some((warning) => warning.includes('已提前收敛')))
  assert.ok(!result.warnings.some((warning) => warning.includes('分歧未在')))

  const company = result.verdicts.find((verdict) => verdict.agentId === 'company')
  assert.equal(company.round, 2)
  assert.equal(company.changed, true)
  assert.deepEqual(company.challenges, [])
  assert.ok(company.module.includes('修正后的模块'))
  const moat = result.verdicts.find((verdict) => verdict.agentId === 'moat')
  assert.equal(moat.changed, false)
  // Opening version is still in history.
  const trail = result.history.filter((entry) => entry.agentId === 'company')
  assert.equal(trail.length, 2)
  assert.equal(trail[0].round, 0)
  assert.equal(trail[0].module, openingCompany.module)
  assert.equal(trail[0].challenges.length, 1)
  assert.equal(trail[1].challenges.length, 0)
})

test('industry: maxRounds 0 skips discussion and reports the conflict as unresolved', async () => {
  const config = testConfig()
  const executor = stubExecutor(cleanResponder({
    company: { opening: () => mod('company', { challenges: [{ target: 'moat', point: '成本锚偏高' }] }) }
  }))
  const result = await run(config, { industry: 'coal', maxRounds: 0 }, { executorOverride: executor, evidenceOverride: stubEvidence() })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'completed')
  assert.equal(result.steps, 5)
  assert.equal(result.maxRounds, 0)
  assert.equal(result.discussionRound, 0)
  assert.equal(executor.calls.filter((call) => call.phase === 'discussion').length, 0)
  assert.equal(result.conflicts.length, 1)
  assert.ok(result.warnings.some((warning) => warning.includes('仍有 1 项分歧未在 0 轮讨论内收敛')))
})

test('industry: excluding the auditor skips the audit phase', async () => {
  const config = testConfig()
  const executor = stubExecutor(cleanResponder())
  const result = await run(config, { industry: 'liner', exclude: ['auditor'] }, { executorOverride: executor, evidenceOverride: stubEvidence('liner') })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'completed')
  assert.equal(result.steps, 4)
  assert.equal(result.verdicts.length, 4)
  assert.deepEqual(result.transcript.map((entry) => entry.kind), ['opening'])
  assert.ok(executor.calls.every((call) => call.agentId !== 'auditor'))
  assert.equal(result.industryName, '集装箱班轮运输（集运）')
})

test('industry: resuming a paused opening continues the remaining analysts without re-running finished ones', async () => {
  const config = testConfig()
  const first = stubExecutor(cleanResponder())
  const paused = await run(config, { industry: 'coal', maxSteps: 2 }, { executorOverride: first, evidenceOverride: stubEvidence() })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.ok, true)
  assert.equal(paused.pauseReason, '首轮分析未能在步数预算内完成')
  assert.equal(paused.steps, 2)
  assert.equal(paused.maxSteps, 2)
  assert.equal(paused.verdicts.length, 2)
  assert.deepEqual(first.calls.map((call) => call.agentId), ['market', 'moat'])
  assert.deepEqual(paused.transcript, [])
  assert.equal(loadSession(config, paused.sessionId).status, 'paused')

  // The paused payload renders as a decision point, not a finished report.
  const pauseText = renderIndustryPause(paused)
  assert.ok(pauseText.includes('煤炭开采 行业分析已暂停'))
  assert.ok(pauseText.includes('首轮分析未能在步数预算内完成'))
  assert.ok(pauseText.includes('invest_industry({ sessionId: "' + paused.sessionId + '", continue: true })'))
  assert.ok(pauseText.includes('maxSteps: 80'))
  assert.ok(pauseText.includes('maxRounds: 0'))

  const second = stubExecutor(cleanResponder())
  const done = await run(config, { sessionId: paused.sessionId, continue: true, maxSteps: 20 }, { executorOverride: second })
  assert.equal(done.ok, true)
  assert.equal(done.status, 'completed')
  assert.equal(done.sessionId, paused.sessionId)
  assert.equal(done.maxSteps, 20)
  assert.equal(done.steps, 5)
  assert.equal(done.verdicts.length, 5)
  // Only the two unfinished analysts plus the auditor were asked.
  assert.deepEqual(second.calls.map((call) => call.agentId), ['profit', 'company', 'auditor'])
  assert.deepEqual(second.calls.map((call) => call.phase), ['opening', 'opening', 'audit'])
  // The auditor reviews all four analysts, including the two answered before the pause.
  for (const agentId of ['market', 'moat', 'profit', 'company']) {
    assert.ok(second.calls[2].user.includes(agentId + ' 模块'))
  }
  assert.deepEqual(done.transcript.map((entry) => entry.kind), ['opening', 'audit'])
  assert.equal(done.transcript[0].speakers.length, 2)
})

test('industry: resuming a paused discussion asks only the remaining speakers', async () => {
  const config = testConfig()
  const held = mod('company', { challenges: [{ target: 'moat', point: '成本锚偏高' }] })
  const responder = cleanResponder({
    company: { opening: () => held, discussion: () => held }
  })
  const first = stubExecutor(responder)
  // Steps: 4 openings + 1 audit = 5; the 4-speaker discussion can spend only 2 more.
  const paused = await run(config, { industry: 'coal', maxSteps: 7 }, { executorOverride: first, evidenceOverride: stubEvidence() })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pauseReason, '第 1 轮讨论未能在步数预算内完成')
  assert.equal(paused.steps, 7)
  assert.equal(paused.discussionRound, 0)
  assert.deepEqual(first.calls.filter((call) => call.phase === 'discussion').map((call) => call.agentId), ['company', 'moat'])
  const saved = loadSession(config, paused.sessionId)
  assert.deepEqual(saved.roundSpeakers, ['company', 'moat', 'market', 'profit'])
  assert.equal(saved.round, 2)

  const second = stubExecutor(responder)
  const done = await run(config, { sessionId: paused.sessionId, continue: true, maxSteps: 20 }, { executorOverride: second })
  assert.equal(done.ok, true)
  assert.equal(done.status, 'completed')
  assert.equal(done.sessionId, paused.sessionId)
  assert.deepEqual(second.calls.map((call) => call.agentId), ['market', 'profit'])
  assert.ok(second.calls.every((call) => call.phase === 'discussion' && call.user.includes('第 1 轮讨论')))
  assert.equal(done.steps, 9)
  assert.equal(done.discussionRound, 1)
  assert.deepEqual(done.transcript.map((entry) => entry.kind), ['opening', 'audit', 'discussion'])
  assert.deepEqual(done.transcript[2].speakers.sort(), ['company', 'market', 'moat', 'profit'])
  assert.ok(done.warnings.some((warning) => warning.includes('第 1 轮讨论无人修改模块，已提前收敛')))
  // No speaker was asked twice and all four hold a round-2 verdict.
  assert.equal(done.verdicts.filter((verdict) => verdict.round === 2).length, 4)
})

test('industry: a failed member is recorded, not fatal; a run where nobody answered fails', async () => {
  const config = testConfig()
  const partial = stubExecutor(cleanResponder({
    profit: { opening: () => ({ ok: false, error: '模型输出无法解析为模块结论' }) }
  }))
  const result = await run(config, { industry: 'coal' }, { executorOverride: partial, evidenceOverride: stubEvidence() })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'completed')
  assert.equal(result.verdicts.length, 4)
  assert.ok(!result.verdicts.some((verdict) => verdict.agentId === 'profit'))
  assert.deepEqual(result.failures, [{ agentId: 'profit', phase: 'opening', round: 0, error: '模型输出无法解析为模块结论' }])
  assert.ok(result.warnings.some((warning) => warning.includes('以下成员未给出结论，本次分析不含其模块：利润分析师')))
  assert.equal(result.steps, 5)

  const broken = stubExecutor(() => ({ ok: false, error: '调用超时' }))
  const failed = await run(config, { industry: 'coal' }, { executorOverride: broken, evidenceOverride: stubEvidence() })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, '全部 5 个角色都没有给出可解析的结论，本次行业分析无效')
  assert.deepEqual(failed.verdicts, [])
  assert.equal(failed.failures.length, 5)
  assert.equal(failed.steps, 5)
  assert.deepEqual(failed.transcript.map((entry) => entry.speakers), [[], []])
  assert.equal(loadSession(config, failed.sessionId).status, 'failed')
})

test('industry: no executor and bad arguments are explicit errors, never a crash', async () => {
  const config = testConfig()
  const noExecutor = await run(config, { industry: 'coal' }, { evidenceOverride: stubEvidence() })
  assert.equal(noExecutor.ok, false)
  assert.ok(noExecutor.error.startsWith('没有可用的执行器：'))
  assert.ok(noExecutor.hint.includes('config/industry/industry.json'))

  const explicitInline = await run(config, { industry: 'coal', executor: 'inline' }, { evidenceOverride: stubEvidence() })
  assert.equal(explicitInline.ok, false)
  assert.ok(explicitInline.error.includes('未配置可用的 LLM'))

  assert.deepEqual(await run(config, { industry: 'nope' }), { ok: false, error: '未找到行业配置：nope（可用：chipdesign、coal、hotel、liner、oil、payment）' })
  assert.equal((await run(config, {})).error, '缺少 industry 参数（例如 industry: "coal" 或 "liner"）')
  const noRole = await run(config, { industry: 'coal', exclude: ['market', 'moat', 'profit', 'company', 'auditor'] })
  assert.deepEqual(noRole, { ok: false, error: '没有可用的行业分析角色' })
})

// ---------------------------------------------------------------------------
// Facade + views
// ---------------------------------------------------------------------------

test('industry: facade validates arguments, resumes by sessionId alone, and reads a session back', async () => {
  const config = testConfig()
  const missing = await industry(config, {})
  assert.equal(missing.ok, false)
  assert.equal(missing.error, 'industry 或 sessionId 至少提供一个')
  assert.deepEqual(missing.available, ['chipdesign', 'coal', 'hotel', 'liner', 'oil', 'payment'])
  assert.deepEqual(await industry(config, { sessionId: 'ix_missing' }), { ok: false, error: '未找到会话 ix_missing' })
  assert.deepEqual(await industry(config, { industry: 'nope' }), { ok: false, error: '未找到行业配置：nope（可用：chipdesign、coal、hotel、liner、oil、payment）' })
  assert.deepEqual(await industrySession(config, {}), { ok: false, error: 'sessionId 必填' })
  assert.deepEqual(await industrySession(config, { sessionId: 'nope' }), { ok: false, error: '未找到会话 nope' })

  const executor = stubExecutor(cleanResponder())
  const result = await industry(config, {
    industry: 'coal',
    tickers: '601088，601225',
    roles: 'market, moat, profit, company, auditor',
    exclude: 'company',
    executor: 'stub'
  }, { executorOverride: executor, evidenceOverride: stubEvidence() })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.verdicts.map((verdict) => verdict.agentId).sort(), ['auditor', 'market', 'moat', 'profit'])
  assert.ok(!result.verdicts.some((verdict) => verdict.agentId === 'company'))

  // Resume by sessionId alone: the industry is recalled from the stored run.
  const again = await industry(config, { sessionId: result.sessionId, continue: true }, { executorOverride: stubExecutor(cleanResponder()) })
  assert.equal(again.ok, true)
  assert.equal(again.status, 'completed')
  assert.equal(again.sessionId, result.sessionId)
  assert.equal(again.steps, 4)
  assert.equal(again.industryId, 'coal')

  const view = industrySession(config, { sessionId: result.sessionId })
  assert.equal(view.ok, true)
  assert.equal(view.status, 'completed')
  assert.equal(view.industryId, 'coal')
  assert.equal(view.industryName, '煤炭开采')
  assert.equal(view.discussionRound, 0)
  assert.equal(view.maxRounds, 2)
  assert.equal(view.steps, 4)
  assert.equal(view.verdicts.length, 4)
  assert.equal(view.consensus, null)
  assert.deepEqual(view.tickers, ['601088', '601225'])
  assert.ok(view.evidence.guidance.text.includes('行业指引'))
  assert.ok(view.disclaimer.includes('不构成投资建议'))
})

test('industry: completed and paused views render modules, tables, sources, audit, gaps and evidence coverage', async () => {
  const config = testConfig()
  const executor = stubExecutor(cleanResponder({
    market: {
      opening: () => mod('market', {
        positioning: '煤炭开采：政策定价的成熟周期行业',
        thesis: '行业 CR10 为 49.8%，集中度仍受价格区间管制',
        answer: '基准情形：需求平台期，概率 60%；切换指标为港口库存天数与长协履约率'
      })
    },
    profit: {
      opening: () => mod('profit', {
        thesis: '自产煤毛利率 44.5% 远高于贸易煤 1.8%',
        answer: '收入 = 销量 × 售价，价格周期由供给弹性与水电来水驱动'
      })
    },
    moat: {
      opening: () => mod('moat', {
        thesis: '龙头吨煤运输成本差达 130 元/吨',
        answer: '超额利润主要来自矿权禀赋（α），与煤价同涨部分属 β'
      })
    },
    company: {
      opening: () => mod('company', {
        challenges: [{ target: 'moat', point: '成本锚偏高' }],
        gaps: ['缺口B：缺少最新长协占比'],
        thesis: '头部公司分红率维持在 60% 以上',
        answer: '无大额烧钱主体，现金主要返还股东，风险为资本开支上行',
        matrix: [{ company: '601088', profitQuality: '自产煤毛利率 44.5%', capitalDiscipline: '分红率 60%', betaExposure: '动力煤价弹性高', relativeVerdict: '成本与运距领先' }],
        sources: [{ name: '公司公告', url: 'https://example.com/company-notice', date: '2026-01-10', note: '公告' }]
      })
    },
    auditor: {
      audit: () => mod('auditor', {
        cannotAnswer: ['2027 年长协基准价是否下调'],
        verification: [
          { item: '收入口径', verdict: 'conflict', detail: '两模块不一致' },
          { item: '利润口径', verdict: 'verified', detail: '一致' },
          { item: '集中度来源', verdict: 'missing', detail: '无链接' }
        ],
        gaps: ['缺口A：集中度缺少最新时点']
      })
    }
  }))
  const result = await run(config, { industry: 'coal', maxRounds: 0 }, { executorOverride: executor, evidenceOverride: stubEvidence() })
  const text = renderIndustry(result, { disclaimer: '测试免责声明' })
  assert.ok(text.startsWith('## 煤炭开采 行业分析报告'))
  assert.ok(text.includes('执行器：stub · 步数 5/50 · 讨论 0/0 轮 · 会话 ' + result.sessionId))
  assert.ok(text.includes('### 一、报告摘要'))
  assert.ok(text.includes('**一句话行业定位**：煤炭开采：政策定价的成熟周期行业'))
  assert.ok(text.includes('1. 行业 CR10 为 49.8%，集中度仍受价格区间管制'))
  assert.ok(text.includes('4. 头部公司分红率维持在 60% 以上'))
  assert.ok(text.includes('| 盈利质量 | 自产煤毛利率 44.5% |'))
  assert.ok(text.includes('| 相对结论 | 成本与运距领先 |'))
  assert.ok(text.includes('**本稿不能回答什么**：'))
  assert.ok(text.includes('- 2027 年长协基准价是否下调'))
  assert.ok(text.includes('### 二、四个必答问题'))
  assert.ok(text.includes('#### ① 这门生意怎么赚钱、是否存在周期、周期靠什么转'))
  assert.ok(text.includes('收入 = 销量 × 售价，价格周期由供给弹性与水电来水驱动'))
  assert.ok(text.includes('#### ② 现在处于周期哪一段（基准情形 + 概率 + 切换指标）'))
  assert.ok(text.includes('基准情形：需求平台期，概率 60%'))
  assert.ok(text.includes('#### ③ 谁赚得多，是 α 还是 β'))
  assert.ok(text.includes('#### ④ 谁在烧钱、钱怎么分给股东 + 风险'))
  assert.ok(text.includes('### 三、证据与底稿'))
  // Drafts follow the template order, with the auditor opinion last.
  const positions = ['#### 3.2 财务对比表', '#### 3.3 五力表与护城河五源表', '#### 3.4 ROE/杜邦表与利润桥', '#### 3.5 周期与市场体量底稿', '#### 3.7 审计意见、方法与口径声明'].map((heading) => text.indexOf(heading))
  assert.ok(positions.every((index) => index > 0))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions)
  assert.ok(text.includes('### company 模块'))
  assert.ok(text.includes('### market 模块'))
  assert.ok(text.includes('#### 3.8 来源总表'))
  assert.ok(text.includes('https://example.com/market'))
  assert.ok(text.includes('https://example.com/company-notice'))
  assert.ok(text.includes('| 公司公告 | https://example.com/company-notice | 2026-01-10 | 公告 | 个股分析师 |'))
  assert.ok(text.includes('复核：审计师'))
  assert.ok(text.includes('### auditor 模块'))
  assert.ok(text.includes('| 收入口径 | ⚠️ 矛盾 | 两模块不一致 |'))
  assert.ok(text.includes('| 利润口径 | ✅ 一致 | 一致 |'))
  assert.ok(text.includes('| 集中度来源 | ❌ 缺失 | 无链接 |'))
  assert.ok(text.includes('#### 3.6 缺口表'))
  assert.ok(text.includes('- 缺口A：集中度缺少最新时点（审计师）'))
  assert.ok(text.includes('- 缺口B：缺少最新长协占比（个股分析师）'))
  assert.equal(text.split('缺口A：集中度缺少最新时点').length - 1, 1)
  assert.ok(text.includes('#### 3.9 讨论轨迹与证据包覆盖'))
  assert.ok(text.includes('审计：审计师 已尝试核验各模块'))
  assert.ok(text.includes('讨论：首轮后无待解决冲突，未进入讨论'))
  assert.ok(text.includes('- 601088：财务 ❌ · 分部 ❌ · 关键指标 ❌'))
  assert.ok(text.includes('测试免责声明'))
  assert.ok(text.includes('完整报告') === false)

  const pauseText = renderIndustryPause(result)
  assert.ok(pauseText.includes('煤炭开采 行业分析已暂停'))
  assert.ok(pauseText.includes('尚未收敛的分歧'))
  assert.ok(pauseText.includes('论点质疑'))
  assert.ok(pauseText.includes('个股分析师 质疑 竞争优势分析师：成本锚偏高'))
  assert.ok(!pauseText.includes('### 二、四个必答问题'))
})

test('industry: a finished run writes a durable report keeping every round and the evidence details', async () => {
  const config = testConfig()
  const openingCompany = mod('company', {
    challenges: [{ target: 'moat', point: '煤炭成本优势被高估' }],
    keyPoints: ['初判结论']
  })
  const executor = stubExecutor(cleanResponder({
    company: {
      opening: () => openingCompany,
      discussion: () => mod('company', { challenges: [], keyPoints: ['修正结论'], module: '### company 修正后的模块\n\n承认成本优势。' })
    }
  }))
  const result = await run(config, { industry: 'coal' }, { executorOverride: executor, evidenceOverride: stubEvidence() })
  assert.equal(result.status, 'completed')
  const saved = saveIndustryReport(config, result, 'host-session-1')
  assert.ok(existsSync(saved.path))
  assert.equal(path.dirname(saved.path), config.paths.industryReports)
  assert.match(path.basename(saved.path), /^coal-industry-\d{8}-\d{6}\.md$/)
  assert.equal(saved.absolutePath, path.resolve(saved.path))
  assert.ok(saved.link.startsWith('dsh-resource://file/session/host-session-1/'))
  assert.ok(saved.link.includes(encodeURIComponent(path.basename(saved.path))))

  const body = readFileSync(saved.path, 'utf8')
  assert.ok(body.includes('煤炭开采 行业分析报告'))
  assert.ok(body.includes('### 四、逐轮完整发言'))
  assert.ok(body.includes('#### 首轮（各自独立陈述）（round 0）'))
  assert.ok(body.includes('#### 审计轮（round 1）'))
  assert.ok(body.includes('#### 第 1 轮讨论（round 2）'))
  // Both the opening challenge and the revised module survive in the durable record.
  assert.ok(body.includes('煤炭成本优势被高估'))
  assert.ok(body.includes('承认成本优势。'))
  assert.ok(body.includes('本轮修改了模块'))
  assert.ok(body.includes('核验结果：'))
  assert.ok(body.includes('### 五、证据包明细'))
  assert.ok(body.includes('行业分析指引'))
  assert.ok(body.includes('行业指引：先看成本曲线。'))
  assert.ok(body.includes('601088'))
  assert.ok(body.includes('财务：不可用（stub）'))
  assert.ok(body.includes('业务分部'))
  assert.ok(body.includes('资本配置关键指标'))
  assert.ok(body.includes('本报告由多角色 AI 行业分析生成'))

  const link = renderIndustryReportLink(saved)
  assert.ok(link.includes('完整报告：[打开](<' + saved.fileLink + '>)'))
  assert.ok(link.includes('`' + saved.absolutePath + '`'))
})

// ---------------------------------------------------------------------------
// Executors
// ---------------------------------------------------------------------------

test('industry: executors degrade explicitly when their services are missing', async () => {
  const noService = createHostSubagentExecutor({ subagents: undefined, parent: { id: 'p' } })
  assert.equal(noService.available, false)
  assert.equal(noService.reason, '宿主未提供 subagents 服务')
  const noParent = createHostSubagentExecutor({ subagents: { startActivation() {} }, parent: undefined })
  assert.equal(noParent.available, false)
  assert.equal(noParent.reason, '当前工具调用没有可用的父 agent')
  const noChat = createInlineRoleExecutor({})
  assert.equal(noChat.available, false)
  assert.equal(noChat.reason, '未配置可用的 LLM')
  assert.equal(noChat.kind, 'inline-role')
})

test('industry: inline executor parses replies, retries once, and reports unparsable output', async () => {
  const answers = [
    '这不是 JSON',
    '```json\n' + JSON.stringify(mod('market')) + '\n```'
  ]
  let calls = 0
  const executor = createInlineRoleExecutor({
    retries: 1,
    chat: async () => answers[calls++]
  })
  assert.equal(executor.available, true)
  const ok = await executor.run({ agentId: 'market', name: '市场体量分析师', system: 'SYS', user: 'USR', contract: 'module' })
  assert.equal(ok.ok, true)
  assert.equal(calls, 2)
  assert.equal(ok.verdict.agentId, 'market')
  assert.equal(ok.verdict.name, '市场体量分析师')
  assert.ok(ok.verdict.module.includes('market 模块'))

  let attempts = 0
  const broken = createInlineRoleExecutor({ retries: 1, chat: async () => { attempts += 1; return '依旧不是 JSON' } })
  const bad = await broken.run({ agentId: 'market', name: '市场体量分析师', system: 'S', user: 'U', contract: 'module' })
  assert.equal(bad.ok, false)
  assert.equal(bad.error, '模型输出无法解析为模块结论')
  assert.equal(attempts, 2)
})

test('industry: host executor runs a unique-named child and reads its structured module', async () => {
  const requests = []
  let disposed = 0
  const subagents = {
    async startActivation(options) {
      requests.push(options)
      await Promise.resolve()
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          structured: mod('market', { verification: [{ item: '收入', verdict: 'verified', detail: 'ok' }] }),
          output: []
        }),
        dispose() { disposed += 1 }
      }
    }
  }
  const executor = createHostSubagentExecutor({ subagents, parent: { id: 'parent-1' }, provider: 'spawn', maxDepth: 1, timeoutMs: 5000 })
  assert.equal(executor.available, true)
  const result = await executor.run({ agentId: 'market', name: '市场体量分析师', system: 'SYS', user: 'USR' })
  assert.equal(result.ok, true)
  assert.equal(result.verdict.agentId, 'market')
  assert.equal(result.verdict.name, '市场体量分析师')
  assert.ok(result.verdict.module.includes('market 模块'))
  assert.equal(requests.length, 1)
  assert.equal(requests[0].provider, 'spawn')
  assert.equal(requests[0].parent.id, 'parent-1')
  assert.equal(requests[0].delivery, 'caller')
  assert.equal(requests[0].maxDepth, 1)
  assert.ok(requests[0].name.startsWith('industry-market-'))
  assert.equal(requests[0].label, '市场体量分析师')
  assert.ok(requests[0].outputSchema)
  assert.equal(requests[0].prompt[0].text, 'SYS\n\nUSR')
  assert.equal(disposed, 1)
})
