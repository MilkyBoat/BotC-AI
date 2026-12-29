import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ModelUsageRecord } from '../../../packages/contracts/src/developer.ts'
import { createModelUsageMeter } from '../src/dsh-model-usage.ts'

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
      meter.follow(session1, { actor: 1, source: 'decision', emit }, async () => {
        for await (const _chunk of stream(session1, { purpose: 'compaction' })) { /* 消费正常流。 */ }
      }),
      meter.follow(session2, { actor: 2, source: 'decision', emit }, async () => {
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
    assert.deepEqual(compact.usage, { inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 4, outputTokens: 2, totalTokens: 36 })
    const cancelled = ended.find(record => record.actor === 2)!
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.usage, undefined)
    assert.equal(typeof compact.firstOutputMs, 'number')
    assert.doesNotMatch(JSON.stringify(events), /正文/)
    for await (const _chunk of stream(session1, {})) { /* 会话解绑后的请求不归入旧席位。 */ }
    assert.equal(events.length, 4)
  } finally { await ctx.fiber.dispose() }
})
