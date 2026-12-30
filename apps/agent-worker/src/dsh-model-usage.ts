import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ModelTextOutput, ModelUsageRecord, ModelUsageScene } from '../../../packages/contracts/src/developer.ts'
import { ruleWindowInput, ruleWindowVisibility, type RuleWindow } from '../../../packages/contracts/src/rules.ts'
import type { DayStatus } from '../../../packages/contracts/src/table.ts'

export type ModelUsageSink = (record: ModelUsageRecord) => void

type SessionMeter = { actor: ModelUsageRecord['actor']; source: 'decision' | 'branch'; scene: ModelUsageScene; emit: ModelUsageSink }

/** 用现有窗口和阶段给请求贴标签，不根据提示文案或角色推测。 */
export function modelDecisionScene(opportunity: { kind: 'conversation' } | { kind: 'rule'; window: RuleWindow }, stage?: DayStatus['stage']): ModelUsageScene {
  if (opportunity.kind === 'conversation') {
    return stage === 'private' ? 'private-chat' : stage === 'poll' ? 'public-chat-turn' : stage === 'free' ? 'public-chat-free' : 'conversation'
  }
  const { window } = opportunity
  if (window.actor === 'moderator' || window.adjudication) return 'private-adjudication'
  switch (window.intent) {
    case 'open-nominations':
    case 'nomination-turn': return 'nomination'
    case 'nomination-reason':
    case 'nomination-response': return window.intent
    case 'ballot-intent': return 'vote-intent'
    case 'ballot-confirm': return 'vote-confirm'
  }
  const input = ruleWindowInput(window)
  if (input === 'speak') return ruleWindowVisibility(window) === 'public' ? 'skill-public-text' : 'skill-private-text'
  return input === 'guess' ? 'skill-guess' : 'skill-choice'
}

const hasText = (value: unknown) => typeof value === 'string' && value.trim().length > 0

/** 只读取完整参数的类型标签，绝不向计量通道复制文本或受众。 */
function recordTextOutputs(outputs: Set<ModelTextOutput>, name: string, raw: string): void {
  if (name !== 'botc_chat' && name !== 'botc_speak' && name !== 'botc_host_say' && name !== 'botc_rule') return
  let args: unknown
  try { args = JSON.parse(raw) } catch { return }
  if (!args || typeof args !== 'object') return
  if (name === 'botc_rule' && 'tools' in args && Array.isArray(args.tools)) {
    for (const tool of args.tools) {
      if (tool?.op === 'ask' && hasText(tool.question)) outputs.add('storyteller-question')
      if (tool?.op === 'message' && hasText(tool.text)) {
        outputs.add(tool.audience === 'public' ? 'storyteller-public-message' : 'storyteller-private-message')
      }
    }
  } else if ('text' in args && hasText(args.text)) {
    if (name === 'botc_speak') outputs.add('player-speech')
    if (name === 'botc_host_say') outputs.add('public-host-speech')
    if (name === 'botc_chat' && 'choice' in args && typeof args.choice === 'string') {
      if (args.choice === 'chat.public') outputs.add('public-chat')
      if (args.choice.startsWith('chat.private:')) outputs.add('private-chat')
    }
  }
}

/** 在 DSH 统一请求入口记录，不从会话文字或计时事件推算 token。 */
export function createModelUsageMeter(ctx: Context, now = () => performance.now()) {
  const bindings = new Map<string, SessionMeter>()
  ctx.on('llm/stream', (options, next) => {
    const binding = options.sessionId && bindings.get(options.sessionId)
    if (!binding) return next()
    const { actor, emit } = binding
    const source = options.purpose === 'compaction' ? 'compaction' as const : binding.source
    return (async function* () {
      const reference = { actor, requestId: randomUUID(), model: options.model, source,
        scene: source === 'compaction' ? source : binding.scene }
      const started = now()
      const report = (record: ModelUsageRecord) => {
        try { emit(record) } catch { /* 计量不可阻断对局。 */ }
      }
      let usage: Extract<StreamChunk, { type: 'usage' }>['usage'] | undefined
      let finish: string | undefined
      let firstTokenMs: number | undefined
      let firstJsonTokenMs: number | undefined
      const textOutputs = new Set<ModelTextOutput>()
      let failed = false
      report({ ...reference, at: new Date().toISOString(), phase: 'started' })
      try {
        for await (const chunk of next()) {
          if (chunk.type === 'usage') usage = chunk.usage
          if (chunk.type === 'finish') finish = chunk.reason.kind
          const hasToken = chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' ? chunk.text.length > 0
            : chunk.type === 'tool-call-delta' && Boolean(chunk.name || chunk.argumentsDelta)
          if (firstTokenMs === undefined && hasToken) firstTokenMs = Math.round(now() - started)
          if (firstJsonTokenMs === undefined && chunk.type === 'tool-call-delta' && hasText(chunk.argumentsDelta)) {
            firstJsonTokenMs = Math.round(now() - started)
          }
          if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
            recordTextOutputs(textOutputs, chunk.block.name, chunk.block.arguments)
          }
          yield chunk
        }
      } catch (error) {
        failed = true
        throw error
      } finally {
        const status = finish === 'error' || failed && !options.signal?.aborted ? 'error'
          : finish === 'aborted' || !finish && options.signal?.aborted ? 'cancelled'
            : finish === 'stop' || finish === 'tool-calls' ? 'completed' : 'incomplete'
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
          elapsedMs: Math.round(now() - started), ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
          ...(firstJsonTokenMs === undefined ? {} : { firstJsonTokenMs }),
          ...(textOutputs.size ? { textOutputs: [...textOutputs] } : {}),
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
