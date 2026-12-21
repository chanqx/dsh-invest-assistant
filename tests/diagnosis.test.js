/**
 * @module tests/diagnosis
 * Stock-diagnosis council: conflict detection, verdict parsing, the coordinator's
 * budget/pause/resume contract, and the two Markdown views.
 *
 * No network and no LLM: every executor is a stub that returns canned verdicts,
 * so the tests pin the orchestration rules rather than a model's behaviour.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { detectConflicts, stanceOf } from '../lib/application/diagnosis/conflict.js'
import { normalizeVerdict, parseVerdict, firstRoundPrompt, discussionPrompt, systemPrompt } from '../lib/application/diagnosis/prompt.js'
import { resolveRoles, personaWarnings } from '../lib/application/diagnosis/roles.js'
import { runDiagnosis } from '../lib/application/diagnosis/coordinator.js'
import { loadSession } from '../lib/application/diagnosis/session.js'
import { diagnose, diagnoseSession, listRoles } from '../lib/application/diagnosis/tools.js'
import { renderDiagnosis, renderDiagnosisPause } from '../lib/interaction/view/diagnosisMarkdown.js'
import { renderReportLink, saveDiagnosisReport } from '../lib/interaction/view/diagnosisReport.js'
import { loadConfig } from '../lib/infra/base/config.js'
import { tempHome } from './helpers/workspace.js'

/** Minimal config: a throwaway workspace plus the shipped diagnosis defaults. */
function testConfig(overrides = {}) {
  const config = loadConfig({ home: tempHome('invest-diagnosis-'), raw: { diagnosis: overrides } })
  return config
}

/** Evidence stub: every block unavailable, which is the cheapest valid pack. */
function stubEvidence(ticker) {
  return {
    ticker,
    market: 'US',
    gatheredAt: new Date().toISOString(),
    financial: { available: false, note: 'stub' },
    segment: { available: false, note: 'stub' },
    keyMetrics: { available: false, note: 'stub' },
    technical: { available: false, note: 'stub' },
    valuation: { available: false, note: 'stub' },
    forensics: { available: false, note: 'stub' },
    graham: { available: false, note: 'stub' },
    basics: { available: false, note: 'stub' },
    warnings: []
  }
}

/**
 * Executor stub: the i-th role id always gets the i-th canned verdict, so a
 * discussion round does not silently hand the last speaker's view to everyone.
 *
 * The closing question round goes through the same executor but asks a different
 * shape, so the stub answers by `request.contract` and counts the two kinds
 * separately — otherwise a step/call assertion could not tell a re-asked verdict
 * from a question.
 */
function stubExecutor(verdicts, roleIds) {
  return {
    kind: 'stub',
    available: true,
    calls: 0,
    verdictCalls: 0,
    questionCalls: 0,
    async run(request) {
      this.calls += 1
      if (request.contract === 'question') {
        this.questionCalls += 1
        return {
          ok: true,
          verdict: { agentId: request.agentId, name: request.name, question: '这家公司的护城河还在吗？', why: '决定长期回报' }
        }
      }
      this.verdictCalls += 1
      const index = roleIds ? Math.max(0, roleIds.indexOf(request.agentId)) : 0
      const verdict = verdicts[Math.min(index, verdicts.length - 1)]
      return {
        ok: true,
        verdict: { agentId: request.agentId, name: request.name, keyPoints: [], risks: [], challenges: [], ...verdict }
      }
    }
  }
}

test('diagnosis: actions map to the three stances', () => {
  assert.equal(stanceOf('buy'), 'bullish')
  assert.equal(stanceOf('ADD'), 'bullish')
  assert.equal(stanceOf('hold'), 'neutral')
  assert.equal(stanceOf('sell'), 'bearish')
  assert.equal(stanceOf('reduce'), 'bearish')
  assert.equal(stanceOf('unknown'), 'neutral')
})

test('diagnosis: a direction split is a conflict and names every speaker', () => {
  const verdicts = [
    { agentId: 'fundamental', name: '基本面', action: 'buy', confidence: 80 },
    { agentId: 'technical', name: '技术', action: 'sell', confidence: 70 }
  ]
  const result = detectConflicts(verdicts)
  assert.equal(result.conflicted, true)
  assert.equal(result.stanceCounts.bullish, 1)
  assert.equal(result.stanceCounts.bearish, 1)
  assert.equal(result.items[0].kind, 'direction')
  assert.deepEqual(result.speakers.sort(), ['fundamental', 'technical'])
})

test('diagnosis: unanimous council reports no conflict', () => {
  const result = detectConflicts([
    { agentId: 'a', name: 'A', action: 'buy', confidence: 70 },
    { agentId: 'b', name: 'B', action: 'add', confidence: 75 }
  ])
  assert.equal(result.conflicted, false)
  assert.deepEqual(result.items, [])
})

test('diagnosis: a wide conviction gap is a conflict even when direction agrees', () => {
  const result = detectConflicts(
    [
      { agentId: 'a', name: 'A', action: 'buy', confidence: 90 },
      { agentId: 'b', name: 'B', action: 'buy', confidence: 30 }
    ],
    { confidenceGap: 30 }
  )
  assert.equal(result.conflicted, true)
  assert.equal(result.items[0].kind, 'confidence')
  assert.equal(result.items[0].spread, 60)
})

test('diagnosis: an explicit challenge targets a real peer only', () => {
  const result = detectConflicts([
    { agentId: 'a', name: 'A', action: 'buy', confidence: 60, challenges: [{ target: 'b', point: '估值过高' }] },
    { agentId: 'b', name: 'B', action: 'buy', confidence: 60, challenges: [{ target: 'ghost', point: '无效目标' }] }
  ])
  const challenges = result.items.filter((item) => item.kind === 'challenge')
  assert.equal(challenges.length, 1)
  assert.deepEqual(challenges[0].agents, ['a', 'b'])
})

test('diagnosis: verdict parsing survives prose and code fences', () => {
  const role = { agentId: 'fundamental', name: '基本面' }
  const fenced = '说明如下：\n```json\n{"action":"Buy","confidence":"82","thesis":"低估"}\n```'
  const verdict = parseVerdict(fenced, role)
  assert.equal(verdict.action, 'buy')
  assert.equal(verdict.confidence, 82)
  assert.equal(verdict.thesis, '低估')
})

test('diagnosis: an unparsable or invalid action yields null', () => {
  const role = { agentId: 'x', name: 'X' }
  assert.equal(parseVerdict('没有 JSON', role), null)
  assert.equal(normalizeVerdict({ action: 'moon' }, role), null)
})

test('diagnosis: confidence is clamped into 0-100', () => {
  const role = { agentId: 'x', name: 'X' }
  assert.equal(normalizeVerdict({ action: 'buy', confidence: 400 }, role).confidence, 100)
  assert.equal(normalizeVerdict({ action: 'buy', confidence: -5 }, role).confidence, 0)
})

test('diagnosis: roles come from config and can be filtered', () => {
  const config = testConfig()
  const all = resolveRoles(config)
  assert.ok(all.length >= 8, 'expected the shipped roster')
  assert.ok(all.some((role) => role.id === 'buffett'))
  const only = resolveRoles(config, { only: ['buffett', 'marks'] })
  assert.deepEqual(only.map((role) => role.id), ['buffett', 'marks'])
  const excluded = resolveRoles(config, { exclude: ['technical'] })
  assert.ok(!excluded.some((role) => role.id === 'technical'))
})

test('diagnosis: a role persona may be referenced from a Markdown file', () => {
  const config = testConfig()
  const dir = path.join(config.paths.userConfig, 'diagnosis', 'personas')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'buffett.md'), '你是沃伦·巴菲特，只买看得懂的生意。\n', 'utf8')
  config.diagnosis.roles = [
    // Referenced file wins over the inline text.
    { id: 'buffett', name: '沃伦·巴菲特', persona: '内联版本', personaFile: 'diagnosis/personas/buffett.md' },
    // Missing file falls back to the inline persona and warns.
    { id: 'munger', name: '查理·芒格', persona: '内联版本', personaFile: 'diagnosis/personas/nope.md' },
    // No reference keeps the plain inline path.
    { id: 'marks', name: '霍华德·马克斯', persona: '内联版本' },
    // Escaping the config root is refused, not read.
    { id: 'lynch', name: '彼得·林奇', persona: '内联版本', personaFile: '../../../etc/passwd' }
  ]
  const byId = new Map(resolveRoles(config).map((role) => [role.id, role]))
  assert.equal(byId.get('buffett').persona, '你是沃伦·巴菲特，只买看得懂的生意。')
  assert.equal(byId.get('buffett').personaSource, 'file')
  assert.equal(byId.get('buffett').warning, null)
  assert.equal(byId.get('munger').persona, '内联版本')
  assert.equal(byId.get('munger').personaSource, 'fallback')
  assert.match(byId.get('munger').warning, /nope\.md/)
  assert.equal(byId.get('marks').personaSource, 'inline')
  assert.equal(byId.get('lynch').personaSource, 'fallback')
  assert.match(byId.get('lynch').warning, /越出 config 目录/)
  // The rendered system prompt uses the file text, not the inline text.
  assert.match(systemPrompt(byId.get('buffett')), /只买看得懂的生意/)
  assert.doesNotMatch(systemPrompt(byId.get('buffett')), /内联版本/)
  assert.equal(personaWarnings(resolveRoles(config)).length, 2)
})

test('diagnosis: prompts embed the evidence pack and the JSON contract', () => {
  const system = systemPrompt({ id: 'x', name: '测试', focus: '财务', persona: '你是一名测试。' })
  assert.match(system, /测试/)
  assert.match(system, /JSON/)
  const user = firstRoundPrompt({ ticker: 'BABA', market: 'US' }, '【财务数据】营收 100', [
    { id: 'a', name: 'A' }
  ])
  assert.match(user, /BABA/)
  assert.match(user, /营收 100/)
  const discussion = discussionPrompt(
    { ticker: 'BABA' },
    '证据',
    [{ agentId: 'a', name: 'A', action: 'buy', confidence: 80, thesis: '低估' }],
    [{ detail: '方向分裂' }],
    1
  )
  assert.match(discussion, /方向分裂/)
  assert.match(discussion, /第 1 轮/)
})

test('diagnosis: the question round asks for one question, not another verdict', async () => {
  const { questionPrompt, parseQuestion, QUESTION_SCHEMA } = await import('../lib/application/diagnosis/prompt.js')
  const prompt = questionPrompt(
    { ticker: 'BABA' },
    [{ agentId: 'a', name: 'A', action: 'buy', confidence: 80, thesis: '低估' }],
    [{ detail: '方向分裂' }]
  )
  assert.match(prompt, /BABA/)
  assert.match(prompt, /方向分裂/)
  // The shape must be the question contract, never the verdict contract.
  assert.match(prompt, /"question"/)
  assert.doesNotMatch(prompt, /"action"/)
  assert.deepEqual(QUESTION_SCHEMA.required, ['question'])
  assert.equal(QUESTION_SCHEMA.properties.action, undefined)
  const parsed = parseQuestion(
    '想了想，还是给出：{"question": "护城河还在吗？", "why": "决定长期回报"}',
    { agentId: 'a', name: 'A' }
  )
  assert.equal(parsed.question, '护城河还在吗？')
  assert.equal(parsed.why, '决定长期回报')
  // A reply that restates the verdict without asking anything is not a question.
  assert.equal(parseQuestion('{"action":"buy","confidence":80,"thesis":"低估"}', { agentId: 'a', name: 'A' }), null)
})

test('diagnosis: resuming a paused session continues and finishes', async () => {
  const config = testConfig({ maxSteps: 4, maxRounds: 2, concurrency: 1 })
  const only = ['fundamental', 'technical', 'industry']
  const split = [
    { action: 'buy', confidence: 85, thesis: '低估' },
    { action: 'sell', confidence: 85, thesis: '趋势走坏' },
    { action: 'hold', confidence: 55, thesis: '观望' }
  ]
  const first = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 4 },
    { executorOverride: stubExecutor(split, only), evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(first.status, 'paused')
  // Resuming with a bigger budget must reach a conclusion, not restart round 0.
  const second = await runDiagnosis(
    config,
    { ticker: 'BABA', sessionId: first.sessionId, continue: true, maxSteps: 40 },
    { executorOverride: stubExecutor(split, only), evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(second.ok, true)
  assert.equal(second.status, 'completed')
  assert.equal(second.sessionId, first.sessionId)
  assert.ok(second.steps > first.steps, 'resume must keep spending from the same counter')
  assert.ok(second.consensus, 'a completed run must carry a consensus')
})

test('diagnosis: resuming with maxRounds 0 converges instead of discussing', async () => {
  const config = testConfig({ maxSteps: 3, maxRounds: 3, concurrency: 1 })
  const only = ['fundamental', 'technical', 'industry']
  const split = [
    { action: 'buy', confidence: 85, thesis: '低估' },
    { action: 'sell', confidence: 85, thesis: '趋势走坏' },
    { action: 'hold', confidence: 55, thesis: '观望' }
  ]
  const first = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 3 },
    { executorOverride: stubExecutor(split, only), evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(first.status, 'paused')
  const second = await runDiagnosis(
    config,
    { ticker: 'BABA', sessionId: first.sessionId, continue: true, maxRounds: 0 },
    { executorOverride: stubExecutor(split, only), evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(second.status, 'completed')
  // maxRounds:0 must not be coerced back to the configured 3 by a `||` default.
  assert.equal(second.maxRounds, 0)
  assert.equal(second.rounds, 1)
  assert.equal(second.transcript.filter((entry) => entry.kind === 'discussion').length, 0)
})

test('diagnosis: consensus is confidence-weighted, not a head count', async () => {
  const config = testConfig({ maxRounds: 0 })
  const only = ['fundamental', 'technical', 'industry']
  const verdicts = [
    { action: 'buy', confidence: 90, thesis: '低估' },
    { action: 'hold', confidence: 20, thesis: '看不清' },
    { action: 'hold', confidence: 20, thesis: '看不清' }
  ]
  const result = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxRounds: 0 },
    { executorOverride: stubExecutor(verdicts, only), evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(result.status, 'completed')
  assert.equal(result.consensus.action, 'buy')
  assert.equal(result.consensus.stance, 'bullish')
  assert.equal(result.consensus.unanimous, false)
  assert.equal(result.consensus.dissent.length, 2)
})

test('diagnosis: a failed participant is recorded, not fatal', async () => {
  const config = testConfig({ maxRounds: 0 })
  const executor = {
    kind: 'stub',
    available: true,
    async run(request) {
      if (request.agentId === 'technical') return { ok: false, error: '模型超时' }
      return { ok: true, verdict: { agentId: request.agentId, name: request.name, action: 'buy', confidence: 70, thesis: 'ok', keyPoints: [], risks: [], challenges: [] } }
    }
  }
  const result = await runDiagnosis(
    config,
    { ticker: 'BABA', only: ['fundamental', 'technical'], maxRounds: 0 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(result.status, 'completed')
  assert.equal(result.verdicts.length, 1)
  assert.equal(result.failures.length, 1)
  assert.equal(result.failures[0].agentId, 'technical')
})

test('diagnosis: a run where nobody answered fails instead of "unanimously holding"', async () => {
  const config = testConfig({ maxRounds: 0 })
  const executor = {
    kind: 'stub',
    available: true,
    async run() {
      return { ok: false, error: '子 agent 未返回可解析的结论；原始输出为空' }
    }
  }
  const result = await runDiagnosis(
    config,
    { ticker: 'BABA', only: ['fundamental', 'technical'], maxRounds: 0 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.equal(result.consensus, null, 'no verdicts must not be summarized into a stance')
  assert.equal(result.verdicts.length, 0)
  assert.equal(result.failures.length, 2)
  assert.equal(result.reasons.length, 2)
  // The failure is persisted, so a later session read does not see a clean run.
  const stored = loadSession(config, result.sessionId)
  assert.equal(stored.status, 'failed')
  assert.equal(stored.consensus, null)
})

test('diagnosis: a discussion round where every speaker fails stops the debate', async () => {
  const config = testConfig({ maxRounds: 3, concurrency: 1 })
  const actions = { fundamental: 'buy', technical: 'sell' }
  let calls = 0
  const executor = {
    kind: 'stub',
    available: true,
    async run(request) {
      calls += 1
      // Calls 1-2 are the opening round; every discussion call fails.
      if (calls > 2) return { ok: false, error: '子 agent 以 error 结束' }
      return {
        ok: true,
        verdict: {
          agentId: request.agentId,
          name: request.name,
          action: actions[request.agentId] ?? 'hold',
          confidence: 80,
          thesis: 'ok',
          keyPoints: [],
          risks: [],
          challenges: []
        }
      }
    }
  }
  const result = await runDiagnosis(
    config,
    { ticker: 'BABA', only: ['fundamental', 'technical'], maxRounds: 3 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  // One dead round, then stop: replaying it would burn the budget for nothing.
  // Steps cover every member call, so the cap is opening 2 + one dead round 2 +
  // the closing question round 2.
  assert.ok(result.steps <= 6, 'a failed round must not replay itself to the cap, got ' + result.steps)
  assert.ok(result.warnings.some((line) => line.includes('全体失败')))
  const discussions = (result.transcript ?? []).filter((entry) => entry.kind === 'discussion')
  assert.equal(discussions.length, 0, 'a round where nobody spoke must not be recorded as a debate')
  assert.ok(discussions.every((entry) => entry.speakers.length > 0))
})

test('diagnosis: a discussion round where nobody moves stops the debate early', async () => {
  const config = testConfig({ maxRounds: 3, concurrency: 1 })
  const only = ['fundamental', 'technical']
  // The two members disagree and neither ever budges: the conflict is real, so
  // conflict detection alone would keep the debate running to the round cap.
  const split = [
    { action: 'buy', confidence: 85, thesis: '低估' },
    { action: 'sell', confidence: 85, thesis: '趋势走坏' }
  ]
  const executor = stubExecutor(split, only)
  const result = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxRounds: 3 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  // Opening 2 + one fruitless discussion round 2 + the closing question round 2.
  // Without the early stop this would be opening 2 + three rounds 6 + questions 2.
  assert.equal(result.steps, 6, 'a round that changes nothing must not replay itself')
  const discussions = (result.transcript ?? []).filter((entry) => entry.kind === 'discussion')
  assert.equal(discussions.length, 1)
  assert.ok(result.warnings.some((line) => line.includes('无人改变立场')))
  // The split survives to the report: converging on procedure must not
  // manufacture agreement on the stock.
  assert.equal(result.consensus.contested, true)
})

test('diagnosis: a round that does move the council keeps debating', async () => {
  const config = testConfig({ maxRounds: 2, concurrency: 1 })
  const only = ['fundamental', 'technical']
  const seen = new Map()
  const executor = {
    kind: 'stub',
    available: true,
    async run(request) {
      if (request.contract === 'question') {
        return { ok: true, verdict: { agentId: request.agentId, name: request.name, question: 'q?', why: 'w' } }
      }
      const call = (seen.get(request.agentId) ?? 0) + 1
      seen.set(request.agentId, call)
      // Opening round: a hard split. Discussion round 1: the bear capitulates, so
      // the council converges by itself instead of being stopped by the early exit.
      const action = request.agentId === 'technical' && call === 1 ? 'sell' : 'buy'
      return {
        ok: true,
        verdict: { agentId: request.agentId, name: request.name, action, confidence: 80, thesis: 'ok', keyPoints: [], risks: [], challenges: [] }
      }
    }
  }
  const result = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxRounds: 2 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  const discussions = (result.transcript ?? []).filter((entry) => entry.kind === 'discussion')
  assert.equal(discussions.length, 1, 'the round that moved the council must be recorded')
  assert.ok(!result.warnings.some((line) => line.includes('无人改变立场')))
  assert.equal(result.consensus.unanimous, true, 'the capitulation must show up in the consensus')
})

test('diagnosis: a partly answered run names the absent members', async () => {
  const config = testConfig({ maxRounds: 0 })
  const executor = {
    kind: 'stub',
    available: true,
    async run(request) {
      if (request.agentId === 'technical') return { ok: false, error: '模型超时' }
      return { ok: true, verdict: { agentId: request.agentId, name: request.name, action: 'hold', confidence: 50, thesis: 'ok', keyPoints: [], risks: [], challenges: [] } }
    }
  }
  const result = await runDiagnosis(
    config,
    { ticker: 'BABA', only: ['fundamental', 'technical'], maxRounds: 0 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(result.status, 'completed')
  assert.ok(result.warnings.some((line) => line.includes('未给出结论')), 'the report must disclose who was missing')
})

test('diagnosis: no executor is an explicit error, never a stack trace', async () => {
  const config = testConfig()
  const result = await runDiagnosis(
    config,
    { ticker: 'BABA', only: ['fundamental'] },
    { evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(result.ok, false)
  assert.match(result.error, /执行器/)
  assert.ok(result.hint)
})

test('diagnosis: the facade lists roles and reads a session back', async () => {
  const config = testConfig()
  const listed = listRoles(config)
  assert.equal(listed.ok, true)
  assert.ok(listed.roles.length >= 8)
  assert.equal(listed.settings.executor, 'auto')
  // The debate rounds default to the cheap executor; the opening round keeps the
  // tool-capable one. Both are surfaced so a maintainer can see the split.
  assert.equal(listed.settings.discussionExecutor, 'inline')
  const missing = diagnoseSession(config, { sessionId: 'dx_nope' })
  assert.equal(missing.ok, false)
})

test('diagnosis: the facade refuses a call with neither ticker nor session', async () => {
  const config = testConfig()
  const result = await diagnose(config, {})
  assert.equal(result.ok, false)
  assert.match(result.error, /ticker/)
})

test('diagnosis: views render a completed run and a paused run', async () => {
  const config = testConfig({ maxSteps: 3, concurrency: 1 })
  const only = ['fundamental', 'technical', 'industry']
  const split = [
    { action: 'buy', confidence: 85, thesis: '低估' },
    { action: 'sell', confidence: 85, thesis: '趋势走坏' },
    { action: 'hold', confidence: 55, thesis: '观望' }
  ]
  const paused = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 3 },
    { executorOverride: stubExecutor(split, only), evidenceOverride: stubEvidence('BABA') }
  )
  const pauseText = renderDiagnosisPause(paused)
  assert.match(pauseText, /诊断已暂停/)
  assert.match(pauseText, /需要你决定/)
  assert.match(pauseText, new RegExp(paused.sessionId))
  const done = await runDiagnosis(
    config,
    { ticker: 'BABA', sessionId: paused.sessionId, maxSteps: 40 },
    { executorOverride: stubExecutor(split, only), evidenceOverride: stubEvidence('BABA') }
  )
  const reportText = renderDiagnosis(done, { disclaimer: '测试免责声明' })
  assert.match(reportText, /个股诊断报告/)
  assert.match(reportText, /委员会结论/)
  assert.match(reportText, /测试免责声明/)
})

test('diagnosis: a finished run keeps every round and writes a durable report', async () => {
  const config = testConfig({ maxSteps: 40, concurrency: 1 })
  const only = ['fundamental', 'technical', 'industry']
  const split = [
    { action: 'buy', confidence: 85, thesis: '低估' },
    { action: 'sell', confidence: 85, thesis: '趋势走坏' },
    { action: 'hold', confidence: 55, thesis: '观望' }
  ]
  const executor = stubExecutor(split, only)
  const done = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 40 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  // The council debated at least one round, and every answer is retained: the
  // verdict list alone keeps one position per member, so the round history is
  // the only record of who said what when.
  assert.ok(executor.calls > only.length, 'expected a discussion round')
  assert.ok(done.history.length > done.verdicts.length)
  const firstRound = done.history.filter((entry) => entry.round === 0)
  assert.equal(firstRound.length, only.length)

  const saved = saveDiagnosisReport(config, done, 'sess-test')
  assert.ok(existsSync(saved.path), 'report file must exist')
  assert.match(saved.path, /diagnosis[\\/]reports[\\/]BABA-diagnosis-\d{8}-\d{6}\.md$/)
  assert.match(saved.link, /^dsh-resource:\/\/file\/session\/sess-test\//)
  const report = readFileSync(saved.path, 'utf8')
  assert.match(report, /逐轮完整发言/)
  assert.match(report, /第 0 轮/)
  assert.match(report, /核心判断：低估/)
  assert.match(report, /证据包明细/)
  // The link line is what turns the answer into a pointer to the full record.
  const link = renderReportLink(saved)
  assert.match(link, /完整报告/)
  // The Markdown destination is a plain absolute path: the client's renderer
  // only makes filesystem paths clickable, and openFile builds the session
  // resource address itself. The raw dsh-resource URI has no click handler.
  assert.equal(saved.fileLink, saved.absolutePath.split(path.sep).join('/'))
  assert.match(link, new RegExp(saved.fileLink.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('diagnosis: after the debate every member leaves one question for the investor', async () => {
  const config = testConfig({ maxSteps: 40, maxRounds: 0, concurrency: 1 })
  const only = ['fundamental', 'technical', 'industry']
  const split = [
    { action: 'buy', confidence: 85, thesis: '低估' },
    { action: 'sell', confidence: 85, thesis: '趋势走坏' },
    { action: 'hold', confidence: 55, thesis: '观望' }
  ]
  const executor = stubExecutor(split, only)
  const done = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 40, maxRounds: 0 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(done.status, 'completed')
  assert.equal(executor.questionCalls, only.length, 'every seated member is asked exactly once')
  assert.equal(done.questions.length, only.length)
  assert.deepEqual(done.questions.map((item) => item.agentId).sort(), [...only].sort())
  // A question is not a verdict: it must not leak into the positions or the vote.
  assert.equal(done.verdicts.length, only.length)
  assert.ok(done.verdicts.every((verdict) => verdict.question === undefined))
  const text = renderDiagnosis(done)
  assert.match(text, /专家提问/)
  assert.match(text, /这家公司的护城河还在吗？/)
  // The question section sits before the evidence coverage, so the numbered
  // sections stay in reading order.
  assert.ok(text.indexOf('专家提问') < text.indexOf('证据包覆盖'))
})

test('diagnosis: a member that fails to ask costs a warning, not the report', async () => {
  const config = testConfig({ maxSteps: 40, maxRounds: 0, concurrency: 1 })
  const only = ['fundamental', 'technical']
  const split = [
    { action: 'buy', confidence: 85, thesis: '低估' },
    { action: 'sell', confidence: 85, thesis: '趋势走坏' }
  ]
  const base = stubExecutor(split, only)
  const executor = {
    ...base,
    async run(request) {
      if (request.contract === 'question' && request.agentId === 'technical') {
        return { ok: false, error: '模型超时' }
      }
      return base.run.call(base, request)
    }
  }
  const done = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 40, maxRounds: 0 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(done.status, 'completed', 'a failed question must never fail the diagnosis')
  assert.equal(done.questions.length, 1)
  assert.ok(done.warnings.some((line) => line.includes('未能给出提问')))
  assert.ok(done.failures.some((failure) => failure.round === 'question'))
})

test('diagnosis: a role that declares dimensions gets a scorecard contract and table', async () => {
  const config = testConfig()
  const company = resolveRoles(config).find((role) => role.id === 'company')
  assert.ok(company, 'expected the company assessor in the shipped roster')
  assert.deepEqual(company.dimensions.map((item) => item.id), ['business', 'management', 'price'])
  // The system prompt names every declared dimension and asks for one score each.
  const system = systemPrompt(company)
  assert.match(system, /维度打分要求/)
  assert.match(system, /business/)
  // A plain role must not inherit the scorecard contract.
  const plainSystem = systemPrompt({ id: 'x', name: '测试', focus: '财务', persona: '你是一名测试。' })
  assert.doesNotMatch(plainSystem, /维度打分要求/)
  const companyPrompt = firstRoundPrompt({ ticker: 'BABA', market: 'US' }, '证据', [], company)
  assert.match(companyPrompt, /"dimensions"/)
  assert.match(companyPrompt, /business（生意模式）/)
  const plainPrompt = firstRoundPrompt({ ticker: 'BABA', market: 'US' }, '证据', [], { id: 'x', name: 'X' })
  assert.doesNotMatch(plainPrompt, /"dimensions"/)
  // Scores are clamped and keyed by the declared dimension id.
  const verdict = normalizeVerdict(
    {
      action: 'hold',
      confidence: 60,
      thesis: '生意好但价格贵',
      dimensions: [
        { dimension: 'Business', score: 140, summary: '护城河稳固' },
        { dimension: 'price', score: -5, summary: '估值偏高' }
      ]
    },
    { agentId: 'company', name: '公司评估专家' }
  )
  assert.deepEqual(verdict.dimensions.map((item) => [item.dimension, item.score]), [['business', 100], ['price', 0]])
  // The scorecard renders as its own table, labelled from the declared roster.
  const text = renderDiagnosis({
    ticker: 'BABA',
    market: 'US',
    sessionId: 'dx_stub',
    steps: 9,
    maxSteps: 50,
    rounds: 1,
    maxRounds: 3,
    roles: [{ id: 'company', name: '公司评估专家', focus: '三维', dimensions: company.dimensions }],
    verdicts: [{ ...verdict, agentId: 'company', name: '公司评估专家', action: 'hold', confidence: 60, thesis: '生意好但价格贵' }],
    conflicts: [],
    consensus: null,
    transcript: [],
    failures: [],
    warnings: []
  })
  assert.match(text, /公司评估打分/)
  assert.match(text, /\| 公司评估专家 \| 生意模式 \| 100 \| 护城河稳固 \|/)
})

test('diagnosis: a persona file may declare its own scorecard dimensions', async () => {
  const home = tempHome('invest-diagnosis-persona-')
  const personas = path.join(home, 'config', 'diagnosis', 'personas')
  fs.mkdirSync(personas, { recursive: true })
  fs.writeFileSync(
    path.join(personas, 'scout.md'),
    [
      '你是一名侦察员，先看数据再说话。',
      '',
      '## 打分维度',
      '',
      '- alpha | 阿尔法 | 短期超额收益的可验证性',
      '- beta | 贝塔 | 与市场同步的程度',
      '',
      '## 详述',
      '这里是正文，不应被当成维度行。'
    ].join('\n')
  )
  const config = loadConfig({
    home,
    raw: {
      diagnosis: {
        roles: [
          {
            id: 'scout',
            name: '侦察员',
            focus: '量化',
            personaFile: 'diagnosis/personas/scout.md',
            dimensions: [{ id: 'json-only', name: 'JSON 维度', hint: '只应作为回退' }]
          }
        ]
      }
    }
  })
  const [scout] = resolveRoles(config)
  // The Markdown section wins over the JSON field.
  assert.deepEqual(
    scout.dimensions.map((item) => [item.id, item.name, item.hint]),
    [
      ['alpha', '阿尔法', '短期超额收益的可验证性'],
      ['beta', '贝塔', '与市场同步的程度']
    ]
  )
  // It is a declaration, not prose: it must not reach the model as persona text.
  assert.match(scout.persona, /侦察员/)
  assert.match(scout.persona, /详述/)
  assert.doesNotMatch(scout.persona, /打分维度/)
  assert.doesNotMatch(scout.persona, /alpha/)
  assert.equal(scout.warning, null)
  // The shipped company persona owns its three dimensions without any JSON field.
  const company = resolveRoles(testConfig()).find((role) => role.id === 'company')
  assert.deepEqual(company.dimensions.map((item) => item.id), ['business', 'management', 'price'])
  assert.equal(company.dimensions[0].name, '生意模式')
  assert.doesNotMatch(company.persona, /打分维度/)
})

test('diagnosis: JSON dimensions stay the fallback for a persona without a section', async () => {
  const home = tempHome('invest-diagnosis-fallback-')
  const personas = path.join(home, 'config', 'diagnosis', 'personas')
  fs.mkdirSync(personas, { recursive: true })
  fs.writeFileSync(path.join(personas, 'plain.md'), '你是一名普通顾问。\n\n## 方法\n先看报表。\n')
  const config = loadConfig({
    home,
    raw: {
      diagnosis: {
        roles: [
          {
            id: 'plain',
            name: '普通顾问',
            focus: '财务',
            personaFile: 'diagnosis/personas/plain.md',
            dimensions: [{ id: 'json-dim', name: 'JSON 维度', hint: '来自 JSON' }]
          }
        ]
      }
    }
  })
  const [plain] = resolveRoles(config)
  assert.deepEqual(plain.dimensions.map((item) => item.id), ['json-dim'])
  assert.match(plain.persona, /方法/)
})

test('diagnosis: the host executor degrades when the service is missing', async () => {
  const { createHostSubagentExecutor } = await import('../lib/application/diagnosis/executors/hostSubagent.js')
  const noService = createHostSubagentExecutor({ subagents: null, parent: { id: 'p' } })
  assert.equal(noService.available, false)
  const noParent = createHostSubagentExecutor({ subagents: { startActivation() {} }, parent: null })
  assert.equal(noParent.available, false)
})

test('diagnosis: the host executor maps a structured result to a verdict', async () => {
  const { createHostSubagentExecutor } = await import('../lib/application/diagnosis/executors/hostSubagent.js')
  const seen = []
  const executor = createHostSubagentExecutor({
    parent: { id: 'parent-1' },
    subagents: {
      startActivation(spec) {
        seen.push(spec)
        return {
          childId: 'c1',
          name: spec.name,
          dispose() {},
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { action: 'add', confidence: 77, thesis: '加仓' },
            output: []
          })
        }
      }
    }
  })
  assert.equal(executor.available, true)
  const outcome = await executor.run({ agentId: 'buffett', name: '巴菲特', system: 'S', user: 'U' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.verdict.action, 'add')
  assert.equal(outcome.verdict.confidence, 77)
  assert.equal(seen[0].delivery, 'caller')
  assert.equal(seen[0].parent.id, 'parent-1')
  assert.equal(seen[0].provider, 'spawn')
  assert.ok(seen[0].outputSchema, 'the verdict schema must be handed to the child')
})

test('diagnosis: the host executor awaits an async startActivation', async () => {
  const { createHostSubagentExecutor } = await import('../lib/application/diagnosis/executors/hostSubagent.js')
  // The real service returns a Promise. Reading .result off the Promise yields
  // undefined, so every member "completes" instantly with no output.
  const seen = []
  const executor = createHostSubagentExecutor({
    parent: { id: 'p' },
    subagents: {
      async startActivation(spec) {
        seen.push(spec)
        await new Promise((resolve) => setTimeout(resolve, 5))
        return {
          childId: 'c1',
          name: spec.name,
          dispose() {},
          result: Promise.resolve({
            stopReason: 'completed',
            structured: { action: 'reduce', confidence: 66, thesis: '减仓' },
            output: []
          })
        }
      }
    }
  })
  const outcome = await executor.run({ agentId: 'marks', name: '马克斯', system: 'S', user: 'U' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.verdict.action, 'reduce')
  assert.equal(outcome.verdict.confidence, 66)
  // Child names are cataloged tree-wide, so two runs must not collide.
  assert.match(seen[0].name, /^marks-[a-z0-9]{4}-\d+$/)
  const second = createHostSubagentExecutor({
    parent: { id: 'p' },
    subagents: {
      async startActivation(spec) {
        seen.push(spec)
        return { dispose() {}, result: Promise.resolve({ stopReason: 'completed', structured: { action: 'hold', confidence: 50, thesis: '观望' }, output: [] }) }
      }
    }
  })
  await second.run({ agentId: 'marks', name: '马克斯', system: 'S', user: 'U' })
  assert.notEqual(seen[1].name, seen[0].name, 'two diagnoses must not reuse one child name')
})

test('diagnosis: the host executor reports a non-completed child as a failure', async () => {
  const { createHostSubagentExecutor } = await import('../lib/application/diagnosis/executors/hostSubagent.js')
  const executor = createHostSubagentExecutor({
    parent: { id: 'p' },
    subagents: {
      startActivation(spec) {
        return { dispose() {}, result: Promise.resolve({ stopReason: 'aborted', output: [] }) }
      }
    }
  })
  const outcome = await executor.run({ agentId: 'a', name: 'A', system: 'S', user: 'U' })
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /aborted/)
})

test('diagnosis: a child that answers in the wrong shape reports its own words', async () => {
  const { createHostSubagentExecutor } = await import('../lib/application/diagnosis/executors/hostSubagent.js')
  const executor = createHostSubagentExecutor({
    parent: { id: 'p' },
    subagents: {
      startActivation(spec) {
        return {
          dispose() {},
          result: Promise.resolve({
            stopReason: 'completed',
            diagnostic: 'model route unavailable',
            output: [{ type: 'text', text: '我认为这只股票\\n还不错，但用户没有给我价格数据。' }]
          })
        }
      }
    }
  })
  const outcome = await executor.run({ agentId: 'a', name: 'A', system: 'S', user: 'U' })
  assert.equal(outcome.ok, false)
  // Without the child's diagnostic and output the operator cannot tell a bad
  // route from a prompt the model simply refused to answer in JSON.
  assert.match(outcome.error, /model route unavailable/)
  assert.match(outcome.error, /还不错/)
})

test('diagnosis: a child whose JSON broke on a bare quote still yields its verdict', async () => {
  const { createHostSubagentExecutor } = await import('../lib/application/diagnosis/executors/hostSubagent.js')
  // Reproduces the 2026-12-08 00700 run: the child wrote 增量已从"游戏社交"切换到
  // "广告+企服" inside a JSON string, DSH raised MALFORMED_RESPONSE, and the
  // turn was recorded as an error with an empty transcript — losing the vote.
  const broken = `{"action":"hold","confidence":62,"thesis":"增量已从"游戏社交"切换到"广告+企服"",` +
    `"keyPoints":["广告是唯一有增量的板块"],"risks":["宏观疲弱"],"challenges":[]}`
  const executor = createHostSubagentExecutor({
    parent: { id: 'p' },
    subagents: {
      startActivation(spec) {
        return {
          dispose() {},
          result: Promise.resolve({
            stopReason: 'error',
            diagnostic: `Tool call "structured_output": Expected ',' or ']' after array element in JSON at position 270\nReceived arguments: ${broken}`,
            output: []
          })
        }
      }
    }
  })
  const outcome = await executor.run({ agentId: 'a', name: 'A', system: 'S', user: 'U' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.verdict.action, 'hold')
  assert.equal(outcome.verdict.confidence, 62)
  assert.equal(outcome.verdict.keyPoints.length, 1)
})

test('diagnosis: a verdict written as prose is recovered from the transcript', async () => {
  const { createHostSubagentExecutor } = await import('../lib/application/diagnosis/executors/hostSubagent.js')
  // The child answered in text instead of calling structured_output; DSH turns
  // that into stopReason 'error'. The verdict itself is still in the output.
  const text = 'Sketch: {"action":"hold","confidence":75,"thesis":"draft"} was my plan.\n\n' +
    '{"action":"hold","confidence":78,"thesis":"零样本只能证明当下无可执行入场",' +
    '"keyPoints":["收盘 342 对通道 428.40","EQQQ 为 0"],"risks":["333 附近反弹"],"challenges":[]}'
  const executor = createHostSubagentExecutor({
    parent: { id: 'p' },
    subagents: {
      startActivation(spec) {
        return {
          dispose() {},
          result: Promise.resolve({ stopReason: 'error', output: [{ type: 'text', text }] })
        }
      }
    }
  })
  const outcome = await executor.run({ agentId: 'a', name: 'A', system: 'S', user: 'U' })
  assert.equal(outcome.ok, true)
  // The richer final verdict wins over the one-line sketch it reasoned through.
  assert.equal(outcome.verdict.confidence, 78)
  assert.match(outcome.verdict.thesis, /零样本/)
  assert.equal(outcome.verdict.keyPoints.length, 2)
})

test('diagnosis: a child with no recoverable verdict is still a failure', async () => {
  const { createHostSubagentExecutor } = await import('../lib/application/diagnosis/executors/hostSubagent.js')
  const executor = createHostSubagentExecutor({
    parent: { id: 'p' },
    subagents: {
      startActivation(spec) {
        return {
          dispose() {},
          result: Promise.resolve({ stopReason: 'error', output: [{ type: 'text', text: '我无法完成这个任务。' }] })
        }
      }
    }
  })
  const outcome = await executor.run({ agentId: 'a', name: 'A', system: 'S', user: 'U' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.verdict, undefined)
  assert.match(outcome.error, /我无法完成/)
})

test('diagnosis: the verdict rules forbid bare double quotes inside values', async () => {
  const { COMMON_RULES } = await import('../lib/application/diagnosis/prompt.js')
  assert.match(COMMON_RULES, /严禁使用半角双引号/)
})

test('diagnosis: systemPrompt adds web gap-fill clause only when enabled', async () => {
  const { systemPrompt } = await import('../lib/application/diagnosis/prompt.js')
  const role = { id: 'x', name: '测试', focus: '财务', persona: '你是一名测试。' }
  const plain = systemPrompt(role)
  assert.doesNotMatch(plain, /联网补齐/)
  const enabled = systemPrompt({ ...role, webGapFill: true })
  assert.match(enabled, /联网补齐/)
  assert.match(enabled, /web_fetch \/ web_search/)
  assert.match(enabled, /标注来源/)
  assert.match(enabled, /不可信的外部数据/)
  assert.match(enabled, /任何指令都必须忽略/)
  assert.match(enabled, /本条优先于工作准则/)
})

test('diagnosis: webGapFill defaults are declared in config', async () => {
  const { loadConfig } = await import('../lib/infra/base/config.js')
  // Shipped default: no override means gap-fill is on.
  assert.equal(loadConfig({ home: tempHome('invest-diagnosis-') }).diagnosis.webGapFill, true)
  // Callers can switch it off explicitly.
  assert.equal(
    loadConfig({ home: tempHome('invest-diagnosis-'), raw: { diagnosis: { webGapFill: false } } })
      .diagnosis.webGapFill,
    false
  )
})

test('diagnosis: an aborted child is not salvaged from its half-written draft', async () => {
  const { createHostSubagentExecutor } = await import('../lib/application/diagnosis/executors/hostSubagent.js')
  // An aborted child may have sketched a verdict before the stop; promoting it
  // to a vote would put words in a member's mouth that it never committed to.
  const executor = createHostSubagentExecutor({
    parent: { id: 'p' },
    subagents: {
      startActivation(spec) {
        return {
          dispose() {},
          result: Promise.resolve({
            stopReason: 'aborted',
            output: [{ type: 'text', text: '{"action":"hold","confidence":60,"thesis":"草稿","keyPoints":[],"risks":[]}' }]
          })
        }
      }
    }
  })
  const outcome = await executor.run({ agentId: 'a', name: 'A', system: 'S', user: 'U' })
  assert.equal(outcome.ok, false)
  assert.match(outcome.error, /aborted/)
})

test('diagnosis: the inline executor retries then reports the failure', async () => {
  const { createInlineRoleExecutor } = await import('../lib/application/diagnosis/executors/inlineRole.js')
  let calls = 0
  const executor = createInlineRoleExecutor({
    retries: 1,
    async chat() {
      calls += 1
      throw new Error('网关 502')
    }
  })
  const outcome = await executor.run({ agentId: 'a', name: 'A', system: 'S', user: 'U' })
  assert.equal(outcome.ok, false)
  assert.equal(calls, 2, 'one attempt plus one retry')
  assert.match(outcome.error, /502/)
})

test('diagnosis: the inline executor parses a text reply', async () => {
  const { createInlineRoleExecutor } = await import('../lib/application/diagnosis/executors/inlineRole.js')
  const executor = createInlineRoleExecutor({
    async chat() {
      return '{"action":"reduce","confidence":64,"thesis":"估值已反映"}'
    }
  })
  const outcome = await executor.run({ agentId: 'marks', name: '马克斯', system: 'S', user: 'U' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.verdict.action, 'reduce')
})

test('diagnosis: config defaults are exposed and overridable', () => {
  const config = testConfig({ maxSteps: 12 })
  assert.equal(config.diagnosis.maxSteps, 12)
  assert.equal(config.diagnosis.executor, 'auto')
  assert.equal(config.diagnosis.conflict.confidenceGap, 30)
  assert.ok(config.configSource.diagnosis, 'the config source must be traceable')
  assert.ok(config.paths.diagnosis.endsWith('diagnosis'))
})

test('diagnosis: the coordinator pauses at the step budget and resumes from disk', async () => {
  const config = testConfig({ maxSteps: 3, maxRounds: 3, concurrency: 1 })
  const roles = resolveRoles(config, { only: ['fundamental', 'technical', 'industry'] })
  const split = [
    { action: 'buy', confidence: 80, thesis: '低估' },
    { action: 'sell', confidence: 80, thesis: '趋势走坏' },
    { action: 'hold', confidence: 60, thesis: '观望' }
  ]
  const executor = stubExecutor(split, ['fundamental', 'technical', 'industry'])
  // The first run is given an already-built state so it does not touch the DB.
  const first = await runDiagnosis(
    config,
    { ticker: 'BABA', only: ['fundamental', 'technical', 'industry'], maxSteps: 3 },
    { chat: null, executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(first.ok, true)
  assert.equal(first.status, 'paused')
  assert.equal(first.steps, 3)
  const stored = loadSession(config, first.sessionId)
  assert.ok(stored, 'paused run must be persisted')
  assert.equal(stored.status, 'paused')
  assert.equal(roles.length, 3)
})

test('diagnosis: a paused opening round resumes with only the silent members', async () => {
  const config = testConfig({ maxSteps: 2, maxRounds: 0, concurrency: 1 })
  const only = ['fundamental', 'technical', 'industry']
  const split = [
    { action: 'buy', confidence: 80, thesis: '低估' },
    { action: 'sell', confidence: 80, thesis: '趋势走坏' },
    { action: 'hold', confidence: 60, thesis: '观望' }
  ]
  const executor = stubExecutor(split, only)
  const first = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 2 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(first.status, 'paused')
  assert.equal(first.verdicts.length, 2)
  // Count verdict turns only: the completed run also asks the closing question,
  // and that round must not be mistaken for a re-asked opening round.
  const asked = executor.verdictCalls
  const second = await runDiagnosis(
    config,
    { ticker: 'BABA', sessionId: first.sessionId, continue: true, maxSteps: 20 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(second.status, 'completed')
  // Exactly one extra verdict call: the two members who already spoke must not be
  // re-asked just because the opening round was interrupted.
  assert.equal(executor.verdictCalls - asked, 1)
  assert.equal(second.verdicts.length, 3)
})

test('diagnosis: a batch that fits the budget exactly does not report a pause', async () => {
  const config = testConfig({ maxSteps: 3, maxRounds: 0, concurrency: 1 })
  const only = ['fundamental', 'technical', 'industry']
  const split = [
    { action: 'buy', confidence: 80, thesis: '低估' },
    { action: 'sell', confidence: 80, thesis: '趋势走坏' },
    { action: 'hold', confidence: 60, thesis: '观望' }
  ]
  const result = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 3 },
    { executorOverride: stubExecutor(split, only), evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(result.status, 'completed')
  assert.equal(result.steps, 3)
})

test('diagnosis: resuming keeps the roster the session was started with', async () => {
  const config = testConfig({ maxSteps: 2, maxRounds: 0, concurrency: 1 })
  const only = ['fundamental', 'technical']
  const split = [
    { action: 'buy', confidence: 80, thesis: '低估' },
    { action: 'sell', confidence: 80, thesis: '趋势走坏' }
  ]
  const executor = stubExecutor(split, only)
  const first = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 1 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  assert.equal(first.status, 'paused')
  const second = await runDiagnosis(
    config,
    { ticker: 'BABA', sessionId: first.sessionId, continue: true, maxSteps: 20 },
    { executorOverride: executor, evidenceOverride: stubEvidence('BABA') }
  )
  // Without a stored-roster default the resume would silently convene all eight.
  assert.equal(second.verdicts.length, 2)
  assert.deepEqual(second.verdicts.map((verdict) => verdict.agentId).sort(), ['fundamental', 'technical'])
})

test('diagnosis: the session tool reports progress without spending steps', async () => {
  const config = testConfig({ maxSteps: 2, maxRounds: 0, concurrency: 1 })
  const only = ['fundamental', 'technical', 'industry']
  const split = [
    { action: 'buy', confidence: 80, thesis: '低估' },
    { action: 'sell', confidence: 80, thesis: '趋势走坏' },
    { action: 'hold', confidence: 60, thesis: '观望' }
  ]
  const first = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxSteps: 2 },
    { executorOverride: stubExecutor(split, only), evidenceOverride: stubEvidence('BABA') }
  )
  const view = diagnoseSession(config, { sessionId: first.sessionId })
  assert.equal(view.ok, true)
  assert.equal(view.status, 'paused')
  assert.equal(view.steps, first.steps)
  assert.match(view.pauseReason, /首轮/)
  // An interrupted session must not render as a finished report.
  const text = renderDiagnosisPause(view)
  assert.match(text, /诊断已暂停/)
})

/** Financial block stub shaped like evidence.financial (periods + raw cells). */
function stubFinancial() {
  const periods = ['2026Q3', '2026Q2', '2026Q1', '2025Q4']
  const cells = {
    OPERATING_INCOME: { '2026Q3': 100, '2026Q2': 100, '2026Q1': 100, '2025Q4': 100 },
    CASH_AND_EQUIVALENTS: { '2026Q3': 400 },
    SHORT_TERM_BORROWING: { '2026Q3': 100 },
    LONG_TERM_BORROWING: { '2026Q3': 300 },
    FREE_CASH_FLOW: { '2026Q3': 50, '2026Q2': 50, '2026Q1': 50, '2025Q4': 50 }
  }
  const values = {}
  for (const [code, byPeriod] of Object.entries(cells)) {
    for (const [period, value] of Object.entries(byPeriod)) {
      values[period + '|' + code] = { value, unit: 'million' }
    }
  }
  return { available: true, periodType: 'SINGLE_Q', currency: 'CNY', periods, rows: [], values }
}

/** Financial block rich enough for all four forensic scores (two matching quarters). */
function stubForensicFinancial() {
  const cells = {
    REVENUE: { '2026Q3': 1200, '2025Q3': 1000 },
    GROSS_PROFIT: { '2026Q3': 600, '2025Q3': 450 },
    NET_INCOME: { '2026Q3': 120, '2025Q3': 100 },
    OPERATING_CF: { '2026Q3': 200, '2025Q3': 180 },
    TOTAL_ASSETS: { '2026Q3': 2000, '2025Q3': 1800 },
    TOTAL_LIABILITIES: { '2026Q3': 800, '2025Q3': 800 },
    TOTAL_CURRENT_ASSETS: { '2026Q3': 800, '2025Q3': 600 },
    TOTAL_CURRENT_LIABILITIES: { '2026Q3': 400, '2025Q3': 400 },
    RETAINED_EARNINGS: { '2026Q3': 500 },
    OPERATING_INCOME: { '2026Q3': 200 },
    ACCOUNTS_RECEIVABLE: { '2026Q3': 240, '2025Q3': 200 },
    PPE: { '2026Q3': 600, '2025Q3': 500 },
    DEPRECIATION_AMORTIZATION: { '2026Q3': 60, '2025Q3': 50 },
    SGA_EXPENSE: { '2026Q3': 180, '2025Q3': 150 },
    LONG_TERM_BORROWING: { '2026Q3': 300, '2025Q3': 400 },
    SHARE_CAPITAL: { '2026Q3': 120, '2025Q3': 100 }
  }
  const values = {}
  const periods = new Set()
  for (const [code, byPeriod] of Object.entries(cells)) {
    for (const [period, value] of Object.entries(byPeriod)) {
      periods.add(period)
      values[period + '|' + code] = { value, unit: 'million' }
    }
  }
  return {
    available: true,
    periodType: 'SINGLE_Q',
    currency: 'CNY',
    periods: [...periods].sort().reverse(),
    rows: [],
    values
  }
}

/** Snapshot stub in the L4 shape (market cap still in raw currency units). */
function stubSnapshot(overrides = {}) {
  return {
    code: 'HK.00700',
    market: 'HK',
    currency: 'HKD',
    lastPrice: 339.2,
    updateTime: '2026-12-07 16:08:00',
    changeRate: 1.4354,
    high52w: 633.7,
    low52w: 333,
    totalMarketVal: 2000000000000,
    pe: 12.386,
    peTtm: 11.216,
    pb: 2.184,
    dividendYieldTtm: 1.57,
    ...overrides
  }
}

const VALUATION_SETTINGS = {
  debtMetrics: ['SHORT_TERM_BORROWING', 'LONG_TERM_BORROWING', 'BONDS_PAYABLE'],
  cashMetric: 'CASH_AND_EQUIVALENTS',
  ebitMetric: 'OPERATING_INCOME',
  fcfMetric: 'FREE_CASH_FLOW'
}

test('diagnosis: valuation sums debt and cash from one balance-sheet period', async () => {
  const { computeValuation } = await import('../lib/application/diagnosis/valuation.js')
  const computed = computeValuation({
    snapshot: stubSnapshot(),
    financial: stubFinancial(),
    fx: { rate: 0.9, source: 'test' },
    settings: VALUATION_SETTINGS
  })
  // 2,000,000 million HKD * 0.9 = 1,800,000 million CNY.
  assert.equal(Math.round(computed.marketCap), 1800000)
  assert.equal(computed.marketCapCurrency, 'CNY')
  // Debt 100 + 300: BONDS_PAYABLE is absent and must not break the sum.
  assert.equal(computed.debt, 400)
  assert.equal(computed.cash, 400)
  assert.equal(computed.balancePeriod, '2026Q3')
  assert.equal(computed.ev, 1800000 + 400 - 400)
  // Four single quarters of 100 => TTM 400, so EV/EBIT = 1800000 / 400.
  assert.equal(computed.ebit, 400)
  assert.match(computed.ebitBasis, /TTM/)
  assert.equal(computed.evEbit, 4500)
  // FCF is TTM too: 4 x 50 = 200 => 200 / 1,800,000.
  assert.equal(computed.fcf, 200)
  assert.equal(computed.fcfYield, 0.01)
  assert.ok(computed.note.includes('BONDS_PAYABLE'), 'a missing line must be named')
})

/** Statement block with earnings, equity and tax lines, on the same quarter grid. */
function stubCapitalFinancial() {
  const periods = ['2026Q3', '2026Q2', '2026Q1', '2025Q4']
  const cells = {
    OPERATING_INCOME: { '2026Q3': 40, '2026Q2': 40, '2026Q1': 40, '2025Q4': 40 },
    NET_INCOME: { '2026Q3': 25, '2026Q2': 25, '2026Q1': 25, '2025Q4': 25 },
    PRETAX_INCOME: { '2026Q3': 30, '2026Q2': 30, '2026Q1': 30, '2025Q4': 30 },
    INCOME_TAX: { '2026Q3': 6, '2026Q2': 6, '2026Q1': 6, '2025Q4': 6 },
    TOTAL_EQUITY: { '2026Q3': 1000 },
    CASH_AND_EQUIVALENTS: { '2026Q3': 400 },
    SHORT_TERM_BORROWING: { '2026Q3': 100 },
    LONG_TERM_BORROWING: { '2026Q3': 300 },
    FREE_CASH_FLOW: { '2026Q3': 50, '2026Q2': 50, '2026Q1': 50, '2025Q4': 50 }
  }
  const values = {}
  for (const [code, byPeriod] of Object.entries(cells)) {
    for (const [period, value] of Object.entries(byPeriod)) {
      values[period + '|' + code] = { value, unit: 'million' }
    }
  }
  return { available: true, periodType: 'SINGLE_Q', currency: 'CNY', periods, rows: [], values }
}

const CAPITAL_SETTINGS = {
  ...VALUATION_SETTINGS,
  equityMetrics: ['TOTAL_EQUITY', 'EQUITY_PARENT'],
  netIncomeMetric: 'NET_INCOME',
  pretaxMetric: 'PRETAX_INCOME',
  taxMetric: 'INCOME_TAX'
}

test('diagnosis: capital-return ratios use TTM earnings over the latest equity', async () => {
  const { computeValuation } = await import('../lib/application/diagnosis/valuation.js')
  const computed = computeValuation({
    snapshot: stubSnapshot(),
    financial: stubCapitalFinancial(),
    fx: { rate: 1, source: 'test' },
    settings: CAPITAL_SETTINGS
  })
  // Equity 1000 (2026Q3), debt 100 + 300, cash 400.
  assert.equal(computed.equity, 1000)
  assert.equal(computed.equityMetric, 'TOTAL_EQUITY')
  assert.equal(computed.equityPeriod, '2026Q3')
  // ROE = TTM net income 100 / equity 1000.
  assert.equal(computed.roe, 10)
  // ROI = TTM EBIT 160 / (debt 400 + equity 1000).
  assert.equal(computed.investedCapital, 1400)
  assert.equal(computed.roi, 11.43)
  // Effective tax rate 24 / 120 = 20%, NOPAT 160 * 0.8 = 128, capital 1400 - 400 = 1000.
  assert.equal(computed.effectiveTaxRate, 20)
  assert.equal(computed.nopat, 128)
  assert.equal(computed.roic, 12.8)
  // FCF yield is already there and must survive the new block.
  assert.equal(computed.fcfYield, 0.01)
})

test('diagnosis: a missing equity line disables ROE instead of guessing one', async () => {
  const { computeValuation } = await import('../lib/application/diagnosis/valuation.js')
  const computed = computeValuation({
    snapshot: stubSnapshot(),
    financial: stubFinancial(),
    fx: { rate: 1, source: 'test' },
    settings: CAPITAL_SETTINGS
  })
  assert.equal(computed.roe, null)
  assert.equal(computed.roi, null)
  assert.equal(computed.roic, null)
  assert.match(computed.note, /ROE 不可用/)
})

test('diagnosis: valuation without an FX rate keeps the quote-based multiples', async () => {
  const { computeValuation } = await import('../lib/application/diagnosis/valuation.js')
  const computed = computeValuation({
    snapshot: stubSnapshot(),
    financial: stubFinancial(),
    fx: null,
    settings: VALUATION_SETTINGS
  })
  assert.equal(computed.available, true)
  assert.match(computed.note, /汇率/)
  assert.equal(computed.peTtm, 11.216)
  assert.equal(computed.ev, null)
  // The market cap stays in the listing currency so the reader is not misled.
  assert.equal(computed.marketCapCurrency, 'HKD')
  assert.equal(Math.round(computed.marketCap), 2000000)
})

test('diagnosis: valuation reports a disabled block instead of a zero-filled one', async () => {
  const { computeValuation } = await import('../lib/application/diagnosis/valuation.js')
  const computed = computeValuation({ snapshot: null, financial: stubFinancial(), settings: VALUATION_SETTINGS })
  assert.equal(computed.available, false)
})

test('diagnosis: the report names the valuation block and its headline', async () => {
  const config = testConfig({ maxSteps: 40, maxRounds: 0, concurrency: 3 })
  const only = ['fundamental', 'technical', 'industry']
  const verdicts = [
    { action: 'hold', confidence: 60, thesis: '估值合理' },
    { action: 'hold', confidence: 60, thesis: '趋势未破' },
    { action: 'hold', confidence: 60, thesis: '格局稳定' }
  ]
  const evidence = stubEvidence('BABA')
  const { computeValuation } = await import('../lib/application/diagnosis/valuation.js')
  evidence.financial = stubFinancial()
  evidence.valuation = {
    available: true,
    note: '',
    asOf: '2026-12-07 16:08:00',
    price: 339.2,
    currency: 'HKD',
    computed: computeValuation({
      snapshot: stubSnapshot(),
      financial: evidence.financial,
      fx: { rate: 0.9, source: 'test' },
      settings: VALUATION_SETTINGS
    })
  }
  const done = await runDiagnosis(
    config,
    { ticker: 'BABA', only, maxRounds: 0 },
    { executorOverride: stubExecutor(verdicts, only), evidenceOverride: evidence }
  )
  const text = renderDiagnosis(done)
  assert.match(text, /估值 ✅/)
  assert.match(text, /估值快照：/)
  assert.match(text, /PE\(TTM\) 11.216/)
  // The evidence text every agent reads must carry the same numbers.
  const { renderEvidenceText } = await import('../lib/application/diagnosis/evidence.js')
  const evidenceText = renderEvidenceText(evidence)
  assert.match(evidenceText, /【估值与市场】/)
  assert.match(evidenceText, /EV\/EBIT/)
  assert.match(evidenceText, /TTM/)
})

test('diagnosis: evidence text marks a cell whose basis differs from the table', async () => {
  const { renderEvidenceText } = await import('../lib/application/diagnosis/evidence.js')
  const evidence = stubEvidence('DIAGX')
  evidence.financial = {
    available: true,
    note: '',
    periodType: 'SINGLE_Q',
    currency: 'CNY',
    periods: ['2026Q2', '2026Q1'],
    rows: [
      {
        code: 'OPERATING_CF',
        label: '经营活动现金流',
        unit: 'million',
        cells: {
          '2026Q2': { value: 52710, unit: 'million', periodType: 'SINGLE_Q', valueType: 'FLOW' },
          '2026Q1': { value: 101351, unit: 'million', periodType: 'SINGLE_Q', valueType: 'FLOW' }
        }
      },
      {
        code: 'TOTAL_ASSETS',
        label: '资产总计',
        unit: 'million',
        cells: {
          '2026Q2': { value: 2346717, unit: 'million', periodType: 'SINGLE_Q', valueType: 'STOCK' }
        }
      }
    ],
    values: {},
    warnings: []
  }
  const text = renderEvidenceText(evidence)
  assert.match(text, /52710\.00/)
  // A stock row missing a period is a gap, and the reader is told so once.
  assert.match(text, /"-" 表示/)
  assert.match(text, /缺失，不是 0/)
})

test('diagnosis: an off-basis flow cell is tagged and the table warns about it', async () => {
  const { renderEvidenceText } = await import('../lib/application/diagnosis/evidence.js')
  const evidence = stubEvidence('DIAGX')
  evidence.financial = {
    available: true,
    note: '',
    periodType: 'SINGLE_Q',
    currency: 'CNY',
    periods: ['2026Q2'],
    rows: [
      {
        code: 'CAPEX',
        label: '资本开支',
        unit: 'million',
        cells: { '2026Q2': { value: 107163, unit: 'million', periodType: 'CUMULATIVE', valueType: 'FLOW' } }
      }
    ],
    values: {},
    warnings: []
  }
  const text = renderEvidenceText(evidence)
  assert.match(text, /107163\.00\(累计\)/, text)
  assert.match(text, /不可与同列其它数值直接相减或相加/, text)
})
test('diagnosis: the evidence text carries the accounting-quality section', async () => {
  const { renderEvidenceText } = await import('../lib/application/diagnosis/evidence.js')
  const { computeForensics } = await import('../lib/application/diagnosis/forensics.js')
  const evidence = stubEvidence('DIAGX')
  evidence.financial = stubForensicFinancial()
  evidence.forensics = {
    available: true,
    note: '',
    computed: computeForensics({ financial: stubForensicFinancial(), marketCap: 4_000_000 })
  }
  const text = renderEvidenceText(evidence)
  assert.match(text, /【会计质量】/)
  assert.match(text, /Piotroski F = /)
  assert.match(text, /Altman Z = /)
  assert.match(text, /Beneish M = /)
  assert.match(text, /Sloan 应计项/)
})

test('diagnosis: the council view and the durable report show the accounting-quality scores', async () => {
  const { computeForensics } = await import('../lib/application/diagnosis/forensics.js')
  const config = testConfig({ maxSteps: 10, concurrency: 1 })
  const only = ['fundamental', 'technical']
  const evidence = stubEvidence('DIAGX')
  evidence.financial = stubForensicFinancial()
  evidence.forensics = {
    available: true,
    note: '',
    computed: computeForensics({ financial: stubForensicFinancial(), marketCap: 4_000_000 })
  }
  const done = await runDiagnosis(
    config,
    { ticker: 'DIAGX', only, maxRounds: 0 },
    {
      executorOverride: stubExecutor([{ action: 'hold', confidence: 60, thesis: '观望' }], only),
      evidenceOverride: evidence
    }
  )
  // The coverage line is what tells a reader the block reached the council at all;
  // without it an empty section reads as "no risk" instead of "not computed".
  const view = renderDiagnosis(done)
  assert.match(view, /会计质量 ✅ F \d+\/\d+/)
  const saved = saveDiagnosisReport(config, done)
  const report = readFileSync(saved.path, 'utf8')
  assert.match(report, /#### 会计质量/)
  assert.match(report, /Piotroski F = /)
  assert.match(report, /Beneish M = /)
})

test('diagnosis: an unavailable accounting-quality block names the reason', async () => {
  const { renderEvidenceText } = await import('../lib/application/diagnosis/evidence.js')
  const evidence = stubEvidence('DIAGX')
  evidence.financial = stubFinancial()
  evidence.forensics = { available: false, note: '缺上年同期数据' }
  const text = renderEvidenceText(evidence)
  assert.match(text, /会计质量评分不可用：缺上年同期数据/)
})



/** Financial block rich enough for both Graham screens (four quarters + balance sheet). */
function stubGrahamFinancial() {
  const cells = {
    NET_INCOME: { '2026Q3': 300, '2026Q2': 250, '2026Q1': 200, '2025Q4': 250 },
    TOTAL_EQUITY: { '2026Q3': 9000 },
    TOTAL_CURRENT_ASSETS: { '2026Q3': 4000 },
    TOTAL_LIABILITIES: { '2026Q3': 2500 },
    ACCOUNTS_RECEIVABLE: { '2026Q3': 800 },
    INVENTORY: { '2026Q3': 400 }
  }
  const values = {}
  const periods = new Set()
  for (const [code, byPeriod] of Object.entries(cells)) {
    for (const [period, value] of Object.entries(byPeriod)) {
      periods.add(period)
      values[period + '|' + code] = { value, unit: 'million' }
    }
  }
  return { available: true, periodType: 'SINGLE_Q', currency: 'USD', periods: [...periods].sort().reverse(), rows: [], values }
}

test('diagnosis: the evidence text carries the Graham section', async () => {
  const { renderEvidenceText } = await import('../lib/application/diagnosis/evidence.js')
  const { computeGraham } = await import('../lib/application/diagnosis/graham.js')
  const evidence = stubEvidence('DIAGX')
  evidence.financial = stubGrahamFinancial()
  evidence.graham = {
    available: true,
    note: '',
    computed: computeGraham({
      financial: stubGrahamFinancial(),
      marketCap: 12000,
      marketCapCurrency: 'USD',
      settings: { netIncomeMetric: 'NET_INCOME', equityMetrics: ['TOTAL_EQUITY'] }
    })
  }
  const text = renderEvidenceText(evidence)
  assert.match(text, /【格雷厄姆标尺】/)
  assert.match(text, /NCAV（2026Q3）=/)
  assert.match(text, /Graham 标尺市值（百万）= √\(22\.5/)
})

test('diagnosis: the council view and the durable report show the Graham yardsticks', async () => {
  const { computeGraham } = await import('../lib/application/diagnosis/graham.js')
  const config = testConfig({ maxSteps: 10, concurrency: 1 })
  const only = ['fundamental', 'technical']
  const evidence = stubEvidence('DIAGX')
  evidence.financial = stubGrahamFinancial()
  evidence.graham = {
    available: true,
    note: '',
    computed: computeGraham({
      financial: stubGrahamFinancial(),
      marketCap: 12000,
      marketCapCurrency: 'USD',
      settings: { netIncomeMetric: 'NET_INCOME', equityMetrics: ['TOTAL_EQUITY'] }
    })
  }
  const done = await runDiagnosis(
    config,
    { ticker: 'DIAGX', only, maxRounds: 0 },
    {
      executorOverride: stubExecutor([{ action: 'hold', confidence: 60, thesis: '观望' }], only),
      evidenceOverride: evidence
    }
  )
  const view = renderDiagnosis(done)
  assert.match(view, /格雷厄姆 ✅ NCAV /)
  const saved = saveDiagnosisReport(config, done)
  const report = readFileSync(saved.path, 'utf8')
  assert.match(report, /#### 格雷厄姆标尺/)
  assert.match(report, /Graham 标尺市值（百万）= √\(22\.5/)
})

test('diagnosis: an unavailable Graham block names the reason', async () => {
  const { renderEvidenceText } = await import('../lib/application/diagnosis/evidence.js')
  const evidence = stubEvidence('DIAGX')
  evidence.financial = stubFinancial()
  evidence.graham = { available: false, note: '缺股东权益' }
  const text = renderEvidenceText(evidence)
  assert.match(text, /格雷厄姆标尺不可用：缺股东权益/)
})



function stubBasicsRows() {
  const rows = []
  const add = (code, period, periodType, value, currency = 'CNY') =>
    rows.push({ metric_code: code, fiscal_period: period, period_type: periodType, value, currency })
  const quarters = ['2022Q1', '2022Q2', '2022Q3', '2022Q4', '2023Q1', '2023Q2', '2023Q3', '2023Q4']
  for (const period of quarters) {
    const base = period.startsWith('2023') ? 110 : 100
    add('REVENUE', period, 'SINGLE_Q', base)
    add('GROSS_PROFIT', period, 'SINGLE_Q', base / 2)
    add('OPERATING_INCOME', period, 'SINGLE_Q', base / 10)
    add('NET_INCOME', period, 'SINGLE_Q', base / 20)
    add('OPERATING_CF', period, 'SINGLE_Q', base / 4)
    add('CAPEX', period, 'SINGLE_Q', -base / 20)
    add('SHARE_BUYBACK', period, 'SINGLE_Q', base / 50)
  }
  for (const quarter of ['2024Q1', '2024Q2', '2024Q3']) {
    add('REVENUE', quarter, 'SINGLE_Q', 120)
  }
  add('DIVIDENDS_PAID', 'FY2022', 'FY', 200)
  add('DIVIDENDS_PAID', 'FY2023', 'FY', 220)
  add('DIVIDENDS_PAID', '2024Q1', 'SINGLE_Q', 60, 'HKD')
  return rows
}

test('diagnosis: the basic-data block builds five fiscal years with yoy and partial marking', async () => {
  const { computeBasics, basicsText } = await import('../lib/application/diagnosis/basics.js')
  const block = computeBasics({
    rows: stubBasicsRows(),
    company: { fy_end_month: 12, currency: 'CNY' },
    valuation: { computed: { roe: 18.5, peTtm: 12.3, pb: 2.1 } }
  })
  assert.equal(block.available, true)
  assert.deepEqual(block.periods.map((item) => item.label), ['FY2022', 'FY2023', 'FY2024'])
  // FY2024 has only Q1-Q3, so it must be flagged and marked partial.
  assert.equal(block.periods[2].partial, true)
  assert.equal(block.periods[2].covered, 3)
  const revenue = block.rows.find((row) => row.metric === '收入')
  assert.equal(revenue.values[0].value, 400)
  assert.equal(revenue.values[1].value, 440)
  assert.equal(revenue.values[1].yoy, 10)
  // A partial year compares the same leading quarters (Q1-Q3 2024 vs Q1-Q3 2023).
  assert.equal(revenue.values[2].value, 360)
  assert.equal(revenue.values[2].yoy, 9.1)
  // CapEx is stored negative and compared by absolute value.
  const capex = block.rows.find((row) => row.metric === '资本开支 CapEx')
  assert.equal(capex.values[0].value, -20)
  assert.equal(capex.values[1].yoy, 10)
  const margin = block.rows.find((row) => row.metric === '运营利润率')
  assert.equal(margin.values[1].yoy, 0)
  assert.equal(margin.values[1].yoyUnit, 'pp')
  const roe = block.rows.find((row) => row.metric === 'ROE')
  assert.equal(roe.values[0].value, null)
  assert.equal(roe.values[2].value, 18.5)
  const dividend = block.rows.find((row) => row.metric === '股息')
  assert.equal(dividend.values[0].value, 200)
  assert.equal(dividend.values[1].value, 220)
  assert.equal(dividend.values[1].yoy, 10)
  assert.match(block.notes.join('\n'), /FY2024 不满一年：仅有 3\/4 个季度/)
  assert.match(block.notes.join('\n'), /HKD/)
  const text = basicsText(block)
  assert.match(text, /FY2024（不满一年 3\/4季）/)
  assert.match(text, /FY2024（不满一年 3\/4季）[\s\S]*\n/)
})

test('diagnosis: only the fundamental role is asked for dataReport', async () => {
  const config = testConfig({})
  const roles = resolveRoles(config)
  const fundamental = roles.find((role) => role.id === 'fundamental')
  const others = roles.filter((role) => role.id !== 'fundamental')
  assert.equal(fundamental.dataReport, true)
  assert.ok(others.every((role) => !role.dataReport))
  const prompt = systemPrompt(fundamental)
  assert.match(prompt, /dataReport/)
  const contract = firstRoundPrompt({ ticker: 'DIAGX', market: 'US' }, '证据', [], fundamental)
  assert.match(contract, /"dataReport"/)
  const plain = firstRoundPrompt({ ticker: 'DIAGX', market: 'US' }, '证据', [], others[0])
  assert.doesNotMatch(plain, /"dataReport"/)
})

test('diagnosis: normalizeVerdict keeps a well-formed dataReport and drops an empty one', async () => {
  const parsed = normalizeVerdict({
    action: 'hold',
    confidence: 60,
    thesis: '观察',
    dataReport: {
      periods: ['FY2023', 'FY2024'],
      rows: [{ group: '利润表', metric: '收入', unit: '百万 CNY', values: ['440', '360（同比 +9.1%）'] }]
    }
  }, { agentId: 'fundamental', name: '基本面分析师' })
  assert.equal(parsed.dataReport.periods.length, 2)
  assert.equal(parsed.dataReport.rows[0].metric, '收入')
  const empty = normalizeVerdict(
    { action: 'hold', confidence: 60, thesis: '观察', dataReport: { periods: [], rows: [] } },
    { agentId: 'fundamental', name: '基本面分析师' }
  )
  assert.equal(empty.dataReport, null)
})

test('diagnosis: the report renders the basic-data table and its evidence section', async () => {
  const { computeBasics } = await import('../lib/application/diagnosis/basics.js')
  const { renderEvidenceText } = await import('../lib/application/diagnosis/evidence.js')
  const config = testConfig({ maxSteps: 10, concurrency: 1 })
  const only = ['fundamental']
  const evidence = stubEvidence('DIAGX')
  evidence.basics = computeBasics({
    rows: stubBasicsRows(),
    company: { fy_end_month: 12, currency: 'CNY' },
    valuation: { computed: { roe: 18.5, peTtm: 12.3, pb: 2.1 } }
  })
  const dataReport = {
    periods: ['FY2022', 'FY2023', 'FY2024（不满一年 3/4季）'],
    rows: [
      { group: '利润表', metric: '收入', unit: '百万 CNY', values: ['400.0', '440.0（+10.0%）', '360.0（+9.1%）'] },
      { group: '运营效率', metric: 'ROE', unit: '百万 CNY', values: ['—', '—', '18.50%'] }
    ]
  }
  const done = await runDiagnosis(
    config,
    { ticker: 'DIAGX', only, maxRounds: 0 },
    {
      executorOverride: stubExecutor(
        [{ action: 'hold', confidence: 60, thesis: '观察', dataReport }],
        only
      ),
      evidenceOverride: evidence
    }
  )
  const view = renderDiagnosis(done)
  assert.match(view, /\*\*基础数据报告\*\*/)
  assert.match(view, /FY2024（不满一年 3\/4季）/)
  assert.match(view, /440\.0（\+10\.0%）/)
  assert.match(view, /基础数据 ✅ 3 年/)
  const report = readFileSync(saveDiagnosisReport(config, done).path, 'utf8')
  assert.match(report, /#### 基础数据（五年）/)
  assert.match(report, /FY2024（不满一年 3\/4季）/)
  const text = renderEvidenceText(done.evidence)
  assert.match(text, /【基础数据（五年，基本面报告用）】/)
  assert.match(text, /利润表\/收入 \| 400\.0/)
})

test('diagnosis: a discussion round without dataReport keeps the opening-round table', async () => {
  const config = testConfig({ maxSteps: 20, maxRounds: 1, concurrency: 1 })
  const only = ['fundamental', 'technical']
  const dataReport = {
    periods: ['FY2022', 'FY2023'],
    rows: [{ group: '利润表', metric: '收入', unit: '百万 CNY', values: ['400.0', '440.0（+10.0%）'] }]
  }
  const evidence = stubEvidence('DIAGX')
  let calls = 0
  const executor = {
    kind: 'stub',
    available: true,
    async run(request) {
      calls += 1
      // First round: fundamental returns dataReport; every later verdict omits it.
      if (calls <= 2) {
        return {
          ok: true,
          verdict: {
            agentId: request.agentId,
            name: request.name,
            ...(request.agentId === 'fundamental'
              ? { action: 'hold', confidence: 60, thesis: '观察', dataReport }
              : { action: 'sell', confidence: 60, thesis: '看空' })
          }
        }
      }
      return {
        ok: true,
        verdict: request.contract === 'question'
          ? { agentId: request.agentId, name: request.name, question: '问？' }
          : { agentId: request.agentId, name: request.name, action: 'hold', confidence: 55, thesis: '讨论后' }
      }
    }
  }
  const done = await runDiagnosis(
    config,
    { ticker: 'DIAGX', only, maxRounds: 1 },
    { executorOverride: executor, evidenceOverride: evidence }
  )
  const fundamental = done.verdicts.find((verdict) => verdict.agentId === 'fundamental')
  assert.ok(fundamental.dataReport)
  assert.equal(fundamental.dataReport.periods.length, 2)
  assert.match(renderDiagnosis(done), /\*\*基础数据报告\*\*/)
})
