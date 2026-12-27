import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { readDshOutputBudget } from '../src/dsh-model-budget.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'

test('模型输出预算限制在配置范围内', () => {
  assert.equal(readDshOutputBudget(undefined), 65536)
  assert.equal(readDshOutputBudget(' 6144 '), 6144)
  assert.equal(readDshOutputBudget('384000'), 384000)
  for (const value of ['', '0', '-1', '3.5', '3e3', '384001']) {
    assert.throws(() => readDshOutputBudget(value), /BOTC_MODEL_MAX_TOKENS/)
  }
})

test('DSH 发送输出预算，并给 DeepSeek V4 显式关闭长推理', { timeout: 8000 }, async t => {
  const requests: { maxTokens: number | undefined; path: string | undefined; thinking: { type: string } | undefined }[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      max_completion_tokens?: number; thinking?: { type: string }
    }
    requests.push({ maxTokens: body.max_completion_tokens, path: request.url, thinking: body.thinking })
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const frame = {
      id: 'budget-mock', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'mock' }, finish_reason: 'stop' }],
    }
    response.end('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const previousKey = process.env.BOTC_MODEL_API_KEY
  process.env.BOTC_MODEL_API_KEY = 'local-budget-test'
  t.after(() => {
    if (previousKey === undefined) delete process.env.BOTC_MODEL_API_KEY
    else process.env.BOTC_MODEL_API_KEY = previousKey
  })
  for (const { model, maxTokens } of [{ model: 'deepseek-v4.1-flash-1214' }, { model: 'fixture', maxTokens: 6144 }]) {
    const runtime = await createDshRoomRuntime({
      model, baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      ...(maxTokens === undefined ? {} : { maxTokens }),
    })
    try {
      const actor = runtime.bind({ port: {
        viewer: 2,
        async read() {
          return { rule: { viewer: 2, epoch: 0, cursor: 0, events: [], windows: [{
            id: 'local-budget-window', actor: 2, expiresAt: Date.now() + 15000,
            candidates: [{ id: 'fixture', label: '测试候选' }],
          }] }, messages: [] }
        },
        async submit() { assert.fail('预算检查无需提交任何动作') },
      } })
      await actor.poll()
      await actor.whenIdle()
    } finally {
      await runtime.close()
    }
  }
  assert.deepEqual(requests, [
    { path: '/v1/chat/completions', maxTokens: 65536, thinking: { type: 'disabled' } },
    { path: '/v1/chat/completions', maxTokens: 6144, thinking: undefined },
  ])
})
