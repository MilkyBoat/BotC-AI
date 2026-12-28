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
        phase: 'day', day: 1, discussionEndsAt: now + 180_000, nominationsEndsAt: now + 360_000,
      } } }],
    }
  },
  resolve(state: DayState, resolution): RuleTransition<DayState> {
    return { state: { failed: [...state.failed, `${resolution.window.id}:${resolution.type}`] }, windows: [], events: [] }
  },
  daySummary: state => ({ publicAlive: [...seats], nominators: [], pendingExecution: null }),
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
          phase: 'day', day: 1, discussionEndsAt: now + 180_000, nominationsEndsAt: now + 360_000,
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
        failWindow(actor: number, windowId: string) {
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

function atFree(now = 1_000) {
  const room = new TableRoom('ABCDEF', '社交', profile(), true)
  assert(room.startAllAi(now))
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `skip-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'free')
  return { room, now }
}

test('白天逐席发言按当席控制器计 AI 20 秒、真人 120 秒，合法发言与放弃立即推进', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '时间', profile())
  const second = room.join('真人二')
  assert(second)
  for (const seat of [1, 2]) {
    assert(room.command(seat, { requestId: `ready-${seat}`, epoch: 0, action: { type: 'room.ready', ready: true } }, now).ok)
  }
  assert(room.command(1, { requestId: 'start', epoch: 0, action: { type: 'room.start' } }, now).ok)
  assert.equal(room.isAiSeat(1), false, '已有真人席位保留控制器')
  assert.equal(room.isAiSeat(2), false)
  assert.equal(room.isAiSeat(3), true)
  let view = room.view(1, now)
  assert.equal(view.day?.speechTurn?.deadline, now + humanTurnDuration)
  assert(room.command(1, { requestId: 'skip-1', epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  view = room.view(2, now)
  assert.equal(view.day?.speechTurn?.deadline, now + humanTurnDuration)
  assert(room.command(2, { requestId: 'skip-2', epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  view = room.view(3, now)
  assert.equal(view.day?.speechTurn?.deadline, now + aiTurnDuration)
  assert.equal(room.deadline, now + aiTurnDuration)
  now += aiTurnDuration
  assert(room.tick(now))
  view = room.view(1, now)
  assert.equal(view.day?.stage, 'free')
  assert(view.events.some(event => event.kind === 'speech.timeout' && event.seat === 3))
  assert(!view.events.some(event => event.kind === 'speech.skip' && event.seat === 3))
})

test('自由阶段直达私聊无需邀请或接受，仅双方可见，接收可以不回', () => {
  const { room, now } = atFree()
  const sent = room.command(1, { requestId: 'dm', epoch: 0, action: { type: 'chat.private', seat: 2, text: '只给二号' } }, now)
  assert.equal(sent.ok, true)
  assert(room.view(1, now).events.some(event => event.kind === 'chat.private' && event.to === 2))
  assert(room.view(2, now).events.some(event => event.kind === 'chat.private' && event.text === '只给二号'))
  assert(!room.view(3, now).events.some(event => event.kind === 'chat.private'))
  assert.match(JSON.stringify(room.publicHostView(now)), /^((?!只给二号).)*$/)
  assert.equal(room.command(1, { requestId: 'dm-self', epoch: 0, action: { type: 'chat.private', seat: 1, text: '自己' } }, now).ok, false)
  assert.equal(room.command(3, { requestId: 'pub', epoch: 0, action: { type: 'chat.public', text: '公屏还是自由' } }, now).ok, true, '保留自由公聊')
  assert.equal(room.command(1, { requestId: 'to-passer', epoch: 0, action: { type: 'chat.pass' } }, now).ok, true)
  assert.equal(room.command(2, { requestId: 'after-pass', epoch: 0, action: { type: 'chat.private', seat: 1, text: '不能发' } }, now).ok, false)
  assert.equal(room.view(3, now).day?.stage, 'free', '只有当前参与者齐全都放弃才提前提名')
  assert.equal(room.command(2, { requestId: 'pass-2', epoch: 0, action: { type: 'chat.pass' } }, now).ok, true)
  assert.equal(room.view(1, now).day?.stage, 'free')
  assert.equal(room.command(3, { requestId: 'pass-3', epoch: 0, action: { type: 'chat.pass' } }, now).ok, true)
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  assert(room.view(3, now).events.some(event => event.kind === 'chat.pass' && event.seat === 3))
})

test('未到截止时无人全部放弃则正常结束自由阶段', () => {
  const { room, now } = atFree()
  assert(room.command(1, { requestId: 'pass-1', epoch: 0, action: { type: 'chat.pass' } }, now).ok)
  assert(room.command(2, { requestId: 'pass-2', epoch: 0, action: { type: 'chat.pass' } }, now).ok)
  const freeEndsAt = room.view(1, now).day!.freeEndsAt!
  assert(room.tick(freeEndsAt))
  assert.equal(room.view(1, freeEndsAt).day?.stage, 'nomination')
})

test('直达私聊给 AI 回应机会，但不独占其他 AI 的自由轮转机会', () => {
  const now = 1_000
  const room = new TableRoom('ABCDEF', '混合', profile(), true)
  assert(room.command(1, { requestId: 'ready-1', epoch: 0, action: { type: 'room.ready', ready: true } }, now).ok)
  assert(room.command(1, { requestId: 'start', epoch: 0, action: { type: 'room.start' } }, now).ok)
  assert.equal(room.isAiSeat(1), false)
  assert.equal(room.isAiSeat(2), true)
  assert.equal(room.isAiSeat(3), true)
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `skip-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'free')
  assert(room.aiView(2, now).agentConversation === undefined, '真人在自由阶段主动发起前，AI 不会被无端唤醒')
  assert(room.command(1, { requestId: 'dm-human', epoch: 0, action: { type: 'chat.private', seat: 2, text: '问二号' } }, now).ok)
  const opp = room.aiView(2, now).agentConversation
  assert(opp)
  assert(opp.actions.some(action => action.type === 'chat.private' && action.seat === 1))
  assert(room.aiConversationCommand(2, {
    requestId: 'dm-ai', epoch: 0, opportunityId: opp.id, action: { type: 'chat.private', seat: 1, text: 'AI 回应' },
  }, now).ok)
  assert(room.command(1, { requestId: 'public-human', epoch: 0, action: { type: 'chat.public', text: '公屏发言' } }, now).ok)
  const next = room.aiView(3, now).agentConversation ?? room.aiView(2, now).agentConversation
  assert(next, '另一个 AI 仍可在本自由阶段获得机会')
})

test('本席 AI 未提交发言窗口时显式记为未提交并推进，不冒充超时或主动跳过', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '未提交', profile(), true)
  assert(room.startAllAi(now))
  const opp = room.aiView(1, now).agentConversation
  assert(opp)
  assert.equal(room.decisionFailed(1, { requestId: 'failed-1', epoch: 0, windowId: opp.id }, now).ok, true)
  const view = room.view(1, now)
  assert(view.events.some(event => event.kind === 'speech.unsubmitted' && event.seat === 1))
  assert(!view.events.some(event => event.kind === 'speech.timeout' && event.seat === 1))
  assert(!view.events.some(event => event.kind === 'speech.skip' && event.seat === 1))
  assert.equal(view.day?.speechTurn?.seat, 2)
  assert.equal(room.decisionFailed(1, { requestId: 'foreign', epoch: 0, windowId: opp.id }, now).ok, false)
})

test('规则窗口未提交只走本席专用失败入口，调用引擎 failWindow，不替人选择', () => {
  let now = 1_000
  const room = new TableRoom('ABCDEF', '规则未提交', profile(true), true)
  assert(room.startAllAi(now))
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `skip-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  const window = room.view(1, now).rule!.windows[0]!
  assert.equal(window.id, 'day-window')
  now = window.expiresAt - 1
  const receipt = room.decisionFailed(1, { requestId: 'failed-window', epoch: 0, windowId: window.id }, now)
  assert.equal(receipt.ok, true)
  assert(room.view(1, now).rule!.events.some(({ data }) => data.type === 'rule.choice' && data.candidateId === null))
  assert.equal(receipt.replayed, false)
  assert.deepEqual(room.decisionFailed(1, { requestId: 'failed-window', epoch: 0, windowId: window.id }, now),
    { ok: true, requestId: 'failed-window', replayed: true })
  assert.equal(room.decisionFailed(2, { requestId: 'foreign-seat', epoch: 0, windowId: window.id }, now).ok, false)
  assert.equal(room.decisionFailed(1, { requestId: 'no-rule', epoch: 0, windowId: 'unknown' }, now).ok, false)
  assert.equal(room.decisionFailed(1, {
    requestId: 'bad', epoch: 0, windowId: window.id, action: { type: 'tick' },
  } as never, now).ok, false)
})

test('提名理由/回应按本席规则窗口转发 rule.speak，发言与选择都只认本窗', () => {
  const now = 1_000
  const dispatched: unknown[] = []
  let windows: RuleWindow[] = [
    { id: 'reason-1', actor: 1, expiresAt: now + 20_000, intent: 'nomination-reason', ballotId: 'b-1', candidates: [] },
    { id: 'ballot-1', actor: 2, expiresAt: now + 40_000, intent: 'ballot-intent', ballotId: 'b-1',
      candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] },
  ]
  const profile: TableProfile = {
    title: '提名规则转发', seats,
    start(at) {
      windows = [
        { id: 'reason-1', actor: 1, expiresAt: at + 20_000, intent: 'nomination-reason', ballotId: 'b-1', candidates: [] },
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
            phase: 'day', day: 1, discussionEndsAt: at + 180_000, nominationsEndsAt: at + 360_000,
          } } },
        ] }),
        get nextDeadline() { return null },
        get pendingWindow() { return null },
        lastChoice: () => null,
        setExpiryHold() {},
        daySummary: () => ({ publicAlive: [...seats], nominators: [], pendingExecution: null }),
        reanchorDay: (at: number) => at + 180_000,
        grimoireSnapshot: () => null,
        stop: () => false,
      }
    },
  }
  const room = new TableRoom('ABCDEF', '提名转发', profile, true)
  assert(room.startAllAi(now))
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `skip-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'free')
  // 自由阶段看不到提名陈述/早投窗口
  assert.equal(room.view(1, now).rule?.windows.length, 0)
  assert.equal(room.command(1, { requestId: 'too-early', epoch: 0, action: { type: 'rule.speak', windowId: 'reason-1', text: '提前说' } }, now).ok, false)
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `pass-${seat}`, epoch: 0, action: { type: 'chat.pass' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  assert.equal(room.view(1, now).rule?.windows[0]?.id, 'reason-1')
  assert.equal(room.view(2, now).rule?.windows[0]?.intent, 'ballot-intent')
  assert.equal(room.command(2, { requestId: 'wrong-seat', epoch: 0, action: { type: 'rule.speak', windowId: 'reason-1', text: '替人说' } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'reason-empty', epoch: 0, action: { type: 'rule.speak', windowId: 'reason-1', text: '   ' } }, now).ok, false)
  assert.equal(room.command(1, { requestId: 'reason', epoch: 0, action: { type: 'rule.speak', windowId: 'reason-1', text: ' 他昨晚站在门口 ' } }, now).ok, true)
  assert.equal(room.command(2, { requestId: 'vote-intent', epoch: 0, action: { type: 'rule.choose', windowId: 'ballot-1', candidateId: '赞成' } }, now).ok, true)
  const spoken = dispatched.find(item => {
    const record = item as { input: { requestId: string; action: { type: string } } }
    return record.input.requestId === 'reason' && record.input.action.type === 'rule.speak'
  }) as { actor: number; input: { action: { type: string; windowId: string; text: string } } }
  assert.equal(spoken.actor, 1)
  assert.equal(spoken.input.action.text, '他昨晚站在门口')
  const voted = dispatched.find(item => {
    const record = item as { input: { requestId: string; action: { type: string } } }
    return record.input.requestId === 'vote-intent' && record.input.action.type === 'rule.choose'
  }) as { actor: number; input: { action: { type: string; candidateId: string } } }
  assert.equal(voted.actor, 2)
  assert.equal(voted.input.action.candidateId, '赞成')
})

test('未提交的规则裁定在自然终局后可原样重放，改名或改内容仍被拒绝', () => {
  const now = 1_000
  let finished = false
  const profile: TableProfile = {
    title: '终局重放', seats,
    start(at) {
      let windows: RuleWindow[] = [
        { id: 'reason-1', actor: 1, expiresAt: at + 60_000, candidates: [{ id: 'ok', label: '确认' }], intent: 'nomination-reason' },
      ]
      return {
        dispatch() { return { ok: true as const, requestId: 'x', replayed: false } },
        view(viewer: number) {
          return { viewer, epoch: 0, cursor: 0, events: finished
            ? [{ cursor: 1, data: { type: 'rule.effect' as const, kind: 'game-over', data: { winner: 'good' } } }]
            : [], windows: viewer === 1 ? windows : [] }
        },
        publicView: () => ({ cursor: 0, events: [
          { cursor: 1, data: { type: 'rule.effect' as const, kind: 'phase', data: {
            phase: 'day', day: 1, discussionEndsAt: at + 180_000, nominationsEndsAt: at + 360_000,
          } } },
          ...(finished ? [{ cursor: 2, data: { type: 'rule.effect' as const, kind: 'game-over', data: { winner: 'good' } } }] : []),
        ] }),
        get nextDeadline() { return null },
        get pendingWindow() { return null },
        lastChoice: () => null,
        setExpiryHold() {},
        daySummary: () => ({ publicAlive: [...seats], nominators: [], pendingExecution: null }),
        reanchorDay: (at: number) => at + 180_000,
        grimoireSnapshot: () => null,
        stop: () => false,
        failWindow(actor: number, windowId: string) {
          if (!windows.some(item => item.id === windowId && item.actor === actor)) return false
          windows = []
          finished = true
          return true
        },
      }
    },
  }
  const room = new TableRoom('ABCDEF', '终局重放', profile, true)
  assert(room.startAllAi(now))
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `skip-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `pass-${seat}`, epoch: 0, action: { type: 'chat.pass' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  const receipt = room.decisionFailed(1, { requestId: 'failed-1', epoch: 0, windowId: 'reason-1' }, now)
  assert.deepEqual(receipt, { ok: true, requestId: 'failed-1', replayed: false })
  assert.equal(room.phase, 'ended')
  assert.deepEqual(room.decisionFailed(1, { requestId: 'failed-1', epoch: 0, windowId: 'reason-1' }, now),
    { ok: true, requestId: 'failed-1', replayed: true })
  assert.deepEqual(room.decisionFailed(1, { requestId: 'failed-1', epoch: 0, windowId: 'other-window' }, now),
    { ok: false, requestId: 'failed-1', code: 'REQUEST_CONFLICT' })
  assert.deepEqual(room.decisionFailed(2, { requestId: 'failed-1', epoch: 0, windowId: 'reason-1' }, now),
    { ok: false, requestId: 'failed-1', code: 'WRONG_PHASE' }, '别席不能复用本席已接受的请求 ID')
})


test('提名未完成后、理由未陈述与回应未提交分别产出带 phase 的事件', () => {
  const now = 1_000
  let current: RuleWindow[] = []
  let next = 0
  const windows: RuleWindow[] = [
    { id: 'nomination', actor: 1, expiresAt: now + 30_000, intent: 'nomination-turn',
      candidates: [{ id: '跳过提名', label: '跳过提名' }, { id: '2', label: '乙' }] },
    { id: 'reason', actor: 1, expiresAt: now + 30_000, intent: 'nomination-reason', speech: true,
      candidates: [{ id: '跳过', label: '跳过' }] },
    { id: 'response', actor: 2, expiresAt: now + 30_000, intent: 'nomination-response', speech: true,
      candidates: [{ id: '跳过', label: '跳过' }] },
  ]
  const profile: TableProfile = {
    title: '未提交事件', seats,
    start(at) {
      windows[0] = { ...windows[0]!, expiresAt: at + 30_000 }
      current = [windows[0]!]
      return {
        dispatch() { return { ok: true as const, requestId: 'x', replayed: false } },
        view(viewer: number, at: number) {
          return { viewer, epoch: 0, cursor: 0, events: [], windows: viewer === (next === 0 ? 1 : next === 1 ? 1 : 2) ? current : [] }
        },
        publicView: () => ({ cursor: 0, events: [
          { cursor: 1, data: { type: 'rule.effect' as const, kind: 'phase', data: {
            phase: 'day', day: 1, discussionEndsAt: at + 180_000, nominationsEndsAt: at + 360_000,
          } } },
        ] }),
        get nextDeadline() { return null },
        get pendingWindow() { return null },
        lastChoice: () => null,
        setExpiryHold() {},
        daySummary: () => ({ publicAlive: [...seats], nominators: [], pendingExecution: null }),
        reanchorDay: (at: number) => at + 180_000,
        grimoireSnapshot: () => null,
        stop: () => false,
        failWindow(actor: number, windowId: string) {
          if (current[0]?.id !== windowId || current[0]?.actor !== actor) return false
          next += 1
          current = windows[next] ? [windows[next]!] : []
          return true
        },
      }
    },
  }
  const room = new TableRoom('ABCDEF', '未提交语义', profile, true)
  assert(room.startAllAi(now))
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `skip-${seat}`, epoch: 0, action: { type: 'speech.skip' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'free')
  for (const seat of seats) {
    assert(room.command(seat, { requestId: `pass-${seat}`, epoch: 0, action: { type: 'chat.pass' } }, now).ok)
  }
  assert.equal(room.view(1, now).day?.stage, 'nomination')
  assert.equal(room.decisionFailed(1, { requestId: 'fail-nom', epoch: 0, windowId: 'nomination' }, now).ok, true)
  assert.equal(room.decisionFailed(1, { requestId: 'fail-reason', epoch: 0, windowId: 'reason' }, now).ok, true)
  assert.equal(room.decisionFailed(2, { requestId: 'fail-response', epoch: 0, windowId: 'response' }, now).ok, true)
  const events = room.view(3, now).events.filter(event => event.kind === 'nomination.unsubmitted')
  assert.deepEqual(events.map(event => [event.seat, event.phase]), [
    [1, 'nomination'], [1, 'reason'], [2, 'response'],
  ])
})
