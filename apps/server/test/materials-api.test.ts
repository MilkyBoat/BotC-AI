import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createRoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import type { TableAction, TableView } from '../../../packages/contracts/src/table.ts'
import type { AdjudicatorMaterials, SeatMaterials } from '../../../packages/contracts/src/materials.ts'
import { createTableApi } from '../src/table-api.ts'
import { readLocalTableProfile } from '../src/profile-local.ts'

const script = fileURLToPath(new URL('../../../data/script/%23梦殒春宵.json', import.meta.url))
const library = fileURLToPath(new URL('../../../data/rule/roles.json', import.meta.url))

async function start(table: '梦殒春宵' | '黯月初升', seed: string) {
  const file = table === '梦殒春宵' ? script : fileURLToPath(new URL('../../../data/script/%23黯月初升.json', import.meta.url))
  const profile = await readLocalTableProfile(file, library, { players: '10', seed })
  const playerAgentToken = 'materials-player'
  const adjudicatorToken = 'materials-adjudicator'
  const api = createTableApi({ profile, playerAgentToken, adjudicatorToken })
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
    api, base, roomId, cookie,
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
  assert(judge.adjudication, '开局裁定应在本次窗口中授权')
  assert(judgeView.rule.grimoire, '仅在裁定窗口内给魔典')
  assert.doesNotMatch(JSON.stringify(judge.book), /roleId|alive|poisoned|drunken/)

  const hostView = await (await fetch(`${room.base}/api/rooms/${room.roomId}/view`, { headers: { Cookie: room.cookie } })).json() as TableView
  const first: SeatMaterials = hostView.materials!
  assert.equal(first.book.scriptName, '梦殒春宵')
  assert.equal(first.book.roleCards.length, 30)
  assert.doesNotMatch(JSON.stringify(first.book), /roleId|alive|poisoned/)
  assert.equal(first.identity, undefined, '裁定前不下发身份')
  assert.equal(hostView.rule?.grimoire, undefined)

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
