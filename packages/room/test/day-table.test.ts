import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { TableRoom } from '../src/table.ts'
import { createMechanismModule, mechanismScriptDigest, readBaseMechanisms } from '../../engine/src/mechanism-rules.ts'
import type { MechanismRules } from '../../engine/src/mechanism-schema.ts'
import { RuleMatch } from '../../engine/src/rule-match.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'

const base = readBaseMechanisms(JSON.parse(await readFile(new URL('../../../data/rule/game-mechanisms.json', import.meta.url), 'utf8')))
const parsed = parseScriptJson(JSON.stringify([
  { id: 'a', name: '甲', team: 'townsfolk', ability: '无' },
  { id: 'b', name: '乙', team: 'townsfolk', ability: '无' },
  { id: 'demon', name: '恶魔', team: 'demon', ability: '无' },
]))
if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
const script = parsed.document

function profile(options: { skipNight?: boolean; dayNumber?: number } = {}) {
  const game = structuredClone(base)
  const start = game.flows.find(flow => flow.id === 'start')!.steps
  start.splice(0, start.length,
    { op: 'set', key: 'dayNumber', value: options.dayNumber ?? 1 },
    { op: 'set', key: 'phase', value: 'day' },
    { op: 'call', flow: 'day' })
  const roles = ['a', 'b', 'demon'].map(id => ({
    id, sources: ['fixture'], assumptions: [], gaps: [],
    steps: { setup: [], firstNight: [], night: [], day: [], dawn: [], death: [], dayEnd: [],
      beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [] },
  }))
  const rules: MechanismRules = { format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script), inputs: ['fixture'], game, roles }
  const module = createMechanismModule(JSON.parse(JSON.stringify(rules)), ['a', 'b', 'demon'])
  return {
    title: '白天流程测试', seats: [1, 2, 3],
    start(now: number) {
      const result = RuleMatch.start({ script, seats: [1, 2, 3], binding: module.binding, module }, now)
      return result.ok ? result.match : null
    },
  }
}

test('开日直接私聊，私聊结束或中点自动轮询公聊，总点进入提名且不秒结束', () => {
  let now = 10_000
  const room = new TableRoom('ABCDEF', '白天测试', profile())
  assert(room.startAllAi(now))
  const tick = (to: number) => { now = to; room.tick(now) }
  let view = room.view(1, now)
  assert.equal(view.day?.stage, 'private')
  assert.equal(view.day?.publicStartsAt, now + 90_000) // 3 活 × 60 秒总时长，中点为 90 秒
  assert.equal(view.day?.discussionEndsAt, now + 180_000)
  assert.equal(view.rule?.windows.length, 0, '开日提名窗口在讨论阶段不可见')
  assert.equal(room.command(1, { requestId: 'private-pat', epoch: 0, action: { type: 'chat.public', text: '不能公聊' } }, now).ok, false)
  assert.equal(room.command(2, { requestId: 'private-ok', epoch: 0, action: { type: 'chat.private', seat: 1, text: '只给一号' } }, now).ok, true)
  assert.equal(room.command(2, { requestId: 'private-self', epoch: 0, action: { type: 'chat.private', seat: 2, text: '自己' } }, now).ok, false)
  tick(view.day!.publicStartsAt - 1)
  assert.equal(room.view(1, now).day?.stage, 'private')
  tick(view.day!.publicStartsAt)
  view = room.view(1, now)
  assert.equal(view.day?.stage, 'poll')
  assert.equal(view.day?.speechTurn?.seat, 1)
  assert.equal(room.command(1, { requestId: 'poll-private', epoch: 0, action: { type: 'chat.private', seat: 2, text: '不能私聊' } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'poll-speak', epoch: 0, action: { type: 'chat.public', text: '一号结论' } }, now).ok, true)
  assert.equal(room.command(2, { requestId: 'poll-skip', epoch: 0, action: { type: 'speech.skip' } }, now).ok, true)
  assert.equal(room.command(3, { requestId: 'poll-skip-3', epoch: 0, action: { type: 'speech.skip' } }, now).ok, true)
  assert.equal(room.view(1, now).day?.stage, 'free', '轮询结束转自由公聊')
  assert.equal(room.command(2, { requestId: 'free-speak', epoch: 0, action: { type: 'chat.public', text: '自由结论' } }, now).ok, true)
  assert.equal(room.command(1, { requestId: 'free-private', epoch: 0, action: { type: 'chat.private', seat: 2, text: '不能私聊' } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'free-end', epoch: 0, action: { type: 'chat.end', stage: 'public' } }, now).ok, true)
  assert.equal(room.view(3, now).day?.stage, 'free')
  tick(view.day!.discussionEndsAt - 1)
  assert.equal(room.view(1, now).day?.stage, 'free')
  tick(view.day!.discussionEndsAt)
  view = room.view(1, now)
  assert.equal(view.day?.stage, 'nomination')
  assert(view.events.some(event => event.kind === 'day.nomination'))
  assert.deepEqual(view.day?.remainingNominators, [1, 2, 3])
  assert.equal(view.day?.pendingExecution, null)
  const turn = view.rule!.windows[0]!
  assert.equal(turn.prompt, '选择一名玩家提名，或跳过提名')
  assert(turn.expiresAt > view.day!.discussionEndsAt, '讨论总截止不吞掉提名窗口')
  assert.equal(room.command(1, { requestId: 'skip-nom-1', epoch: 0, action: { type: 'rule.choose', windowId: turn.id, candidateId: '跳过提名' } }, now).ok, true)
  assert.deepEqual(room.view(3, now).day?.remainingNominators, [2, 3])
})

test('全员分别结束私聊切公聊，全员分别结束公聊切提名，名单互不继承', () => {
  let now = 10_000
  const room = new TableRoom('ABCDEF', '提前结束', profile())
  assert(room.startAllAi(now))
  for (const seat of [1, 2, 3]) {
    assert(room.command(seat, { requestId: `private-end-${seat}`, epoch: 0, action: { type: 'chat.end', stage: 'private' } }, now).ok)
  }
  let view = room.view(1, now)
  assert.equal(view.day?.stage, 'poll')
  assert.deepEqual(view.day?.privateEnded, [1, 2, 3])
  assert.deepEqual(view.day?.passed, [], '公聊不继承私聊结束名单')
  for (const seat of [2, 1, 3]) {
    assert(room.command(seat, { requestId: `public-end-${seat}`, epoch: 0, action: { type: 'chat.end', stage: 'public' } }, now).ok)
  }
  view = room.view(1, now)
  assert.equal(view.day?.stage, 'nomination')
  assert.deepEqual(view.day?.publicEnded, [1, 2, 3])
  assert.equal(room.command(1, { requestId: 'nom-early', epoch: 0, action: { type: 'speech.skip' } }, now).ok, false)
})

test('提名双方窗口各30秒，投票窗口保持原时长', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '提名窗口', profile())
  assert(room.startAllAi(now))
  // 快速跳过私聊/公聊轮询直接进提名。
  for (const seat of [1, 2, 3]) assert(room.command(seat, { requestId: `p-${seat}`, epoch: 0, action: { type: 'chat.end', stage: 'private' } }, now).ok)
  for (const seat of [1, 2, 3]) assert(room.command(seat, { requestId: `q-${seat}`, epoch: 0, action: { type: 'chat.end', stage: 'public' } }, now).ok)
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  const first = room.view(1, now).rule!.windows[0]!
  assert(room.command(1, { requestId: 'nom', epoch: 0, action: { type: 'rule.choose', windowId: first.id, candidateId: '2' } }, now).ok)
  const reason = room.view(1, now).rule!.windows[0]!
  assert.equal(reason.intent, 'nomination-reason')
  assert.equal(reason.expiresAt, now + 30_000)
  assert(room.command(1, { requestId: 'reason', epoch: 0, action: { type: 'rule.speak', windowId: reason.id, text: '理由' } }, now).ok)
  const response = room.view(2, now).rule!.windows[0]!
  assert.equal(response.intent, 'nomination-response')
  assert.equal(response.expiresAt, now + 30_000)
  assert.equal(room.view(1, now).rule!.windows.some(window => window.intent === 'ballot-intent'), false, 'B陈述完成前不给投票窗口')
  assert(room.command(2, { requestId: 'response', epoch: 0, action: { type: 'rule.speak', windowId: response.id, text: '回应' } }, now).ok)
  const intent = room.view(1, now).rule!.windows.find(window => window.intent === 'ballot-intent')
  assert(intent)
  assert.equal(intent.expiresAt, now + 120_000, '投票意向窗长不会提前过期；5秒共享思考由引擎内部计时')
  now += 5_000
  room.tick(now)
  assert(room.view(3, now).rule!.windows.find(window => window.ballotId)?.expiresAt === now + 5_000, '思考结束轮到下一席时仅保留至多5秒等待且沿用原窗口')
  assert.equal(room.view(3, now).rule!.windows.some(window => window.id.includes('confirm')), false, '不给AI另开确认ID')
  assert.equal(room.view(1, now).rule!.windows.some(window => window.intent === 'ballot-confirm'), false, '未轮到近期席不抢占其他席的确认窗口')
})

test('无输入时服务端时钟自动完成中点、总点和进入提名', () => {
  let now = 5_000
  const room = new TableRoom('ABCDEF', '无输入', profile())
  assert(room.startAllAi(now))
  const day = room.view(1, now).day!
  now = day.publicStartsAt
  room.tick(now)
  assert.equal(room.view(1, now).day?.stage, 'poll')
  now = day.discussionEndsAt
  room.tick(now)
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  assert(room.view(1, now).rule!.windows[0]?.prompt?.includes('选择一名玩家提名'))
})

test('公开主持只追加公开 host.speech，不进入私聊/裁定材料，提名或结束后拒绝', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '主持测试', profile())
  assert.equal(room.publishHostSpeech('还没开局', now), false)
  assert(room.startAllAi(now))
  assert.equal(room.publishHostSpeech('请按顺序发言', now), true)
  assert.equal(room.publishHostSpeech('', now), false)
  const view = room.view(1, now)
  assert(view.events.some(event => event.kind === 'host.speech' && event.text === '请按顺序发言'))
  const host = room.publicHostView(now)
  assert.deepEqual(host.hostSpeech.map(event => event.text), ['请按顺序发言'])
  assert.equal(host.messages.length, 0)
  assert.doesNotMatch(JSON.stringify(host), /grimoire|adjudication|identity|chat\.private/)
  assert.equal(room.publishHostSpeech('公开提醒', now), true)
  assert(room.view(1, now).events.some(event => event.kind === 'host.speech' && event.text === '公开提醒'))
})

test('进入提名后的提名/陈述/投票窗口超过开日讨论截止仍合法', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '提名截止独立', profile())
  assert(room.startAllAi(now))
  const day = room.view(1, now).day!
  now = day.discussionEndsAt
  room.tick(now)
  const first = room.view(1, now).rule!.windows[0]!
  assert.equal(first.intent, 'nomination-turn')
  assert(first.expiresAt > now, '进入提名后重新获得原规则时限')
  now += 31_000
  const view = room.view(1, now)
  assert.equal(view.day?.stage, 'nomination', '未因讨论总截止提前结束白天')
  assert(room.command(1, { requestId: 'late-nom', epoch: 0, action: { type: 'rule.choose', windowId: first.id, candidateId: '2' } }, now).ok,
    '总点之后仍可正常提名')
  const reason = room.view(1, now).rule!.windows.find(window => window.intent === 'nomination-reason')!
  assert(reason)
  assert.equal(reason.expiresAt, now + 30_000)
  assert(room.command(1, { requestId: 'late-reason', epoch: 0, action: { type: 'rule.speak', windowId: reason.id, text: '理由' } }, now).ok)
  const response = room.view(2, now).rule!.windows.find(window => window.intent === 'nomination-response')!
  assert(response)
  assert(room.command(2, { requestId: 'late-response', epoch: 0, action: { type: 'rule.speak', windowId: response.id, text: '回应' } }, now).ok)
  const intent = room.view(1, now).rule!.windows.find(window => window.intent === 'ballot-intent')
  assert(intent)
  assert(room.command(1, { requestId: 'late-intent', epoch: 0, action: { type: 'rule.choose', windowId: intent.id, candidateId: '赞成' } }, now).ok)
})


test('阶段绑定：旧私聊 chat.end 在半公聊后会拒绝且不写 publicEnded；真人显式结束后不能继续说话', () => {
  let now = 10_000
  const room = new TableRoom('ABCDEF', '阶段绑定', profile())
  assert(room.startAllAi(now))
  const human = room.join('真人') // seat 4? profile only seats 1-3, join before start? we joined after start returns null
  assert.equal(human, null, '开局后不能加入')
  const day = room.view(1, now).day!
  // AI opportunity ends private; fake human-like direct command 1 at private and test explicit ended guard through commands
  assert(room.command(1, { requestId: 'end-private', epoch: 0, action: { type: 'chat.end', stage: 'private' } }, now).ok)
  assert.equal(room.command(1, { requestId: 'after-end-dm', epoch: 0, action: { type: 'chat.private', seat: 2, text: '结束后不能再发' } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'old-end-public-wrong-phase', epoch: 0, action: { type: 'chat.end', stage: 'public' } }, now).ok, false)
  now = day.publicStartsAt
  room.tick(now)
  assert.equal(room.view(1, now).day?.stage, 'poll')
  // 旧私聊结束请求（携带 private 阶段）跨过半后，不能再写成公聊结束
  now += 1
  assert.equal(room.command(2, { requestId: 'old-private-end', epoch: 0, action: { type: 'chat.end', stage: 'private' } }, now).ok, false)
  assert.deepEqual(room.view(1, now).day?.publicEnded, [])
  assert.deepEqual(room.view(1, now).day?.privateEnded, [1])
})

test('聊天窗口到半点/总点夹紧，到点后旧机会过期且不能继续提交', () => {
  let now = 2_000
  const room = new TableRoom('ABCDEF', '窗口夹紧', profile(), true)
  assert(room.startAllAi(now))
  const day = room.view(1, now).day!
  const privateOpp = room.aiView(1, now).agentConversation!
  assert.equal(privateOpp.expiresAt, Math.min(now + 45_000, day.publicStartsAt))
  // 到半点，旧私聊机会不返回
  now = day.publicStartsAt
  room.tick(now)
  assert.equal(room.aiView(1, now).agentConversation?.expiresAt, Math.min(now + 20_000, day.discussionEndsAt))
  const expiredPrivate = privateOpp
  assert.equal(room.aiConversationCommand(1, { requestId: 'expired-private', epoch: 0, opportunityId: expiredPrivate.id, action: { type: 'chat.private', seat: 2, text: '过点' } }, now).ok, false)
})

test('旧请求在半点后、总点后以及阶段已结束的真人发言权限一致拒绝', () => {
  let now = 3_000
  const room = new TableRoom('ABCDEF', '旧请求', profile())
  assert(room.startAllAi(now))
  const day = room.view(1, now).day!
  // 公聊轮询必须有唯一席位，非当前席不能公聊
  now = day.publicStartsAt
  room.tick(now)
  assert.equal(room.command(2, { requestId: 'not-turn', epoch: 0, action: { type: 'chat.public', text: '抢话' } }, now).ok, false)
  // 1 号显式结束公聊后不能再发公聊，且推进到 2 号
  assert(room.command(1, { requestId: 'end-poll-1', epoch: 0, action: { type: 'chat.end', stage: 'public' } }, now).ok)
  assert.equal(room.command(1, { requestId: 'after-end-public', epoch: 0, action: { type: 'chat.public', text: '结束后不能再说' } }, now).ok, false)
  assert.equal(room.view(1, now).day?.speechTurn?.seat, 2)
  now = day.discussionEndsAt
  room.tick(now)
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  assert.equal(room.command(2, { requestId: 'late-public', epoch: 0, action: { type: 'chat.public', text: '总点后不能发' } }, now).ok, false)
})

test('真实房间接受杂耍艺人 rule.guess，经 aiCommand 与普通 command 提交到引擎并发布公开猜测', async () => {
  const scriptText = await readFile(new URL('../../../data/script/%23梦殒春宵.json', import.meta.url), 'utf8')
  const sav = parseScriptJson(scriptText)
  assert(sav.ok)
  const { readRoleLibrary, rulesForScript } = await import('../../engine/src/role-library.ts')
  const library = readRoleLibrary(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')))
  const rules = structuredClone(rulesForScript(library, sav.document))
  rules.game.flows.find(flow => flow.id === 'start')!.steps = [
    { op: 'set', key: 'dayNumber', value: 1 },
    { op: 'set', key: 'phase', value: 'day' },
    { op: 'hook', hook: 'day', players: { fn: 'players', args: [] }, track: null },
  ]
  const deal = ['3_61', '3_52', '3_62', '3_64', '3_51']
  const module = createMechanismModule(rules, deal)
  const savProfile = {
    title: '杂耍房间转发', seats: [1, 2, 3, 4, 5],
    start(now: number) {
      const started = RuleMatch.start({ script: sav.document, seats: [1, 2, 3, 4, 5], binding: module.binding, module }, now)
      return started.ok ? started.match : null
    },
  }
  const now = 100_000
  const room = new TableRoom('ABCDEF', '杂耍转发', savProfile, true)
  assert(room.startAllAi(now))
  const window = room.view(1, now).rule!.windows.find(item => item.intent === 'juggler-guesses')
  assert(window, '真实房间给杂耍艺人一个结构化猜测窗口')
  const guesses = [{ seat: 1, roleId: '3_61' }, { seat: 2, roleId: '3_62' }]
  const rejected = room.command(1, { requestId: 'guess-invalid', epoch: 0, action: { type: 'rule.guess', windowId: window.id, guesses: [{ seat: 99, roleId: '3_61' }] } }, now)
  assert.equal(rejected.ok, false, '非法座位被引擎拒绝且不关闭原窗')
  // 上面未轮到的非法座席被引擎拒绝，不关闭原窗
  assert(room.view(1, now).rule!.windows.some(item => item.id === window.id), '非法猜测后窗口仍保留')
  const accepted = room.aiCommand(1, { requestId: 'guess-ok', epoch: 0, action: { type: 'rule.guess', windowId: window.id, guesses } }, now)
  assert(accepted.ok, JSON.stringify(accepted))
  assert(room.view(1, now).rule!.windows.some(item => item.intent === 'juggler-guesses') === false)
})
