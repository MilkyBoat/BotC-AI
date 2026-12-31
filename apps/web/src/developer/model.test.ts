import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DeveloperEvent, DeveloperRoomView } from '../../../../packages/contracts/src/developer.ts'
import type { RuleViewer } from '../../../../packages/contracts/src/rules.ts'
import { chatGroups, collectRuleFacts, roleNamesOf, roomGameState, sessionDecisions } from './model.ts'
import { buildExecutions, buildNominations, buildRuleEffects, buildStorytellerItems, grimoireSeats, yesSeatsOf } from './views.ts'

const ev = (actor: RuleViewer, event: string, at: string, details: Record<string, unknown> = {},
  content?: DeveloperEvent['content'], decisionId = 'd1'): DeveloperEvent => ({
  actor, event, at, decisionId, windowId: 'w1', details, ...(content ? { content } : {}),
})
const input = (text: unknown) => ({ kind: 'input' as const, truncated: false, text: '请行动。\n' + JSON.stringify(text) })
const args = (value: unknown) => ({ kind: 'arguments' as const, truncated: false, text: JSON.stringify(value) })
const chatEvent = (actor: number, at: string, choice: string, text: string, decision = 'd-chat', ok = true): DeveloperEvent[] => [
  ev(actor, 'model_tool', at, { modelRequest: 1, turn: 1, step: 1, tool: 'botc_chat' }, args({ choice, text }), decision),
  ev(actor, 'tool_dispatched', at, { modelRequest: 1, turn: 1, step: 1, tool: 'botc_chat' }, undefined, decision),
  ev(actor, 'engine_submit', at, { action: choice.startsWith('chat.') ? choice.split(':')[0] : 'chat.public' }, undefined, decision),
  ev(actor, 'engine_receipt', at, ok ? { ok: true, replayed: false } : { ok: false, code: 'NOT_ALLOWED' }, undefined, decision),
]
const baseView = (agents: DeveloperRoomView['agents'], extra: Partial<DeveloperRoomView> = {}): DeveloperRoomView => ({
  roomId: 'ABC123', title: '梦殒春宵', phase: 'playing', capturedAt: 0, worker: 'running', agents, grimoire: null,
  roleNames: { '3_72': '钟表匠', '3_64': '女裁缝' }, ...extra,
})

test('同一条私聊在发送方、接收方与回执重复出现时只列一次，两次真的发送相同正文保留两条', () => {
  const time = '2026-12-30T10:00:00.000Z'
  const ms = Date.parse(time)
  const view = baseView([
    { actor: 2, discarded: 0, active: false, events: [
      ...chatEvent(2, time, 'chat.private:3', '同一句', 'a'),
      ...chatEvent(2, '2026-12-30T10:05:00.000Z', 'chat.private:3', '同一句', 'b'),
    ] },
    { actor: 3, discarded: 0, active: false, events: [
      ev(3, 'session_input', '2026-12-30T10:00:02.000Z', {}, input({
        messages: [
          { kind: 'chat.private', from: 2, to: 3, at: ms, text: '同一句' },
          { kind: 'chat.private', from: 2, to: 3, at: ms, text: '同一句' },
        ],
        evidence: [{ ref: 'ABC:3:chat:1', source: { kind: 'player', seat: 2 }, audience: [2, 3], text: '同一句', status: 'claim' }],
      })),
      ...chatEvent(3, '2026-12-30T10:01:00.000Z', 'chat.private:2', '回复', 'c'),
    ] },
  ])
  const groups = chatGroups(view, null)
  const key = [...new Map(groups.filter(g => g.kind === 'private').map(g => [g.key, g] as const)).keys()].length === 1
  assert.equal(key, true, '双向私聊合成同一组')
  const group = groups.find(g => g.kind === 'private')!
  assert.equal(group.title, '2 号 ↔ 3 号')
  assert.deepEqual(group.messages.map(m => [m.from, m.text]), [[2, '同一句'], [3, '回复'], [2, '同一句']])
})

test('未受理的发言不进入对话历史，也不破坏其他已确认消息', () => {
  const view = baseView([{ actor: 2, discarded: 0, active: false, events: [
    ...chatEvent(2, '2026-12-30T10:00:00.000Z', 'chat.public', '没发出去', 'bad', false),
    ...chatEvent(2, '2026-12-30T10:01:00.000Z', 'chat.public', '发出去了', 'ok'),
  ] }])
  const group = chatGroups(view, null).find(g => g.kind === 'public')!
  assert.deepEqual(group.messages.map(m => m.text), ['发出去了'])
})

test('AI 视角区分当时资料缺失、被拒与受理，不把后来的资料当当时已知', () => {
  const view = baseView([{ actor: 2, discarded: 0, active: false, events: [
    ev(2, 'decision_started', '2026-12-30T10:00:00.000Z', { intent: 'ballot-confirm' }, undefined, 'early'),
    ev(2, 'model_tool', '2026-12-30T10:00:01.000Z', { modelRequest: 'r1', turn: 1, step: 1, tool: 'botc_choose' }, args({ candidateId: '赞成' }), 'early'),
    ev(2, 'tool_dispatched', '2026-12-30T10:00:01.000Z', { modelRequest: 'r1', turn: 1, step: 1, tool: 'botc_choose', toolIndex: 1 }, undefined, 'early'),
    ev(2, 'engine_submit', '2026-12-30T10:00:01.000Z', { action: 'rule.choose' }, undefined, 'early'),
    ev(2, 'engine_receipt', '2026-12-30T10:00:02.000Z', { ok: false, code: 'NOT_ALLOWED' }, undefined, 'early'),
    ev(2, 'tool_result', '2026-12-30T10:00:02.000Z', { modelRequest: 'r1', turn: 1, step: 1, tool: 'botc_choose', toolIndex: 1, toolError: false }, { kind: 'result', truncated: false, text: '服务端未接受这个动作。' }, 'early'),
    ev(2, 'decision_ended', '2026-12-30T10:00:03.000Z', { aborted: false, attemptedSubmission: true }, undefined, 'early'),
    ev(2, 'decision_started', '2026-12-30T10:05:00.000Z', { intent: 'nomination-reason' }, undefined, 'later'),
    ev(2, 'session_input', '2026-12-30T10:05:01.000Z', {}, input({ kind: 'rule', current: { intent: 'nomination-reason' }, candidates: [{ id: '跳过陈述', label: '跳过陈述' }] }), 'later'),
    ev(2, 'model_tool', '2026-12-30T10:05:02.000Z', { modelRequest: 'r2', turn: 1, step: 1, tool: 'botc_speak' }, args({ text: '我提名他是因为他的说法前后矛盾。' }), 'later'),
    ev(2, 'tool_dispatched', '2026-12-30T10:05:02.000Z', { modelRequest: 'r2', turn: 1, step: 1, tool: 'botc_speak' }, undefined, 'later'),
    ev(2, 'tool_result', '2026-12-30T10:05:02.000Z', { modelRequest: 'r2', turn: 1, step: 1, tool: 'botc_speak', toolError: true, code: 'INVALID_ARGS' }, undefined, 'later'),
  ] }])
  const names = roleNamesOf(view)
  const decisions = sessionDecisions(view, 2, names, null)
  assert.equal(decisions.length, 2)
  const [early, later] = decisions
  assert.equal(early?.inputs.length, 0, '没有会话输入时不补造当时资料')
  assert.match(early?.notes.join('') ?? '', /没有记录到.*输入|无法确认/)
  assert.equal(early?.attempts[0]?.status, 'rejected')
  assert.equal(early?.attempts[0]?.statusText, '服务端未受理：NOT_ALLOWED')
  assert.equal(early?.outcomeTone, 'bad')
  assert.equal(later?.attempts[0]?.status, 'tool_error')
  assert.match(later?.attempts[0]?.detail ?? '', /参数不符合工具结构/)
  assert.equal(later?.outcomeTone, 'bad')
})

test('规则记录按顺序对齐去重：多席话题的公开事件只留一份，私密记录保留其观察席位', () => {
  const view = baseView([
    { actor: 2, discarded: 0, active: false, events: [
      ev(2, 'session_input', '2026-12-30T10:00:00.000Z', {}, input({
        recent: [
          { cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } },
          { cursor: 2, data: { type: 'rule.effect', kind: 'nomination', data: { actor: 2, target: 3 } } },
          { cursor: 3, data: { type: 'rule.effect', kind: 'dreamer', data: { player: 3, goodRole: '3_72', evilRole: '3_64' } } },
        ],
      })),
    ] },
    { actor: 3, discarded: 0, active: false, events: [
      ev(3, 'session_input', '2026-12-30T10:00:01.000Z', {}, input({
        recent: [
          { cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } },
          { cursor: 2, data: { type: 'rule.effect', kind: 'nomination', data: { actor: 2, target: 3 } } },
        ],
      })),
    ] },
  ])
  const facts = collectRuleFacts(view, null)
  assert.deepEqual(facts.map(f => f.kind), ['phase', 'nomination', 'dreamer'])
  assert.deepEqual(facts.find(f => f.kind === 'nomination')?.observers, [2, 3])
  assert.deepEqual(facts.find(f => f.kind === 'dreamer')?.observers, [2])
  const names = roleNamesOf(view)
  const effects = buildRuleEffects(view, facts, names)
  const dreamer = effects.find(item => item.kind === 'dreamer')
  assert.equal(dreamer?.privateTo, 2)
  assert.match(dreamer?.text ?? '', /钟表匠.*女裁缝/)
  assert.match(dreamer?.note ?? '', /该席获准/)
})

test('提名卡按陈述、跳过、意向、确认和计票结果展示，计票与处决分开且不把被拒尝试算成票', () => {
  const view = baseView([
    { actor: 2, discarded: 0, active: false, events: [
      ev(2, 'session_input', '2026-12-30T10:00:00.000Z', {}, input({
        recent: [
          { cursor: 1, data: { type: 'rule.effect', kind: 'nomination', data: { actor: 2, target: 3 } } },
          { cursor: 2, data: { type: 'rule.effect', kind: 'nomination-reason', data: { actor: 2, target: 3, text: '理由文本', ballotId: 'b1' } } },
          { cursor: 3, data: { type: 'rule.effect', kind: 'nomination-response', data: { actor: 3, target: 2, text: '回应文本', ballotId: 'b1' } } },
          { cursor: 4, data: { type: 'rule.effect', kind: 'ballot-intent', data: { ballotId: 'b1', seat: 2, target: 3, choice: '赞成' } } },
          { cursor: 5, data: { type: 'rule.effect', kind: 'ballot-confirm', data: { ballotId: 'b1', seat: 2, target: 3, choice: '赞成', status: 'chosen' } } },
          { cursor: 6, data: { type: 'rule.effect', kind: 'ballot-confirm', data: { ballotId: 'b1', seat: 3, target: 3, choice: null, status: 'timeout' } } },
          { cursor: 7, data: { type: 'rule.effect', kind: 'ballot-result', data: { ballotId: 'b1', player: 3, votes: 1, rawVotes: 1, threshold: 2, qualifies: false, status: 'below-threshold' } } },
        ],
      })),
    ] },
  ])
  const facts = collectRuleFacts(view, null)
  const nominations = buildNominations(view, facts)
  assert.equal(nominations.length, 1)
  const nomination = nominations[0]!
  assert.equal(nomination.reason?.text, '理由文本')
  assert.equal(nomination.response?.text, '回应文本')
  assert.deepEqual(yesSeatsOf(nomination), [2])
  assert.equal(nomination.result?.status, 'below-threshold')
  const executions = buildExecutions(facts)
  assert.equal(executions.length, 0, '未达门槛不等于处决')
})

test('无提名的实际处决单独列出；没有死亡记录时明确不宣称已致死', () => {
  const facts = collectRuleFacts(baseView([{ actor: 'moderator', discarded: 0, active: false, events: [
    ev('moderator', 'session_input', '2026-12-30T10:00:00.000Z', {}, input({ recent: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'execution', data: { player: 2 } } },
    ] })),
  ] }]), null)
  const executions = buildExecutions(facts)
  assert.equal(executions.length, 1)
  assert.equal(executions[0]?.player, 2)
  assert.equal(executions[0]?.death, undefined)
})

test('说书人操作区分全桌可见、私密告知和未确认送达', () => {
  const names = { '3_72': '钟表匠' }
  const view = baseView([
    { actor: 2, discarded: 0, active: false, events: [
      ev(2, 'session_input', '2026-12-30T10:00:00.000Z', {}, input({ evidence: [
        { source: { kind: 'rule', event: 'adjudicated-message' }, text: JSON.stringify({ text: '仅你看到的线索' }), audience: 'seat', status: 'claim' },
        { source: { kind: 'rule', event: 'clockmaker' }, text: JSON.stringify({ distance: 2 }), audience: 'seat', status: 'recorded' },
      ] })),
    ] },
    { actor: 3, discarded: 0, active: false, events: [
      ev(3, 'session_input', '2026-12-30T10:00:01.000Z', {}, input({ evidence: [
        { source: { kind: 'rule', event: 'adjudicated-message' }, text: JSON.stringify({ text: '仅你看到的线索' }), audience: 'seat', status: 'claim' },
      ] })),
    ] },
    { actor: 'moderator', discarded: 0, active: false, events: [] },
  ])
  const facts = collectRuleFacts(view, null)
  const partial = buildStorytellerItems(baseView([{ actor: 2, discarded: 0, active: false, events: [
    ev(2, 'session_input', '2026-12-30T10:00:00.000Z', {}, input({ evidence: [
      { source: { kind: 'rule', event: 'adjudicated-message' }, text: JSON.stringify({ text: '只给 2 号' }), audience: 'seat', status: 'claim' },
    ] })),
  ] }]), collectRuleFacts(baseView([{ actor: 2, discarded: 0, active: false, events: [
    ev(2, 'session_input', '2026-12-30T10:00:00.000Z', {}, input({ evidence: [
      { source: { kind: 'rule', event: 'adjudicated-message' }, text: JSON.stringify({ text: '只给 2 号' }), audience: 'seat', status: 'claim' },
    ] })),
  ] }]), null), names)
  assert.deepEqual(partial[0]?.reachedSeats, [2])
  assert.match(partial[0]?.title ?? '', /私密告知/)
  assert.match(partial[0]?.audienceNote ?? '', /其他玩家会话没有读到|全桌所有 AI 玩家会话/)
  const items = buildStorytellerItems(view, facts, names)
  const message = items.find(item => item.kind === 'public-message')
  assert.deepEqual(message?.reachedSeats, [2, 3])
  assert.match(message?.title ?? '', /全桌/)
  const onlyModerator = buildStorytellerItems(baseView([{ actor: 'moderator', discarded: 0, active: false, events: [
    ev('moderator', 'session_input', '2026-12-30T10:00:00.000Z', {}, input({ recent: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'adjudicated-message', data: { text: '未送达的话' } } },
    ] })),
  ] }]), collectRuleFacts(baseView([{ actor: 'moderator', discarded: 0, active: false, events: [
    ev('moderator', 'session_input', '2026-12-30T10:00:00.000Z', {}, input({ recent: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'adjudicated-message', data: { text: '未送达的话' } } },
    ] })),
  ] }]), null), names)
  assert.equal(onlyModerator[0]?.reachedSeats.length, 0)
  assert.match(onlyModerator[0]?.audienceNote ?? '', /未见玩家会话读到/)
})

test('魔典角色名来自角色表与剧本卡，缺名不伪装成已知', () => {
  const view = baseView([
    { actor: 2, discarded: 0, active: false, events: [
      ev(2, 'session_input', '2026-12-30T10:00:00.000Z', {}, input({ book: { roleCards: [{ id: '3_60', name: '贤者', team: '镇民', ability: '…' }] } })),
    ] },
  ], {
    roleNames: {},
    grimoire: { phase: 'day', day: 2, players: [
      { seat: 1, roleId: '3_60', alignment: 'good', alive: true, perceived: '3_60', statuses: [] },
      { seat: 2, roleId: 'unknown-id', alignment: 'evil', alive: false, statuses: ['poisoned'] },
    ], marks: [{ id: 'm1', target: 1, label: '测试标记', sourceSeat: 2, roleId: '3_60' }] },
  })
  const names = roleNamesOf(view)
  assert.equal(names['3_60'], '贤者')
  const data = grimoireSeats(view, names)
  assert.equal(data.players[0]?.roleName, '贤者')
  assert.equal(data.players[1]?.roleName, undefined)
  assert.equal(data.players[1]?.alive, false)
})


test('开发者页对局状态只认真实结束记录：没有待办或阶段字段为 ended 但没有结束记录时不算局已结束', () => {
  const active = baseView([], { phase: 'playing', roomEvents: [], ruleEvents: [] })
  assert.equal(roomGameState(active), 'playing')
  // 类似试局中等待提名或暂时没有待办的情形：接口把 phase 误标 ended，但规则事件没有任何结束记录。
  assert.equal(roomGameState({ ...active, phase: 'ended' }), 'playing', '没有 game-over/game-stopped 记录不能显示局已结束')
  const done = baseView([], { phase: 'ended', roomEvents: [], ruleEvents: [
    { cursor: 1, audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } },
    { cursor: 2, audience: 'public', data: { type: 'rule.effect', kind: 'game-over', data: { winner: 'good' } } },
  ] })
  assert.equal(roomGameState(done), 'ended')
  const stopped = baseView([], { phase: 'ended', roomEvents: [], ruleEvents: [
    { cursor: 1, audience: 'public', data: { type: 'rule.effect', kind: 'game-stopped', data: null } },
  ] })
  assert.equal(roomGameState(stopped), 'ended', '强制结束有明确的 game-stopped 记录')
  assert.equal(roomGameState({ ...active, phase: 'lobby' }), 'lobby')
  assert.equal(roomGameState(baseView([{ actor: 2, discarded: 0, active: false, events: [] }], { phase: 'ended' })), 'unknown', '缺少权威规则记录时不猜测真实结束')
})
