import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { WebSocket } from 'ws'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { ScriptCatalogResponse } from '../../../packages/contracts/src/catalog.ts'
import type { TableAction, TableView } from '../../../packages/contracts/src/table.ts'
import { createTableApi } from '../src/table-api.ts'
import { createDeveloperRooms } from '../src/developer-room.ts'
import type { DeveloperRoomView } from '../../../packages/contracts/src/developer.ts'
import { createFixtureProfile } from './fixture.ts'
import { loadScriptRegistry } from '../src/script-registry.ts'
import type { ScriptRegistry } from '../src/script-registry.ts'
import type { RoomProfileSelection } from '../src/script-registry.ts'
import { readLocalTableProfile } from '../src/profile-local.ts'

const json = { 'Content-Type': 'application/json' }
const scriptDir = fileURLToPath(new URL('../../../data/script', import.meta.url))
const ruleFile = fileURLToPath(new URL('../../../data/rule/roles.json', import.meta.url))

async function openApi() {
  const baseScripts = await loadScriptRegistry(scriptDir, ruleFile, '#暗流涌动', 8)
  // 测试用固定种子确定抽牌，复用正式规则与目录，不改生产随机行为。
  const scripts: ScriptRegistry = {
    ...baseScripts,
    async profileFor(scriptId, playerCount, hostSeated, aiSeats): Promise<RoomProfileSelection> {
      const entry = baseScripts.entries.find(item => item.id === scriptId)
      if (!entry) throw new Error('未找到剧本目录条目')
      const profile = await readLocalTableProfile(fileURLToPath(new URL(`../../../data/script/${encodeURIComponent(scriptId + '.json')}`, import.meta.url)), ruleFile, {
        players: String(playerCount), seed: '9',
      })
      const humanSeats = Array.from({ length: playerCount }, (_, index) => index + 1).filter(seat => !aiSeats.includes(seat))
      return {
        profile, hostSeated,
        setup: { scriptId: entry.id, scriptName: entry.name, playerCount, aiSeats: [...aiSeats], hostSeated },
        humanSeats, aiSeats: [...aiSeats],
      }
    },
  }
  const api = createTableApi({ profile: createFixtureProfile(), scripts })
  api.server.listen(0, '127.0.0.1')
  await once(api.server, 'listening')
  const base = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`
  assert(api.close)
  return { api, base }
}

async function post(base: string, path: string, body: unknown, cookie = '') {
  return fetch(base + path, { method: 'POST', headers: { ...json, Cookie: cookie }, body: JSON.stringify(body) })
}

async function session(base: string, roomId: string, name: string, role?: 'player' | 'spectator') {
  const response = await post(base, `/api/rooms/${roomId}/join`, { name, ...(role ? { role } : {}) })
  return response
}

async function view(base: string, roomId: string, cookie: string): Promise<TableView> {
  const response = await fetch(`${base}/api/rooms/${roomId}/view`, { headers: { Cookie: cookie } })
  assert.equal(response.status, 200)
  return await response.json() as TableView
}

async function command(base: string, roomId: string, cookie: string, requestId: string, action: TableAction, epoch = 0): Promise<Receipt> {
  const response = await post(base, `/api/rooms/${roomId}/commands`, { requestId, epoch, action }, cookie)
  assert.equal(response.status, 200)
  return await response.json() as Receipt
}

test('目录只列已有标准 JSON，返回可开局人数、角色和夜序，缺失规则明确标注', async t => {
  const { api, base } = await openApi()
  t.after(api.close)
  const response = await fetch(base + '/api/scripts')
  assert.equal(response.status, 200)
  const result = await response.json() as ScriptCatalogResponse
  const names = result.scripts.map(script => script.name)
  assert(names.includes('暗流涌动') && names.includes('黯月初升') && names.includes('梦殒春宵'))
  const tb = result.scripts.find(script => script.name === '暗流涌动')!
  assert(tb.availableCounts.includes(5) && tb.availableCounts.includes(8))
  assert.equal(tb.roles.length, tb.roleCount)
  assert(tb.roles.every(role => role.name && role.team && role.teamId && Array.isArray(role.reminders)))
  assert(tb.nightOrder.firstNight.some(item => item.roleId === '1_17'))
  assert(tb.nightOrder.otherNight.some(item => item.roleId === '1_17'))
  const custom = result.scripts.find(script => script.name === '瓦釜雷鸣')
  assert(custom)
  assert.equal(custom.available, false)
  assert.match(custom.issue ?? '', /规则|定义|角色/)
  assert.doesNotMatch(JSON.stringify(result), /grimoire|actualLineup|secret/i)
})

test('开局前房主可调整设置；有其他人入席后拒绝改座，开局后拒绝配置', async t => {
  const { api, base } = await openApi()
  t.after(api.close)
  const created = await post(base, '/api/rooms', { name: '房主甲', setup: { scriptId: '#暗流涌动', playerCount: 5, aiSeats: [5] } })
  assert.equal(created.status, 201)
  const { roomId } = await created.json() as { roomId: string }
  const hostCookie = created.headers.get('set-cookie')!.split(';', 1)[0]!
  // 房主独自在房间时可调整剧本、人数与 AI 席位
  const changed = await command(base, roomId, hostCookie, 'configure-ok', {
    type: 'room.configure', setup: { scriptId: '#黯月初升', playerCount: 6, aiSeats: [4, 5, 6] },
  })
  assert.equal(changed.ok, true)
  assert.deepEqual(await command(base, roomId, hostCookie, 'configure-ok', {
    type: 'room.configure', setup: { scriptId: '#黯月初升', playerCount: 6, aiSeats: [4, 5, 6] },
  }), { ok: true, requestId: 'configure-ok', replayed: true })
  assert.deepEqual(await command(base, roomId, hostCookie, 'configure-ok', {
    type: 'room.configure', setup: { scriptId: '#暗流涌动', playerCount: 5, aiSeats: [5] },
  }), { ok: false, requestId: 'configure-ok', code: 'REQUEST_CONFLICT' })
  const viewAfter = await view(base, roomId, hostCookie)
  assert.equal(viewAfter.setup?.scriptName, '黯月初升')
  assert.equal(viewAfter.setup?.playerCount, 6)
  assert.deepEqual(viewAfter.setup?.aiSeats, [4, 5, 6])
  assert.equal(viewAfter.members.filter(m => m.controller === 'ai').length, 3)
  // 有非房主真人入席后拒绝重排席位，防止连接被改绑
  await session(base, roomId, '二号玩家')
  const blocked = await command(base, roomId, hostCookie, 'configure-blocked', {
    type: 'room.configure', setup: { scriptId: '#暗流涌动', playerCount: 5, aiSeats: [5] },
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'WRONG_PHASE')
})

test('开桌按剧本、人数和 AI 席位配置；房主不入席时只管理开局，旁观者只读公开投影', async t => {
  const { api, base } = await openApi()
  t.after(api.close)
  const created = await post(base, '/api/rooms', {
    name: '房主甲', hostSeated: false,
    setup: { scriptId: '#暗流涌动', playerCount: 5, aiSeats: [4, 5] },
  })
  assert.equal(created.status, 201)
  const { roomId } = await created.json() as { roomId: string }
  const hostCookie = created.headers.get('set-cookie')!.split(';', 1)[0]!
  const host = await view(base, roomId, hostCookie)
  assert.equal(host.access?.role, 'host')
  assert.equal(host.access?.seat, null)
  assert.equal(host.access?.isHost, true)
  assert.equal(host.access?.canStart, true)
  assert.equal(host.access?.canAct, false)
  assert.equal(host.host, null)
  assert.equal(host.members.filter(member => member.controller === 'human').length, 0)
  assert.equal(host.members.filter(member => member.controller === 'ai').length, 2)
  assert.equal(host.setup?.scriptName, '暗流涌动')
  assert.equal(host.setup?.playerCount, 5)
  assert.deepEqual(host.setup?.aiSeats, [4, 5])
  assert.equal(host.spectators?.[0]?.host, true)
  const joined = await session(base, roomId, '玩家一')
  assert.equal(joined.status, 201)
  const playerCookie = joined.headers.get('set-cookie')!.split(';', 1)[0]!
  const spectatorResponse = await session(base, roomId, '旁观者', 'spectator')
  assert.equal(spectatorResponse.status, 201)
  const spectatorCookie = spectatorResponse.headers.get('set-cookie')!.split(';', 1)[0]!
  const spectator = await view(base, roomId, spectatorCookie)
  assert.equal(spectator.access?.role, 'spectator')
  assert.equal(spectator.access?.seat, null)
  assert.equal(spectator.access?.canChatPublic, false)
  assert.equal(spectator.spectators?.some(person => person.name === '旁观者'), true)
  assert.equal(spectator.materials?.identity, undefined)
  // 旁观者不能提交任何动作；房主不能代替席位发言；其他玩家也不能替别人准备
  assert.deepEqual(await command(base, roomId, spectatorCookie, 'spectator-chat', { type: 'chat.public', text: '旁听发言' }),
    { ok: false, code: 'NOT_ALLOWED', requestId: 'spectator-chat' })
  assert.equal((await command(base, roomId, hostCookie, 'host-chat', { type: 'chat.public', text: '房主代发' })).ok, false)
  assert.equal((await command(base, roomId, playerCookie, 'configure-player', {
    type: 'room.configure', setup: { scriptId: '#暗流涌动', playerCount: 5, aiSeats: [1, 5] },
  })).ok, false)
  // 开局前需要配置中的全部真人席入席并准备；旁观者不占位。
  assert.equal((await command(base, roomId, hostCookie, 'start-early', { type: 'room.start' })).ok, false)
  const second = await session(base, roomId, '玩家二')
  const third = await session(base, roomId, '玩家三')
  const cookie2 = second.headers.get('set-cookie')!.split(';', 1)[0]!
  const cookie3 = third.headers.get('set-cookie')!.split(';', 1)[0]!
  for (const cookie of [playerCookie, cookie2, cookie3]) {
    assert.equal((await command(base, roomId, cookie, `ready-${cookie.slice(-6)}`, { type: 'room.ready', ready: true })).ok, true)
  }
  assert.equal((await command(base, roomId, hostCookie, 'start', { type: 'room.start' })).ok, true)
  const started = await view(base, roomId, hostCookie)
  assert.equal(started.phase, 'playing')
  assert.equal(started.access?.canAct, false)
  assert.equal(started.access?.canChatPublic, false)
  assert.equal(started.materials?.identity, undefined)
  assert.equal(started.rule?.windows.length, 0)
  assert(started.publicRule?.events.length !== undefined)
  // 旁观者对局中只拿公开投影，不能发言
  const spectatorDuring = await view(base, roomId, spectatorCookie)
  assert.equal(spectatorDuring.access?.canChatPublic, false)
  assert.equal(spectatorDuring.materials?.identity, undefined)
  assert.doesNotMatch(JSON.stringify(spectatorDuring), /grimoire|adjudication/)
  assert.equal((await command(base, roomId, spectatorCookie, 'spectator-after-start', { type: 'chat.public', text: '旁观插话' })).ok, false)
  // 当前随机开局可能处在夜间、白天私聊或其他阶段；不在该用例里假设公聊阶段。
  // 公开投影始终只含公开规则，不含本席私有资料。
  const spectatorAfter = await view(base, roomId, spectatorCookie)
  const hostAfter = await view(base, roomId, hostCookie)
  assert(spectatorAfter.publicRule?.events.length !== undefined)
  assert(hostAfter.publicRule?.events.length !== undefined)
  assert.doesNotMatch(JSON.stringify(spectatorAfter), /grimoire|adjudication/)
  assert.doesNotMatch(JSON.stringify(hostAfter), /grimoire|adjudication/)
})

test('确定性全真人桌推进到合法公聊窗口；旁观者与未入席房主只读公开事件', async t => {
  const { api, base } = await openApi()
  t.after(api.close)
  const created = await post(base, '/api/rooms', {
    name: '全真人房主', hostSeated: false,
    setup: { scriptId: '#暗流涌动', playerCount: 5, aiSeats: [] },
  })
  assert.equal(created.status, 201)
  const { roomId } = await created.json() as { roomId: string }
  const hostCookie = created.headers.get('set-cookie')!.split(';', 1)[0]!
  const cookies: Record<number, string> = {}
  for (let index = 1; index <= 5; index++) {
    const response = await session(base, roomId, `玩家${index}`)
    assert.equal(response.status, 201)
    const cookie = response.headers.get('set-cookie')!.split(';', 1)[0]!
    cookies[index] = cookie
    assert.equal((await command(base, roomId, cookie, `ready-${index}`, { type: 'room.ready', ready: true })).ok, true)
  }
  const spectatorResponse = await session(base, roomId, '旁观者', 'spectator')
  const spectatorCookie = spectatorResponse.headers.get('set-cookie')!.split(';', 1)[0]!
  assert.equal((await command(base, roomId, hostCookie, 'start', { type: 'room.start' })).ok, true)
  // 固定种子 #暗流涌动 5 人：开局进入白天私聊；由本局真人依次准备进入公聊，再进入公聊轮询。
  let current = await view(base, roomId, cookies[1]!)
  if (current.day?.stage === 'private') {
    for (let index = 1; index <= 5; index++) {
      assert.equal((await command(base, roomId, cookies[index]!, `ready-private-${index}`, { type: 'chat.ready', stage: 'private', ready: true })).ok, true)
    }
    current = await view(base, roomId, cookies[1]!)
  }
  assert.equal(current.day?.stage, 'poll')
  for (let seat = 1; seat <= 5; seat++) {
    const viewNow = await view(base, roomId, cookies[seat]!)
    assert.equal(viewNow.day?.stage, 'poll')
    assert.equal(viewNow.day?.speechTurn?.seat, seat)
    const receipt = await command(base, roomId, cookies[seat]!, `poll-${seat}`, seat === 1
      ? { type: 'chat.public', text: '公开说一句' }
      : { type: 'speech.skip' })
    assert.equal(receipt.ok, true)
  }
  const all = await view(base, roomId, cookies[1]!)
  if (all.day?.stage === 'poll' || all.day?.stage === 'free' || !all.day) {
    const one = await view(base, roomId, cookies[1]!)
    const spectatorAfter = await view(base, roomId, spectatorCookie)
    const hostAfter = await view(base, roomId, hostCookie)
    assert(one.events.some(event => event.kind === 'chat.public' && event.text === '公开说一句'))
    assert(spectatorAfter.events.some(event => event.kind === 'chat.public' && event.text === '公开说一句'))
    assert(hostAfter.events.some(event => event.kind === 'chat.public' && event.text === '公开说一句'))
    assert.deepEqual(await command(base, roomId, spectatorCookie, 'spectator-public', { type: 'chat.public', text: '旁观插话' }),
      { ok: false, code: 'NOT_ALLOWED', requestId: 'spectator-public' })
  }
})

test('玩家准备后房主开局；旁观者持续只见公开投影，私聊和真实身份不泄漏', async t => {
  const { api, base } = await openApi()
  t.after(api.close)
  const created = await post(base, '/api/rooms', {
    name: '玩家甲', hostSeated: true, setup: { scriptId: '#暗流涌动', playerCount: 5, aiSeats: [4, 5] },
  })
  assert.equal(created.status, 201)
  const { roomId } = await created.json() as { roomId: string }
  const hostCookie = created.headers.get('set-cookie')!.split(';', 1)[0]!
  const host = await view(base, roomId, hostCookie)
  assert.equal(host.access?.role, 'host')
  assert.equal(host.access?.seat, 1)
  const joined2 = await session(base, roomId, '玩家乙')
  const joined3 = await session(base, roomId, '玩家丙')
  const cookie2 = joined2.headers.get('set-cookie')!.split(';', 1)[0]!
  const cookie3 = joined3.headers.get('set-cookie')!.split(';', 1)[0]!
  for (const cookie of [hostCookie, cookie2, cookie3]) {
    assert.equal((await command(base, roomId, cookie, `ready-${cookie.slice(-6)}`, { type: 'room.ready', ready: true })).ok, true)
  }
  assert.equal((await command(base, roomId, hostCookie, 'start', { type: 'room.start' })).ok, true)
  const spectatorResponse = await session(base, roomId, '旁观者', 'spectator')
  assert.equal(spectatorResponse.status, 201, '对局开始后仍可旁观')
  const spectatorCookie = spectatorResponse.headers.get('set-cookie')!.split(';', 1)[0]!
  const spectator = await view(base, roomId, spectatorCookie)
  assert.equal(spectator.phase, 'playing')
  assert.equal(spectator.access?.canAct, false)
  assert.equal(spectator.materials?.identity, undefined)
  assert(spectator.publicRule?.events.length !== undefined)
  assert.doesNotMatch(JSON.stringify(spectator), /grimoire|adjudication|owner|hand|secret/i)
  // 旁观者 WS 同样推送公开投影
  const socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/rooms/${roomId}/stream`, { headers: { Cookie: spectatorCookie, Origin: base } })
  t.after(() => socket.terminate())
  const frames = await new Promise<TableView[]>((resolve, reject) => {
    const list: TableView[] = []
    socket.on('message', data => { list.push(JSON.parse(data.toString()) as TableView); resolve(list) })
    socket.on('error', reject)
  })
  assert.equal(frames[0]?.access?.role, 'spectator')
  assert.equal(frames[0]?.materials?.identity, undefined)
})


test('开发者只读接口的剧本名与角色名来自该房间自己的权威配置，不沿用启动 profile', async t => {
  // 用一个固定三席测试 profile 启动服务（标题与角色名均与正式剧本无关）。
  const baseScripts = await loadScriptRegistry(scriptDir, ruleFile, '#暗流涌动', 8)
  const scripts: ScriptRegistry = {
    ...baseScripts,
    async profileFor(scriptId, playerCount, hostSeated, aiSeats): Promise<RoomProfileSelection> {
      const entry = baseScripts.entries.find(item => item.id === scriptId)!
      const profile = await readLocalTableProfile(fileURLToPath(new URL(`../../../data/script/${encodeURIComponent(scriptId + '.json')}`, import.meta.url)), ruleFile, {
        players: String(playerCount), seed: '9',
      })
      const humanSeats = Array.from({ length: playerCount }, (_, index) => index + 1).filter(seat => !aiSeats.includes(seat))
      return {
        profile, hostSeated,
        setup: { scriptId: entry.id, scriptName: entry.name, playerCount, aiSeats: [...aiSeats], hostSeated },
        humanSeats, aiSeats: [...aiSeats],
      }
    },
  }
  const rooms = createDeveloperRooms()
  const api = createTableApi({
    profile: createFixtureProfile(), scripts, developer: rooms,
    onRoomStarted: (room, seats) => rooms.start(room, seats),
  })
  api.server.listen(0, '127.0.0.1')
  await once(api.server, 'listening')
  t.after(api.close)
  const base = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`
  const created = await post(base, '/api/rooms', { name: '房主', setup: { scriptId: '#黯月初升', playerCount: 7, aiSeats: [2, 3, 4, 5, 6, 7] } })
  assert.equal(created.status, 201)
  const cookie = created.headers.get('set-cookie')!.split(';', 1)[0]!
  const { roomId } = await created.json() as { roomId: string }
  const url = `${base}/api/developer/rooms/${roomId}`
  const before = await (await fetch(url)).json() as DeveloperRoomView
  assert.equal(before.title, '黯月初升', '标头使用房间剧本，而不是启动 profile 的三席测试标题')
  const known = Object.values(before.roleNames ?? {})
  assert(known.includes('法官'), '房间配置的角色名表包含黯月初升角色')
  assert.equal(known.includes('测试身份 1'), false, '不是启动 profile 的角色名')
  assert.equal(known.includes('贞洁者'), false, '不含另一剧本的独有角色')
  // 普通玩家视图同样来自房间 profile（对照，不读取启动 profile 的标题）。
  const playerView = await fetch(`${base}/api/rooms/${roomId}/view`, { headers: { Cookie: cookie } })
  assert.equal((await playerView.json() as TableView).title, '黯月初升')
})
