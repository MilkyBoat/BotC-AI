import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import type { TestContext } from 'node:test'

import type { RuleCommand, RuleView } from '../../contracts/src/rules.ts'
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
  await assert.rejects(client.submit(command), { message: '房间请求失败，HTTP 401' })
  assert.deepEqual(requests, [`/internal/rooms/${roomId}/adjudicator/commands`])
})
