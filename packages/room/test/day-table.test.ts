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
    ...(options.skipNight ? [] : []),
    { op: 'call', flow: 'day' })
  const roles = ['a', 'b', 'demon'].map(id => ({
    id, sources: ['fixture'], assumptions: [], gaps: [],
    steps: { setup: [], firstNight: [], night: [], day: [], dawn: [], death: [], dayEnd: [],
      beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [] },
  }))
  const rules: MechanismRules = {
    format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script), inputs: ['fixture'], game, roles,
  }
  const module = createMechanismModule(JSON.parse(JSON.stringify(rules)), ['a', 'b', 'demon'])
  return {
    title: '白天流程测试', seats: [1, 2, 3],
    start(now: number) {
      const result = RuleMatch.start({ script, seats: [1, 2, 3], binding: module.binding, module }, now)
      return result.ok ? result.match : null
    },
  }
}

test('白天逐席公屏轮、自由讨论、提名倒计时与公开跳过/超时/剩余席位', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '白天测试', profile())
  assert(room.startAllAi(now))
  const tick = (to: number) => { now = to; room.tick(now) }

  let view = room.view(1, now)
  assert.equal(view.day?.stage, 'speech')
  assert.equal(view.day?.speechTurn?.seat, 1)
  assert.equal(view.rule?.windows.length, 0, '开日提名窗口在发言阶段不可见')
  assert.equal(room.command(2, { requestId: 'early-2', epoch: 0, action: { type: 'chat.public', text: '抢话' } }, now).ok, false)
  const hidden = room.command(1, { requestId: 'open-hidden', epoch: 0, action: { type: 'rule.choose', windowId: 'mechanism-1', candidateId: '开始提名' } }, now)
  assert.equal(hidden.ok, false)
  assert.equal(!hidden.ok && hidden.code, 'WRONG_PHASE')
  assert(room.command(1, { requestId: 'speak-1', epoch: 0, action: { type: 'chat.public', text: '一号公屏发言' } }, now).ok)
  assert(room.view(3, now).events.some(event => event.kind === 'speech.done' && event.seat === 1))
  assert(room.command(2, { requestId: 'skip-2', epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  assert(room.view(2, now).events.some(event => event.kind === 'speech.skip' && event.seat === 2))
  view = room.view(1, now)
  assert.equal(view.day?.speechTurn?.seat, 3)
  const speechDeadline = view.day!.speechTurn!.deadline
  tick(speechDeadline)
  view = room.view(1, now)
  assert.equal(view.day?.stage, 'free')
  assert(view.events.some(event => event.kind === 'speech.timeout' && event.seat === 3), '末席超时明确区别于主动跳过')
  assert.equal(room.command(2, { requestId: 'free-speak', epoch: 0, action: { type: 'chat.public', text: '自由讨论' } }, now).ok, true)
  assert.equal(room.command(1, { requestId: 'free-private', epoch: 0, action: { type: 'chat.private', seat: 2, text: '自由私聊' } }, now).ok, true)
  assert.equal(room.command(1, { requestId: 'free-pass', epoch: 0, action: { type: 'chat.pass' } }, now).ok, true)
  assert.equal(room.view(3, now).day?.stage, 'free')
  assert.equal(room.command(1, { requestId: 'free-pat', epoch: 0, action: { type: 'rule.choose', windowId: 'mechanism-1', candidateId: '开始提名' } }, now).ok, false)

  tick(view.day!.freeEndsAt!)
  view = room.view(1, now)
  assert.equal(view.day?.stage, 'nomination')
  assert(view.events.some(event => event.kind === 'day.nomination'))
  assert.deepEqual(view.day?.remainingNominators, [1, 2, 3])
  assert.equal(view.day?.pendingExecution, null)
  assert.equal(view.rule?.windows[0]?.prompt, '选择一名玩家提名，或跳过提名')
  const turn = view.rule!.windows[0]!
  assert(room.command(1, { requestId: 'skip-nom-1', epoch: 0, action: { type: 'rule.choose', windowId: turn.id, candidateId: '跳过提名' } }, now).ok)
  assert(room.view(3, now).events.some(event => event.kind === 'nomination.skip' && event.seat === 1))
  assert.deepEqual(room.view(3, now).day?.remainingNominators, [2, 3])
  const second = room.view(2, now).rule!.windows[0]!
  assert(room.command(2, { requestId: 'skip-nom-2', epoch: 0, action: { type: 'rule.choose', windowId: second.id, candidateId: '跳过提名' } }, now).ok)
  const last = room.view(3, now)
  assert.deepEqual(last.day?.remainingNominators, [3], '末席作答前知道只剩自己可提名')
  assert.equal(last.day?.pendingExecution, null, '剩余提名资格与已有待处决人选分开')
  const lastWindow = last.rule!.windows[0]!
  assert(room.command(3, { requestId: 'skip-nom-3', epoch: 0, action: { type: 'rule.choose', windowId: lastWindow.id, candidateId: '跳过提名' } }, now).ok)
  assert.deepEqual(room.view(1, now).day?.remainingNominators, [])
})

test('提名超时记录为 nomination.timeout，已有最高票待处决与剩余提名席分离', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '提名测试', profile())
  assert(room.startAllAi(now))
  while (room.view(1, now).day?.stage !== 'nomination') {
    const day = room.view(1, now).day!
    now = day.stage === 'speech' ? day.speechTurn!.deadline : day.freeEndsAt!
    room.tick(now)
  }
  const first = room.view(1, now).rule!.windows[0]!
  assert(room.command(1, { requestId: 'nominate', epoch: 0, action: { type: 'rule.choose', windowId: first.id, candidateId: '2' } }, now).ok)
  // 提名后先 A 陈述提名理由、再 B 回应，然后才进入投票。
  const reason = room.view(1, now).rule!.windows[0]!
  assert.equal(reason.intent, 'nomination-reason')
  assert(room.command(1, { requestId: 'reason', epoch: 0, action: { type: 'rule.speak', windowId: reason.id, text: '他昨晚站在门口' } }, now).ok)
  const response = room.view(2, now).rule!.windows[0]!
  assert.equal(response.intent, 'nomination-response')
  assert(room.command(2, { requestId: 'response', epoch: 0, action: { type: 'rule.speak', windowId: response.id, text: '我昨晚确实在房间' } }, now).ok)
  // 新流程先给并发公开意向窗，再按序确认；意向不等于有效票。
  let voteWindows = [1, 2, 3].flatMap(seat => room.view(seat, now).rule!.windows.map(window => ({ seat, window })))
  assert(voteWindows.some(item => item.window.intent === 'ballot-intent' && item.seat !== 2))
  const confirmWindow = voteWindows.find(item => item.window.intent === 'ballot-confirm')!
  assert(confirmWindow)
  assert(room.command(confirmWindow.seat, { requestId: `confirm-${confirmWindow.seat}`, epoch: 0,
    action: { type: 'rule.choose', windowId: confirmWindow.window.id, candidateId: '赞成' } }, now).ok)
  voteWindows = [3, 1, 2].flatMap(seat => room.view(seat, now).rule!.windows.map(window => ({ seat, window })))
  for (const { seat, window } of voteWindows) {
    if (window.intent === 'ballot-intent') {
      assert(room.command(seat, { requestId: `intent-${seat}`, epoch: 0,
        action: { type: 'rule.choose', windowId: window.id, candidateId: '赞成' } }, now).ok)
    }
  }
  // 意向按顺序自动转成有效票，直到下一位尚未表态者需要确认（或无待确认窗口）。
  for (const seat of [1, 2, 3]) {
    const window = room.view(seat, now).rule!.windows[0]
    if (window?.intent === 'ballot-confirm') {
      assert(room.command(seat, { requestId: `confirm2-${seat}`, epoch: 0,
        action: { type: 'rule.choose', windowId: window.id, candidateId: '赞成' } }, now).ok)
    }
  }
  assert(room.view(2, now).day?.pendingExecution === 2 || room.view(3, now).day?.pendingExecution === 2,
    '已有最高票待处决人选')
  assert(room.view(2, now).day?.remainingNominators.includes(2))
  assert(room.view(2, now).day?.remainingNominators.includes(3))
  now += 120_001
  room.tick(now)
  const after = room.view(3, now)
  assert(after.events.some(event => event.kind === 'nomination.timeout' && event.seat === 2))
  assert(!after.events.some(event => event.kind === 'nomination.skip' && event.seat === 2))
  assert.equal(after.day?.pendingExecution, 2, '提名资格变化不改变已有待处决人选')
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

test('末席超过旧日截止后，自由讨论与提名倒计时重新起算而非被旧 deadline 截断', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '超时重起算', profile())
  assert(room.startAllAi(now))
  const oldNominationDeadline = room.view(1, now).day!.nominationsEndsAt
  // 前两席各自超时后，第三席拖过原来开日截止才结束；之后仍应有完整自由讨论。
  while (room.view(1, now).day?.speechTurn?.seat !== 3) {
    now = room.view(1, now).day!.speechTurn!.deadline
    room.tick(now)
  }
  now = oldNominationDeadline + 5_000
  room.tick(now)
  const freeView = room.view(1, now)
  assert(freeView.day?.stage === 'free')
  assert(now > oldNominationDeadline, '测试需确实跨过旧开日截止')
  assert.equal(freeView.day?.freeEndsAt, now + 30_000, '最后一席后才起算完整自由讨论')
  now = freeView.day!.freeEndsAt!
  room.tick(now)
  const nom = room.view(1, now).day!
  assert.equal(nom.stage, 'nomination')
  assert(nom.nominationsEndsAt > oldNominationDeadline, '新提名截止晚于旧开日截止')
  const firstTurnExpires = room.view(1, now).rule?.windows[0]?.expiresAt ?? 0
  assert(firstTurnExpires > oldNominationDeadline && firstTurnExpires <= nom.nominationsEndsAt, '引擎提名窗口使用新的截止')
  assert.equal(room.view(1, now).rule?.windows[0]?.prompt, '选择一名玩家提名，或跳过提名')
  assert(firstTurnExpires > oldNominationDeadline, '首个提名窗口不早于新的倒计时')
  assert.equal(room.view(1, now).rule?.windows[0]?.expiresAt, firstTurnExpires)
  assert(nom.nominationsEndsAt > oldNominationDeadline)
})

test('跨日回归：前日已提名者次日仍可提名，且规则窗口带结构化用途标识', () => {
  // 同一房间从第 1 天走到第 2 天：第 1 天 1 号已提名，第 2 天引擎 nominators 为空后仍需允许 1 号提名。
  const script = parsed.document
  const game = structuredClone(base)
  const roles = ['a', 'b', 'demon'].map(id => ({
    id, sources: ['fixture'], assumptions: [], gaps: [],
    steps: { setup: [], firstNight: [], night: [], day: [], dawn: [], death: [], dayEnd: [],
      beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [] },
  }))
  const module = createMechanismModule(JSON.parse(JSON.stringify({
    format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script), inputs: ['fixture'], game, roles,
  })), ['a', 'b', 'demon'])
  let now = 1_000
  const room = new TableRoom('ABCDEF', '跨日回归', {
    title: '跨日回归', seats: [1, 2, 3],
    start(at) {
      const result = RuleMatch.start({ script, seats: [1, 2, 3], binding: module.binding, module }, at)
      return result.ok ? result.match : null
    },
  })
  assert(room.startAllAi(now))
  const goDay2 = () => {
    for (let guard = 0; guard < 80; guard++) {
      const day = room.view(1, now).day
      if (day?.day === 2) return day
      if (day?.stage === 'speech') {
        now = day.speechTurn!.deadline
      } else if (day?.stage === 'free') {
        now = day.freeEndsAt!
      } else if (day?.stage === 'nomination') {
        // 1 号提名 2 号，全体投反对，2/3 号跳过，走完第 1 天。
        const first = room.view(1, now).rule?.windows[0]
        if (day.remainingNominators.includes(1) && first?.intent === 'nomination-turn') {
          assert.equal(room.command(1, { requestId: 'd1-nom', epoch: 0, action: {
            type: 'rule.choose', windowId: first.id, candidateId: '2',
          } }, now).ok, true)
          for (const seat of [1, 2, 3]) {
            const vote = room.view(seat, now).rule?.windows[0]
            if (vote && vote.candidates.some(candidate => candidate.id === '反对')) {
              assert.equal(room.command(seat, { requestId: `d1-vote-${seat}`, epoch: 0, action: {
                type: 'rule.choose', windowId: vote.id, candidateId: '反对',
              } }, now).ok, true)
            }
          }
        }
        for (const seat of day.remainingNominators) {
          const window = room.view(seat, now).rule?.windows[0]
          if (window?.intent === 'nomination-turn') {
            assert.equal(room.command(seat, { requestId: `d1-skip-${seat}`, epoch: 0, action: {
              type: 'rule.choose', windowId: window.id, candidateId: '跳过提名',
            } }, now).ok, true)
          }
        }
        now += 60_000
      } else {
        now += 60_000
      }
      room.tick(now)
    }
    throw new Error('未进入第 2 天')
  }
  const day2 = goDay2()
  assert.equal(day2.day, 2)
  // 进入第 2 天白天后，等房间完成公屏轮/自由讨论，进入提名窗口再核对。
  while (room.view(1, now).day?.stage !== 'nomination') {
    const current = room.view(1, now).day!
    now = current.stage === 'speech' ? current.speechTurn!.deadline : current.freeEndsAt!
    room.tick(now)
  }
  assert.equal(room.view(1, now).rule?.windows[0]?.intent, 'nomination-turn', '第 2 天引擎窗口带结构化用途')
  assert.deepEqual(room.view(1, now).day?.remainingNominators, [1, 2, 3], '前日提名不扣减次日剩余提名席')
  assert.equal(room.view(1, now).day?.pendingExecution, null)
})
