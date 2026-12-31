import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import type { RuleCommand, RuleView } from '../../contracts/src/rules.ts'
import type { AgentConversationCommand, AgentConversationOpportunity, DayStatus } from '../../contracts/src/table.ts'
import { createRoomAgentPort } from '../src/room-agent-port.ts'

const roomId = '0ABC12'
const token = 'local-demo-test'
const view: RuleView = { viewer: 2, epoch: 1, cursor: 0, windows: [], events: [] }
const command: RuleCommand = {
  epoch: 1, requestId: 'first-attempt', action: { type: 'rule.choose', windowId: 'choice', candidateId: 'yes' },
}

function send(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(value))
}

async function localServer(t: TestContext, handle: (request: IncomingMessage, response: ServerResponse) => unknown) {
  const server = createServer((request, response) =>
    Promise.resolve().then(() => handle(request, response)).catch(error => response.destroy(error)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

test('按请求绑定的玩家席获取自己的视图，未开局时可轮询', async t => {
  let started = false
  const baseUrl = await localServer(t, (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${token}`)
    assert.equal(request.url, `/internal/rooms/${roomId}/player-agents/2/view`)
    if (!started) return send(response, { code: 'ROOM_NOT_STARTED' }, 409)
    send(response, { roomId, viewer: 2, rule: view, events: [] })
  })
  const client = createRoomAgentPort({ baseUrl, roomId, viewer: 2, token })
  assert.equal(await client.read(), null)
  started = true
  assert.deepEqual(await client.read(), { rule: view, messages: [] })
  assert.throws(() => createRoomAgentPort({ baseUrl: 'https://example.invalid', roomId, viewer: 2, token }))
})

test('收不到回执时使用完全相同的命令重试一次', async t => {
  const requests: string[] = []
  const baseUrl = await localServer(t, async (request, response) => {
    assert.equal(request.url, `/internal/rooms/${roomId}/player-agents/2/commands`)
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(Buffer.concat(chunks).toString('utf8'))
    if (requests.length === 1) return response.destroy()
    send(response, { ok: true, replayed: true, requestId: command.requestId })
  })
  const client = createRoomAgentPort({ baseUrl, roomId, viewer: 2, token })
  assert.deepEqual(await client.submit(command), { ok: true, replayed: true, requestId: command.requestId })
  assert.deepEqual(requests, [JSON.stringify(command), JSON.stringify(command)])
})

test('主持与玩家使用独立端口，鉴权错误不重试也不泄露响应体', async t => {
  const requests: string[] = []
  const baseUrl = await localServer(t, (request, response) => {
    requests.push(request.url!)
    send(response, { message: '不可打印的响应体' }, 401)
  })
  const client = createRoomAgentPort({ baseUrl, roomId, viewer: 'moderator', token })
  assert.equal(client.submitConversation, undefined)
  await assert.rejects(client.submit(command), { message: '房间请求失败，HTTP 401' })
  assert.deepEqual(requests, [`/internal/rooms/${roomId}/adjudicator/commands`])
})

test('玩家端口透传当前白天进度与社交机会，不修改其他字段', async t => {
  const day: DayStatus = {
    day: 1, stage: 'poll', speechTurn: { seat: 2, deadline: 500 },
    publicStartsAt: 200, discussionEndsAt: 900, nominationsEndsAt: 900, remainingNominators: [1, 2], pendingExecution: null,
  }
  const baseUrl = await localServer(t, (request, response) => {
    assert.equal(request.url, `/internal/rooms/${roomId}/player-agents/2/view`)
    send(response, { roomId, viewer: 2, rule: view, events: [], day })
  })
  const client = createRoomAgentPort({ baseUrl, roomId, viewer: 2, token })
  assert.deepEqual(await client.read(), { rule: view, messages: [], day })
})

test('玩家通过独立社交端口重试完全相同的命令', async t => {
  const conversation: AgentConversationOpportunity = {
    id: 'free-1', expiresAt: 300, actions: [{ type: 'chat.ready', stage: 'public', ready: true }, { type: 'chat.private', seat: 1 }],
  }
  const command: AgentConversationCommand = {
    epoch: 1, requestId: 'private-message', opportunityId: conversation.id,
    action: { type: 'chat.private', seat: 1, text: '直接说明依据。' },
  }
  const sent: unknown[] = []
  const baseUrl = await localServer(t, async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${token}`)
    if (request.method === 'GET') {
      assert.equal(request.url, `/internal/rooms/${roomId}/player-agents/2/view`)
      return send(response, { roomId, viewer: 2, rule: view, events: [], agentConversation: conversation })
    }
    assert.equal(request.url, `/internal/rooms/${roomId}/player-agents/2/social-commands`)
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    sent.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    if (sent.length === 1) return response.destroy()
    send(response, { ok: true, replayed: true, requestId: command.requestId })
  })
  const client = createRoomAgentPort({ baseUrl, roomId, viewer: 2, token })
  assert.equal((await client.read())?.conversation?.id, conversation.id)
  assert.ok(client.submitConversation)
  assert.deepEqual(await client.submitConversation(command), { ok: true, replayed: true, requestId: command.requestId })
  assert.deepEqual(sent, [command, command])
})

test('未提交报告使用玩家原路径同级 decision-failed，透传房间合同并保留业务回执', async t => {
  const bodies: string[] = []
  let attempt = 0
  const baseUrl = await localServer(t, async (request, response) => {
    assert.equal(request.url, `/internal/rooms/${roomId}/player-agents/2/decision-failed`)
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    bodies.push(Buffer.concat(chunks).toString('utf8'))
    if (++attempt === 1) return response.destroy()
    send(response, { ok: false, code: 'NOT_ALLOWED', requestId: 'failed-1' })
  })
  const client = createRoomAgentPort({ baseUrl, roomId, viewer: 2, token })
  const command = { requestId: 'failed-1', epoch: 1, windowId: 'window-1' }
  assert.ok(client.failDecision)
  const receipt = await client.failDecision(command)
  assert.deepEqual(receipt, { ok: false, code: 'NOT_ALLOWED', requestId: 'failed-1' })
  assert.deepEqual(bodies, [JSON.stringify(command), JSON.stringify(command)])
})

test('主持端也可报告裁定未提交，走 adjudicator/decision-failed 且不携带裁定内容', async t => {
  const bodies: string[] = []
  let attempt = 0
  const baseUrl = await localServer(t, async (request, response) => {
    assert.equal(request.url, `/internal/rooms/${roomId}/adjudicator/decision-failed`)
    assert.equal(request.headers.authorization, `Bearer ${token}`)
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    bodies.push(Buffer.concat(chunks).toString('utf8'))
    if (++attempt === 1) return response.destroy()
    send(response, { ok: true, requestId: 'failed-judge', replayed: false })
  })
  const client = createRoomAgentPort({ baseUrl, roomId, viewer: 'moderator', token })
  const command = { requestId: 'failed-judge', epoch: 0, windowId: 'mechanism-77' }
  assert.ok(client.failDecision)
  assert.deepEqual(await client.failDecision(command), { ok: true, requestId: 'failed-judge', replayed: false })
  assert.deepEqual(bodies, [JSON.stringify(command), JSON.stringify(command)])
})
