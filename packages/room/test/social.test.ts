import assert from 'node:assert/strict'
import test from 'node:test'
import { TableRoom } from '../src/table.ts'
import type { TableProfile } from '../src/table.ts'
import { RuleMatch } from '../../engine/src/rule-match.ts'
import type { RuleModule, RuleTransition } from '../../engine/src/rule-module.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { aiTurnDuration, humanTurnDuration } from '../../contracts/src/table.ts'
import type { RuleWindow } from '../../contracts/src/rules.ts'

const parsed = parseScriptJson('["_1","_2","_3"]')
if (!parsed.ok) throw new Error('测试剧本无效')
const script = parsed.document
const seats = [1, 2, 3]
const binding = { moduleId: 'fixture.social', version: '1' }

type DayState = { failed: string[] }
const module: RuleModule<DayState> = {
  binding,
  roleIds: ['_1', '_2', '_3'],
  assess: () => ({ outcome: 'covered' }),
  initialize(_, now): RuleTransition<DayState> {
    return {
      state: { failed: [] },
      windows: [{ id: 'day-window', actor: 1, expiresAt: now + 30_000, candidates: [{ id: 'wait', label: '等待' }] }],
      events: [{ audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: {
        phase: 'day', day: 1, dayStartAt: now, publicStartsAt: now + 180_000,
        discussionEndsAt: now + 360_000, nominationsEndsAt: now + 360_000,
      } } }],
    }
  },
  resolve(state: DayState, resolution): RuleTransition<DayState> {
    return { state: { failed: [...state.failed, `${resolution.window.id}:${resolution.type}`] }, windows: [], events: [] }
  },
  daySummary: () => ({ publicAlive: [...seats], nominators: [], pendingExecution: null }),
  reanchorDay: (_state, now) => now + 180_000,
}

type StubMatch = {
  windows: { id: string; actor: number; expiresAt: number; candidates: { id: string; label: string }[] }[]
  failed: string[]
  dispatched: unknown[]
}
function profile(fail = false): TableProfile {
  return {
    title: '社交测试', seats,
    start(now) {
      if (!fail) {
        const result = RuleMatch.start({ script, seats, binding, module }, now)
        return result.ok ? result.match : null
      }
      const stub: StubMatch = {
        windows: [{ id: 'day-window', actor: 1, expiresAt: now + 30_000, candidates: [{ id: 'wait', label: '等待' }] }],
        failed: [], dispatched: [],
      }
      const publicView = (at: number) => ({ cursor: 0, events: [
        { cursor: 1, data: { type: 'rule.effect' as const, kind: 'phase', data: {
          phase: 'day', day: 1, dayStartAt: now, publicStartsAt: now + 180_000,
          discussionEndsAt: now + 360_000, nominationsEndsAt: now + 360_000,
        } } },
        ...stub.failed.map((id, index) => ({ cursor: index + 2, data: { type: 'rule.choice' as const,
          window: { id, actor: 1, expiresAt: now + 30_000, candidates: [] }, candidateId: null, at } })),
      ] })
      return {
        dispatch(actor: unknown, input: unknown) {
          stub.dispatched.push({ actor, input })
          return { ok: false as const, code: 'NOT_ALLOWED' as const, requestId: 'x' }
        },
        view(viewer: number) {
          return { viewer, epoch: 0, cursor: 0,
            events: viewer === 1 ? publicView(now).events : [],
            windows: viewer === 1 ? stub.windows : [] }
        },
        publicView,
        get nextDeadline() { return stub.windows[0]?.expiresAt ?? null },
        get pendingWindow() { return stub.windows[0] ?? null },
        lastChoice() { return null },
        setExpiryHold() {},
        daySummary: () => ({ publicAlive: [...seats], nominators: [], pendingExecution: null }),
        reanchorDay: (at: number) => at + 180_000,
        grimoireSnapshot: () => null,
        stop: () => false,
        failWindow(actor: number | 'moderator', windowId: string) {
          const index = stub.windows.findIndex(item => item.id === windowId && item.actor === actor)
          if (index < 0) return false
          stub.windows.splice(index, 1)
          stub.failed.push(windowId)
          return true
        },
      }
    },
  }
}

function atPrivate(now = 1_000) {
  const room = new TableRoom('ABCDEF', '社交', profile(), true)
  assert(room.startAllAi(now))
  return { room, now }
}

function endPhase(room: TableRoom, now: number, privatePhase = true) {
  if (privatePhase) {
    for (const seat of seats) {
      assert(room.command(seat, { requestId: `end-private-${seat}`, epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
    }
    return
  }
  assert.equal(room.view(1, now).day?.stage, 'poll')
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `skip-poll-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'free')
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `end-public-${seat}`, epoch: 0, action: { type: 'chat.ready', stage: 'public', ready: true } }, now).ok)
  }
}

test('开日私聊→公聊轮询→自由公聊；AI 20 秒、真人 120 秒，合法发言和结束立即推进', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '时间', profile())
  const second = room.join('真人二')
  assert(second)
  for (const seat of [1, 2]) assert(room.command(seat, { requestId: `ready-${seat}`, epoch: 0, action: { type: 'room.ready', ready: true } }, now).ok)
  assert(room.command(1, { requestId: 'start', epoch: 0, action: { type: 'room.start' } }, now).ok)
  let view = room.view(1, now)
  assert.equal(view.day?.stage, 'private')
  assert(room.command(1, { requestId: 'p1-end', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  assert(room.command(2, { requestId: 'p2-end', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  assert(room.command(3, { requestId: 'p3-end', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  view = room.view(1, now)
  assert.equal(view.day?.stage, 'poll')
  assert.equal(view.day?.speechTurn?.deadline, now + humanTurnDuration)
  assert(room.command(1, { requestId: 'skip-poll-1', epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  view = room.view(2, now)
  assert.equal(view.day?.speechTurn?.deadline, now + humanTurnDuration)
  assert(room.command(2, { requestId: 'skip-poll-2', epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  view = room.view(3, now)
  assert.equal(view.day?.speechTurn?.deadline, now + aiTurnDuration)
  assert.equal(room.deadline, now + aiTurnDuration)
  now += aiTurnDuration
  assert(room.tick(now))
  view = room.view(1, now)
  assert.equal(view.day?.stage, 'free')
  assert(view.events.some(event => event.kind === 'speech.timeout' && event.seat === 3))
})

test('私聊阶段直达私聊无需邀请或接受，仅双方可见，接收可以不回；公聊阶段禁止私聊', () => {
  const { room, now } = atPrivate()
  assert.equal(room.command(1, { requestId: 'dm', epoch: 0, action: { type: 'chat.private', seat: 2, text: '只给二号' } }, now).ok, true)
  assert(room.view(1, now).events.some(event => event.kind === 'chat.private' && event.to === 2))
  assert(room.view(2, now).events.some(event => event.kind === 'chat.private' && event.text === '只给二号'))
  assert(!room.view(3, now).events.some(event => event.kind === 'chat.private'))
  assert.match(JSON.stringify(room.publicHostView(now)), /^((?!只给二号).)*$/)
  assert.equal(room.command(1, { requestId: 'dm-self', epoch: 0, action: { type: 'chat.private', seat: 1, text: '自己' } }, now).ok, false)
  assert.equal(room.command(3, { requestId: 'pub-private-phase', epoch: 0, action: { type: 'chat.public', text: '不能公聊' } }, now).ok, false)
  endPhase(room, now, true)
  assert.equal(room.view(1, now).day?.stage, 'poll')
  assert.equal(room.command(2, { requestId: 'after-private-phase', epoch: 0, action: { type: 'chat.private', seat: 1, text: '不能发' } }, now).ok, false)
  endPhase(room, now, false)
  assert.equal(room.view(1, now).day?.stage, 'nomination')
})

test('中点与总点自动切换，不重起表，无输入也推进到提名', () => {
  const { room, now } = atPrivate()
  const day = room.view(1, now).day!
  room.tick(day.publicStartsAt - 1)
  assert.equal(room.view(1, day.publicStartsAt - 1).day?.stage, 'private')
  room.tick(day.publicStartsAt)
  assert.equal(room.view(1, day.publicStartsAt).day?.stage, 'poll')
  room.tick(day.discussionEndsAt - 1)
  assert.notEqual(room.view(1, day.discussionEndsAt - 1).day?.stage, 'nomination')
  room.tick(day.discussionEndsAt)
  assert.equal(room.view(1, day.discussionEndsAt).day?.stage, 'nomination')
  assert(room.view(1, day.discussionEndsAt).day?.stage === 'nomination')
})

test('私聊阶段所有 AI 同时有直发机会；1号挂住时恶魔和爪牙仍能直发，消息即时到达且保留接收席机会，旁席不可见', () => {
  const now = 1_000
  const room = new TableRoom('ABCDEF', '混合', profile(), true)
  assert(room.command(1, { requestId: 'ready-1', epoch: 0, action: { type: 'room.ready', ready: true } }, now).ok)
  assert(room.command(1, { requestId: 'start', epoch: 0, action: { type: 'room.start' } }, now).ok)
  assert.equal(room.isAiSeat(1), false)
  assert.equal(room.isAiSeat(2), true)
  assert.equal(room.isAiSeat(3), true)
  assert.equal(room.view(1, now).day?.stage, 'private')
  const first = room.aiView(2, now).agentConversation
  const second = room.aiView(3, now).agentConversation
  assert(first && second, '并发有界机会，不被1号发言串行垄断')
  assert(first.actions.some(action => action.type === 'chat.private' && action.seat === 1))
  assert(first.actions.some(action => action.type === 'chat.ready' && action.stage === 'private' && action.ready))
  assert(room.command(1, { requestId: 'dm-human', epoch: 0, action: { type: 'chat.private', seat: 2, text: '问二号' } }, now).ok)
  const kept = room.aiView(2, now).agentConversation
  assert(kept && kept.id === first.id, '消息到达不替换接收席已有机会')
  assert(kept.actions.some(action => action.type === 'chat.private' && action.seat === 1))
  assert(room.aiConversationCommand(2, { requestId: 'dm-ai', epoch: 0, opportunityId: kept.id,
    action: { type: 'chat.private', seat: 3, text: '只给三号' } }, now).ok)
  assert(room.view(3, now).events.some(event => event.kind === 'chat.private' && event.text === '只给三号'))
  assert(room.aiView(3, now).agentConversation, '接收席保持可回复机会')
  assert(!room.view(1, now).events.some(event => event.kind === 'chat.private' && event.text === '只给三号'))
})

const tenSeats = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
function tenSeatProfile(): TableProfile {
  const tenScript = parseScriptJson('["_1"]')
  if (!tenScript.ok) throw new Error('十人桌测试剧本无效')
  const tenBinding = { moduleId: 'fixture.social10', version: '1' }
  const tenModule: RuleModule<DayState> = {
    binding: tenBinding,
    roleIds: ['_1'],
    assess: () => ({ outcome: 'covered' }),
    initialize(_, at): RuleTransition<DayState> {
      return {
        state: { failed: [] },
        windows: [],
        events: [{ audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: {
          phase: 'day', day: 1, dayStartAt: at, publicStartsAt: at + 300_000,
          discussionEndsAt: at + 600_000, nominationsEndsAt: at + 600_000,
        } } }],
      }
    },
    resolve(state: DayState): RuleTransition<DayState> {
      return { state, windows: [], events: [] }
    },
    daySummary: () => ({ publicAlive: [...tenSeats], nominators: [], pendingExecution: null }),
    reanchorDay: (_state, at) => at + 300_000,
  }
  return {
    title: '十人桌', seats: tenSeats,
    start(at) {
      const result = RuleMatch.start({ script: tenScript.document, seats: tenSeats, binding: tenBinding, module: tenModule }, at)
      return result.ok ? result.match : null
    },
  }
}

test('10人桌慢席已有窗口期间连续19条私聊：消息照常送达、窗口ID与配额不变、提交后仍有新机会', () => {
  const now = 2_000
  const room = new TableRoom('ABCDEF', '十人桌', tenSeatProfile(), true)
  assert(room.startAllAi(now))
  const first = room.aiView(2, now).agentConversation
  assert(first, '慢席先获得有效私聊窗口')
  assert.equal(first.expiresAt, Math.min(now + 45_000, now + 300_000))
  const senders = [1, 3, 4, 5, 6, 7, 8, 9, 10]
  for (let index = 0; index < 19; index++) {
    const sender = senders[index % senders.length]!
    assert(room.command(sender, { requestId: `incoming-${index}`, epoch: 0,
      action: { type: 'chat.private', seat: 2, text: `来信${index + 1}` } }, now).ok)
  }
  const receiver = room.view(2, now)
  for (let index = 0; index < 19; index++) {
    assert(receiver.events.some(event => event.kind === 'chat.private' && event.to === 2 && event.text === `来信${index + 1}`))
  }
  assert(!room.view(3, now).events.some(event => event.kind === 'chat.private' && event.text === '来信1'), '旁席看不到他人来信')
  assert.doesNotMatch(JSON.stringify(room.publicHostView(now)), /来信1/)
  const kept = room.aiView(2, now).agentConversation
  assert(kept, '接收席保持机会')
  assert.equal(kept.id, first.id, '多条来信不替换已有窗口')
  assert.equal(kept.expiresAt, first.expiresAt, '到期时间不被重写')
  assert(kept.actions.some(action => action.type === 'chat.private' && action.seat === 1))
  assert(room.aiConversationCommand(2, { requestId: 'answer-original-window', epoch: 0, opportunityId: first.id,
    action: { type: 'chat.private', seat: 1, text: '收到' } }, now).ok, '原窗口ID仍可提交')
  const next = room.aiView(2, now).agentConversation
  assert(next, '19条来信未耗光配额，提交后仍可获得新机会')
  assert.notEqual(next.id, first.id)
})

test('本席 AI 未提交私聊机会时只释放本席机会，不冒充主动结束', () => {
  const now = 1_000
  const { room } = atPrivate(now)
  const opp = room.aiView(1, now).agentConversation
  assert(opp)
  assert(room.decisionFailed(1, { requestId: 'failed-1', epoch: 0, windowId: opp.id }, now).ok)
  const view = room.view(1, now)
  assert.equal(view.day?.stage, 'private')
  assert(!view.events.some(event => event.kind === 'speech.skip' && event.seat === 1))
  assert(!room.decisionFailed(1, { requestId: 'foreign', epoch: 0, windowId: opp.id }, now).ok)
})

test('规则窗口未提交只走本席专用失败入口，调用引擎 failWindow，不替人选择', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '规则未提交', profile(true), true)
  assert(room.startAllAi(now))
  endPhase(room, now, true); endPhase(room, now, false)
  const window = room.view(1, now).rule!.windows[0]!
  assert.equal(window.id, 'day-window')
  now = window.expiresAt - 1
  const receipt = room.decisionFailed(1, { requestId: 'failed-window', epoch: 0, windowId: window.id }, now)
  assert.equal(receipt.ok, true)
  assert(room.view(1, now).rule!.events.some(({ data }) => data.type === 'rule.choice' && data.candidateId === null))
  assert.deepEqual(room.decisionFailed(1, { requestId: 'failed-window', epoch: 0, windowId: window.id }, now),
    { ok: true, requestId: 'failed-window', replayed: true })
  assert.equal(room.decisionFailed(2, { requestId: 'foreign-seat', epoch: 0, windowId: window.id }, now).ok, false)
})

test('提名理由/回应按本席规则窗口转发 rule.speak，发言与选择都只认本窗', () => {
  const now = 1_000
  const dispatched: unknown[] = []
  let windows: RuleWindow[] = []
  const profile: TableProfile = {
    title: '提名规则转发', seats,
    start(at) {
      windows = [
        { id: 'reason-1', actor: 1, expiresAt: at + 30_000, intent: 'nomination-reason', ballotId: 'b-1', candidates: [] },
        { id: 'ballot-1', actor: 2, expiresAt: at + 40_000, intent: 'ballot-intent', ballotId: 'b-1',
          candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] },
      ]
      return {
        dispatch(actor: unknown, input: unknown) {
          dispatched.push({ actor, input })
          const record = input as { action: { type: string; windowId: string; candidateId?: string }; requestId: string }
          const action = record.action
          const target = windows.find(item => item.id === action.windowId)
          if (!target || target.actor !== actor ||
              (action.type === 'rule.speak' && target.intent !== 'nomination-reason') ||
              (action.type === 'rule.choose' && (!action.candidateId || !target.candidates.some(c => c.id === action.candidateId)))) {
            return { ok: false as const, code: 'NOT_ALLOWED' as const, requestId: record.requestId }
          }
          windows = windows.filter(item => item !== target)
          return { ok: true as const, requestId: record.requestId, replayed: false }
        },
        view(viewer: number) {
          return { viewer, epoch: 0, cursor: 0, events: [],
            windows: windows.filter(item => item.actor === viewer && (item.candidates.length > 0 || item.intent === 'nomination-reason')) }
        },
        publicView: () => ({ cursor: 0, events: [
          { cursor: 1, data: { type: 'rule.effect' as const, kind: 'phase', data: {
            phase: 'day', day: 1, dayStartAt: at, publicStartsAt: at + 180_000,
            discussionEndsAt: at + 360_000, nominationsEndsAt: at + 360_000,
          } } },
        ] }),
        get nextDeadline() { return null }, get pendingWindow() { return null },
        lastChoice: () => null, setExpiryHold() {},
        daySummary: () => ({ publicAlive: [...seats], nominators: [], pendingExecution: null }),
        reanchorDay: (at2: number) => at2 + 180_000, grimoireSnapshot: () => null, stop: () => false,
      }
    },
  }
  const room = new TableRoom('ABCDEF', '提名转发', profile, true)
  assert(room.startAllAi(now))
  assert.equal(room.view(1, now).day?.stage, 'private')
  assert.equal(room.view(1, now).rule?.windows.length, 0)
  endPhase(room, now, true); endPhase(room, now, false)
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  assert.equal(room.view(1, now).rule?.windows[0]?.id, 'reason-1')
  assert.equal(room.command(2, { requestId: 'wrong-seat', epoch: 0, action: { type: 'rule.speak', windowId: 'reason-1', text: '替人说' } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'reason-empty', epoch: 0, action: { type: 'rule.speak', windowId: 'reason-1', text: '   ' } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'reason', epoch: 0, action: { type: 'rule.speak', windowId: 'reason-1', text: ' 他昨晚站在门口 ' } }, now).ok, true)
  assert.equal(room.command(2, { requestId: 'vote-intent', epoch: 0, action: { type: 'rule.choose', windowId: 'ballot-1', candidateId: '赞成' } }, now).ok, true)
})

test('未提交的规则裁定在自然终局后可原样重放，改名或改内容仍被拒绝', () => {
  const now = 1_000
  let finished = false
  const profile: TableProfile = {
    title: '终局重放', seats,
    start(at) {
      let windows: RuleWindow[] = [{ id: 'reason-1', actor: 1, expiresAt: at + 60_000, candidates: [{ id: 'ok', label: '确认' }], intent: 'nomination-reason' }]
      return {
        dispatch() { return { ok: true as const, requestId: 'x', replayed: false } },
        view(viewer: number) {
          return { viewer, epoch: 0, cursor: 0, events: finished
            ? [{ cursor: 1, data: { type: 'rule.effect' as const, kind: 'game-over', data: { winner: 'good' } } }]
            : [], windows: viewer === 1 ? windows : [] }
        },
        publicView: () => ({ cursor: 0, events: [
          { cursor: 1, data: { type: 'rule.effect' as const, kind: 'phase', data: {
            phase: 'day', day: 1, dayStartAt: at, publicStartsAt: at + 180_000,
            discussionEndsAt: at + 360_000, nominationsEndsAt: at + 360_000,
          } } },
          ...(finished ? [{ cursor: 2, data: { type: 'rule.effect' as const, kind: 'game-over', data: { winner: 'good' } } }] : []),
        ] }),
        get nextDeadline() { return null }, get pendingWindow() { return null },
        lastChoice: () => null, setExpiryHold() {},
        daySummary: () => ({ publicAlive: [...seats], nominators: [], pendingExecution: null }),
        reanchorDay: (at2: number) => at2 + 180_000, grimoireSnapshot: () => null, stop: () => false,
        failWindow(actor: number | 'moderator', windowId: string) {
          if (!windows.some(item => item.id === windowId && item.actor === actor)) return false
          windows = []; finished = true; return true
        },
      }
    },
  }
  const room = new TableRoom('ABCDEF', '终局重放', profile, true)
  assert(room.startAllAi(now))
  endPhase(room, now, true); endPhase(room, now, false)
  const receipt = room.decisionFailed(1, { requestId: 'failed-1', epoch: 0, windowId: 'reason-1' }, now)
  assert.deepEqual(receipt, { ok: true, requestId: 'failed-1', replayed: false })
  assert.equal(room.phase, 'ended')
  assert.deepEqual(room.decisionFailed(1, { requestId: 'failed-1', epoch: 0, windowId: 'reason-1' }, now),
    { ok: true, requestId: 'failed-1', replayed: true })
  assert.deepEqual(room.decisionFailed(2, { requestId: 'failed-1', epoch: 0, windowId: 'reason-1' }, now),
    { ok: false, requestId: 'failed-1', code: 'WRONG_PHASE' })
})

test('私聊机会用尽不提前切阶段：仍需全员准备或到半点硬截止', () => {
  const now = 1_000
  const { room } = atPrivate(now)
  const day = room.view(1, now).day!
  const limit = Math.max(4, seats.length * 2)
  const peerOf = (seat: number) => seat === 1 ? 2 : 1
  for (const seat of seats) {
    for (let index = 0; index < limit; index++) {
      const opportunity = room.aiView(seat, now).agentConversation
      assert(opportunity, `第${index + 1}次机会应存在`)
      assert(room.aiConversationCommand(seat, { requestId: `quota-${seat}-${index}`, epoch: 0,
        opportunityId: opportunity.id, action: { type: 'chat.private', seat: peerOf(seat), text: `消息${seat}-${index}` } }, now).ok)
    }
    assert.equal(room.aiView(seat, now).agentConversation, undefined, '机会用尽后不再给入口')
  }
  const after = room.view(1, now)
  assert.equal(after.day?.stage, 'private', '机会用尽不能替代全桌准备')
  assert.equal(after.day?.readyCount, 0, '自动发言不冒充准备')
  assert.equal(now < day.publicStartsAt, true)
  assert.equal(after.events.some(event => event.kind === 'day.poll'), false)
})

test('名额用尽后仍能接收私聊；慢席在途不阻塞其他席发送或更新自己的机会', () => {
  const now = 1_000
  const { room } = atPrivate(now)
  const limit = Math.max(4, seats.length * 2)
  for (let index = 0; index < limit; index++) {
    const opportunity = room.aiView(1, now).agentConversation!
    assert(room.aiConversationCommand(1, { requestId: `one-${index}`, epoch: 0,
      opportunityId: opportunity.id, action: { type: 'chat.private', seat: 2, text: `耗额${index}` } }, now).ok)
  }
  assert.equal(room.aiView(1, now).agentConversation, undefined)
  const secondBefore = room.aiView(2, now).agentConversation!
  const thirdBefore = room.aiView(3, now).agentConversation!
  assert(secondBefore && thirdBefore, '慢席与发送席各有独立在途机会')
  assert(room.aiConversationCommand(2, { requestId: 'two-fast', epoch: 0, opportunityId: secondBefore.id,
    action: { type: 'chat.private', seat: 1, text: '给名额用尽席位' } }, now).ok)
  assert(room.aiConversationCommand(3, { requestId: 'three-fast', epoch: 0, opportunityId: thirdBefore.id,
    action: { type: 'chat.private', seat: 2, text: '给慢席' } }, now).ok)
  assert(room.view(1, now).events.some(event => event.kind === 'chat.private' && event.from === 2 && event.text === '给名额用尽席位'))
  assert.equal(room.aiView(1, now).agentConversation, undefined, '用尽席位能收信但不能因此重新获得入口')
  assert(room.view(2, now).events.some(event => event.kind === 'chat.private' && event.from === 3 && event.text === '给慢席'))
  assert.equal(room.view(3, now).events.some(event => event.kind === 'chat.private' && event.from === 2 && event.text === '给名额用尽席位'), false)
  const secondAfter = room.aiView(2, now).agentConversation
  assert(secondAfter && secondAfter.id !== secondBefore.id, '本席提交后立即推进到新机会，不等旁席')
  const keptThird = room.aiView(3, now).agentConversation
  assert(keptThird && keptThird.id !== thirdBefore.id, '提交席自己的旧机会被消费')
  const otherBefore = room.aiView(2, now).agentConversation!
  assert(room.aiConversationCommand(3, { requestId: 'three-again', epoch: 0, opportunityId: keptThird.id,
    action: { type: 'chat.private', seat: 2, text: '再给慢席' } }, now).ok)
  assert.equal(room.aiView(2, now).agentConversation?.id, otherBefore.id, '旁席提交不改写其他席位在途机会')
  assert.equal(room.view(2, now).day?.stage, 'private')
})

test('自由公聊全员机会用尽不提前开提名：仍需全员准备或到总点硬截止', () => {
  const now = 1_000
  const { room } = atPrivate(now)
  const day = room.view(1, now).day!
  endPhase(room, now, true)
  assert.equal(room.view(1, now).day?.stage, 'poll')
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `skip-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'free')
  const limit = Math.max(4, seats.length * 2)
  for (const seat of seats) {
    for (let index = 0; index < limit; index++) {
      const opportunity = room.aiView(seat, now).agentConversation
      assert(opportunity, `公聊第${index + 1}次机会应存在`)
      assert(room.aiConversationCommand(seat, { requestId: `free-${seat}-${index}`, epoch: 0,
        opportunityId: opportunity.id, action: { type: 'chat.public', text: `公聊${seat}-${index}` } }, now).ok)
    }
  }
  const after = room.view(1, now)
  assert.equal(after.day?.stage, 'free', '机会用尽不能替代全桌准备')
  assert.equal(after.day?.readyCount, 0, '自动发言不冒充准备')
  assert.equal(now < day.discussionEndsAt, true)
  assert.equal(after.events.some(event => event.kind === 'day.nomination'), false)
})

test('AI 准备后收到私信不自动撤回准备；沉默不冒充准备，来信仍可在原合法窗口内回复', () => {
  const now = 1_000
  const { room } = atPrivate(now)
  assert(room.command(1, { requestId: 'ready-1', epoch: 0, action: { type: 'chat.ready', stage: 'private', ready: true } }, now).ok)
  assert.equal(room.view(1, now).day?.selfReady, true)
  // 准备后未提交新的对话机会：沉默只结束本席当前机会，不撤回准备。
  assert(room.command(2, { requestId: 'dm-to-ready', epoch: 0, action: { type: 'chat.private', seat: 1, text: '准备后收到一条私信' } }, now).ok)
  assert.equal(room.view(1, now).day?.selfReady, true, '收信不自动撤回本席准备')
  const opportunity = room.aiView(1, now).agentConversation
  assert(opportunity, '已准备席位收到合法私信仍有原阶段合法回复机会')
  assert(opportunity.actions.some(action => action.type === 'chat.private' && action.seat === 2))
  const reply = room.aiConversationCommand(1, { requestId: 'reply-to-ready', epoch: 0, opportunityId: opportunity.id,
    action: { type: 'chat.private', seat: 2, text: '收到' } }, now)
  assert(reply.ok)
  assert.equal(room.view(1, now).day?.selfReady, false, '本席发言成功后自动撤回准备')
  // 未提交报告不等于准备，后续合法来信任然会给机会。
  const opp = room.aiView(1, now).agentConversation
  assert(opp)
  assert(room.decisionFailed(1, { requestId: 'failed-private', epoch: 0, windowId: opp.id }, now).ok)
  assert.equal(room.view(1, now).day?.selfReady, false)
  assert.equal(room.view(1, now).day?.readyCount, 0)
  assert(room.command(2, { requestId: 'dm-again', epoch: 0, action: { type: 'chat.private', seat: 1, text: '再次来消息' } }, now).ok)
  assert(room.aiView(1, now).agentConversation, '沉默/未提交后仍能接收并回复')
})

test('主持未提交只结算当前裁定窗口，不能替玩家窗口失败或越权重放', () => {
  const now = 1_000
  let windows: RuleWindow[] = [{
    id: 'mechanism-77', actor: 'moderator', expiresAt: now + 60_000, candidates: [],
    adjudication: { seat: 1, roleId: 'fixture', hook: 'afterDeath', rules: '测试', reminders: [] },
  }]
  const failed: string[] = []
  const profile: TableProfile = {
    title: '主持未提交', seats, start(at) {
      return {
        dispatch() { return { ok: true as const, requestId: 'x', replayed: false } },
        view(viewer: number | 'moderator') {
          return { viewer, epoch: 0, cursor: 0, events: [],
            windows: viewer === 'moderator' ? windows : [] }
        },
        publicView: () => ({ cursor: 0, events: [] }),
        get nextDeadline() { return windows[0]?.expiresAt ?? null },
        get pendingWindow() { return windows[0] ?? null },
        lastChoice: () => null, setExpiryHold() {},
        daySummary: () => ({ publicAlive: [...seats], nominators: [], pendingExecution: null }),
        reanchorDay: (at: number) => at + 60_000, grimoireSnapshot: () => null, stop: () => false,
        failWindow(actor: number | 'moderator', windowId: string) {
          if (!windows.some(item => item.id === windowId && item.actor === actor)) return false
          failed.push(`${actor}:${windowId}`); windows = []; return true
        },
      }
    },
  }
  const room = new TableRoom('ABCDEF', '主持未提交', profile, true)
  assert(room.startAllAi(now))
  const command = { requestId: 'judge-failed', epoch: 0, windowId: 'mechanism-77' }
  assert.deepEqual(room.adjudicatorDecisionFailed({ ...command, epoch: 1 }, now),
    { ok: false, code: 'STALE_CONTROL', requestId: 'judge-failed' })
  assert.deepEqual(room.adjudicatorDecisionFailed(command, now), { ok: true, requestId: 'judge-failed', replayed: false })
  assert.deepEqual(failed, ['moderator:mechanism-77'])
  assert.deepEqual(room.adjudicatorDecisionFailed(command, now), { ok: true, requestId: 'judge-failed', replayed: true })
  assert.deepEqual(room.adjudicatorDecisionFailed({ requestId: 'other', epoch: 0, windowId: 'mechanism-77' }, now),
    { ok: false, code: 'NOT_ALLOWED', requestId: 'other' })
  assert.equal(room.decisionFailed(1, { requestId: 'player', epoch: 0, windowId: 'mechanism-77' }, now).ok, false)
})

test('真人自由公聊合并补答：一次一席，不打断、不靠刷新重发，沉默不撤准备', () => {
  const start = 1_000
  const room = new TableRoom('ABCDEF', '混合公聊', profile(), true, { humanSeats: [1], aiSeats: [2, 3] })
  assert(room.command(1, { requestId: 'start-mixed', epoch: 0, action: { type: 'room.start' } }, start).ok)
  const send = (id: string, at: number) => room.command(1, { requestId: id, epoch: 0, action: { type: 'chat.public', text: id } }, at)
  const ready = (seat: number, windowId: string, id: string, at: number) => room.aiConversationCommand(seat,
    { requestId: id, epoch: 0, opportunityId: windowId, action: { type: 'chat.ready', stage: 'public', ready: true } }, at)
  const answer = (seat: number, windowId: string, id: string, at: number) => room.aiConversationCommand(seat,
    { requestId: id, epoch: 0, opportunityId: windowId, action: { type: 'chat.public', text: id } }, at)
  endPhase(room, start)
  for (const seat of seats) assert(room.command(seat, { requestId: `mixed-poll-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, start).ok)
  assert.equal(room.view(1, start).day?.stage, 'free')
  const ordinary = [2, 3].map(seat => room.aiView(seat, start).agentConversation!)
  assert(ready(2, ordinary[0]!.id, 'ready-two', start + 5).ok)
  assert(ready(3, ordinary[1]!.id, 'ready-three', start + 6).ok)
  assert.equal(room.view(1, start + 7).day?.readyCount, 2)
  assert(!room.aiView(2, start + 7).agentConversation)

  const deadline = room.view(1, start + 7).day!.discussionEndsAt
  const at = deadline - 20_000
  assert(send('human-one', at).ok)
  const first = room.aiView(2, at).agentConversation!
  assert(first)
  assert.equal(first.expiresAt, deadline)
  assert(!room.aiView(3, at).agentConversation, '只补一席')
  assert.equal(room.view(1, at).day?.readyCount, 2)
  assert.equal(room.aiView(2, at).day?.selfReady, true)
  assert(room.aiView(2, at).events.some(event => event.kind === 'chat.public' && event.text === 'human-one'))
  assert(!room.view(1, at).agentConversation, '真人/公开视角不拿到 AI 机会')
  assert(send('human-two', at + 1).ok)
  assert(send('human-three', at + 2).ok)
  assert.equal(room.aiView(2, at + 3).agentConversation?.id, first.id, '不抢占在途机会')
  assert(!room.aiView(3, at + 3).agentConversation)
  assert(ready(2, first.id, 'keep-ready', at + 4).ok, '可保持准备而不回复')
  const next = room.aiView(3, at + 5).agentConversation!
  assert(next && next.id !== first.id)
  assert(room.aiView(3, at + 5).events.some(event => event.kind === 'chat.public' && event.text === 'human-three'))
  assert(!room.aiView(2, at + 5).agentConversation, '连续消息只合并一个候补机会')
  assert(answer(3, next.id, 'reply', at + 6).ok)
  assert.equal(room.aiView(2, at + 6).day?.selfReady, true)
  assert.equal(room.aiView(3, at + 6).day?.selfReady, false, '发言只撤回本席准备')
  assert.deepEqual(send('human-three', at + 7), { ok: true, requestId: 'human-three', replayed: true })
  assert(!room.aiView(2, at + 8).agentConversation, '刷新、AI 回复及重放都不触发再次补答')

  assert(send('last-human', deadline - 1).ok)
  const final = room.aiView(2, deadline - 1).agentConversation!
  assert(final)
  assert.equal(answer(2, final.id, 'late-reply', deadline).ok, false)
  assert.equal(room.view(1, deadline).day?.stage, 'nomination')
  assert(!room.aiView(2, deadline).agentConversation)
  assert.equal(send('after-deadline', deadline + 1).ok, false)
})

test('真人新公聊在普通发言额度耗尽后仍可补答，未提交不重发同一机会', () => {
  const start = 1_000
  const room = new TableRoom('ABCDEF', '补答额度', profile(), true, { humanSeats: [1], aiSeats: [2, 3] })
  assert(room.command(1, { requestId: 'start-budget', epoch: 0, action: { type: 'room.start' } }, start).ok)
  endPhase(room, start)
  for (const seat of seats) assert(room.command(seat, { requestId: `budget-poll-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, start).ok)
  for (const seat of [2, 3]) {
    for (let i = 0; i < seats.length * 2; i++) {
      const opportunity = room.aiView(seat, start).agentConversation!
      assert(opportunity)
      assert(room.aiConversationCommand(seat, { requestId: `regular-${seat}-${i}`, epoch: 0,
        opportunityId: opportunity.id, action: { type: 'chat.public', text: '普通发言' } }, start).ok)
    }
    assert(!room.aiView(seat, start).agentConversation)
  }
  assert(room.command(1, { requestId: 'human-after-budget', epoch: 0, action: { type: 'chat.public', text: '新问题' } }, start + 1).ok)
  const extra = room.aiView(2, start + 1).agentConversation!
  assert(extra)
  assert(!room.aiView(3, start + 1).agentConversation)
  assert(room.decisionFailed(2, { requestId: 'no-extra-reply', epoch: 0, windowId: extra.id }, start + 2).ok)
  assert(!room.aiView(2, start + 3).agentConversation)
  assert(!room.aiView(3, start + 3).agentConversation)
  assert.equal(room.view(1, start + 3).day?.readyCount, 0, '未提交不冒充准备且仍在原阶段')
})
