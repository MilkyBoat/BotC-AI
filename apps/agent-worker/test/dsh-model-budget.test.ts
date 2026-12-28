import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { readDshOutputBudget, readDshReasoning } from '../src/dsh-model-budget.ts'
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
        async failDecision() { return { ok: true, requestId: 'failed', replayed: false } },
      } })
      await actor.poll()
      await actor.whenIdle()
    } finally {
      await runtime.close()
    }
  }
  // 本地替身没有返回工具动作，同一次决策内会补问至上限；核对每次实际请求体一致。
  assert.equal(requests.length, 6)
  assert.ok(requests.slice(0, 3).every(request => request.path === '/v1/chat/completions' &&
    request.maxTokens === 65536 && JSON.stringify(request.thinking) === JSON.stringify({ type: 'disabled' })))
  assert.ok(requests.slice(3).every(request => request.path === '/v1/chat/completions' &&
    request.maxTokens === 6144 && request.thinking === undefined))
})

test('BOTC_MODEL_REASONING=low 实际请求开启 thinking 并发送 reasoning_effort low', { timeout: 8000 }, async t => {
  assert.equal(readDshReasoning(undefined), 'off')
  assert.equal(readDshReasoning('off'), 'off')
  assert.equal(readDshReasoning(' LOW '), 'low')
  assert.equal(readDshReasoning('mid'), 'medium')
  assert.equal(readDshReasoning('medium'), 'medium')
  assert.throws(() => readDshReasoning('high'), /BOTC_MODEL_REASONING/)

  const requests: { thinking: { type?: string } | undefined; effort: string | undefined }[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      thinking?: { type?: string }; reasoning_effort?: string
    }
    requests.push({ thinking: body.thinking, effort: body.reasoning_effort })
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const frame = {
      id: 'reasoning-mock', object: 'chat.completion.chunk', created: 1, model: 'fixture',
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
  process.env.BOTC_MODEL_API_KEY = 'local-reasoning-test'
  t.after(() => {
    if (previousKey === undefined) delete process.env.BOTC_MODEL_API_KEY
    else process.env.BOTC_MODEL_API_KEY = previousKey
  })
  const runtime = await createDshRoomRuntime({
    model: 'test-flash-model', baseUrl: 'http://127.0.0.1:' + address.port + '/v1', reasoning: 'low',
  })
  try {
    let expiresAt = Date.now() + 15_000
    const actor = runtime.bind({ port: {
      viewer: 2,
      async read() {
        return { rule: { viewer: 2, epoch: 0, cursor: 0, events: [], windows: [{
          id: 'reasoning-window', actor: 2, expiresAt, candidates: [{ id: 'fixture', label: '测试候选' }],
        }] }, messages: [] }
      },
      async submit() { assert.fail('只核对请求体') },
      async failDecision() { return { ok: true, requestId: 'x', replayed: false } },
    } })
    // 仅核对第一次模型请求后停止，避免重试耗尽触发未提交回调。
    const original = actor.poll.bind(actor)
    await original()
    expiresAt = Date.now() - 1
    await actor.whenIdle()
  } finally {
    await runtime.close()
  }
  assert(requests.length >= 1)
  for (const request of requests) {
    assert.deepEqual(request.thinking, { type: 'enabled' })
    assert.equal(request.effort, 'low')
  }
})


test('BOTC_MODEL_REASONING=mid 归一为 DSH medium 并线上发送 reasoning_effort high', { timeout: 8000 }, async t => {
  const requests: { thinking: { type?: string } | undefined; effort: string | undefined }[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      thinking?: { type?: string }; reasoning_effort?: string
    }
    requests.push({ thinking: body.thinking, effort: body.reasoning_effort })
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const frame = {
      id: 'mid-mock', object: 'chat.completion.chunk', created: 1, model: 'fixture',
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
  process.env.BOTC_MODEL_API_KEY = 'local-mid-test'
  t.after(() => {
    if (previousKey === undefined) delete process.env.BOTC_MODEL_API_KEY
    else process.env.BOTC_MODEL_API_KEY = previousKey
  })
  const runtime = await createDshRoomRuntime({
    model: 'test-flash-model', baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    reasoning: readDshReasoning('mid'), moderatorReasoning: 'off',
  })
  try {
    let expiresAt = Date.now() + 15_000
    const actor = runtime.bind({ port: {
      viewer: 2,
      async read() {
        return { rule: { viewer: 2, epoch: 0, cursor: 0, events: [], windows: [{
          id: 'mid-window', actor: 2, expiresAt, candidates: [{ id: 'fixture', label: '测试候选' }],
        }] }, messages: [] }
      },
      async submit() { assert.fail('只核对请求体') },
      async failDecision() { return { ok: true, requestId: 'x', replayed: false } },
    } })
    await actor.poll()
    expiresAt = Date.now() - 1
    await actor.whenIdle()
  } finally {
    await runtime.close()
  }
  assert(requests.length >= 1)
  for (const request of requests) {
    assert.deepEqual(request.thinking, { type: 'enabled' })
    assert.equal(request.effort, 'high')
  }
})
