import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { readDshOutputBudget } from '../src/dsh-model-budget.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'

test('模型输出预算限制在配置范围内', () => {
  assert.equal(readDshOutputBudget(undefined), 8192)
  assert.equal(readDshOutputBudget(' 6144 '), 6144)
  for (const value of ['', '0', '-1', '3.5', '3e3', '32769']) {
    assert.throws(() => readDshOutputBudget(value), /BOTC_MODEL_MAX_TOKENS/)
  }
})

test('DSH 发送默认和覆盖后的输出预算', { timeout: 8000 }, async t => {
  const requests: { maxTokens: number | undefined; path: string | undefined }[] = []
  const server = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8')) as { max_completion_tokens?: number }
    requests.push({ maxTokens: body.max_completion_tokens, path: request.url })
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
  for (const maxTokens of [undefined, 6144]) {
    const runtime = await createDshRoomRuntime({
      model: 'fixture', baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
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
    { path: '/v1/chat/completions', maxTokens: 8192 },
    { path: '/v1/chat/completions', maxTokens: 6144 },
  ])
})
