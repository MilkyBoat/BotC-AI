import assert from 'node:assert/strict'
import test from 'node:test'
import { TableRoom } from '../src/table.ts'
import type { TableProfile } from '../src/table.ts'
import { RuleMatch } from '../../engine/src/rule-match.ts'
import type { RuleModule, RuleTransition } from '../../engine/src/rule-module.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'

const script = parseScriptJson('["_1","_2","_3","_4","_5"]')
assert(script.ok)
const seats = [1, 2, 3, 4, 5]
const binding = { moduleId: 'fixture.host-spectator', version: '1' }
const module: RuleModule<null> = {
  binding, roleIds: ['_1', '_2', '_3', '_4', '_5'], assess: () => ({ outcome: 'covered' }),
  initialize(_s, now): RuleTransition<null> {
    return { state: null, windows: [], events: [{ audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1, publicStartsAt: now + 600_000, discussionEndsAt: now + 1_200_000, nominationsEndsAt: now + 1_200_000 } } }] }
  },
  resolve: () => ({ state: null, windows: [], events: [] }),
  daySummary: () => ({ publicAlive: [1, 2, 3, 4, 5], nominators: [], pendingExecution: null }),
}
const profile: TableProfile = {
  title: '墙角桌', seats,
  start(at) {
    const result = RuleMatch.start({ script: script.document, seats, binding, module }, at)
    return result.ok ? result.match : null
  },
}

test('房主不入席只管理开局；旁观者不占席位且只拿公开投影', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '房主', profile, false, {
    hostName: '房主', hostSeated: false, humanSeats: [1, 2, 3, 4], aiSeats: [5],
    setup: { scriptId: 's', scriptName: '剧本', playerCount: 5, aiSeats: [5], hostSeated: false },
  })
  const host = room.hostView(now)
  assert.equal(host.access?.seat, null)
  assert.equal(host.access?.isHost, true)
  assert.equal(host.access?.canStart, true)
  assert.equal(host.host, null)
  assert.deepEqual(host.members.map(m => m.seat), [5])
  assert.equal(host.spectators?.[0]?.host, true)
  assert.equal(host.rule?.windows.length, 0)
  // 未入席房主不能代替席位发言或行动
  assert.equal(room.hostCommand({ requestId: 'chat', epoch: 0, action: { type: 'chat.public', text: '代发' } }, now).ok, false)
  assert.deepEqual(room.dispatch({ kind: 'spectator' }, { requestId: 'spec-chat', epoch: 0, action: { type: 'chat.public', text: '旁观插话' } }, now),
    { ok: false, requestId: 'spec-chat', code: 'NOT_ALLOWED' })
  // 旁观者任意阶段可加入，不占游玩席位
  const spectator = room.joinSpectator('旁观甲')
  assert(spectator)
  assert(room.hostCommand({ requestId: 'start-early', epoch: 0, action: { type: 'room.start' } }, now).ok === false)
  // 房主不入席时全部席位可分配；按配置 5 号为 AI、1～4 号为真人。
  for (const [seat, name] of [[1, '玩家1'], [2, '玩家2'], [3, '玩家3'], [4, '玩家4']] as const) {
    assert.equal(room.join(name), seat)
  }
  for (const seat of [1, 2, 3, 4]) {
    assert(room.command(seat, { requestId: `ready-${seat}`, epoch: 0, action: { type: 'room.ready', ready: true } }, now).ok)
  }
  assert.equal(room.hostCommand({ requestId: 'start', epoch: 0, action: { type: 'room.start' } }, now).ok, true)
  const hostPlaying = room.hostView(now)
  assert.equal(hostPlaying.phase, 'playing')
  assert.equal(hostPlaying.access?.canAct, false)
  assert.equal(hostPlaying.rule?.events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'phase'), true)
  assert.equal(room.spectatorView(spectator, now).access?.canChatPublic, false)
  // 旁观者不能操作，也看不到本席材料
  const spectatorView = room.spectatorView(spectator, now)
  assert.equal(spectatorView.materials?.identity, undefined)
  // 玩家公聊进入房间公开事件，旁观者可见；私聊不可见（房间规则入口先拒绝）
  assert.equal(room.command(2, { requestId: 'public', epoch: 0, action: { type: 'chat.public', text: '公开话' } }, now).ok, false)
  // 日间私聊阶段，私聊只给双方，旁观者和其他席位不可见
  assert.equal(room.command(2, { requestId: 'private', epoch: 0, action: { type: 'chat.private', seat: 3, text: '私密话' } }, now).ok, true)
  assert.equal(room.spectatorView(spectator, now).events.some(event => event.kind === 'chat.private'), false)
  assert.equal(room.view(1, now).events.some(event => event.kind === 'chat.private'), false)
  assert.equal(room.view(3, now).events.some(event => event.kind === 'chat.private'), true)
})

test('配置权限与幂等由房间自己维护：只有当前房主身份可配置，同请求不重复解析或重建', async () => {
  let now = 2_000
  const room = new TableRoom('ABCDEF', '房主', profile, false, {
    hostName: '房主', hostSeated: false, humanSeats: [1, 2, 3, 4, 5], aiSeats: [],
    setup: { scriptId: 's1', scriptName: '旧剧本', playerCount: 5, aiSeats: [], hostSeated: false },
  })
  const command = {
    requestId: 'configure-1', epoch: 0,
    action: { type: 'room.configure', setup: { scriptId: 's2', playerCount: 5, aiSeats: [5] } },
  } as const
  let resolves = 0
  const resolve = async () => {
    resolves += 1
    return {
      profile, hostSeated: false,
      setup: { scriptId: 's2', scriptName: '新剧本', playerCount: 5, aiSeats: [5], hostSeated: false },
      humanSeats: [1, 2, 3, 4], aiSeats: [5],
    }
  }
  // 旁观者和未入席的普通玩家不能改配置，甚至不触发目录解析
  assert.equal((await room.configure({ kind: 'spectator' }, command, resolve, now)).ok, false)
  assert.equal((await room.configure({ kind: 'seat', seat: 1 }, command, resolve, now)).ok, false)
  assert.equal(resolves, 0)
  // 房主不入席时，只有 host 身份可配置；若错误地用某个席位身份也不行
  assert.equal((await room.configure({ kind: 'host' }, command, resolve, now)).ok, true)
  assert.equal(resolves, 1)
  assert.equal(room.setup?.scriptId, 's2')
  room.join('玩家一')
  // 同一请求同内容重放直接返回已接受，不再解析剧本/重建房间
  assert.deepEqual(await room.configure({ kind: 'host' }, command, resolve, now),
    { ok: true, requestId: 'configure-1', replayed: true })
  assert.equal(resolves, 1)
  // 同 ID 改内容拒绝冲突（命中重放记录先于其他校验）
  assert.deepEqual(await room.configure({ kind: 'host' }, {
    ...command, action: { type: 'room.configure', setup: { scriptId: 's3', playerCount: 5, aiSeats: [] } },
  }, resolve, now), { ok: false, requestId: 'configure-1', code: 'REQUEST_CONFLICT' })
  // 进入对局/有非房主真人后拒绝新的配置；房主入席时席位 1 是房主，非房主席位不可配置
  const seatedRoom = new TableRoom('ABCDEF', '房主', profile, false, {
    hostName: '房主', hostSeated: true, humanSeats: [1, 2, 3, 4], aiSeats: [5],
    setup: { scriptId: 's1', scriptName: '旧剧本', playerCount: 5, aiSeats: [5], hostSeated: true },
  })
  seatedRoom.join('玩家二')
  assert.equal((await seatedRoom.configure({ kind: 'seat', seat: 2 }, command, resolve, now)).ok, false)
  assert.equal((await seatedRoom.configure({ kind: 'seat', seat: 1 }, command, resolve, now)).ok, false, '其他真人入席后禁止重排配置')
})
