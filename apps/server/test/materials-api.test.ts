import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createRoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import type { TableAction, TableView } from '../../../packages/contracts/src/table.ts'
import type { AdjudicatorMaterials, SeatMaterials } from '../../../packages/contracts/src/materials.ts'
import { createTableApi } from '../src/table-api.ts'
import { readLocalTableProfile } from '../src/profile-local.ts'
import type { TableProfile } from '../../../packages/room/src/table.ts'

const script = fileURLToPath(new URL('../../../data/script/%23梦殒春宵.json', import.meta.url))
const library = fileURLToPath(new URL('../../../data/rule/roles.json', import.meta.url))

async function start(table: '梦殒春宵' | '黯月初升', seed: string) {
  const file = table === '梦殒春宵' ? script : fileURLToPath(new URL('../../../data/script/%23黯月初升.json', import.meta.url))
  const profile = await readLocalTableProfile(file, library, { players: '10', seed })
  const playerAgentToken = 'materials-player'
  const adjudicatorToken = 'materials-adjudicator'
  const publicHostToken = 'materials-host-read'
  const publicHostWriteToken = 'materials-host-write'
  const api = createTableApi({ profile, playerAgentToken, adjudicatorToken, publicHostToken, publicHostWriteToken })
  api.server.listen(0, '127.0.0.1')
  await once(api.server, 'listening')
  const address = api.server.address()
  assert(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const created = await fetch(base + '/api/rooms', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '资料核验' }),
  })
  assert.equal(created.status, 201)
  const { roomId } = await created.json() as { roomId: string }
  const cookie = created.headers.get('set-cookie')!.split(';', 1)[0]!
  for (const action of [{ type: 'room.ready', ready: true }, { type: 'room.start' }] satisfies TableAction[]) {
    const response = await fetch(`${base}/api/rooms/${roomId}/commands`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ requestId: action.type === 'room.ready' ? 'ready' : 'start', epoch: 0, action }),
    })
    assert.equal((await response.json() as { ok: boolean }).ok, true)
  }
  const env = { BOTC_ROOM_URL: base, BOTC_PLAYER_AGENT_TOKEN: playerAgentToken, BOTC_ADJUDICATOR_TOKEN: adjudicatorToken }
  return {
    api, base, roomId, cookie, publicHostToken, publicHostWriteToken,
    judge: createRoomAgentPort({ baseUrl: base, roomId, viewer: 'moderator', token: adjudicatorToken }),
    seat: (viewer: number) => createRoomAgentPort({ baseUrl: base, roomId, viewer, token: playerAgentToken }),
    env,
  }
}

test('梦殒春宵十席：每席只拿公开规则和本席感知身份，裁定者只在活跃窗口拿当次材料', async t => {
  const room = await start('梦殒春宵', '1')
  t.after(room.api.close)
  const judgeView = await room.judge.read()
  assert(judgeView)
  const judge: AdjudicatorMaterials = judgeView.materials as AdjudicatorMaterials
  assert.equal(judge.book.scriptName, '梦殒春宵')
  assert.equal(judge.book.rulesVersion, 'social-deduction-table/5')
  assert.equal(judge.book.roleCards.length, 30)
  assert(judge.book.publicRules.length > 0 && judge.book.winConditions.length > 0)
  // 镜像双子的开局准备是主持静默魔典选择：不是玩家裁定窗口，也不向玩家发材料。
  assert.equal(judge.adjudication, undefined, '静默准备阶段不授权裁定材料')
  assert.equal(judge.strategy?.rulesVersion, 'social-deduction-table/5')
  assert.match(judge.strategy?.roleAdvice.join('\n') ?? '', /终局例外/, '私密说书人按本桌角色池拿到已迁移角色建议')
  assert.match(judge.strategy?.drunkPoison ?? '', /有利于邪恶/)
  assert.match(judge.strategy?.bluffs ?? '', /伪装/, '普通主持选择也能拿到私密伪装策略')
  assert(judgeView.rule.windows.some(window => window.actor === 'moderator' && !window.adjudication),
    '开局应给主持静默准备窗口')
  assert.equal(judgeView.rule.grimoire, undefined, '没有裁定窗口时不向任何人下发魔典')
  assert.doesNotMatch(JSON.stringify(judge.book), /roleId|alive|poisoned|drunken/)

  const hostView = await (await fetch(`${room.base}/api/rooms/${room.roomId}/view`, { headers: { Cookie: room.cookie } })).json() as TableView
  const first: SeatMaterials = hostView.materials!
  assert.equal(first.book.scriptName, '梦殒春宵')
  assert.equal(first.book.roleCards.length, 30)
  assert.doesNotMatch(JSON.stringify(first.book), /roleId|alive|poisoned/)
  assert.equal(first.identity, undefined, '裁定前不下发身份')
  assert.equal(first.strategy?.rulesVersion, 'social-deduction-table/5')
  assert.equal('strategy' in first.book, false, '策略不是公开角色卡字段')
  assert.equal(JSON.stringify(first.strategy).includes('privateAdjudicator'), false, '玩家不接收私密裁定策略')
  assert.equal(JSON.stringify(first.strategy).includes('终局例外'), false, '玩家不接收私密说书人角色建议')
  assert.equal(hostView.rule?.grimoire, undefined)
  const hostResponse = await fetch(`${room.base}/internal/rooms/${room.roomId}/public-host/view`, { headers: { Authorization: `Bearer ${room.publicHostToken}` } })
  assert.equal(hostResponse.status, 200)
  const publicHost = await hostResponse.json() as { strategy?: { instructions?: string[] }; grimoire?: unknown; materials?: unknown }
  assert.match(publicHost.strategy?.instructions?.join('\n') ?? '', /公开 AI 主持人/)
  assert.equal(JSON.stringify(publicHost.strategy).includes('终局例外'), false, '公开主持不接收私密策略')
  assert.equal(JSON.stringify(publicHost.strategy).includes('黑话'), false, '公开主持只接收公开策略段')

  const roleView = await room.seat(2).read()
  assert(roleView)
  const roleMaterials = roleView.materials as SeatMaterials
  assert.equal('strategy' in roleMaterials, true)
  assert.equal(JSON.stringify(roleMaterials.strategy).includes('酒鬼'), false, '玩家策略不注入酒鬼真实身份建议')
  assert.equal(JSON.stringify(roleMaterials.strategy).includes('疯子'), false, '玩家策略不注入疯子真实身份建议')
  assert.equal(JSON.stringify(publicHost).includes('grimoire'), false)

  const others = await Promise.all([2, 3, 4].map(async seat => (await room.seat(seat).read())!))
  for (const snapshot of others) {
    const materials = snapshot.materials as SeatMaterials
    assert.equal(materials.book.scriptName, '梦殒春宵')
    assert.deepEqual(materials.book, first.book)
    assert.equal(materials.identity, undefined)
    assert.doesNotMatch(JSON.stringify(snapshot), /grimoire|adjudication|poisoned|drunken/)
  }
})

test('黯月初升十席：AI 玩家拿到完整的公开规则与角色卡，主机席位不向外部端口开放', async t => {
  const room = await start('黯月初升', '1')
  t.after(room.api.close)
  const before = await room.seat(2).read()
  assert(before)
  const materials = before.materials as SeatMaterials
  assert.equal(materials.book.scriptName, '黯月初升')
  assert.equal(materials.book.rulesVersion, 'social-deduction-table/5')
  assert.equal(materials.book.roleCards.length, 30)
  assert(materials.book.publicRules.some(rule => rule.includes('提名')) && materials.book.winConditions.length > 0)
  assert.equal(materials.identity, undefined)
  assert.doesNotMatch(JSON.stringify(before), /grimoire|adjudication/)
  await assert.rejects(room.seat(1).read(), /HTTP 403/)
})

test('房间按规则声明把公聊按所属白天留给裁定：全桌当天、本席前一天或不下发', async () => {
  const { TableRoom } = await import('../../../packages/room/src/table.ts')
  const { RuleMatch } = await import('../../../packages/engine/src/rule-match.ts')
  const { parseScriptJson } = await import('../../../packages/script-format/src/index.ts')
  const parsed = parseScriptJson('[{"id":"_meta","name":"公开证据测试"},"_1","_2"]')
  assert(parsed.ok)
  const seats = [1, 2]
  const binding = { moduleId: 'fixture.public-speech', version: '1' }
  const book = {
    format: 'table-book/1' as const, scriptName: '公开证据测试', rulesVersion: '1',
    publicRules: ['公开规则'], winConditions: ['公开胜负'], roleCards: [],
  }
  const profile = (windows: (now: number) => unknown[]): TableProfile => ({
    title: '公开证据测试', seats, book,
    start(at: number) {
      const module = {
        binding, roleIds: ['_1', '_2'], assess: () => ({ outcome: 'covered' as const }),
        initialize: (_: unknown, now: number) => ({ state: null, windows: windows(now),
          events: [{ audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } }] }),
        resolve: () => ({ state: null, windows: [], events: [] }),
      }
      const result = RuleMatch.start({ script: parsed.document, seats, binding, module: module as never }, at)
      return result.ok ? result.match : null
    },
  })
  let now = 1_000
  const dayWindow = (now: number, publicSpeech: { scope: 'seat' | 'table'; previousDay?: true } | undefined) => ({
    id: 'w-1', actor: 'moderator', expiresAt: now + 600_000, candidates: [],
    adjudication: {
      seat: 1, roleId: 'fixture', hook: 'day', sources: ['s'], rules: '依据公开话语裁定', reminders: [],
      ...(publicSpeech ? { publicSpeech } : {}),
    },
  })
  const room = new TableRoom('ABCDEF', '公开证据测试', profile(now => [dayWindow(now, { scope: 'table' })]), true)
  assert(room.startAllAi(now))
  const chat = (seat: number, id: string, text: string) => room.command(seat, { requestId: id, epoch: 0,
    action: { type: 'chat.public', text } }, now)
  assert(chat(1, 'c1', '第一天一号猜二号是镇民').ok)
  assert(chat(2, 'c2', '第一天二号跟话').ok)
  const firstDay = room.adjudicatorView(now)?.materials as AdjudicatorMaterials
  assert.deepEqual(firstDay.publicSpeech?.map(item => [item.from, item.text, item.day, item.at]), [
    [1, '第一天一号猜二号是镇民', 1, now], [2, '第一天二号跟话', 1, now],
  ])

  // 其余声明：本席取证只取本席消息，前一天声明不拿当天聊天，无声明不下发。
  const seatRoom = new TableRoom('ABCDEH', '本席公开证据', profile(now => [dayWindow(now, { scope: 'seat' })]), true)
  assert(seatRoom.startAllAi(now))
  assert(seatRoom.command(2, { requestId: 'seat-chat', epoch: 0, action: { type: 'chat.public', text: '二号说话' } }, now).ok)
  const seatMaterials = seatRoom.adjudicatorView(now)?.materials as AdjudicatorMaterials
  assert.deepEqual(seatMaterials.publicSpeech, [], '本席声明不拿其他席位的发言')

  const noneRoom = new TableRoom('ABCDEI', '无声明公开证据', profile(now => [dayWindow(now, undefined)]), true)
  assert(noneRoom.startAllAi(now))
  assert(noneRoom.command(1, { requestId: 'none-chat', epoch: 0, action: { type: 'chat.public', text: '不授权的聊天' } }, now).ok)
  assert.equal((noneRoom.adjudicatorView(now)?.materials as AdjudicatorMaterials).publicSpeech, undefined, '没有声明不授权公聊')

  // 夜晚声明前一日时，不把夜里的聊天当成白天猜测。
  const nightRoom = new TableRoom('ABCDEG', '夜间公开证据', profile(now => [{
    id: 'w-night', actor: 'moderator', expiresAt: now + 600_000, candidates: [],
    adjudication: {
      seat: 1, roleId: 'fixture', hook: 'night', sources: ['s'], rules: '核对白天猜测', reminders: [],
      publicSpeech: { scope: 'seat', previousDay: true },
    },
  }]), true)
  assert(nightRoom.startAllAi(now))
  assert(nightRoom.command(2, { requestId: 'night-chat', epoch: 0, action: { type: 'chat.public', text: '夜里的讨论' } }, now).ok)
  const nightMaterials = nightRoom.adjudicatorView(now)?.materials as AdjudicatorMaterials
  assert.equal(nightMaterials.adjudication?.hook, 'night')
  assert.deepEqual(nightMaterials.publicSpeech, [], '夜间裁定不拿夜里的聊天当白天猜测')
})
