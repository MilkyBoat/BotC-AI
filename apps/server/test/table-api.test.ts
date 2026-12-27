import assert from 'node:assert/strict'
import { once } from 'node:events'
import { get } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { WebSocket } from 'ws'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { DeveloperRoomView } from '../../../packages/contracts/src/developer.ts'
import type { RuleView } from '../../../packages/contracts/src/rules.ts'
import type { PublicHostView, TableAction, TableView } from '../../../packages/contracts/src/table.ts'
import { createSimulatedPlayer } from '../../agent-worker/src/simulated-player.ts'
import { createTableApi } from '../src/table-api.ts'
import { createDeveloperRooms } from '../src/developer-room.ts'
import { readLocalTableProfile } from '../src/profile-local.ts'
import { createFixtureProfile } from './fixture.ts'

const json = { 'Content-Type': 'application/json' }

async function startApi(options: Partial<Parameters<typeof createTableApi>[0]> = {}) {
  const api = createTableApi({ profile: createFixtureProfile(), ...options })
  api.server.listen(0, '127.0.0.1')
  await once(api.server, 'listening')
  const address = api.server.address()
  assert(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`

  async function post(path: string, body: unknown, cookie = '') {
    return fetch(base + path, { method: 'POST', headers: { ...json, Cookie: cookie }, body: JSON.stringify(body) })
  }
  async function member(path: string, name: string) {
    const response = await post(path, { name })
    assert.equal(response.status, 201)
    const cookie = response.headers.get('set-cookie')?.split(';', 1)[0]
    assert(cookie)
    const { roomId } = await response.json() as { roomId: string }
    return { cookie, roomId }
  }
  async function view(roomId: string, cookie: string): Promise<TableView> {
    const response = await fetch(`${base}/api/rooms/${roomId}/view`, { headers: { Cookie: cookie } })
    assert.equal(response.status, 200)
    return await response.json() as TableView
  }
  async function command(roomId: string, cookie: string, requestId: string, action: TableAction): Promise<Receipt> {
    const response = await post(`/api/rooms/${roomId}/commands`, { requestId, epoch: 0, action }, cookie)
    assert.equal(response.status, 200)
    return await response.json() as Receipt
  }

  return { ...api, base, post, member, view, command }
}

function stream(base: string, roomId: string, cookie: string) {
  const url = `${base.replace('http:', 'ws:')}/api/rooms/${roomId}/stream`
  const socket = new WebSocket(url, { headers: { Cookie: cookie, Origin: base } })
  const frames: TableView[] = []
  socket.on('message', data => frames.push(JSON.parse(data.toString()) as TableView))
  return { socket, frames }
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return
    await delay(10)
  }
  assert.fail('没有收到预期的房间状态')
}

function hasPhase(view: TableView | undefined, phase: string) {
  return view?.rule?.events.some(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'phase' && typeof data.data === 'object' &&
    data.data !== null && 'phase' in data.data && data.data.phase === phase)
}

const chooseOpening = { type: 'rule.choose', windowId: 'opening-1', candidateId: 'confirm' } as const

test('同一服务内默认逐局抽牌，指定种子时保留固定角色与席位', async t => {
  async function openApi(seed?: string) {
    const script = new URL('../../../data/script/%23黯月初升.json', import.meta.url)
    const library = new URL('../../../data/rule/roles.json', import.meta.url)
    const profile = await readLocalTableProfile(fileURLToPath(script), fileURLToPath(library), {
      players: '10', ...(seed === undefined ? {} : { seed }),
    })
    const api = await startApi({ profile, developer: createDeveloperRooms() })
    t.after(api.close)
    return api
  }
  async function startRoom(api: Awaited<ReturnType<typeof openApi>>) {
    const { roomId, cookie } = await api.member('/api/rooms', '房主')
    const url = `${api.base}/api/developer/rooms/${roomId}`
    assert.equal((await (await fetch(url)).json() as DeveloperRoomView).grimoire, null)
    assert((await api.command(roomId, cookie, 'ready', { type: 'room.ready', ready: true })).ok)
    assert((await api.command(roomId, cookie, 'start', { type: 'room.start' })).ok)
    const { grimoire } = await (await fetch(url)).json() as DeveloperRoomView
    const { players } = grimoire as { players: { roleId: string }[] }
    const deal = players.map(player => player.roleId)
    assert.equal(deal.length, 10)
    assert.equal(new Set(deal).size, 10)
    return deal
  }

  const randomApi = await openApi()
  const deals = []
  for (let room = 0; room < 6; room++) deals.push(await startRoom(randomApi))
  assert(new Set(deals.map(deal => [...deal].sort().join(','))).size > 1, '应重新抽取角色池')
  assert(new Set(deals.map(deal => deal[0])).size > 1, '房主的角色应随各局发牌变化')

  const fixedApi = await openApi('1')
  assert.deepEqual(await startRoom(fixedApi), await startRoom(fixedApi))
})

test('本机开发者可查看会话与魔典，并仅结束选中的对局', async t => {
  const rooms = createDeveloperRooms()
  const adjudicatorToken = 'fixture-moderator'
  const playerAgentToken = 'fixture-ai-player'
  const stopped: string[] = []
  const api = await startApi({ profile: createFixtureProfile(true), developer: rooms, adjudicatorToken,
    playerAgentToken, onRoomStarted: (room, seats) => rooms.start(room, seats),
    onRoomEnded: room => { stopped.push(room); rooms.status(room, 'stopped') } })
  t.after(api.close)
  const { roomId, cookie } = await api.member('/api/rooms', '开发者入口测试')
  const url = `${api.base}/api/developer/rooms/${roomId}`
  assert.equal((await fetch(url, { headers: { Origin: 'https://unrelated.invalid' } })).status, 403)
  const [differentHost] = await once(get(url, { headers: { Host: 'unrelated.invalid' } }), 'response')
  assert.equal(differentHost.statusCode, 404)
  differentHost.resume()
  assert.equal((await fetch(url, { method: 'POST' })).status, 405)
  assert.equal((await fetch(url + '/end', { method: 'POST' })).status, 409)
  assert.equal((await (await fetch(url)).json() as DeveloperRoomView).grimoire, null)
  assert((await api.command(roomId, cookie, 'ready', { type: 'room.ready', ready: true })).ok)
  assert((await api.command(roomId, cookie, 'start', { type: 'room.start' })).ok)
  const judge = `${api.base}/internal/rooms/${roomId}/adjudicator`
  const adjudicated = await fetch(`${judge}/commands`, { method: 'POST', headers: { ...json, Authorization: `Bearer ${adjudicatorToken}` },
    body: JSON.stringify({ requestId: 'ruling', epoch: 0, action: { type: 'rule.adjudicate', windowId: 'setup',
      ruling: { mode: 'normal', reason: '完成测试', sources: ['_1'], tools: [] } } }) })
  assert((await adjudicated.json() as Receipt).ok)
  rooms.record(roomId, { type: 'botc-developer', event: { actor: 2, event: 'session_input', decisionId: 'test', windowId: 'test',
    at: new Date().toISOString(), details: {}, content: { kind: 'input', text: '仅开发者可见的会话', truncated: false } } })
  const response = await fetch(`${url}?actor=2`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const selected = await response.json() as DeveloperRoomView
  assert.deepEqual(selected.grimoire, { memo: '裁定专属测试材料' })
  assert.deepEqual(selected.agents.map(agent => agent.actor), ['moderator', 2, 3])
  assert.match(JSON.stringify(selected.agents), /仅开发者可见的会话/)
  const defaultView = await (await fetch(url)).text()
  assert.doesNotMatch(defaultView, /仅开发者可见的会话/)
  assert.doesNotMatch(JSON.stringify(await api.view(roomId, cookie)), /grimoire|仅开发者可见的会话|裁定专属测试材料/)
  const { roomId: another } = await api.member('/api/rooms', '独立房间')
  assert.doesNotMatch(await (await fetch(`${api.base}/api/developer/rooms/${another}?actor=2`)).text(), /仅开发者可见的会话/)
  const active = stream(api.base, roomId, cookie)
  t.after(() => active.socket.terminate())
  await until(() => active.frames.at(-1)?.phase === 'playing')
  assert.equal((await fetch(url + '/end', { method: 'POST', headers: { Origin: 'https://unrelated.invalid' } })).status, 403)
  assert.equal((await fetch(url + '/end')).status, 405)
  assert.equal((await fetch(url + '/end', { method: 'POST' })).status, 200)
  assert.equal((await fetch(url + '/end', { method: 'POST' })).status, 200)
  assert.deepEqual(stopped, [roomId])
  await until(() => active.frames.at(-1)?.phase === 'ended')
  const player = active.frames.at(-1)
  assert.deepEqual(player?.rule?.windows, [])
  assert(player?.rule?.events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'game-stopped'))
  assert(!player?.rule?.events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'game-over'))
  assert.deepEqual(await api.command(roomId, cookie, 'later', { type: 'chat.public', text: '对局后的发送' }),
    { ok: false, code: 'WRONG_PHASE', requestId: 'later' })
  const ended = await (await fetch(`${url}?actor=2`)).json() as DeveloperRoomView
  assert.equal(ended.phase, 'ended')
  assert.equal(ended.worker, 'stopped')
  assert.deepEqual(ended.grimoire, selected.grimoire)
  assert.deepEqual(ended.agents[1]?.events, selected.agents[1]?.events)
})

test('两席各自收取房间投影，第三席替身行动，私聊与重连保留正确历史', async t => {
  let viewAi: (() => TableView | null) | undefined
  const api = await startApi({
    attachAi(options) {
      assert.equal(options.seat, 3)
      viewAi = options.tableView
      return createSimulatedPlayer(options)
    },
  })
  t.after(api.close)
  const { roomId, cookie: host } = await api.member('/api/rooms', '晓')
  const { cookie: guest } = await api.member(`/api/rooms/${roomId}/join`, '黎')
  const path = `/api/rooms/${roomId}`
  const first = stream(api.base, roomId, host)
  const second = stream(api.base, roomId, guest)
  await until(() => first.frames.length > 0 && second.frames.length > 0)
  assert.equal(first.frames[0]?.viewer, 1)
  assert.equal(second.frames[0]?.viewer, 2)
  assert.equal((await fetch(api.base + path + '/view')).status, 401)
  assert.equal((await fetch(`${api.base}/api/developer/rooms/${roomId}`)).status, 404)
  assert.equal((await fetch(`${api.base}/internal/rooms/${roomId}/adjudicator/view`)).status, 404)
  assert.equal((await fetch(`${api.base}/internal/rooms/${roomId}/player-agents/3/view`)).status, 404)
  assert.equal((await api.post(path + '/join', { name: '重连' }, host)).status, 200)

  async function command(cookie: string, requestId: string, action: TableAction) {
    return api.command(roomId, cookie, requestId, action)
  }
  const start = { type: 'room.start' } as const
  const ready = { type: 'room.ready', ready: true } as const
  assert.deepEqual(await command(guest, 'guest-start', start), { ok: false, code: 'NOT_ALLOWED', requestId: 'guest-start' })
  assert.deepEqual(await command(host, 'start', start), { ok: false, code: 'NOT_READY', requestId: 'start' })
  assert.equal((await command(host, 'ready', ready)).ok, true)
  assert.equal((await command(guest, 'ready', ready)).ok, true)
  assert.equal((await command(host, 'start', start)).ok, true)
  await until(() => hasPhase(first.frames.at(-1), 'opening') === true && hasPhase(second.frames.at(-1), 'opening') === true)
  assert.equal(first.frames.at(-1)?.members[2]?.controller, 'ai')
  assert.match(JSON.stringify(first.frames.at(-1)), /测试身份 1/)
  assert.doesNotMatch(JSON.stringify(first.frames.at(-1)), /测试身份 [23]|opening-3|grimoire/)
  assert.match(JSON.stringify(second.frames.at(-1)), /测试身份 2/)
  assert.doesNotMatch(JSON.stringify(second.frames.at(-1)), /测试身份 [13]|opening-1|opening-3|grimoire/)

  assert.deepEqual(await command(guest, 'foreign-choice', chooseOpening),
    { ok: false, requestId: 'foreign-choice', code: 'NOT_ALLOWED' })
  const injected = await api.post(path + '/commands', {
    actor: 3, requestId: 'forged', epoch: 0, action: { type: 'rule.choose', windowId: 'opening-3', candidateId: 'confirm' },
  }, host)
  assert.equal((await injected.json() as Receipt).ok, false)
  const attempts = await Promise.all([
    command(host, 'opening', chooseOpening),
    command(host, 'opening', chooseOpening),
  ])
  assert.deepEqual(attempts.map(item => item.ok && item.replayed).sort(), [false, true])
  assert.deepEqual(await command(host, 'opening', { type: 'chat.public', text: '复用已接受的编号' }),
    { ok: false, requestId: 'opening', code: 'REQUEST_CONFLICT' })
  await until(() => hasPhase(first.frames.at(-1), 'discussion') === true && hasPhase(second.frames.at(-1), 'discussion') === true)
  assert.equal(first.frames.at(-1)?.rule?.events.filter(({ data }) => data.type === 'rule.choice').length, 1)

  assert.equal((await command(host, 'pub', { type: 'chat.public', text: '公开线索' })).ok, true)
  assert.equal((await command(host, 'premature', { type: 'chat.private', seat: 2, text: '不能提前发送' })).ok, false)
  assert.equal((await command(host, 'invite', { type: 'chat.invite', seat: 2 })).ok, true)
  assert.equal((await command(guest, 'reply', { type: 'chat.reply', seat: 1, accept: true })).ok, true)
  assert.equal((await command(host, 'private', { type: 'chat.private', seat: 2, text: '两席私密线索' })).ok, true)
  const hasChat = (view?: TableView) => view?.events.some(item => item.kind === 'chat.private' && item.text === '两席私密线索')
  await until(() => hasChat(first.frames.at(-1)) === true && hasChat(second.frames.at(-1)) === true)
  assert.deepEqual(viewAi?.()?.events.map(event => event.kind), ['chat.public'])
  assert.equal((await command(host, 'leave', { type: 'chat.leave', seat: 2 })).ok, true)
  assert.equal((await command(host, 'after-leave', { type: 'chat.private', seat: 2, text: '不能退出后发送' })).ok, false)

  second.socket.close()
  await once(second.socket, 'close')
  const reconnected = stream(api.base, roomId, guest)
  await until(() => reconnected.frames.length > 0)
  assert.deepEqual(reconnected.frames[0], await api.view(roomId, guest))
  assert.equal(hasChat(reconnected.frames[0]), true)
  assert.equal((await command(guest, 'discussion', { type: 'rule.choose', windowId: 'discussion-2', candidateId: 'confirm' })).ok, true)
  await until(() => hasPhase(first.frames.at(-1), 'ended') === true && hasPhase(reconnected.frames.at(-1), 'ended') === true)
})

test('同一空席并发只分配一次，房间会话隔离，时钟在无请求时推进过期窗口', async t => {
  let time = 10_000
  let alarm: (() => void) | null = null
  const api = await startApi({
    now: () => time,
    schedule(run) {
      alarm = run
      return () => { if (alarm === run) alarm = null }
    },
    profile: { ...createFixtureProfile(), seats: [1, 2, 3] },
  })
  t.after(api.close)
  const one = await api.member('/api/rooms', '甲')
  const two = await api.member('/api/rooms', '另一桌')
  const join = `/api/rooms/${one.roomId}/join`
  await api.member(join, '乙')
  const claims = await Promise.all([api.post(join, { name: '丙' }), api.post(join, { name: '丁' })])
  assert.deepEqual(claims.map(response => response.status).sort(), [201, 409])
  assert.equal((await fetch(`${api.base}/api/rooms/${two.roomId}/view`, { headers: { Cookie: one.cookie } })).status, 401)
  const wrongOrigin = await fetch(api.base + '/api/rooms', {
    method: 'POST', headers: { ...json, Origin: 'http://example.test' }, body: JSON.stringify({ name: '外部页面' }),
  })
  assert.equal(wrongOrigin.status, 403)

  const isolated = stream(api.base, two.roomId, two.cookie)
  await until(() => isolated.frames.length > 0)
  assert.equal((await api.command(two.roomId, two.cookie, 'ready', { type: 'room.ready', ready: true })).ok, true)
  assert.equal((await api.command(two.roomId, two.cookie, 'start', { type: 'room.start' })).ok, true)
  await until(() => hasPhase(isolated.frames.at(-1), 'opening') === true)
  const onTime = alarm as (() => void) | null
  assert(onTime)
  time += 30_000
  onTime()
  await until(() => hasPhase(isolated.frames.at(-1), 'discussion') === true)
  const view = isolated.frames.at(-1)
  assert.equal(view?.rule?.windows.length, 0)
  const choice = view?.rule?.events.find(({ data }) => data.type === 'rule.choice')?.data
  assert(choice?.type === 'rule.choice' && choice.candidateId === null)
  assert.equal((await api.command(two.roomId, two.cookie, 'too-late', chooseOpening)).ok, false)
  assert.equal((await api.view(one.roomId, one.cookie)).phase, 'lobby')
})

test('独立裁定入口只向受权主持开放当前资料，裁定一次后玩家收到各自身份并行动', async t => {
  const adjudicatorToken = 'fixture-token'
  const api = await startApi({
    profile: createFixtureProfile(true),
    adjudicatorToken,
    attachAi: createSimulatedPlayer,
  })
  t.after(api.close)
  const headers = { Authorization: `Bearer ${adjudicatorToken}` }
  const { roomId, cookie: host } = await api.member('/api/rooms', '甲')
  const { cookie: guest } = await api.member(`/api/rooms/${roomId}/join`, '乙')
  const internal = `${api.base}/internal/rooms/${roomId}/adjudicator`
  const player = `/api/rooms/${roomId}`
  assert.equal((await fetch(`${internal}/view`, { headers: { Cookie: host } })).status, 401)
  assert.equal((await fetch(`${internal}/view`, { headers: { Authorization: 'Bearer invalid-token' } })).status, 401)
  assert.equal((await fetch(`${internal}/view`, { headers })).status, 409)

  const ready = { type: 'room.ready', ready: true } as const
  assert.equal((await api.command(roomId, host, 'ready', ready)).ok, true)
  assert.equal((await api.command(roomId, guest, 'ready', ready)).ok, true)
  assert.equal((await api.command(roomId, host, 'start', { type: 'room.start' })).ok, true)
  const first = stream(api.base, roomId, host)
  const second = stream(api.base, roomId, guest)
  await until(() => first.frames.length > 0 && second.frames.length > 0)
  for (const frame of [first.frames[0], second.frames[0]]) {
    assert.deepEqual(frame?.rule?.windows, [])
    assert.deepEqual(frame?.rule?.events, [])
    assert.equal(frame?.rule?.grimoire, undefined)
  }

  const available = await fetch(`${internal}/view`, { headers })
  assert.equal(available.status, 200)
  assert.equal(available.headers.get('cache-control'), 'no-store')
  const view = await available.json() as RuleView
  assert.equal(view.viewer, 'moderator')
  assert.equal(view.windows[0]?.adjudication?.hook, 'setup')
  assert.deepEqual(view.windows[0]?.adjudication?.sources, ['_1'])
  assert.deepEqual(view.grimoire, { memo: '裁定专属测试材料' })
  const ruling = {
    requestId: 'setup', epoch: view.epoch,
    action: {
      type: 'rule.adjudicate', windowId: 'setup',
      ruling: { mode: 'normal', reason: '完成测试配置', sources: ['_1'], tools: [] },
    },
  }

  const rejectedPlayer = await api.post(`${player}/commands`, ruling, host)
  assert.deepEqual(await rejectedPlayer.json(), { ok: false, code: 'INVALID_COMMAND', requestId: '' })

  async function adjudicate(body: unknown, authorization = headers): Promise<Response> {
    return fetch(`${internal}/commands`, {
      method: 'POST', headers: { ...json, ...authorization }, body: JSON.stringify(body),
    })
  }
  assert.equal((await adjudicate(ruling, { Authorization: 'Bearer invalid-token' })).status, 401)
  const stale = await adjudicate({ ...ruling, epoch: view.epoch + 1 })
  assert.deepEqual(await stale.json(), { ok: false, code: 'STALE_CONTROL', requestId: 'setup' })
  const incorrect = await adjudicate({
    ...ruling, action: { ...ruling.action, ruling: { ...ruling.action.ruling, sources: ['_2'] } },
  })
  assert.deepEqual(await incorrect.json(), { ok: false, code: 'NOT_ALLOWED', requestId: 'setup' })

  const submitted = await Promise.all([adjudicate(ruling), adjudicate(ruling)])
  const receipts = await Promise.all(submitted.map(response => response.json() as Promise<Receipt>))
  assert.deepEqual(receipts.map(item => item.ok && item.replayed).sort(), [false, true])
  await until(() => hasPhase(first.frames.at(-1), 'opening') === true && hasPhase(second.frames.at(-1), 'opening') === true)
  assert.match(JSON.stringify(first.frames.at(-1)), /测试身份 1/)
  assert.doesNotMatch(JSON.stringify(first.frames), /测试身份 [23]|grimoire|裁定专属测试材料/)
  assert.match(JSON.stringify(second.frames.at(-1)), /测试身份 2/)
  assert.doesNotMatch(JSON.stringify(second.frames), /测试身份 [13]|grimoire|裁定专属测试材料/)

  const finishedView = await (await fetch(`${internal}/view`, { headers })).json() as RuleView
  assert.deepEqual(finishedView.windows, [])
  assert.equal(finishedView.grimoire, undefined)
  const oldWindow = await adjudicate({ ...ruling, requestId: 'outdated-setup' })
  assert.deepEqual(await oldWindow.json(), { ok: false, code: 'NOT_ALLOWED', requestId: 'outdated-setup' })
  assert.equal((await api.command(roomId, host, 'opening', chooseOpening)).ok, true)
  await until(() => hasPhase(first.frames.at(-1), 'discussion') === true && hasPhase(second.frames.at(-1), 'discussion') === true)
})

test('外部玩家只接管 AI 席位，以房间时钟校验本席行动和重复提交', async t => {
  const playerToken = 'test-player-token'
  const adjudicatorToken = 'test-adjudicator-token'
  assert.throws(() => createTableApi({
    profile: createFixtureProfile(), adjudicatorToken, playerAgentToken: adjudicatorToken,
  }), /凭据必须不同/)
  let time = 10_000
  const api = await startApi({
    now: () => time, playerAgentToken: playerToken, adjudicatorToken,
    attachAi: () => assert.fail('外部控制开启时不应启动内置替身'),
  })
  t.after(api.close)
  const player = { Authorization: `Bearer ${playerToken}` }
  const adjudicator = { Authorization: `Bearer ${adjudicatorToken}` }
  const { roomId, cookie: host } = await api.member('/api/rooms', '房主')
  const { cookie: guest } = await api.member(`/api/rooms/${roomId}/join`, '另一位玩家')
  const internal = `${api.base}/internal/rooms/${roomId}`
  const agent = `${internal}/player-agents/3`
  assert.equal((await fetch(`${agent}/view`, { headers: { Cookie: host } })).status, 401)
  assert.equal((await fetch(`${agent}/view`, { headers: adjudicator })).status, 401)
  assert.equal((await fetch(`${internal}/adjudicator/view`, { headers: player })).status, 401)
  const waiting = await fetch(`${agent}/view`, { headers: player })
  assert.equal(waiting.status, 409)
  assert.equal((await waiting.json() as { code: string }).code, 'ROOM_NOT_STARTED')

  const ready = { type: 'room.ready', ready: true } as const
  const start = { type: 'room.start' } as const
  assert.equal((await api.command(roomId, host, 'ready', ready)).ok, true)
  assert.equal((await api.command(roomId, guest, 'ready', ready)).ok, true)
  assert.equal((await api.command(roomId, host, 'start', start)).ok, true)
  assert.equal((await fetch(`${internal}/player-agents/1/view`, { headers: player })).status, 403)
  assert.equal((await fetch(`${internal}/player-agents/8/view`, { headers: player })).status, 403)
  const available = await fetch(`${agent}/view`, { headers: player })
  assert.equal(available.status, 200)
  assert.equal(available.headers.get('cache-control'), 'no-store')
  const view = await available.json() as TableView
  assert.equal(view.viewer, 3)
  assert.equal(view.rule?.viewer, 3)
  assert.equal(view.rule.windows[0]?.id, 'opening-3')
  assert.match(JSON.stringify(view), /测试身份 3/)
  assert.doesNotMatch(JSON.stringify(view), /测试身份 [12]|opening-1|grimoire/)

  const choice = { type: 'rule.choose', windowId: 'opening-3', candidateId: 'confirm' } as const
  const command = { requestId: 'ai-choice', epoch: view.epoch, action: choice }
  function submit(body: unknown, prefix = agent) {
    return fetch(`${prefix}/commands`, { method: 'POST', headers: { ...json, ...player }, body: JSON.stringify(body) })
  }
  assert.equal((await submit(command, `${internal}/player-agents/1`)).status, 403)
  assert.equal((await submit(command, `${internal}/adjudicator`)).status, 401)
  assert.deepEqual(await (await submit({ ...command, actor: 1 })).json(),
    { ok: false, code: 'INVALID_COMMAND', requestId: '' })
  assert.deepEqual(await (await submit({ ...command, action: { type: 'tick' } })).json(),
    { ok: false, code: 'NOT_ALLOWED', requestId: command.requestId })
  assert.deepEqual(await (await submit({ ...command, action: chooseOpening })).json(),
    { ok: false, code: 'NOT_ALLOWED', requestId: command.requestId })
  assert.deepEqual(await (await submit({ ...command, epoch: view.epoch + 1 })).json(),
    { ok: false, code: 'STALE_CONTROL', requestId: command.requestId })
  const receipts = await Promise.all([submit(command), submit(command)])
  const results = await Promise.all(receipts.map(response => response.json() as Promise<Receipt>))
  assert.deepEqual(results.map(item => item.ok && item.replayed).sort(), [false, true])
  assert.equal((await api.command(roomId, host, 'opening', chooseOpening)).ok, true)
  assert.equal(hasPhase(await api.view(roomId, guest), 'discussion'), true)

  const later = await api.member('/api/rooms', '另一桌')
  assert.equal((await api.command(later.roomId, later.cookie, 'ready', ready)).ok, true)
  assert.equal((await api.command(later.roomId, later.cookie, 'start', start)).ok, true)
  time += 30_000
  const overdue = await submit(command, `${api.base}/internal/rooms/${later.roomId}/player-agents/3`)
  assert.equal((await overdue.json() as Receipt).ok, false)
  assert.equal(hasPhase(await api.view(later.roomId, later.cookie), 'discussion'), true)
})

test('外部 AI 对话机会只消费一次，公私聊继续遵守房间的受众与双向确认', async t => {
  const playerAgentToken = 'test-conversation-player'
  const adjudicatorToken = 'test-conversation-adjudicator'
  let time = 10_000
  const api = await startApi({ playerAgentToken, adjudicatorToken, now: () => time })
  t.after(api.close)
  const { roomId, cookie: host } = await api.member('/api/rooms', '甲')
  const { cookie: guest } = await api.member(`/api/rooms/${roomId}/join`, '乙')
  const ready = { type: 'room.ready', ready: true } as const
  for (const cookie of [host, guest]) assert((await api.command(roomId, cookie, 'ready', ready)).ok)
  assert((await api.command(roomId, host, 'start', { type: 'room.start' })).ok)
  const endpoint = `${api.base}/internal/rooms/${roomId}/player-agents/3`
  const headers = { Authorization: `Bearer ${playerAgentToken}` }
  async function aiView() {
    const res = await fetch(`${endpoint}/view`, { headers })
    assert.equal(res.status, 200)
    return await res.json() as TableView
  }
  async function submit(requestId: string, opportunityId: string, action: TableAction, epoch = 0): Promise<Receipt> {
    const res = await fetch(`${endpoint}/social-commands`, {
      method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify({ requestId, epoch, opportunityId, action }),
    })
    assert.equal(res.status, 200)
    return await res.json() as Receipt
  }
  assert.equal((await aiView()).agentConversation, undefined)
  const unauthorised = await fetch(`${endpoint}/social-commands`, {
    method: 'POST', headers: { Cookie: host, Authorization: `Bearer ${adjudicatorToken}` },
  })
  assert.equal(unauthorised.status, 401)

  assert((await api.command(roomId, host, 'pub-first', { type: 'chat.public', text: '第一条讨论' })).ok)
  const first = (await aiView()).agentConversation
  assert(first)
  assert.deepEqual(first.actions, [{ type: 'chat.public' }, { type: 'chat.invite', seat: 1 }])
  const hostView = await api.view(roomId, host)
  assert.equal(hostView.agentConversation, undefined)
  assert.equal(hostView.members[2]?.privateChatAvailable, true)

  assert((await api.command(roomId, host, 'pub-next', { type: 'chat.public', text: '新的讨论' })).ok)
  const next = (await aiView()).agentConversation
  assert(next)
  assert.notEqual(first.id, next.id)
  const answer = { type: 'chat.public', text: '公开回应' } as const
  assert.deepEqual(await submit('superseded', first.id, answer),
    { ok: false, requestId: 'superseded', code: 'NOT_ALLOWED' })
  assert.deepEqual(await submit('stale', next.id, answer, 1),
    { ok: false, requestId: 'stale', code: 'STALE_CONTROL' })
  assert.deepEqual(await submit('premature-ai', next.id, { type: 'chat.private', seat: 1, text: '不能提前发送' }),
    { ok: false, requestId: 'premature-ai', code: 'NOT_ALLOWED' })
  assert.deepEqual(await submit('foreign-invite', next.id, { type: 'chat.invite', seat: 2 }),
    { ok: false, requestId: 'foreign-invite', code: 'NOT_ALLOWED' })

  const replies = await Promise.all([submit('answer', next.id, answer), submit('answer', next.id, answer)])
  assert.deepEqual(replies.map(receipt => receipt.ok && receipt.replayed).sort(), [false, true])
  assert.deepEqual(await submit('answer', next.id, { ...answer, text: '改写原包' }),
    { ok: false, requestId: 'answer', code: 'REQUEST_CONFLICT' })
  assert.equal((await aiView()).agentConversation, undefined)
  assert.equal((await api.view(roomId, guest)).events.filter(event => event.kind === 'chat.public' && event.from === 3).length, 1)

  assert((await api.command(roomId, host, 'invite-ai', { type: 'chat.invite', seat: 3 })).ok)
  const invitation = (await aiView()).agentConversation
  assert(invitation)
  assert.deepEqual(invitation.actions, [{ type: 'chat.reply', seat: 1 }])
  assert((await submit('accept', invitation.id, { type: 'chat.reply', accept: true, seat: 1 })).ok)
  assert.equal((await aiView()).agentConversation, undefined)
  assert((await api.command(roomId, host, 'private-ai', { type: 'chat.private', seat: 3, text: '私聊给 AI' })).ok)
  const privateResponse = (await aiView()).agentConversation
  assert(privateResponse)
  assert.deepEqual(privateResponse.actions, [{ type: 'chat.private', seat: 1 }])
  assert((await submit('private-answer', privateResponse.id, { type: 'chat.private', seat: 1, text: 'AI 私聊回复' })).ok)
  assert.equal((await api.view(roomId, host)).events.filter(event => event.kind === 'chat.private').length, 2)
  const outsider = await api.view(roomId, guest)
  assert(outsider.events.every(event => event.kind === 'chat.public'))
  assert.deepEqual(outsider.privateChat, { incomingInvites: [], outgoingInvites: [], connectedPeers: [] })
  const hostRoute = await fetch(`${api.base}/internal/rooms/${roomId}/adjudicator/view`, {
    headers: { Authorization: `Bearer ${adjudicatorToken}` },
  })
  assert.doesNotMatch(JSON.stringify(await hostRoute.json()), /私聊给 AI|AI 私聊回复/)

  assert((await api.command(roomId, host, 'expire-trigger', { type: 'chat.public', text: '等待过期' })).ok)
  const expired = (await aiView()).agentConversation
  assert(expired)
  time = expired.expiresAt
  assert.deepEqual(await submit('expired', expired.id, answer), { ok: false, requestId: 'expired', code: 'EXPIRED' })
  assert.equal((await aiView()).agentConversation, undefined)

  assert((await api.command(roomId, host, 'phase-trigger', { type: 'chat.public', text: '讨论即将结束' })).ok)
  const duringDay = (await aiView()).agentConversation
  assert(duringDay)
  assert((await api.command(roomId, guest, 'finish', {
    type: 'rule.choose', windowId: 'discussion-2', candidateId: 'confirm',
  })).ok)
  assert.deepEqual(await submit('after-end', duringDay.id, answer),
    { ok: false, requestId: 'after-end', code: 'NOT_ALLOWED' })
  assert.equal((await aiView()).agentConversation, undefined)
  assert.equal((await api.view(roomId, host)).members[2]?.privateChatAvailable, undefined)
})

test('多人桌每条真人公聊只轮到一名 AI，AI 自己的消息不再触发模型机会', async t => {
  const playerAgentToken = 'test-rotating-player'
  const api = await startApi({ playerAgentToken })
  t.after(api.close)
  const { roomId, cookie: host } = await api.member('/api/rooms', '独立玩家')
  assert((await api.command(roomId, host, 'ready', { type: 'room.ready', ready: true })).ok)
  assert((await api.command(roomId, host, 'start', { type: 'room.start' })).ok)
  const path = (seat: number) => `${api.base}/internal/rooms/${roomId}/player-agents/${seat}`
  const headers = { Authorization: `Bearer ${playerAgentToken}` }
  async function opportunity(seat: number) {
    const view = await fetch(path(seat) + '/view', { headers })
    return ((await view.json()) as TableView).agentConversation
  }
  assert((await api.command(roomId, host, 'first', { type: 'chat.public', text: '第一次交流' })).ok)
  const first = await opportunity(2)
  assert(first)
  assert.equal(await opportunity(3), undefined)
  const submit = await fetch(path(2) + '/social-commands', {
    method: 'POST', headers: { ...json, ...headers },
    body: JSON.stringify({ requestId: 'second-seat', epoch: 0, opportunityId: first.id, action: { type: 'chat.public', text: '二号回应' } }),
  })
  assert.equal((await submit.json() as Receipt).ok, true)
  assert.equal(await opportunity(2), undefined)
  assert.equal(await opportunity(3), undefined)

  assert((await api.command(roomId, host, 'second', { type: 'chat.public', text: '第二次交流' })).ok)
  assert.equal(await opportunity(2), undefined)
  assert(await opportunity(3))
})

test('公开主持只从公开事件源读取，私聊和裁定材料不会改变其视图', async t => {
  const adjudicatorToken = 'fixture-private-host'
  const playerAgentToken = 'fixture-player'
  const publicHostToken = 'fixture-public-host'
  assert.throws(() => createTableApi({
    profile: createFixtureProfile(), adjudicatorToken, publicHostToken: adjudicatorToken,
  }), /公开主持凭据必须独立/)
  const api = await startApi({ profile: createFixtureProfile(true), publicHostToken, adjudicatorToken, playerAgentToken })
  t.after(api.close)
  const { roomId, cookie: host } = await api.member('/api/rooms', '甲')
  const { cookie: guest } = await api.member(`/api/rooms/${roomId}/join`, '乙')
  const internal = `${api.base}/internal/rooms/${roomId}`
  const openView = `${internal}/public-host/view`
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` })
  const publicAuthorization = auth(publicHostToken)
  async function publicView(): Promise<PublicHostView> {
    const response = await fetch(openView, { headers: publicAuthorization })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return await response.json() as PublicHostView
  }

  assert.equal((await publicView()).phase, 'lobby')
  assert.equal((await fetch(openView, { headers: { Cookie: host } })).status, 401)
  assert.equal((await fetch(openView, { headers: auth(adjudicatorToken) })).status, 401)
  assert.equal((await fetch(openView, { headers: auth(playerAgentToken) })).status, 401)
  assert.equal((await fetch(openView, { method: 'POST', headers: publicAuthorization })).status, 405)
  assert.equal((await fetch(`${internal}/adjudicator/view`, { headers: publicAuthorization })).status, 401)
  assert.equal((await fetch(`${internal}/player-agents/3/view`, { headers: publicAuthorization })).status, 401)

  const ready = { type: 'room.ready', ready: true } as const
  for (const cookie of [host, guest]) assert((await api.command(roomId, cookie, 'ready', ready)).ok)
  assert((await api.command(roomId, host, 'start', { type: 'room.start' })).ok)
  assert.deepEqual((await publicView()).rule, { cursor: 0, events: [] })
  const setup = await fetch(`${internal}/adjudicator/commands`, {
    method: 'POST', headers: { ...json, ...auth(adjudicatorToken) },
    body: JSON.stringify({
      requestId: 'setup', epoch: 0, action: {
        type: 'rule.adjudicate', windowId: 'setup',
        ruling: { mode: 'normal', reason: '测试秘密规则材料', sources: ['_1'], tools: [] },
      },
    }),
  })
  assert.equal((await setup.json() as Receipt).ok, true)
  const before = await publicView()
  assert.equal(before.rule.cursor, 1)
  assert.doesNotMatch(JSON.stringify(before), /测试身份|开局私有|测试秘密规则材料|grimoire|opening-/)

  assert((await api.command(roomId, host, 'invite', { type: 'chat.invite', seat: 2 })).ok)
  assert((await api.command(roomId, guest, 'accept', { type: 'chat.reply', seat: 1, accept: true })).ok)
  assert((await api.command(roomId, host, 'private-message', { type: 'chat.private', seat: 2, text: '第三方不可见' })).ok)
  assert((await api.command(roomId, host, 'private-choice', chooseOpening)).ok)
  assert.deepEqual(await publicView(), before)

  assert((await api.command(roomId, guest, 'public-message', { type: 'chat.public', text: '公开讨论' })).ok)
  assert.deepEqual((await publicView()).messages.map(event => event.text), ['公开讨论'])
})

test('全 AI 白天每个阶段提供有限私聊触发，复用双向同意且旁观隔离', async t => {
  const playerAgentToken = 'test-all-ai-player'
  const api = await startApi({ playerAgentToken })
  t.after(api.close)
  const roomId = api.startAllAiRoom('全 AI 试局')
  const path = (seat: number) => `${api.base}/internal/rooms/${roomId}/player-agents/${seat}`
  const headers = { Authorization: `Bearer ${playerAgentToken}` }
  async function view(seat: number): Promise<TableView> {
    const response = await fetch(path(seat) + '/view', { headers })
    assert.equal(response.status, 200)
    return await response.json() as TableView
  }
  async function social(seat: number, opportunityId: string, action: TableAction, requestId: string): Promise<Receipt> {
    const response = await fetch(path(seat) + '/social-commands', {
      method: 'POST', headers: { ...json, ...headers },
      body: JSON.stringify({ requestId, epoch: 0, opportunityId, action }),
    })
    return await response.json() as Receipt
  }
  const first = await view(1)
  assert.equal(first.phase, 'playing')
  assert.equal(first.members.every(member => member.controller === 'ai'), true)
  assert(first.agentConversation, '开局后先给首个 AI 一次白天机会')
  assert.equal((await view(2)).agentConversation, undefined, '同一时刻只给一个 AI 机会')
  assert.deepEqual(first.agentConversation.actions.slice(0, 2), [{ type: 'chat.public' }, { type: 'chat.invite', seat: 2 }])

  assert((await social(1, first.agentConversation.id, { type: 'chat.invite', seat: 3 }, 'invite')).ok)
  const invited = (await view(3)).agentConversation
  assert(invited)
  assert.deepEqual(invited.actions, [{ type: 'chat.reply', seat: 1 }])
  assert.equal((await social(3, invited.id, { type: 'chat.private', seat: 1, text: '还没同意不能私聊' }, 'premature')).ok, false)
  assert((await social(3, invited.id, { type: 'chat.reply', seat: 1, accept: true }, 'accept')).ok)

  const sender = (await view(1)).agentConversation
  assert(sender)
  assert.deepEqual(sender.actions, [{ type: 'chat.private', seat: 3 }])
  assert((await social(1, sender.id, { type: 'chat.private', seat: 3, text: '只给三号的线索' }, 'secret')).ok)
  const receiver = (await view(3)).agentConversation
  assert(receiver)
  assert.deepEqual(receiver.actions, [{ type: 'chat.private', seat: 1 }])
  assert.equal((await social(3, receiver.id, { type: 'chat.private', seat: 1, text: '收到，我去核对' }, 'reply')).ok, true)

  const third = await view(2)
  assert(third.events.every(event => event.kind !== 'chat.private' && event.kind !== 'chat.reply'))
  assert.doesNotMatch(JSON.stringify(third), /只给三号的线索|收到，我去核对/)
  assert.match(JSON.stringify(await view(1)), /只给三号的线索/)
  assert.match(JSON.stringify(await view(3)), /只给三号的线索/)
  let offers = 0
  let speaker = 1
  let opportunity: TableView['agentConversation']
  for (;;) {
    let owner: number | undefined
    for (const id of [1, 2, 3]) {
      const candidate = (await view(id)).agentConversation
      if (candidate) { owner = id; opportunity = candidate; break }
    }
    if (!opportunity || owner === undefined) break
    const action = opportunity.actions[0]
    if (!action) break
    const sent: TableAction = action.type === 'chat.private'
      ? { type: 'chat.private', seat: action.seat, text: `第 ${offers + 1} 轮补充` }
      : action.type === 'chat.reply'
        ? { type: 'chat.reply', seat: action.seat, accept: true }
        : { type: 'chat.public', text: `第 ${offers + 1} 轮公开` }
    const receipt = await social(owner, opportunity.id, sent, `round-${offers + 1}`)
    assert.equal(receipt.ok, true, JSON.stringify(receipt))
    speaker = owner
    offers += 1
    assert(offers <= 16, '每个白天阶段的对话机会应有限')
    if (offers > 3) break
  }
  assert(offers >= 2)
  assert(offers >= 2)
  const after = await Promise.all([1, 2, 3].map(id => view(id)))
  assert(after.every(item => item.agentConversation === undefined), '达到上限后不再派发对话机会')
  assert.equal(JSON.stringify(after[1]).includes('第 1 轮补充'), false, '第三方仍看不到私聊')
  assert.match(JSON.stringify(after[0]), /第 1 轮补充/)
  assert.match(JSON.stringify(after[2]), /第 1 轮补充/)
})

test('全 AI 社交不会因拒绝或机会过期卡死，邀请过期后清理并继续有限轮转', async t => {
  const playerAgentToken = 'test-ai-rotation'
  let time = 10_000
  const { RuleMatch } = await import('../../../packages/engine/src/rule-match.ts')
  const { parseScriptJson } = await import('../../../packages/script-format/src/index.ts')
  const parsed = parseScriptJson('["_1","_2","_3"]')
  assert(parsed.ok)
  const seats = [1, 2, 3]
  const binding = { moduleId: 'fixture.rotation', version: '1' }
  const module = {
    binding, roleIds: ['_1', '_2', '_3'], assess: () => ({ outcome: 'covered' as const }),
    initialize: (_: unknown, now: number) => ({
      state: null,
      windows: [{ id: 'day-window', actor: 1, expiresAt: now + 3_600_000, candidates: [{ id: 'wait', label: '等待' }] }],
      events: [{ audience: 'public' as const, data: { type: 'rule.effect' as const, kind: 'phase', data: { phase: 'day', day: 1 } } }],
    }),
    resolve: () => ({ state: null, windows: [], events: [] }),
  }
  const profile = {
    title: '全 AI 轮转测试', seats,
    start(now: number) {
      const result = RuleMatch.start({ script: parsed.document, seats, binding, module }, now)
      return result.ok ? result.match : null
    },
  }
  const api2 = createTableApi({ profile, playerAgentToken, now: () => time })
  api2.server.listen(0, '127.0.0.1')
  t.after(api2.close)
  await once(api2.server, 'listening')
  const port = (api2.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`
  const roomId = api2.startAllAiRoom('轮转测试')
  const headers = { Authorization: `Bearer ${playerAgentToken}`, 'Content-Type': 'application/json' }
  const view = async (seat: number) => await (await fetch(`${base}/internal/rooms/${roomId}/player-agents/${seat}/view`, { headers })).json() as TableView
  const social = async (seat: number, opportunityId: string, action: TableAction, requestId: string): Promise<Receipt> =>
    await (await fetch(`${base}/internal/rooms/${roomId}/player-agents/${seat}/social-commands`, { method: 'POST', headers,
      body: JSON.stringify({ requestId, epoch: 0, opportunityId, action }) })).json() as Receipt
  const holder = async () => {
    for (const seat of seats) {
      const opportunity = (await view(seat)).agentConversation
      if (opportunity) return { seat, opportunity }
    }
    return undefined
  }

  const first = await holder()
  assert(first)
  assert.equal(first.seat, 1)
  assert((await social(1, first.opportunity.id, { type: 'chat.invite', seat: 2 }, 'invite-1')).ok)
  const invitation = (await view(2)).agentConversation
  assert(invitation)
  assert.deepEqual(invitation.actions, [{ type: 'chat.reply', seat: 1 }])
  assert((await social(2, invitation.id, { type: 'chat.reply', seat: 1, accept: false }, 'decline')).ok)
  assert.equal((await view(2)).agentConversation, undefined, '被拒绝后不再等待无效回应')
  assert.deepEqual((await view(2)).privateChat, { incomingInvites: [], outgoingInvites: [], connectedPeers: [] },
    '被拒绝的邀请不留在任何一方的私聊状态里')

  const second = await holder()
  assert(second, '拒绝后应给下一席有限机会')
  assert.equal(second.seat, 3, '按轮转顺序轮到第三席')

  // 第三席沉默超过机会期限，挂起的机会应清掉并轮到下一席。
  time += 46_000
  const afterExpiry = await holder()
  assert(afterExpiry, '机会过期后应继续派发给下一席')
  assert.notEqual(afterExpiry.seat, 3)

  // 发出邀请后对方一直沉默超过期限：邀请和回应机会都应清掉，并继续轮转。
  const invited = invitedSeat(afterExpiry.seat)
  assert((await social(afterExpiry.seat, afterExpiry.opportunity.id, { type: 'chat.invite', seat: invited }, 'invite-2')).ok)
  assert((await view(invited)).privateChat.incomingInvites.includes(afterExpiry.seat))
  time += 46_000
  const afterInviteExpiry = await holder()
  assert(afterInviteExpiry, '邀请过期后仍应有限轮转')
  const peerView = await view(invited)
  assert.deepEqual(peerView.privateChat.incomingInvites, [], '过期邀请不再挂起')
  assert.equal(peerView.agentConversation?.actions.some(action => action.type === 'chat.reply'), false)
  assert.equal((await view(afterExpiry.seat)).privateChat.outgoingInvites.includes(invited), false)
  assert((await view(1)).rule?.windows.length === 1, '社交过期不影响规则窗口')
})

function invitedSeat(seat: number): number {
  return seat === 2 ? 3 : 2
}
