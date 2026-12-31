import { setTimeout as wait } from 'node:timers/promises'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import type { TraceEmitter } from './dsh-trace.ts'
import { modelFailureMetadata } from './dsh-trace.ts'

/** 同一决策最多额外恢复两次；只重发当前失败步骤，压缩与退避不叠加上限。 */
const maxAttempts = 3
const minRequestBudgetMs = 1_000
const maxRetryDelayMs = 5_000
const transientCodes = new Set(['NETWORK', 'TRANSPORT', 'STREAM_CLOSED', 'TIMEOUT', 'RATE_LIMIT', 'SERVER', 'EMPTY_RESPONSE'])
const invalidProtocol = /reasoning_content|unsupported (?:parameter|value|schema|field|option)|(?:unknown|unrecognized|missing|required|invalid) (?:parameter|schema|field)|invalid (?:api key|model|role|tool call|message (?:format|sequence))|(?:payload|request body) too large|length limit exceeded/i

export type RetryWait = (delayMs: number, signal: AbortSignal) => Promise<void>
const waitForRetry: RetryWait = async (ms, signal) => { await wait(ms, undefined, { signal }) }
export const modelRetryState = () => ({ turn: 0, step: 0, retries: 0, totalRetries: 0, usedGeneric400: false })

/** 不接触模型正文或工具参数。错误原文只用于分类，不进入诊断。 */
export function modelRecovery(failure: LlmFailure) {
  if (failure.code === 'CONTEXT_WINDOW_EXCEEDED') return 'compaction'
  if ([400, 401, 403, 404, 413, 422].includes(failure.status ?? 0)) {
    return failure.status === 400 && failure.code === 'INVALID_REQUEST' && !invalidProtocol.test(failure.message)
      ? 'generic_400' : 'permanent'
  }
  return transientCodes.has(failure.code) ? 'transient' : 'permanent'
}

/** 仅由 Harness 的 request-error 入口调用：失败步骤尚未写入工具，也不追加新的用户消息。 */
export async function recoverModelStep({ state, turn, step, failure, signal, deadline, now, retryWait = waitForRetry, isCurrent, emit, next }: {
  state: ReturnType<typeof modelRetryState>
  turn: number
  step: number
  failure: LlmFailure
  signal: AbortSignal
  deadline: number
  now: () => number
  retryWait?: RetryWait
  isCurrent: () => boolean | Promise<boolean>
  emit: TraceEmitter
  next: () => Promise<{ kind: 'retry' } | undefined>
}): Promise<{ kind: 'retry' } | undefined> {
  if (state.turn !== turn || state.step !== step) Object.assign(state, { turn, step, retries: 0 })
  const recovery = modelRecovery(failure)
  const attempt = state.retries + 1
  const details = { turn, step, attempt, maxAttempts, retriesUsed: state.totalRetries, recovery, ...modelFailureMetadata(failure) }
  function stop(reason: string) {
    emit('model_retry_stopped', { ...details, reason, remainingMs: Math.max(0, deadline - now()) })
    return undefined
  }
  if (signal.aborted) return stop('cancelled')
  if (recovery === 'permanent') return stop('not_retryable')
  if (state.totalRetries >= maxAttempts - 1 || recovery === 'generic_400' && state.usedGeneric400) return stop('exhausted')
  // 上下文确实超限只交给官方压缩：只有压缩有实际进展才会返回 retry。
  const retryAfter = failure.providerRetryAfterMs
  const delayMs = recovery === 'compaction' ? 0 : Math.max((state.totalRetries + 1) * 1_000, Number.isFinite(retryAfter) ? retryAfter! : 0)
  if (delayMs > maxRetryDelayMs || deadline - now() < delayMs + minRequestBudgetMs) return stop('budget')
  if (!await isCurrent()) return stop('window_inactive')
  if (signal.aborted || deadline - now() < delayMs + minRequestBudgetMs) return stop(signal.aborted ? 'cancelled' : 'budget')
  if (recovery === 'compaction') {
    if ((await next())?.kind !== 'retry') return stop('compaction_unavailable')
  } else {
    emit('model_retry_wait', { ...details, delayMs, remainingMs: Math.max(0, deadline - now()) })
    try { await retryWait(delayMs, signal) } catch { return stop(signal.aborted ? 'cancelled' : 'scheduler_failed') }
  }
  if (signal.aborted || deadline - now() < minRequestBudgetMs) return stop(signal.aborted ? 'cancelled' : 'budget')
  if (!await isCurrent()) return stop('window_inactive')
  if (signal.aborted || deadline - now() < minRequestBudgetMs) return stop(signal.aborted ? 'cancelled' : 'budget')
  state.retries++
  state.totalRetries++
  if (recovery === 'generic_400') state.usedGeneric400 = true
  emit('model_retry', { ...details, attempt: attempt + 1, retriesUsed: state.totalRetries, delayMs, remainingMs: Math.max(0, deadline - now()) })
  return { kind: 'retry' }
}
