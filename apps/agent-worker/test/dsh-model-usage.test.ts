import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ModelUsageRecord } from '../../../packages/contracts/src/developer.ts'
import { createModelUsageMeter, modelDecisionScene } from '../src/dsh-model-usage.ts'

class MeterAdapter extends LlmAdapter {
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.signal?.aborted) return
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '不得写入账本的正文' } }
    if (options.signal?.aborted) return
    yield { type: 'usage', usage: { inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 4, outputTokens: 2, totalTokens: 36 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('同一计量入口按请求和会话归属区分并发席位、压缩和取消，不采集模型正文', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['fixture'], new MeterAdapter())
    const meter = createModelUsageMeter(ctx)
    const events: ModelUsageRecord[] = []
    const emit = (record: ModelUsageRecord) => events.push(record)
    const session1 = SessionId('seat-1'), session2 = SessionId('seat-2')
    const stream = (sessionId: GenerateOptions['sessionId'], extra: Partial<GenerateOptions>) =>
      ctx.llm.stream({ provider: 'fixture', model: 'fake', messages: [], sessionId: sessionId!, ...extra })
    const cancel = new AbortController()
    await Promise.all([
      meter.follow(session1, { actor: 1, source: 'decision', scene: 'private-chat', emit }, async () => {
        for await (const _chunk of stream(session1, { purpose: 'compaction' })) { /* 消费正常流。 */ }
      }),
      meter.follow(session2, { actor: 2, source: 'decision', scene: 'public-chat-free', emit }, async () => {
        for await (const _chunk of stream(session2, { signal: cancel.signal })) {
          cancel.abort()
          break
        }
      }),
    ])
    const started = events.filter(record => record.phase === 'started')
    const ended = events.filter(record => record.phase === 'ended')
    assert.equal(started.length, 2)
    assert.equal(new Set(started.map(record => record.requestId)).size, 2)
    assert.deepEqual(new Set(ended.map(record => record.requestId)), new Set(started.map(record => record.requestId)))
    const compact = ended.find(record => record.actor === 1)!
    assert.equal(compact.status, 'completed')
    assert.equal(compact.source, 'compaction')
    assert.equal(compact.scene, 'compaction')
    assert.deepEqual(compact.usage, { inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 4, outputTokens: 2, totalTokens: 36 })
    const cancelled = ended.find(record => record.actor === 2)!
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.scene, 'public-chat-free')
    assert.equal(cancelled.usage, undefined)
    assert.equal(compact.firstTokenMs, undefined, '只有完整块，不能倒推出首 token')
    assert.equal(compact.firstJsonTokenMs, undefined)
    assert.doesNotMatch(JSON.stringify(events), /正文/)
    for await (const _chunk of stream(session1, {})) { /* 会话解绑后的请求不归入旧席位。 */ }
    assert.equal(events.length, 4)
  } finally { await ctx.fiber.dispose() }
})

test('首 token、JSON 正文首 token 和结束时间分别测量，只留分类不留内容', async () => {
  let clock = 1000
  const raw = '{"tools":[{"op":"ask","target":2,"question":"不得入日志的询问"},{"op":"message","audience":[2],"text":"不得入日志的私信"},{"op":"message","audience":"public","text":"不得入日志的播报"}]}'
  const id = 'test' as Extract<StreamChunk, { type: 'tool-call-delta' }>['id']
  const frames: [number, StreamChunk][] = [
    [5, { type: 'block-start', index: 0, blockType: 'reasoning' }],
    [10, { type: 'reasoning-delta', index: 0, text: '' }],
    [25, { type: 'reasoning-delta', index: 0, text: '不得入日志的推理' }],
    [50, { type: 'text-delta', index: 1, text: '不是工具参数' }],
    [60, { type: 'tool-call-delta', index: 2, id, name: 'botc_rule', argumentsDelta: '' }],
    [70, { type: 'tool-call-delta', index: 2, id, argumentsDelta: '  ' }],
    [80, { type: 'tool-call-delta', index: 2, id, argumentsDelta: '{' }],
    [90, { type: 'tool-call-delta', index: 2, id, argumentsDelta: raw.slice(1) }],
    [100, { type: 'block-end', index: 2, block: { type: 'tool-call', id, name: 'botc_rule', arguments: raw } }],
    [120, { type: 'finish', reason: { kind: 'tool-calls' } }],
  ]
  class TimedAdapter extends LlmAdapter {
    override async *stream(): AsyncIterable<StreamChunk> {
      for (const [ms, frame] of frames) {
        clock = 1000 + ms
        yield frame
      }
    }
  }
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['fixture'], new TimedAdapter())
    const meter = createModelUsageMeter(ctx, () => clock)
    const sessionId = SessionId('timed')
    const records: ModelUsageRecord[] = []
    await meter.follow(sessionId, { actor: 'moderator', source: 'decision', scene: 'private-adjudication', emit: r => records.push(r) }, async () => {
      for await (const _chunk of ctx.llm.stream({ provider: 'fixture', model: 'fake', messages: [], sessionId })) { /* 消费流。 */ }
    })
    const [start, end] = records
    assert.ok(start?.phase === 'started' && end?.phase === 'ended')
    assert.equal(start.scene, 'private-adjudication')
    assert.equal(end.requestId, start.requestId)
    assert.equal(end.firstTokenMs, 25)
    assert.equal(end.firstJsonTokenMs, 80)
    assert.equal(end.elapsedMs, 120)
    assert.deepEqual(end.textOutputs, ['storyteller-question', 'storyteller-private-message', 'storyteller-public-message'])
    assert.doesNotMatch(JSON.stringify(records), /不得入日志|不是工具参数|audience/)
  } finally { await ctx.fiber.dispose() }
})

test('按产品窗口分类，不依赖角色 ID、窗口 ID 或文案', () => {
  const base = { id: 'unknown-window', actor: 1, expiresAt: 1000, candidates: [] }
  const conversation = { kind: 'conversation' } as const
  assert.equal(modelDecisionScene(conversation, 'private'), 'private-chat')
  assert.equal(modelDecisionScene(conversation, 'poll'), 'public-chat-turn')
  assert.equal(modelDecisionScene(conversation, 'free'), 'public-chat-free')
  assert.equal(modelDecisionScene({ kind: 'rule', window: { ...base, intent: 'nomination-reason' } }), 'nomination-reason')
  assert.equal(modelDecisionScene({ kind: 'rule', window: { ...base, intent: 'nomination-response' } }), 'nomination-response')
  assert.equal(modelDecisionScene({ kind: 'rule', window: { ...base, intent: 'ballot-confirm' } }), 'vote-confirm')
  assert.equal(modelDecisionScene({ kind: 'rule', window: { ...base, input: 'speak', visibility: 'public' } }), 'skill-public-text')
  assert.equal(modelDecisionScene({ kind: 'rule', window: { ...base, input: 'speak', visibility: 'private' } }), 'skill-private-text')
  assert.equal(modelDecisionScene({ kind: 'rule', window: { ...base, actor: 'moderator' } }), 'private-adjudication')
})
