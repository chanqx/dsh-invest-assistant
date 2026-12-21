/**
 * L2 industry-analysis executor: in-process role play.
 *
 * Fallback executor, used when the host has no subagent service (CLI, a plain
 * HTTP call, a host profile with `tool-subagent` disabled). Each council member
 * is one LLM call with its own system prompt — cheaper and universally
 * available, at the cost of the child agent's tool access.
 * @module lib/application/industry/executors/inlineRole
 */
import { parseModule } from '../prompt.js'

/**
 * Build an inline executor over a resolved chat client.
 * @param {{chat:(request:any)=>Promise<string>, engine?:string, retries?:number, timeoutMs?:number}} options
 * @returns {{kind:string, available:boolean, reason?:string, run:(request:any)=>Promise<any>}}
 */
export function createInlineRoleExecutor(options) {
  if (typeof options?.chat !== 'function') {
    return { kind: 'inline-role', available: false, reason: '未配置可用的 LLM' }
  }
  const retries = Math.max(0, Number(options.retries ?? 1))
  return {
    kind: 'inline-role',
    available: true,
    /**
     * Ask one role for its module answer.
     * @param {{agentId:string, name:string, system:string, user:string, signal?:AbortSignal}} request
     */
    async run(request) {
      let lastError = null
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
          const text = await options.chat({
            system: request.system,
            user: request.user,
            timeoutMs: Number(options.timeoutMs) || undefined,
            signal: request.signal
          })
          const verdict = parseModule(text, { agentId: request.agentId, name: request.name })
          if (verdict) return { ok: true, verdict }
          lastError = '模型输出无法解析为模块结论'
        } catch (err) {
          lastError = String(err?.message ?? err)
        }
      }
      return { ok: false, error: lastError ?? '未知错误' }
    }
  }
}
