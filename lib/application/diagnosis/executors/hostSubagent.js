/**
 * L2 stock-diagnosis executor: real host subagents.
 *
 * Preferred executor. Each council member becomes an actual child agent via
 * `ctx.subagents.startActivation`, so it gets its own context window, its own
 * tool access and the host's normal lifecycle. The spawn provider does not
 * inherit parent context, so the whole evidence pack must travel in the prompt.
 *
 * Every host-specific detail is duck-typed and every failure is reported as a
 * value: the coordinator falls back to the inline executor rather than aborting
 * the diagnosis.
 * @module lib/application/diagnosis/executors/hostSubagent
 */
import { VERDICT_SCHEMA, normalizeVerdict, argumentsFromError, parseVerdict } from '../prompt.js'

/** Flatten a SubagentResult's content blocks into text. */
function blocksText(output) {
  if (typeof output === 'string') return output
  if (!Array.isArray(output)) return ''
  return output
    .map((block) => (typeof block === 'string' ? block : String(block?.text ?? '')))
    .filter(Boolean)
    .join('\n')
}

/** Trim a diagnostic/transcript excerpt so an error line stays readable. */
function excerpt(text, max = 400) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  return flat.length > max ? flat.slice(0, max) + '…' : flat
}

/**
 * Try every way a child's answer can be recovered from one finished run.
 *
 * Ordered from most to least authoritative: the provider's validated structured
 * value, the transcript text, then the tool arguments quoted inside an
 * argument-parse error. The last path is what saves a member whose JSON held a
 * bare quotation mark — DSH raises MALFORMED_RESPONSE but appends the received
 * arguments, so the verdict is still there, just not parsed.
 * @param {any} result
 * @param {string} rawText
 * @param {{agentId:string, name:string}} role
 * @returns {any|null}
 */
function recoverVerdict(result, rawText, role) {
  const structured = result?.structured ?? null
  if (structured) {
    const verdict = normalizeVerdict(structured, role)
    if (verdict) return verdict
  }
  const fromText = parseVerdict(rawText, role)
  if (fromText) return fromText
  const args = argumentsFromError(result?.diagnostic)
  return args === null ? null : parseVerdict(args, role)
}

/**
 * Explain why a child produced no usable verdict.
 *
 * A bare "unparseable" hides the three distinct failures: the child reported a
 * diagnostic, it stopped for a reason, or it answered in the wrong shape. The
 * operator needs that detail to tell a bad prompt from a broken route.
 */
function failureDetail(result, rawText, fallback) {
  const parts = [fallback]
  const diagnostic = excerpt(result?.diagnostic)
  if (diagnostic) parts.push('诊断：' + diagnostic)
  const stopReason = String(result?.stopReason ?? '')
  if (stopReason && stopReason !== 'completed') parts.push('停止原因：' + stopReason)
  const output = excerpt(rawText)
  parts.push(output ? '原始输出：' + output : '原始输出为空')
  return parts.join('；')
}

/**
 * Build a host-subagent executor.
 *
 * @param {{subagents:any, parent:any, provider?:string, maxDepth?:number, timeoutMs?:number}} options
 * @returns {{kind:string, available:boolean, reason?:string, run:(request:any)=>Promise<any>}}
 */
export function createHostSubagentExecutor(options) {
  const { subagents, parent } = options
  if (!subagents || typeof subagents.startActivation !== 'function') {
    return { kind: 'host-subagent', available: false, reason: '宿主未提供 subagents 服务' }
  }
  if (!parent?.id) {
    return { kind: 'host-subagent', available: false, reason: '当前工具调用没有可用的父 agent' }
  }
  const provider = String(options.provider ?? 'spawn')
  const timeoutMs = Number(options.timeoutMs) || 300000
  // Child names live in one catalog shared by the whole agent tree, so a fixed
  // "fundamental" collides with any earlier diagnosis run (or hand-made agent of
  // the same name) and startActivation rejects it. Discussion rounds re-run the
  // same members, so uniquifying per executor instance is not enough: the
  // suffix needs a sequence number that advances on every activation.
  const runTag = Math.random().toString(36).slice(2, 6)
  let seq = 0

  return {
    kind: 'host-subagent',
    available: true,
    /**
     * Run one council member as a child agent.
     * @param {{agentId:string, name:string, system:string, user:string, signal?:AbortSignal}} request
     */
    async run(request) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const forward = () => controller.abort()
      request.signal?.addEventListener?.('abort', forward, { once: true })
      let activation = null
      try {
        // startActivation is async: awaiting it is not optional. Without the
        // await, `activation` is a pending Promise, `activation.result` reads
        // undefined, and every member "finishes" in a microtask with no output —
        // which is exactly the 11ms eight-agent run that produced no verdicts.
        activation = await subagents.startActivation({
          provider,
          label: request.name,
          name: request.agentId + '-' + runTag + '-' + (++seq),
          parent,
          signal: controller.signal,
          delivery: 'caller',
          maxDepth: Number(options.maxDepth) || 1,
          outputSchema: VERDICT_SCHEMA,
          prompt: [{ type: 'text', text: request.system + '\n\n' + request.user }]
        })
        const result = await activation.result
        const stopReason = String(result?.stopReason ?? 'completed')
        const rawText = blocksText(result?.output)
        const role = { agentId: request.agentId, name: request.name }
        // Salvage is only meaningful for a run that genuinely finished its text:
        // an aborted or refused child may have left a half-formed draft behind,
        // and promoting that to a vote would invent a member's opinion.
        const salvageable = stopReason !== 'aborted' && stopReason !== 'refusal'
        const verdict = salvageable ? recoverVerdict(result, rawText, role) : null
        // A non-completed child is only a failure once every recovery path is
        // exhausted: a schema-capture miss or a mistyped quote leaves the answer
        // sitting in the transcript, and discarding it loses a member's vote.
        if (verdict) return { ok: true, verdict }
        if (stopReason !== 'completed') {
          return { ok: false, error: failureDetail(result, rawText, '子 agent 以 ' + stopReason + ' 结束'), stopReason }
        }
        return { ok: false, error: failureDetail(result, rawText, '子 agent 未返回可解析的结论'), stopReason }
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) }
      } finally {
        clearTimeout(timer)
        request.signal?.removeEventListener?.('abort', forward)
        try {
          activation?.dispose?.()
        } catch {
          /* disposal is best-effort */
        }
      }
    }
  }
}
