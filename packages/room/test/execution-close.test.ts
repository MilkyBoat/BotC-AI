import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { readRoleLibrary, rulesForScript } from '../../engine/src/role-library.ts'
import { createMechanismModule } from '../../engine/src/mechanism-rules.ts'
import { RuleMatch } from '../../engine/src/rule-match.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { TableRoom } from '../src/table.ts'
import type { TableProfile } from '../src/table.ts'

const library = readRoleLibrary(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')))
const parsed = parseScriptJson(await readFile(new URL('../../../data/script/%23暗流涌动.json', import.meta.url), 'utf8'))
assert(parsed.ok)
const script = parsed.document

/** 直接从白天开始、不跑首夜，提名后由真实角色规则决定是否立即处决。 */
async function dayProfile(deal: string[]): Promise<TableProfile> {
  const rules = structuredClone(rulesForScript(library, script))
  rules.game.flows.find(flow => flow.id === 'start')!.steps = [
    { op: 'set', key: 'dayNumber', value: 1 },
    { op: 'set', key: 'phase', value: 'day' },
    { op: 'call', flow: 'day' },
    { op: 'loop', test: true, steps: [{ op: 'call', flow: 'night' }, { op: 'call', flow: 'day' }] },
  ]
  const seats = deal.map((_, index) => index + 1)
  const module = createMechanismModule(rules, deal)
  return {
    title: '执行关日回归', seats,
    start(now) {
      const result = RuleMatch.start({ script, seats, binding: module.binding, module }, now)
      return result.ok ? result.match : null
    },
  }
}


/** 当前轮到提名的席位跳过：返回下一席。 */
function skipTurn(room: TableRoom, seat: number, now: number) {
  const turn = room.view(seat, now).rule!.windows.find(window => window.intent === 'nomination-turn')!
  const receipt = room.command(seat, { requestId: `skip-${seat}-${now}`, epoch: 0,
    action: { type: 'rule.choose', windowId: turn.id, candidateId: '跳过提名' } }, now)
  assert(receipt.ok, JSON.stringify(receipt))
}

function openNominations(room: TableRoom, now: number) {
  const day = room.view(1, now).day!
  const at = day.discussionEndsAt
  room.tick(at)
  assert.equal(room.view(1, at).day?.stage, 'nomination')
  return { at, day: room.view(1, at).day! }
}

test('处决后当晚已实际处决：房间不再显示提名阶段或剩余可提名席位', async () => {
  // 1 号贞洁者：被镇民提名时当场处决提名者（2 号厨师）。
  const room = new TableRoom('EXEC01', '处决关日', await dayProfile(['1_13', '1_19', '1_22', '1_21', '1_1']), false, { hostSeated: true })
  let now = 1_000
  assert(room.startAllAi(now))
  const opened = openNominations(room, now)
  now = opened.at
  assert.equal(opened.day.dayOpen, true)
  assert.equal(opened.day.executedPlayer, null)
  skipTurn(room, 1, now)
  const turn = room.view(2, now).rule!.windows.find(window => window.intent === 'nomination-turn')!
  const receipt = room.command(2, { requestId: 'nominate-virgin', epoch: 0,
    action: { type: 'rule.choose', windowId: turn.id, candidateId: '1' } }, now)
  assert(receipt.ok, JSON.stringify(receipt))
  const view = room.view(1, now)
  assert.equal(view.publicRule!.events.some(event => event.data.type === 'rule.effect' && event.data.kind === 'execution'), true, '公开处决事实已发出')
  assert.equal(view.day, undefined, '实际处决后没有白天状态，进入夜晚')
  const latestPhase = view.publicRule!.events.findLast(event => event.data.type === 'rule.effect' && event.data.kind === 'phase')!.data
  assert.equal(latestPhase.type, 'rule.effect')
  if (latestPhase.type === 'rule.effect') assert.deepEqual(latestPhase.data, { phase: 'night', day: 2 })
  // 其他席位不再有任何提名窗口，也不能提交提名。
  for (const seat of [1, 3, 4, 5]) {
    assert(!room.view(seat, now).rule!.windows.some(window => window.intent === 'nomination-turn'), `席位${seat}不应再有提名窗口`)
  }
  assert.equal(room.command(3, { requestId: 'late-nom', epoch: 0,
    action: { type: 'rule.choose', windowId: turn.id, candidateId: '跳过提名' } }, now).ok, false)
})

test('处决后暂停在说书人死亡裁定时已关日，裁定完成即入夜', async () => {
  // 1 号守鸦人提名 2 号贞洁者：1 号被处决，死亡裁定挂在说书人窗口。
  const room = new TableRoom('EXEC02', '守鸦人处决', await dayProfile(['1_14', '1_13', '1_19', '1_22', '1_1']), false, { hostSeated: true })
  let now = 1_000
  assert(room.startAllAi(now))
  const opened = openNominations(room, now)
  now = opened.at
  const turn = room.view(1, now).rule!.windows.find(window => window.intent === 'nomination-turn')!
  const receipt = room.command(1, { requestId: 'nominate-virgin', epoch: 0,
    action: { type: 'rule.choose', windowId: turn.id, candidateId: '2' } }, now)
  assert(receipt.ok, JSON.stringify(receipt))
  const paused = room.view(1, now)
  assert.equal(paused.phase, 'playing')
  assert.equal(paused.day?.executedPlayer, 1, '暂停裁定期间也已标记实际处决')
  assert.equal(paused.day?.dayOpen, false, '暂停裁定期间不再等待放弃提名')
  assert.equal(paused.publicRule!.events.some(event => event.data.type === 'rule.effect' &&
    (event.data.kind === 'execution' || event.data.kind === 'player-executed')), true, '公开处决事实已发出')
  // 其他席位此刻没有可提交的提名窗口。
  for (const seat of [2, 3, 4, 5]) {
    assert(!room.view(seat, now).rule!.windows.some(window => window.intent === 'nomination-turn'))
  }
  const adjudicator = room.adjudicatorView(now)!
  const window = adjudicator.windows.find(item => item.adjudication?.hook === 'death')!
  assert(window, '存在死亡裁定窗口')
  const ruling = room.adjudicatorCommand({ requestId: 'tell', epoch: adjudicator.epoch,
    action: { type: 'rule.adjudicate', windowId: window.id, ruling: {
      mode: 'normal', reason: '告知守鸦人', sources: window.adjudication!.sources,
      tools: [{ op: 'message', audience: [1, 'moderator'], text: '守鸦人得知一名玩家' }],
    } } }, now)
  assert(ruling.ok, JSON.stringify(ruling))
  const after = room.view(1, now)
  assert.equal(after.day, undefined, '裁定完成即入夜，不再回到提名')
  const phase = after.publicRule!.events.findLast(event => event.data.type === 'rule.effect' && event.data.kind === 'phase')!.data
  assert.equal(phase.type, 'rule.effect')
  if (phase.type === 'rule.effect') assert.deepEqual(phase.data, { phase: 'night', day: 2 })
})

test('未实际处决的提名保持白天开放，仍显示剩余可提名人', async () => {
  // 4 号普通镇民提名 2 号，随后放弃陈述/回应不产生处决；观察计票与提名结束前白天仍开放。
  const room = new TableRoom('EXEC03', '未处决', await dayProfile(['1_13', '1_19', '1_22', '1_21', '1_1']), false, { hostSeated: true })
  let now = 1_000
  assert(room.startAllAi(now))
  const opened = openNominations(room, now)
  now = opened.at
  skipTurn(room, 1, now)
  const turn = room.view(2, now).rule!.windows.find(window => window.intent === 'nomination-turn')!
  assert(room.command(2, { requestId: 'nominate-plain', epoch: 0,
    action: { type: 'rule.choose', windowId: turn.id, candidateId: '3' } }, now).ok)
  const v = room.view(2, now)
  assert.equal(v.day?.dayOpen, true)
  assert.equal(v.day?.executedPlayer, null)
  assert.deepEqual(v.day?.remainingNominators, [3, 4, 5], '已提名的席位不再等待')
  assert.equal(v.publicRule!.events.some(event => event.data.type === 'rule.effect' && event.data.kind === 'player-executed'), false)
})
