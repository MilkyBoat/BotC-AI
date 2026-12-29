import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import test from 'node:test'
import type { TestContext } from 'node:test'

import { createTableApi } from '../../../apps/server/src/table-api.ts'
import { createFixtureProfile } from '../../../apps/server/test/fixture.ts'
import type { Receipt } from '../../contracts/src/index.ts'
import type { RuleCommand, RuleView } from '../../contracts/src/rules.ts'
import { createChatCompletionModel } from '../src/chat-completion.ts'
import { createDemoDecisionLoop } from '../src/demo-decision.ts'
import type { DemoModelRequest } from '../src/demo-decision.ts'
import { createRoomAgentPort } from '../src/room-agent-port.ts'

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

function modelServer(t: TestContext, body: (input: unknown) => unknown, status = 200) {
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions')
      assert.equal(request.headers.authorization, 'Bearer model-test')
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const result = body(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(result))
    } catch (error) {
      response.destroy(error as Error)
    }
  })
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  return listen(server)
}

test('本机替身模型通过真实房间链路完成私密裁定和 AI 玩家选择', async t => {
  const room = createTableApi({
    profile: createFixtureProfile(true),
    adjudicatorToken: 'storyteller-test',
    playerAgentToken: 'player-test',
  })
  t.after(room.close)
  const baseUrl = await listen(room.server)
  const response = await fetch(`${baseUrl}/api/rooms`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '真人玩家' }),
  })
  const { roomId } = await response.json() as { roomId: string }
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  for (const [requestId, action] of [
    ['ready', { type: 'room.ready', ready: true }],
    ['start', { type: 'room.start' }],
  ] as const) {
    const result: Response = await fetch(`${baseUrl}/api/rooms/${roomId}/commands`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ requestId, epoch: 0, action }),
    })
    assert.equal((await result.json() as Receipt).ok, true)
  }

  const requests: string[] = []
  const modelBase = await modelServer(t, body => {
    const request = body as { model: string; messages: { content: string }[]; response_format: unknown; tools?: unknown }
    assert.equal(request.model, 'test-model')
    assert.deepEqual(request.response_format, { type: 'json_object' })
    assert.equal(request.tools, undefined)
    const input = request.messages[1]?.content
    assert.ok(input)
    requests.push(input)
    const context = JSON.parse(input) as { adjudication?: { sources: string[] } }
    const proposal = context.adjudication
      ? { ruling: { mode: 'normal', reason: '确认测试配置', sources: context.adjudication.sources, tools: [] } }
      : { candidateId: 'confirm' }
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(proposal) } }],
      usage: { prompt_tokens: 20, completion_tokens: 8 } }
  })
  const invoke = createChatCompletionModel({ baseUrl: `${modelBase}/v1`, model: 'test-model', apiKey: 'model-test' })
  const storyteller = createRoomAgentPort({ baseUrl, roomId, viewer: 'moderator', token: 'storyteller-test' })
  const player = createRoomAgentPort({ baseUrl, roomId, viewer: 3, token: 'player-test' })
  const adjudicate = createDemoDecisionLoop({ room: storyteller, invoke })
  const choose = createDemoDecisionLoop({ room: player, invoke })
  assert.deepEqual(await choose(), { status: 'idle' })
  assert.equal((await adjudicate()).status, 'submitted')
  const choice = await choose()
  assert.equal(choice.status, 'submitted')
  assert.deepEqual(choice.usage, { promptTokens: 20, completionTokens: 8 })
  assert.equal((await choose()).status, 'idle')
  assert.equal(requests.length, 2)
  assert.match(requests[0]!, /裁定专属测试材料/)
  assert.match(requests[1]!, /测试身份 3/)
  assert.doesNotMatch(requests[1]!, /测试身份 [12]|裁定专属测试材料/)
  const playerView = await player.read()
  assert.ok(playerView?.rule.events.some(({ data }) => data.type === 'rule.choice' && data.candidateId === 'confirm'))
})

test('模型完成后复核控权、候选与时限，同一机会不再次发请求', async () => {
  let now = 100
  let changed = false
  let calls = 0
  const view: RuleView = {
    viewer: 2, cursor: 0, epoch: 0, events: [],
    windows: [{ id: 'active', actor: 2, expiresAt: 200, candidates: [{ id: 'ack', label: '确认' }] }],
  }
  const decide = createDemoDecisionLoop({
    now: () => now,
    room: {
      viewer: 2,
      async read() {
        const current = changed ? { ...view, epoch: 1 } : view
        return { rule: current, messages: [] }
      },
      async submit(): Promise<Receipt> { return assert.fail('失效动作不得提交') },
    },
    async invoke() {
      calls++
      if (calls === 1) changed = true
      else now = 200
      return { proposal: { candidateId: 'ack' } }
    },
  })
  assert.equal((await decide()).status, 'expired')
  assert.equal((await decide()).status, 'expired')
  assert.equal((await decide()).status, 'idle')
  assert.equal(calls, 2)
})

test('模型隐藏工具调用和转移授权的动作不会进入提交端口', async t => {
  const baseUrl = await modelServer(t, () => ({
    choices: [{ finish_reason: 'stop', message: {
      content: '{"candidateId":"ack"}', tool_calls: [{ type: 'function', function: { name: 'fake_shell' } }],
    } }],
  }))
  const invoke = createChatCompletionModel({ baseUrl: `${baseUrl}/v1`, model: 'test-model', apiKey: 'model-test' })
  const view: RuleView = {
    viewer: 2, cursor: 0, epoch: 0, events: [],
    windows: [{ id: 'active', actor: 2, expiresAt: Date.now() + 30_000, candidates: [{ id: 'ack', label: '确认' }] }],
  }
  const room = {
    viewer: 2,
    async read() { return { rule: view, messages: [] } },
    async submit(): Promise<Receipt> { return assert.fail('非法回复不得提交') },
  }
  assert.equal((await createDemoDecisionLoop({ room, invoke })()).status, 'invalid-proposal')
  for (const proposal of [{ candidateId: 'other' }, { candidateId: 'ack', viewer: 1 }, { action: 'tick' }]) {
    const decide = createDemoDecisionLoop({ room, invoke: async () => ({ proposal }) })
    assert.equal((await decide()).status, 'invalid-proposal')
  }
})

test('模型返回的 HTTP 错误不输出带私密信息的响应内容', async t => {
  const baseUrl = await modelServer(t, () => ({ error: { message: '不应显示的模型诊断' } }), 429)
  const invoke = createChatCompletionModel({ baseUrl: `${baseUrl}/v1`, model: 'test-model', apiKey: 'model-test' })
  const request: DemoModelRequest = { instruction: '输出 JSON', context: {} }
  await assert.rejects(invoke(request, new AbortController().signal), { message: '模型请求失败，HTTP 429' })
})

test('服务端拒绝的行动保留原回执且同一机会不会再调模型', async () => {
  let calls = 0
  const view: RuleView = {
    viewer: 2, cursor: 0, epoch: 1, events: [],
    windows: [{ id: 'active', actor: 2, expiresAt: Date.now() + 30_000, candidates: [{ id: 'ack', label: '确认' }] }],
  }
  const decide = createDemoDecisionLoop({
    room: {
      viewer: 2,
      async read() { return { rule: view, messages: [] } },
      async submit(command: RuleCommand): Promise<Receipt> {
        return { ok: false, requestId: command.requestId, code: 'NOT_ALLOWED' }
      },
    },
    async invoke() { calls++; return { proposal: { candidateId: 'ack' } } },
  })
  const outcome = await decide()
  assert.equal(outcome.status, 'rejected')
  assert.equal(outcome.receipt.ok, false)
  assert.deepEqual(await decide(), { status: 'idle' })
  assert.equal(calls, 1)
})
