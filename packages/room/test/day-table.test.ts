import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { TableRoom } from '../src/table.ts'
import type { TableProfile } from '../src/table.ts'
import { createMechanismModule, mechanismScriptDigest, readBaseMechanisms } from '../../engine/src/mechanism-rules.ts'
import type { MechanismRules } from '../../engine/src/mechanism-schema.ts'
import { RuleMatch } from '../../engine/src/rule-match.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'

const base = readBaseMechanisms(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')).game)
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
    start(now: number, controllers?: Readonly<Record<number, 'human' | 'ai'>>) {
      const result = RuleMatch.start({ script, seats: [1, 2, 3], binding: module.binding, module,
        ...(controllers ? { controllers } : {}) }, now)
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
  assert.equal(room.command(1, { requestId: 'free-end', epoch: 0, action: { type: 'chat.ready', stage: 'public', ready: true } }, now).ok, true)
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

test('全员分别准备私聊切公聊、全员分别准备公聊切提名，准备计数互不继承且不公开席位', () => {
  let now = 10_000
  const room = new TableRoom('ABCDEF', '提前准备', profile())
  assert(room.startAllAi(now))
  assert(room.command(1, { requestId: 'private-ready-1', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  assert.equal(room.view(2, now).day?.stage, 'private')
  assert.equal(room.view(2, now).day?.readyCount, 1)
  assert.equal(room.view(2, now).day?.readyTotal, 3)
  assert.equal(room.view(2, now).day?.selfReady, false)
  assert.equal(room.view(1, now).day?.selfReady, true)
  const serializedOther = JSON.stringify(room.view(2, now))
  assert.equal(serializedOther.includes('privateReady'), false, '不向其他席位投影准备名单')
  for (const seat of [2, 3]) {
    assert(room.command(seat, { requestId: `private-end-${seat}`, epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  }
  let view = room.view(1, now)
  assert.equal(view.day?.stage, 'poll')
  assert.equal(view.day?.selfReady, undefined, '公聊轮询没有阶段准备')
  for (const seat of [1, 2, 3]) {
    assert(room.command(seat, { requestId: `poll-skip-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'free')
  for (const seat of [2, 1, 3]) {
    assert(room.command(seat, { requestId: `public-end-${seat}`, epoch: 0, action: { type: 'chat.ready', stage: 'public', ready: true } }, now).ok)
  }
  view = room.view(1, now)
  assert.equal(view.day?.stage, 'nomination')
  assert.equal(view.day?.readyCount, undefined)
  assert.equal(room.command(1, { requestId: 'nom-early', epoch: 0, action: { type: 'speech.skip' } }, now).ok, false)
})

test('提名双方窗口各30秒，投票意向按5秒缓冲与逐席2秒采样计划', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '提名窗口', profile())
  assert(room.startAllAi(now))
  // 快速走完私聊准备、公聊轮询跳过、自由公聊准备，直接进提名。
  for (const seat of [1, 2, 3]) assert(room.command(seat, { requestId: `p-${seat}`, epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  for (const seat of [1, 2, 3]) assert(room.command(seat, { requestId: `skip-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  for (const seat of [1, 2, 3]) assert(room.command(seat, { requestId: `q-${seat}`, epoch: 0, action: { type: 'chat.ready', stage: 'public', ready: true } }, now).ok)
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
  assert.equal(intent.ballot?.state, 'buffer', '回应结束后先进入5秒公开缓冲')
  assert.equal(intent.ballot?.samplingStartsAt, now + 5_000)
  assert.equal(intent.ballot?.currentSeat, null)
  assert.equal(intent.expiresAt, now + 5_000 + 4_000, '1号按目标下席起的顺时针顺序在回应结束9秒时采样')
  assert.equal(room.view(3, now).rule!.windows.find(window => window.intent === 'ballot-intent')?.expiresAt, now + 7_000,
    '3号是目标2号的下席，回应结束7秒时最先采样')
  assert.equal(room.view(2, now).rule!.windows.find(window => window.intent === 'ballot-intent')?.expiresAt, now + 11_000,
    '2号按目标下席起的顺时针顺序在回应结束11秒时最后采样')
  now += 5_000
  room.tick(now)
  const firstBallot = room.view(3, now).rule!.windows.find(window => window.ballotId)
  assert.equal(firstBallot?.expiresAt, now + 2_000, '采样开始后首席按2秒采样截止并沿用原窗口')
  assert.equal(firstBallot?.ballot?.state, 'sampling')
  assert.equal(firstBallot?.ballot?.currentSeat, 3)
  assert.equal(firstBallot?.ballot?.currentDeadline, now + 2_000)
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


test('阶段绑定与撤回：私聊准备不关闭会话，发送自动撤回，错误阶段与错误席位拒绝且不计数', () => {
  let now = 10_000
  const room = new TableRoom('ABCDEF', '阶段绑定', profile(), true)
  assert(room.startAllAi(now))
  assert.equal(room.join('真人'), null, '开局后不能加入')
  const day = room.view(1, now).day!
  assert(room.command(1, { requestId: 'ready-private-1', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  assert.equal(room.view(1, now).day?.selfReady, true)
  assert.equal(room.view(1, now).day?.readyCount, 1)
  assert.equal(room.command(1, { requestId: 'old-ready-public', epoch: 0, action: { type: 'chat.ready', stage: 'public', ready: true } }, now).ok, false)
  // 准备不关闭会话，仍可发送私聊；发送成功后自动撤回准备。
  assert.equal(room.command(1, { requestId: 'dm-after-ready', epoch: 0, action: { type: 'chat.private', seat: 2, text: '准备后仍可发送' } }, now).ok, true)
  assert.equal(room.view(1, now).day?.selfReady, false)
  assert.equal(room.view(1, now).day?.readyCount, 0)
  assert(room.command(1, { requestId: 'withdraw-again', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: false } }, now).ok)
  assert.equal(room.view(1, now).day?.readyCount, 0)
  // 非法请求不会改写准备状态。
  assert.equal(room.command(1, { requestId: 'ready-self-invalid', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok, true)
  assert.equal(room.command(2, { requestId: 'ready-wrong-stage', epoch: 0, action: { type: 'chat.ready', stage: 'public', ready: true } }, now).ok, false)
  assert.equal(room.view(1, now).day?.readyCount, 1)
  assert(room.command(1, { requestId: 'withdraw-final', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: false } }, now).ok)
  now = day.publicStartsAt
  room.tick(now)
  assert.equal(room.view(1, now).day?.stage, 'poll')
  assert.equal(room.command(2, { requestId: 'stale-private-ready', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok, false)
  assert.equal(room.view(1, now).day?.readyCount, undefined)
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

test('准备状态只向本人投影；其他席位、旁观者和公开主持只能看到人数，unknown chat.end 被拒', () => {
  let now = 10_000
  const room = new TableRoom('ABCDEF', '准备隔离', profile())
  assert(room.startAllAi(now))
  const otherBefore = room.view(2, now)
  assert(room.command(1, { requestId: 'ready-private-1', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  const own = room.view(1, now)
  const other = room.view(2, now)
  const host = room.hostView(now)
  // 只比较有席位的普通视图和公开视图；准备不发公开事件，不暴露准备名单字段。
  assert.equal(own.day?.selfReady, true)
  assert.equal(own.day?.readyCount, 1)
  assert.equal(own.day?.readyTotal, 3)
  assert.equal(other.day?.selfReady, false)
  assert.equal(other.day?.readyCount, 1)
  assert.equal(other.day?.readyTotal, 3)
  assert.deepEqual(other.events, otherBefore.events, '准备动作不生成带席位号的公开事件')
  assert.equal('selfReady' in (host.day ?? {}), false, '未入席房主不获得本席准备标记')
  assert.equal('privateReadySeats' in (other.day ?? {}), false)
  assert.equal('privateEnded' in (other.day ?? {}), false)
  assert.equal(JSON.stringify(host).includes('selfReady'), false)
  assert.equal(JSON.stringify(room.publicHostView(now)).includes('selfReady'), false)
  // 同一房间不再接受旧的阶段结束动作，也不能提交错误的准备字段。
  assert.equal(room.command(1, { requestId: 'old-end', epoch: 0, action: { type: 'chat.end', stage: 'private' } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'bad-ready', epoch: 0, action: { type: 'chat.ready', stage: 'private' } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'bad-stage', epoch: 0, action: { type: 'chat.ready', stage: 'public', ready: true } }, now).ok, false)
  assert.equal(room.view(1, now).day?.readyCount, 1)
})

test('自由公聊：本席准备后仍可发言，发送自动撤回；收信不撤回准备且不暴露准备席', () => {
  let now = 10_000
  const room = new TableRoom('ABCDEF', '公聊准备', profile())
  assert(room.startAllAi(now))
  for (const seat of [1, 2, 3]) {
    assert(room.command(seat, { requestId: `p-${seat}`, epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  }
  for (const seat of [1, 2, 3]) {
    assert(room.command(seat, { requestId: `s-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'free')
  assert(room.command(1, { requestId: 'free-ready-1', epoch: 0, action: { type: 'chat.ready', stage: 'public', ready: true } }, now).ok)
  const before = room.view(1, now)
  assert.equal(before.day?.selfReady, true)
  assert.equal(room.view(3, now).day?.selfReady, false)
  assert.equal(room.view(3, now).day?.readyCount, 1)
  // 其他席发一封公聊，不撤回1号准备。
  assert(room.command(2, { requestId: 'free-msg-2', epoch: 0, action: { type: 'chat.public', text: '公聊消息' } }, now).ok)
  assert.equal(room.view(1, now).day?.selfReady, true)
  assert.equal(room.view(2, now).day?.selfReady, false)
  const events = room.view(3, now).events
  assert(events.some(event => event.kind === 'chat.public' && event.from === 2 && event.text === '公聊消息'))
  assert.equal(JSON.stringify(events).includes('chat.ready'), false)
  // 1号准备状态下仍能发言，发送成功后自动撤回准备；3号从未准备。
  assert(room.command(1, { requestId: 'free-msg-1', epoch: 0, action: { type: 'chat.public', text: '我继续说' } }, now).ok)
  assert.equal(room.view(1, now).day?.selfReady, false)
  assert.equal(room.view(1, now).day?.readyCount, 0)
  assert.equal(room.view(3, now).day?.readyCount, 0)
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
  // 轮询阶段不能发阶段准备；1 号跳过后轮到 2 号。
  assert.equal(room.command(1, { requestId: 'poll-ready', epoch: 0, action: { type: 'chat.ready', stage: 'public', ready: true } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'skip-poll-1', epoch: 0, action: { type: 'speech.skip' } }, now).ok, true)
  assert.equal(room.view(1, now).day?.speechTurn?.seat, 2)
  now = day.discussionEndsAt
  room.tick(now)
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  assert.equal(room.command(2, { requestId: 'late-public', epoch: 0, action: { type: 'chat.public', text: '总点后不能发' } }, now).ok, false)
})

async function savDayProfile(deal: string[], phased: boolean): Promise<TableProfile> {
  const sav = parseScriptJson(await readFile(new URL('../../../data/script/%23梦殒春宵.json', import.meta.url), 'utf8'))
  assert(sav.ok)
  const { readRoleLibrary, rulesForScript } = await import('../../engine/src/role-library.ts')
  const library = readRoleLibrary(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')))
  const rules = structuredClone(rulesForScript(library, sav.document))
  rules.game.flows.find(flow => flow.id === 'start')!.steps = [
    { op: 'set', key: 'dayNumber', value: 1 },
    { op: 'set', key: 'phase', value: 'day' },
    phased ? { op: 'call', flow: 'day' } : { op: 'hook', hook: 'day', players: { fn: 'players', args: [] }, track: null },
  ]
  const module = createMechanismModule(rules, deal)
  const seats = deal.map((_, index) => index + 1)
  return {
    title: '白天技能回归', seats,
    start(now, controllers) {
      const started = RuleMatch.start({ script: sav.document, seats, binding: module.binding, module,
        ...(controllers ? { controllers } : {}) }, now)
      return started.ok ? started.match : null
    },
  }
}

test('白天主动技能之后仍能开启提名：技能提交或超时不会丢掉开日/提名轮次窗口', async () => {
  // 5 席梦殒春宵，含私聊阶段技能（博学者/艺术家）和公聊阶段技能（杂耍艺人）。
  let now = 100_000
  const room = new TableRoom('ABCDEF', '白天技能交接', await savDayProfile(['3_61', '3_65', '3_62', '3_64', '3_51'], true), true)
  assert(room.startAllAi(now))
  // 私聊阶段：依次放弃两位白天技能，主日流程的开日窗口必须恢复（由房间暂缓）。
  for (const seat of [2, 3]) {
    const window = room.view(seat, now).rule!.windows.find(item => item.dayPhase === 'private')!
    assert(window, `席位 ${seat} 应有私聊阶段技能窗口`)
    const skip = window.candidates.find(item => ['今天放弃', '暂不使用'].includes(item.id))!
    assert(room.command(seat, { requestId: `skip-private-${seat}`, epoch: 0,
      action: { type: 'rule.choose', windowId: window.id, candidateId: skip.id } }, now).ok)
  }
  const day = room.view(1, now).day!
  now = day.publicStartsAt
  assert(room.tick(now))
  const jugglerSeat = 1
  const guessWindow = room.view(jugglerSeat, now).rule!.windows.find(item => item.input === 'guess')!
  assert.equal(guessWindow.dayPhase, 'public')
  now += 3_000
  assert(room.aiCommand(jugglerSeat, { requestId: 'juggler-guess', epoch: 0,
    action: { type: 'rule.guess', windowId: guessWindow.id, guesses: [] } }, now).ok)
  now = day.discussionEndsAt
  assert(room.tick(now))
  const opened = room.view(1, now).day!
  assert.equal(opened.stage, 'nomination')
  assert(opened.nominationsEndsAt > now, '进入提名后重新计时')
  for (const seat of [1, 2, 3, 4, 5]) {
    const turn = room.view(seat, now).rule!.windows.find(item => item.intent === 'nomination-turn')
    if (seat === 1) assert(turn, '进入提名后第一位仍有可提交的提名轮次')
    else assert.equal(turn, undefined)
  }
  const turn = room.view(1, now).rule!.windows.find(item => item.intent === 'nomination-turn')!
  assert(room.command(1, { requestId: 'first-nomination', epoch: 0,
    action: { type: 'rule.choose', windowId: turn.id, candidateId: '2' } }, now).ok)
  assert.equal(room.view(1, now).rule!.windows.find(item => item.intent === 'nomination-reason')?.actor, 1)
})

test('房间拒绝把座位、角色或占位项当成普通选择，合法杂耍猜测仍公开', async () => {
  const now = 100_000
  const room = new TableRoom('ABCDEF', '杂耍转发', await savDayProfile(['3_61', '3_52', '3_62', '3_64', '3_51'], false), true)
  assert(room.startAllAi(now))
  const window = room.view(1, now).rule!.windows.find(item => item.input === 'guess')
  assert(window)
  for (const [index, candidateId] of ['1', '3_61', '提交猜测'].entries()) {
    const receipt = room.command(1, { requestId: `bad-guess-choice-${index}`, epoch: 0,
      action: { type: 'rule.choose', windowId: window.id, candidateId } }, now)
    assert.equal(receipt.ok, false)
  }
  const guesses = [{ seat: 1, roleId: '3_61' }, { seat: 2, roleId: '3_62' }]
  const rejected = room.command(1, { requestId: 'guess-invalid', epoch: 0, action: { type: 'rule.guess', windowId: window.id, guesses: [{ seat: 99, roleId: '3_61' }] } }, now)
  assert.equal(rejected.ok, false, '非法座位被引擎拒绝且不关闭原窗')
  // 上面未轮到的非法座席被引擎拒绝，不关闭原窗
  assert(room.view(1, now).rule!.windows.some(item => item.id === window.id), '非法猜测后窗口仍保留')
  const accepted = room.aiCommand(1, { requestId: 'guess-ok', epoch: 0, action: { type: 'rule.guess', windowId: window.id, guesses } }, now)
  assert(accepted.ok, JSON.stringify(accepted))
  assert.equal(room.view(1, now).rule!.windows.some(item => item.input === 'guess'), false)
  assert(room.publicHostView(now).rule.events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'publicGuess'))
})

test('艺术家的问题和回答只送本人及私密主持，切公聊后不能补交旧问题', async () => {
  const now = 100_000
  const profile = await savDayProfile(['3_62', '3_52', '3_71', '3_64', '3_51'], true)
  const start = (selectedAt = now) => {
    const room = new TableRoom('ABCDEF', '艺术家问答', profile, true)
    assert(room.startAllAi(now))
    const request = room.view(1, selectedAt).rule!.windows.find(item => item.dayPhase === 'private')!
    assert(room.command(1, { requestId: 'visit', epoch: 0,
      action: { type: 'rule.choose', windowId: request.id, candidateId: '私下提问' } }, selectedAt).ok)
    const window = room.view(1, selectedAt).rule!.windows.find(item => item.input === 'speak')!
    assert.equal(window.visibility, 'private')
    return { room, window }
  }
  const { room, window } = start()
  const action = { type: 'rule.speak' as const, windowId: window.id, text: '三号是恶魔吗？' }
  assert.equal(room.command(2, { requestId: 'other-seat', epoch: 0, action }, now).ok, false)
  assert(room.aiCommand(1, { requestId: 'question', epoch: 0, action }, now).ok)
  const judge = room.adjudicatorView(now)!
  const answer = judge.windows.find(item => item.prompt?.includes(action.text))!
  assert(answer)
  assert(room.adjudicatorCommand({ requestId: 'answer', epoch: judge.epoch,
    action: { type: 'rule.choose', windowId: answer.id, candidateId: '否' } }, now).ok)
  for (const view of [room.view(1, now).rule!, room.adjudicatorView(now)!]) {
    assert(view.events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'privateQuestion' && data.data === action.text))
    assert(view.events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'artistAnswer' && data.data === '否'))
  }
  for (const view of [...[2, 3, 4, 5].map(seat => room.view(seat, now)), room.publicHostView(now)]) {
    const snapshot = JSON.stringify(view)
    assert(!snapshot.includes(action.text))
    assert.doesNotMatch(snapshot, /privateQuestion|artistAnswer/)
  }
  // 晚一些打开问题窗，让技能超时与私聊硬截止恰好重合。
  const late = start(now + 40_000)
  const { publicStartsAt, discussionEndsAt } = late.room.view(1, now + 40_000).day!
  assert.equal(late.window.expiresAt, publicStartsAt)
  assert(late.room.tick(publicStartsAt), '到硬截止必须正常切公聊')
  const publicView = late.room.view(1, publicStartsAt)
  assert.equal(publicView.day?.stage, 'poll')
  assert(!publicView.rule!.windows.some(item => item.id === late.window.id || item.intent === 'nomination-turn'))
  assert.equal(late.room.aiCommand(1, { requestId: 'late-question', epoch: 0,
    action: { ...action, windowId: late.window.id } }, publicStartsAt).ok, false)
  assert(!late.room.adjudicatorView(publicStartsAt)!.events.some(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'privateQuestion'))
  assert(late.room.tick(discussionEndsAt))
  const nomination = late.room.view(1, discussionEndsAt)
  assert.equal(nomination.day?.stage, 'nomination')
  assert(nomination.rule!.windows.some(item => item.intent === 'nomination-turn' && item.expiresAt > discussionEndsAt))
})

test('已准备席位仍可收信和继续发送；发送只撤回自己的准备，收信不撤回任何人的准备', () => {
  let now = 10_000
  const room = new TableRoom('ABCDEF', '私聊收件', profile(), true)
  assert(room.startAllAi(now))
  assert(room.command(1, { requestId: 'ready-1', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  assert(room.command(2, { requestId: 'ready-2', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  assert.equal(room.view(3, now).day?.readyCount, 2)
  // 3号给1号发私信不撤回1号或2号的准备。
  assert(room.command(3, { requestId: 'send-to-ready', epoch: 0, action: { type: 'chat.private', seat: 1, text: '你准备好也仍可看这条' } }, now).ok)
  assert.equal(room.view(1, now).day?.selfReady, true)
  assert.equal(room.view(2, now).day?.selfReady, true)
  assert.equal(room.view(3, now).day?.selfReady, false)
  assert(room.view(1, now).events.some(event => event.kind === 'chat.private' && event.from === 3 && event.text === '你准备好也仍可看这条'))
  // 1号准备状态下仍有合法私聊机会并可发送；发送后仅1号自动撤回准备。
  const answer = room.aiView(1, now).agentConversation
  assert(answer, '已准备席位仍可保留/继续合法发送机会')
  assert.equal(answer.actions.some(action => action.type === 'chat.private' && action.seat === 3), true)
  assert(room.aiConversationCommand(1, { requestId: 'answer-after-ready', epoch: 0, opportunityId: answer.id,
    action: { type: 'chat.private', seat: 3, text: '收到并回复' } }, now).ok)
  assert.equal(room.view(1, now).day?.selfReady, false)
  assert.equal(room.view(2, now).day?.selfReady, true)
  assert.equal(room.view(3, now).day?.readyCount, 1)
})

test('阶段硬截止：到半点仍在私聊的机会立即失效，模型提交旧动作被拒；新阶段公聊机会不受旧请求拖累', () => {
  let now = 10_000
  const room = new TableRoom('ABCDEF', '硬截止', profile(), true)
  assert(room.startAllAi(now))
  const day = room.view(1, now).day!
  const oldOpp = room.aiView(1, now).agentConversation!
  now = day.publicStartsAt
  room.tick(now)
  assert.equal(room.view(1, now).day?.stage, 'poll')
  // 旧私聊机会即使原样送到服务端也被拒绝（硬截止）
  assert.equal(room.aiConversationCommand(1, { requestId: 'stale-private', epoch: 0,
    opportunityId: oldOpp.id, action: { type: 'chat.private', seat: 2, text: '迟到' } }, now).ok, false)
  assert.notEqual(room.aiView(1, now).agentConversation?.id, oldOpp.id)
  // 新阶段公聊轮询机会即刻可用，不等待旧机会自然过期
  const pollOpp = room.aiView(1, now).agentConversation
  assert(pollOpp)
  assert(pollOpp.actions.some(action => action.type === 'chat.public'))
})

test('房间在开日、切公聊、进提名调用 beginDayPhase，dayPhase 窗口只在对应阶段可见且可提交', () => {
  const phases: string[] = []
  let now = 50_000
  let windows: import('../../contracts/src/rules.ts').RuleWindow[] = []
  const publicEvents = [
    { cursor: 1, data: { type: 'rule.effect' as const, kind: 'phase', data: {
      phase: 'day', day: 1, dayStartAt: now, publicStartsAt: now + 15_000,
      discussionEndsAt: now + 30_000, nominationsEndAt: now + 30_000,
    } } },
  ]
  const startWindow = (id: string, phase: 'private' | 'public') => ({
    id, actor: 1, expiresAt: now + 30_000, dayPhase: phase, prompt: '白天主动技能',
    candidates: [{ id: '使用', label: '使用' }, { id: '放弃', label: '放弃' }],
  })
  const profile: TableProfile = {
    title: '日间接线', seats: [1, 2, 3],
    start() {
      return {
        dispatch(_actor: unknown, input: unknown) {
          const record = input as { requestId: string; action: { type: string; windowId?: string; candidateId?: string } }
          if (record.action.type === 'rule.choose') {
            const target = windows.find(item => item.id === record.action.windowId)
            if (!target || !record.action.candidateId || !target.candidates.some(item => item.id === record.action.candidateId)) {
              return { ok: false as const, code: 'NOT_ALLOWED' as const, requestId: record.requestId }
            }
            windows = windows.filter(item => item !== target)
            return { ok: true as const, requestId: record.requestId, replayed: false }
          }
          return { ok: true as const, requestId: record.requestId, replayed: false }
        },
        view(_viewer: number) {
          return { viewer: 1, epoch: 0, cursor: 0, events: [], windows }
        },
        publicView: () => ({ cursor: 1, events: publicEvents }),
        get nextDeadline() { return null },
        get pendingWindow() { return null },
        lastChoice: () => null,
        setExpiryHold() {},
        daySummary: () => ({ publicAlive: [1, 2, 3], nominators: [], pendingExecution: null }),
        reanchorDay: (value: number) => value + 15_000,
        grimoireSnapshot: () => null,
        stop: () => false,
        beginDayPhase(phase: 'private' | 'public' | 'nomination', _at: number) {
          phases.push(phase)
          if (phase === 'private') windows = [startWindow('private-skill', 'private')]
          else if (phase === 'public') windows = [startWindow('public-skill', 'public')]
          else windows = []
          return true
        },
      }
    },
  }
  const room = new TableRoom('ABCDEF', '日间接线', profile, true)
  assert(room.startAllAi(now))
  assert.deepEqual(phases, ['private'], '开日进入私聊时通知规则层')
  let windowsInView = room.view(1, now).rule!.windows
  assert.deepEqual(windowsInView.map(item => item.id), ['private-skill'])
  assert.equal(room.aiView(1, now).agentConversation?.expiresAt !== undefined, true, '主动技能窗口不挤掉私聊对话机会')
  // 私聊阶段可正常提交主动技能
  assert(room.command(1, { requestId: 'use-private', epoch: 0, action: { type: 'rule.choose', windowId: 'private-skill', candidateId: '使用' } }, now).ok)
  assert.equal(room.view(1, now).rule!.windows.length, 0)
  // 到半点切公聊
  now = publicEvents[0]!.data.data.publicStartsAt
  room.tick(now)
  assert.deepEqual(phases, ['private', 'public'])
  assert.deepEqual(room.view(1, now).rule!.windows.map(item => item.id), ['public-skill'])
  // 公聊阶段私聊主动技能不再出现也不可提交（即使旧窗口 id 被重放）
  windows = [startWindow('old-private', 'private')]
  assert.equal(room.view(1, now).rule!.windows.some(item => item.id === 'old-private'), false)
  assert.equal(room.command(1, { requestId: 'late-private', epoch: 0, action: { type: 'rule.choose', windowId: 'old-private', candidateId: '使用' } }, now).ok, false)
  windows = [startWindow('public-skill', 'public')]
  // 到总点进入提名：公聊主动技能隐藏并拒绝
  now = publicEvents[0]!.data.data.discussionEndsAt
  room.tick(now)
  assert.deepEqual(phases, ['private', 'public', 'nomination'])
  assert.equal(room.view(1, now).rule!.windows.some(item => item.dayPhase), false)
  assert.equal(room.command(1, { requestId: 'late-public-skill', epoch: 0, action: { type: 'rule.choose', windowId: 'public-skill', candidateId: '使用' } }, now).ok, false)
})

test('主持裁定卡住不阻房间进公聊/提名：阶段切换后旧 dayPhase 主持窗口隐藏，迟到提交被拒', () => {
  let now = 80_000
  let moderatorWindow: import('../../contracts/src/rules.ts').RuleWindow | null = null
  const phases: string[] = []
  const publicEvents = [
    { cursor: 1, data: { type: 'rule.effect' as const, kind: 'phase', data: {
      phase: 'day', day: 1, dayStartAt: now, publicStartsAt: now + 15_000,
      discussionEndsAt: now + 30_000, nominationsEndAt: now + 30_000,
    } } },
  ]
  let dispatched = false
  const profile: TableProfile = {
    title: '主持不阻塞', seats: [1, 2, 3],
    start() {
      return {
        dispatch(_actor: unknown, input: unknown) {
          const record = input as { requestId: string; action: { type: string } }
          if (record.action.type === 'rule.adjudicate') {
            if (!moderatorWindow) return { ok: false as const, code: 'NOT_ALLOWED' as const, requestId: record.requestId }
            dispatched = true
            moderatorWindow = null
            return { ok: true as const, requestId: record.requestId, replayed: false }
          }
          return { ok: true as const, requestId: record.requestId, replayed: false }
        },
        view(viewer: number | 'moderator') {
          return { viewer, epoch: 0, cursor: 0, events: [],
            windows: viewer === 'moderator' && moderatorWindow ? [moderatorWindow] : [] }
        },
        publicView: () => ({ cursor: 1, events: publicEvents }),
        get nextDeadline() { return moderatorWindow?.expiresAt ?? null },
        get pendingWindow() { return moderatorWindow },
        lastChoice: () => null,
        setExpiryHold() {},
        daySummary: () => ({ publicAlive: [1, 2, 3], nominators: [], pendingExecution: null }),
        reanchorDay: (value: number) => value + 15_000,
        grimoireSnapshot: () => null,
        stop: () => false,
        beginDayPhase(phase: 'private' | 'public' | 'nomination') {
          phases.push(phase)
          if (phase === 'private') {
            moderatorWindow = {
              id: 'private-adjudication', actor: 'moderator', expiresAt: now + 300_000,
              dayPhase: 'private', candidates: [], prompt: '技能裁定',
              adjudication: { seat: 1, roleId: 'fixture', hook: 'day', rules: '规则', reminders: [], sources: ['fixture'] },
            }
          } else {
            moderatorWindow = null
          }
          return true
        },
      }
    },
  }
  const room = new TableRoom('ABCDEF', '主持不阻塞', profile, true)
  assert(room.startAllAi(now))
  assert.equal(room.adjudicatorView(now)?.windows[0]?.id, 'private-adjudication')
  // 主持迟迟未提交（模拟模型挂起），房间时钟仍按半点推进到公聊
  now = publicEvents[0]!.data.data.publicStartsAt
  assert(room.tick(now))
  assert.deepEqual(phases, ['private', 'public'])
  assert.equal(room.view(1, now).day?.stage, 'poll')
  assert.equal(room.adjudicatorView(now)?.windows.some(window => window.id === 'private-adjudication'), false)
  // 迟到的私聊阶段主持裁定被拒绝，不写回执也不触发 dispatch
  const late = room.adjudicatorCommand({ requestId: 'late-judge', epoch: 0,
    action: { type: 'rule.adjudicate', windowId: 'private-adjudication',
      ruling: { mode: 'normal', reason: '迟到', sources: ['fixture'], tools: [] } } }, now)
  assert.equal(late.ok, false)
  assert.equal(['WRONG_PHASE', 'NOT_ALLOWED'].includes(late.code ?? ''), true)
  assert.equal(dispatched, false)
  // 到总点仍能正常进提名
  now = publicEvents[0]!.data.data.discussionEndsAt
  assert(room.tick(now))
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  assert.deepEqual(phases, ['private', 'public', 'nomination'])
})

test('裁定进行中讨论截止不抢开提名，裁定收束后才进入提名', () => {
  let now = 100_000
  let windows: import('../../contracts/src/rules.ts').RuleWindow[] = [{
    id: 'mechanism-77', actor: 'moderator', expiresAt: now + 30_000, candidates: [],
    adjudication: { seat: 1, roleId: 'fixture', hook: 'afterDeath', rules: '测试', reminders: [] },
  }]
  const begins: string[] = []
  const profile: TableProfile = {
    title: '裁定阻塞提名', seats: [1, 2, 3],
    start(at) {
      return {
        dispatch(actor: unknown, input: unknown) {
          const record = input as { action: { type: string; windowId: string } }
          if (actor === 'moderator' && record.action.type === 'rule.adjudicate') {
            windows = windows.filter(window => window.id !== record.action.windowId)
            return { ok: true as const, requestId: 'x', replayed: false }
          }
          return { ok: false as const, code: 'NOT_ALLOWED' as const, requestId: 'x' }
        },
        view(viewer: number | 'moderator') {
          return { viewer, epoch: 0, cursor: 0, events: [], windows: viewer === 'moderator' ? windows : [] }
        },
        publicView: () => ({ cursor: 0, events: [
          { cursor: 1, data: { type: 'rule.effect' as const, kind: 'phase', data: {
            phase: 'day', day: 1, dayStartAt: at, publicStartsAt: at + 30_000,
            discussionEndsAt: at + 60_000, nominationsEndsAt: at + 60_000,
          } } },
        ] }),
        get nextDeadline() { return windows[0]?.expiresAt ?? null },
        get pendingWindow() { return windows[0] ?? null },
        lastChoice: () => null, setExpiryHold() {},
        daySummary: () => ({ publicAlive: [1, 2, 3], nominators: [], pendingExecution: null }),
        reanchorDay: (at2: number) => at2 + 60_000,
        grimoireSnapshot: () => null, stop: () => false,
        beginDayPhase(phase: string) { begins.push(phase); return false },
      }
    },
  }
  const room = new TableRoom('ABCDEF', '裁定阻塞提名', profile, false, { hostSeated: true })
  assert(room.startAllAi(now))
  // 私聊阶段结束仍不应跳进提名，因为说书人裁定尚未收束。
  now += 30_000
  room.tick(now)
  assert.equal(room.view(1, now).day?.stage, 'poll')
  now += 30_000
  room.tick(now)
  assert.equal(room.view(1, now).day?.stage, 'poll', '讨论截止时仍有待裁定窗口，不抢开提名')
  assert(!begins.includes('nomination'))
  // 主持裁定完成，再触发一次时钟，才正常进入提名。
  const judge = room.adjudicatorView(now)!
  const ruling = room.adjudicatorCommand({ requestId: 'finish-window', epoch: judge.epoch,
    action: { type: 'rule.adjudicate', windowId: 'mechanism-77', ruling: {
      mode: 'normal', reason: '完成裁定', sources: ['fixture'], tools: [],
    } } }, now)
  assert(ruling.ok, JSON.stringify(ruling))
  room.tick(now + 1)
  assert.equal(room.view(1, now + 1).day?.stage, 'nomination')
  assert(begins.includes('nomination'))
})
