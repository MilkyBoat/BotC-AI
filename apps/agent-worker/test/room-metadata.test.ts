import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { readRoomPlayerCount } from '../src/room-metadata.ts'

test('从本机玩家代理视图读取公开 playerCount，优先 setup，回退 seatLimit', async t => {
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url} ${request.headers.authorization}`)
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ roomId: 'ABCDEF', setup: { playerCount: 10 }, seatLimit: 9 }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const env = {
    BOTC_ROOM_URL: `http://127.0.0.1:${address.port}`,
    BOTC_PLAYER_AGENT_TOKEN: 'local-player-token',
  }
  assert.equal(await readRoomPlayerCount(env, 'ABCDEF', 2), 10)
  assert.deepEqual(requests, [`GET /internal/rooms/ABCDEF/player-agents/2/view Bearer local-player-token`])

  await new Promise<void>(resolve => server.close(() => resolve()))
  const fallback = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ roomId: 'ABCDEF', seatLimit: 10 }))
  })
  fallback.listen(0, '127.0.0.1')
  await once(fallback, 'listening')
  t.after(() => { fallback.closeAllConnections(); fallback.close() })
  const fallbackAddress = fallback.address()
  assert(fallbackAddress && typeof fallbackAddress !== 'string')
  assert.equal(await readRoomPlayerCount({
    BOTC_ROOM_URL: `http://127.0.0.1:${fallbackAddress.port}`,
    BOTC_PLAYER_AGENT_TOKEN: 'local-player-token',
  }, 'ABCDEF', 2), 10)
})

test('非本机地址拒绝，房间未就绪或人数无效时不阻塞且不返回猜测人数', async t => {
  await assert.rejects(readRoomPlayerCount({ BOTC_ROOM_URL: 'https://example.invalid', BOTC_PLAYER_AGENT_TOKEN: 'x' }, 'ABCDEF', 2), /BOTC_ROOM_URL/)
  let status = 409
  const server = createServer((_request, response) => {
    response.writeHead(status).end(JSON.stringify({ code: 'ROOM_NOT_STARTED' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const env = { BOTC_ROOM_URL: `http://127.0.0.1:${address.port}`, BOTC_PLAYER_AGENT_TOKEN: 'x' }
  assert.equal(await readRoomPlayerCount(env, 'ABCDEF', 2), undefined)
  status = 200
  assert.equal(await readRoomPlayerCount(env, 'ABCDEF', 2), undefined)
})
