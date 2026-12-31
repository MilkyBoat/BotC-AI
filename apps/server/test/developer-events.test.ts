import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import type { DeveloperRoomView } from '../../../packages/contracts/src/developer.ts'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { TableAction, TableView } from '../../../packages/contracts/src/table.ts'
import { createDeveloperRooms } from '../src/developer-room.ts'
import { createTableApi } from '../src/table-api.ts'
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
  async function command(roomId: string, cookie: string, requestId: string, action: TableAction): Promise<Receipt> {
    const response = await post(`/api/rooms/${roomId}/commands`, { requestId, epoch: 0, action }, cookie)
    assert.equal(response.status, 200)
    return await response.json() as Receipt
  }
  async function view(roomId: string, cookie: string): Promise<TableView> {
    const response = await fetch(`${base}/api/rooms/${roomId}/view`, { headers: { Cookie: cookie } })
    assert.equal(response.status, 200)
    return await response.json() as TableView
  }
  return { ...api, base, post, member, command, view }
}

test('开发者只读接口原样转发全部房间事件与规则事件，游标稳定且不进入普通视图', async t => {
  const rooms = createDeveloperRooms()
  const api = await startApi({ developer: rooms, onRoomStarted: (room, seats) => rooms.start(room, seats) })
  t.after(api.close)
  const { roomId, cookie } = await api.member('/api/rooms', '开发者事件')
  const url = `${api.base}/api/developer/rooms/${roomId}`
  // 大厅状态就应返回两个只读数组（可以为空）。
  const lobby = await (await fetch(url)).json() as DeveloperRoomView
  assert.deepEqual(lobby.roomEvents, [], '大厅无房间事件')
  assert.deepEqual(lobby.ruleEvents, [], '未开局无规则事件')
  const second = await api.member(`/api/rooms/${roomId}/join`, '乙')
  const third = await api.member(`/api/rooms/${roomId}/join`, '丙')
  for (const seat of [cookie, second.cookie, third.cookie]) assert((await api.command(roomId, seat, `ready-${seat.slice(-4)}`, { type: 'room.ready', ready: true })).ok)
  assert((await api.command(roomId, cookie, 'start', { type: 'room.start' })).ok)
  // 开局后真人发一条公聊：普通玩家视图能看到，开发接口原样看到且带时间与受众。
  assert((await api.command(roomId, cookie, 'say', { type: 'chat.public', text: '真人已确认发言' })).ok)
  // 两席私聊只给这两席，但开发接口为排查可见全部已确认记录（保留受众）。
  assert((await api.command(roomId, cookie, 'dm', { type: 'chat.private', seat: 2, text: '只给两席的悄悄话' })).ok)
  const started = await (await fetch(url)).json() as DeveloperRoomView
  const chat = started.roomEvents?.find(event => event.kind === 'chat.public')
  assert(chat, '开发接口包含真人公聊')
  assert.equal(chat.from, 1)
  assert.equal(chat.audience, 'public')
  assert.equal(typeof chat.cursor, 'number')
  assert.equal(typeof (chat as { at?: unknown }).at, 'number', '公聊带服务端写入时间')
  // 规则事件保留引擎原受众：席位私有事件带席位，公开事件为 public；游标为引擎内稳定序号。
  const ruleEvents = started.ruleEvents ?? []
  assert(ruleEvents.length > 0, '开局后有权威规则事件')
  assert.deepEqual(ruleEvents.map(event => event.cursor), ruleEvents.map((_, index) => index + 1))
  const privateIdentity = ruleEvents.find(event => event.data.type === 'rule.effect' && event.data.kind === 'identity')
  assert(privateIdentity && privateIdentity.data.type === 'rule.effect')
  assert.deepEqual(privateIdentity.audience, [1], '私有身份保留原受众')
  const publicPhase = ruleEvents.find(event => event.data.type === 'rule.effect' && event.data.kind === 'phase')
  assert(publicPhase && publicPhase.data.type === 'rule.effect')
  assert.equal(publicPhase.audience, 'public')
  assert.equal('at' in (privateIdentity as object), false, '规则效果不补抓取时间')
  // 再次请求游标不变（不是按抓取顺序重排）。
  const again = await (await fetch(url)).json() as DeveloperRoomView
  assert.equal(again.roomEvents?.find(event => event.kind === 'chat.public')?.cursor, chat.cursor)
  assert.deepEqual(again.ruleEvents?.map(event => event.cursor), ruleEvents.map(event => event.cursor))
  // 普通玩家、公开主持视图不含这些开发者字段。
  const player = await api.view(roomId, cookie)
  assert.equal('roomEvents' in player, false)
  assert.equal('ruleEvents' in player, false)
  // 私聊只进入开发只读记录，不进入第三席普通视图；同一消息在开发接口只出现一次。
  assert.equal((await api.view(roomId, third.cookie)).events.some(event => event.kind === 'chat.private'), false)
  const settled = await (await fetch(url)).json() as DeveloperRoomView
  const dms = settled.roomEvents?.filter(event => event.kind === 'chat.private') ?? []
  assert.equal(dms.length, 1, '私聊只记录一次')
  assert.deepEqual(dms[0]?.audience, [1, 2])
  assert.equal(dms[0]?.kind === 'chat.private' && dms[0].from, 1)
  assert.equal(dms[0]?.kind === 'chat.private' && dms[0].to, 2)
  assert.equal(dms[0]?.kind === 'chat.private' && dms[0].text, '只给两席的悄悄话')
  assert.deepEqual(
    settled.roomEvents?.filter(event => event.kind === 'chat.public').map(event => event.text),
    ['真人已确认发言'],
    '公聊只出现一次',
  )
})

test('开发接口只在本机环回且显式开启时返回事件；没有开发者模式返回 404', async t => {
  const api = await startApi()
  t.after(api.close)
  const { roomId } = await api.member('/api/rooms', '未开启')
  const response = await fetch(`${api.base}/api/developer/rooms/${roomId}`)
  assert.equal(response.status, 404)
  await response.body?.cancel()
})

test('开发者一键导出只在本机显式开启时可用，保留已有归档目录权限并生成可读回放', async t => {
  const { mkdtemp, readFile, stat, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'botc-developer-export-'))
  const { chmod } = await import('node:fs/promises')
  await chmod(root, 0o755)
  t.after(() => rm(root, { recursive: true, force: true }))
  const rooms = createDeveloperRooms()
  const api = await startApi({
    developer: rooms, developerArchiveRoot: root,
    onRoomStarted: (room, seats) => rooms.start(room, seats),
  })
  t.after(api.close)
  const { roomId, cookie } = await api.member('/api/rooms', '导出对局')
  const url = `${api.base}/api/developer/rooms/${roomId}/export`
  assert.equal((await fetch(url, { method: 'POST', headers: { Origin: 'https://unrelated.invalid' } })).status, 403)
  assert.equal((await fetch(url)).status, 405)
  assert.equal((await api.command(roomId, cookie, 'ready', { type: 'room.ready', ready: true })).ok, true)
  assert.equal((await api.command(roomId, cookie, 'start', { type: 'room.start' })).ok, true)
  const before = await (await fetch(`${api.base}/api/developer/rooms/${roomId}`)).json() as DeveloperRoomView
  assert.equal((await api.command(roomId, cookie, 'say-1', { type: 'chat.public', text: '第一条已确认发言' })).ok, true)
  assert.equal((await api.command(roomId, cookie, 'dm', { type: 'chat.private', seat: 2, text: '只给两席的私聊' })).ok, true)
  assert.equal((await api.command(roomId, cookie, 'say-2', { type: 'chat.public', text: '最后一条已确认发言' })).ok, true)
  const response = await fetch(url, { method: 'POST' })
  assert.equal(response.status, 200)
  const exported = await response.json() as { ok: boolean; directory: string; replayPath: string; files: string[]; counts: { roomEvents: number; ruleEvents: number } }
  assert.equal(exported.ok, true)
  assert.equal((await stat(root)).mode & 0o777, 0o755, '不修改已有自定义归档根目录的权限')
  assert.equal((await stat(exported.directory)).mode & 0o777, 0o700)
  for (const file of exported.files) assert.equal((await stat(join(exported.directory, file))).mode & 0o777, 0o600, file)
  const frames = (await readFile(join(exported.directory, 'views-and-events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { poll: number; syntheticBoundary?: string; viewers: Record<string, { newEvents: { channel: string; data: Record<string, unknown> }[] }> })
  assert.equal(frames[0]?.syntheticBoundary, 'record-write-not-viewer-receipt')
  assert.equal(frames.at(-1)?.syntheticBoundary, 'export-snapshot-not-received-events')
  assert.equal(frames[1]?.viewers.publicHost?.newEvents.length, 1, '首帧快照不覆盖事件')
  assert.ok(frames.some(frame => Object.values(frame.viewers).some(view => view.newEvents.some(event => event.data.text === '最后一条已确认发言'))), '末帧快照不覆盖最后事件')
  const replay = await readFile(exported.replayPath, 'utf8')
  assert.match(replay, /第一条已确认发言/)
  assert.match(replay, /最后一条已确认发言/)
  assert.match(replay, /只给两席的私聊/)
  assert.match(replay, /记录边界/)
  const after = await (await fetch(`${api.base}/api/developer/rooms/${roomId}`)).json() as DeveloperRoomView
  assert.equal(after.phase, before.phase, '导出不改变对局阶段')
  assert.deepEqual(after.roomEvents?.length, (before.roomEvents ?? []).length + 3, '导出只读，不写回房间')
  assert.deepEqual(after.ruleEvents?.length, (before.ruleEvents ?? []).length, '导出不写规则事件')
  // 结束后的房间仍可手动导出已确认记录。
  assert.equal((await fetch(`${api.base}/api/developer/rooms/${roomId}/end`, { method: 'POST' })).status, 200)
  const endedExport = await fetch(url, { method: 'POST' })
  assert.equal(endedExport.status, 200)
  const ended = await endedExport.json() as { replayPath: string }
  assert.match(await readFile(ended.replayPath, 'utf8'), /第一条已确认发言/)
  const noDeveloper = await startApi({ developerArchiveRoot: root })
  t.after(noDeveloper.close)
  const other = await noDeveloper.member('/api/rooms', '无开发者')
  assert.equal((await fetch(`${noDeveloper.base}/api/developer/rooms/${other.roomId}/export`, { method: 'POST' })).status, 404)
})
