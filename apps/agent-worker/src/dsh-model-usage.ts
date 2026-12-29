import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ModelUsageRecord } from '../../../packages/contracts/src/developer.ts'

export type ModelUsageSink = (record: ModelUsageRecord) => void

type SessionMeter = { actor: ModelUsageRecord['actor']; source: 'decision' | 'branch'; emit: ModelUsageSink }

/** 在 DSH 统一请求入口记录，不从会话文字或计时事件推算 token。 */
export function createModelUsageMeter(ctx: Context) {
  const bindings = new Map<string, SessionMeter>()
  ctx.on('llm/stream', (options, next) => {
    const binding = options.sessionId && bindings.get(options.sessionId)
    if (!binding) return next()
    const { actor, source, emit } = binding
    return (async function* () {
      const reference = { actor, requestId: randomUUID(), model: options.model,
        source: options.purpose === 'compaction' ? 'compaction' as const : source }
      const started = performance.now()
      const report = (record: ModelUsageRecord) => {
        try { emit(record) } catch { /* 计量不可阻断对局。 */ }
      }
      let usage: Extract<StreamChunk, { type: 'usage' }>['usage'] | undefined
      let finish: string | undefined
      let firstOutputMs: number | undefined
      let failed = false
      report({ ...reference, at: new Date().toISOString(), phase: 'started' })
      try {
        for await (const chunk of next()) {
          if (chunk.type === 'usage') usage = chunk.usage
          if (chunk.type === 'finish') finish = chunk.reason.kind
          if (firstOutputMs === undefined && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' ||
            chunk.type === 'tool-call-delta' || chunk.type === 'block-end')) firstOutputMs = Math.round(performance.now() - started)
          yield chunk
        }
      } catch (error) {
        failed = true
        throw error
      } finally {
        const status = finish === 'error' || failed && !options.signal?.aborted ? 'error'
          : finish === 'aborted' || !finish && options.signal?.aborted ? 'cancelled' : finish ? 'completed' : 'incomplete'
        // pi-ai 在供应商未回用量时也可能发全零占位；不能把它算作已回报。
        const hasUsage = usage && [usage.inputTokens, usage.outputTokens, usage.totalTokens,
          usage.cacheReadTokens, usage.cacheWriteTokens].some(value => value !== undefined && value > 0)
        const counters = hasUsage && usage && {
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
          ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
          ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
        }
        report({ ...reference, at: new Date().toISOString(), phase: 'ended', status,
          elapsedMs: Math.round(performance.now() - started), ...(firstOutputMs === undefined ? {} : { firstOutputMs }),
          ...(counters ? { usage: counters } : {}) })
      }
    })()
  })
  return {
    async follow<T>(sessionId: string, binding: SessionMeter | undefined, action: () => Promise<T>): Promise<T> {
      if (!binding) return action()
      bindings.set(sessionId, binding)
      try { return await action() } finally { bindings.delete(sessionId) }
    },
  }
}

export type ModelUsageMeter = ReturnType<typeof createModelUsageMeter>

/** 复用本机房间父进程 IPC，不向公屏或玩家传用量记录。 */
export const reportModelUsage: ModelUsageSink = record => {
  if (process.connected) process.send?.({ type: 'botc-model-usage', record }, undefined, undefined, () => {})
}
