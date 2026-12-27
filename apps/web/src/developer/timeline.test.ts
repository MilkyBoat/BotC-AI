import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DeveloperEvent, DeveloperRoomView } from '../../../../packages/contracts/src/developer.ts'
import type { RuleViewer } from '../../../../packages/contracts/src/rules.ts'
import { buildTimeline, mergeDeveloperViews } from './timeline.ts'

function event(actor: RuleViewer, name: string, at: string, details: Record<string, unknown> = {},
  content?: DeveloperEvent['content'], decisionId = 'decision-1', windowId = 'window-1'): DeveloperEvent {
  return { actor, at, event: name, decisionId, windowId, details, ...(content ? { content } : {}) }
}

function view(agents: DeveloperRoomView['agents']): DeveloperRoomView {
  return {
    roomId: 'ABC123', title: '梦殒春宵测试', phase: 'playing', capturedAt: 0, worker: 'running',
    roleNames: { 'role-imp': '小恶魔', 'role-cook': '厨师' }, agents, grimoire: null,
  }
}

function prompt(messages: unknown[], extra: Record<string, unknown> = {}): DeveloperEvent['content'] {
  return {
    kind: 'input', truncated: false,
    text: '根据本席已知信息判断。\n' + JSON.stringify({
      choices: ['chat.public'], perceivedIdentity: { roleId: 'role-imp', name: '小恶魔' },
      messages, ...extra,
    }),
  }
}

function acceptedChat(actor: number, time: string, choice: string, text: string, decisionId = 'chat-1', action = choice.startsWith('chat.reply') ? 'chat.reply' : choice.startsWith('chat.invite') ? 'chat.invite' : choice.startsWith('chat.leave') ? 'chat.leave' : choice.startsWith('chat.private') ? 'chat.private' : 'chat.public', modelRequest = 1): DeveloperEvent[] {
  return [
    event(actor, 'model_tool', time, { modelRequest, turn: 1, step: 1, tool: 'botc_chat' },
      { kind: 'arguments', truncated: false, text: JSON.stringify({ choice, text }) }, decisionId),
    event(actor, 'tool_dispatched', time, { modelRequest, turn: 1, step: 1, tool: 'botc_chat' }, undefined, decisionId),
    event(actor, 'engine_submit', time, { action }, undefined, decisionId),
    event(actor, 'engine_receipt', time, { ok: true, replayed: false }, undefined, decisionId),
  ]
}

test('已受理的私聊只显示一次，说书人和另一席的同一对话不会重复展开', () => {
  const messages = [
    { kind: 'chat.public', from: 1, at: Date.parse('2026-12-27T10:00:00.000Z'), text: '公开声明：我是厨师' },
    { kind: 'chat.private', from: 2, to: 3, at: Date.parse('2026-12-27T10:00:05.000Z'), text: '我昨晚看到两个邪恶相邻' },
  ]
  const room = view([
    {
      actor: 2, discarded: 0, active: false, events: [
        event(2, 'session_input', '2026-12-27T10:00:06.000Z', {}, prompt(messages)),
        ...acceptedChat(2, '2026-12-27T10:00:06.000Z', 'chat.private:3', '我昨晚看到两个邪恶相邻', 'chat-a'),
      ],
    },
    {
      actor: 3, discarded: 0, active: false, events: [
        event(3, 'session_input', '2026-12-27T10:00:07.000Z', {}, prompt([
          { kind: 'chat.private', from: 2, to: 3, at: Date.parse('2026-12-27T10:00:05.000Z'), text: '我昨晚看到两个邪恶相邻' },
        ])),
        ...acceptedChat(3, '2026-12-27T10:00:08.000Z', 'chat.private:2', '你确定吗？', 'chat-b'),
      ],
    },
    {
      actor: 'moderator', discarded: 0, active: false, events: [
        event('moderator', 'session_input', '2026-12-27T10:00:08.000Z', {}, prompt([])),
      ],
    },
  ])
  const timeline = buildTimeline(room)
  const messagesShown = timeline.filter(item => item.category === 'chat' && item.text)
  assert.deepEqual(messagesShown.map(item => [item.title, item.text]), [
    ['1 号玩家公开发言', '公开声明：我是厨师'],
    ['2 号玩家 → 3 号玩家（私聊）', '我昨晚看到两个邪恶相邻'],
    ['3 号玩家 → 2 号玩家（私聊）', '你确定吗？'],
  ])
  assert.match(messagesShown[0]!.source, /玩家自述/)
  assert.equal(messagesShown[1]!.round, undefined)
})

test('邀请、接受只来自已受理回执；拒绝和重复提交不会显示为已发生动作', () => {
  const room = view([{
    actor: 2, discarded: 0, active: false, events: [
      ...acceptedChat(2, '2026-12-27T10:01:00.000Z', 'chat.invite:1', '', 'invite-a'),
      event(2, 'model_tool', '2026-12-27T10:01:01.000Z', { modelRequest: 2, turn: 1, step: 1, tool: 'botc_chat' },
        { kind: 'arguments', truncated: false, text: JSON.stringify({ choice: 'chat.reply:1:decline' }) }, 'invite-b'),
      event(2, 'tool_dispatched', '2026-12-27T10:01:01.000Z', { modelRequest: 2, turn: 1, step: 1, tool: 'botc_chat' }, undefined, 'invite-b'),
      event(2, 'engine_submit', '2026-12-27T10:01:01.000Z', { action: 'chat.reply' }, undefined, 'invite-b'),
      event(2, 'engine_receipt', '2026-12-27T10:01:01.000Z', { ok: false, code: 'NOT_ALLOWED' }, undefined, 'invite-b'),
    ],
  }])
  const chats = buildTimeline(room).filter(item => item.category === 'chat')
  assert.equal(chats.length, 1)
  assert.equal(chats[0]!.title, '2 号玩家邀请 1 号玩家私聊')
  assert.doesNotMatch(JSON.stringify(chats), /拒绝/)
})

test('说书人的技能裁定和结算结果按目标、轮次和结果展示，并保留来源区分', () => {
  const room = view([
    {
      actor: 'moderator', discarded: 0, active: false, events: [
        event('moderator', 'session_input', '2026-12-27T10:02:00.000Z', {},
          { kind: 'input', truncated: false, text: '处理首夜裁定。\n' + JSON.stringify({
            window: { id: 'window-setup', hook: 'setup', seat: 2, roleId: 'role-imp' },
            grimoire: { phase: 'night', day: 1, players: [{ seat: 1, roleId: 'role-cook', alive: true }] },
          }) }, 'setup-ruling'),
        event('moderator', 'model_tool', '2026-12-27T10:02:01.000Z',
          { modelRequest: 1, turn: 1, step: 1, tool: 'botc_rule' },
          { kind: 'arguments', truncated: false, text: JSON.stringify({
            mode: 'normal', reason: '首夜告知', tools: [
              { op: 'message', audience: [2, 'moderator'], text: '你的伪装是小恶魔。' },
              { op: 'mark', id: 'poison-1', target: 1, label: '中毒备忘', value: true, expires: null },
            ],
          }) }, 'setup-ruling'),
        event('moderator', 'tool_dispatched', '2026-12-27T10:02:01.000Z',
          { modelRequest: 1, turn: 1, step: 1, tool: 'botc_rule' }, undefined, 'setup-ruling'),
        event('moderator', 'engine_submit', '2026-12-27T10:02:01.000Z',
          { action: 'rule.adjudicate' }, undefined, 'setup-ruling'),
        event('moderator', 'engine_receipt', '2026-12-27T10:02:02.000Z',
          { ok: true, replayed: false }, undefined, 'setup-ruling'),
        event('moderator', 'session_input', '2026-12-27T10:03:00.000Z', {},
          { kind: 'input', truncated: false, text: '处理日终裁定。\n' + JSON.stringify({
            window: { id: 'window-day', hook: 'dayEnd', seat: 2, roleId: 'role-imp' },
            grimoire: { phase: 'day', day: 1 },
          }) }, 'day-ruling'),
        event('moderator', 'model_tool', '2026-12-27T10:03:01.000Z',
          { modelRequest: 2, turn: 1, step: 1, tool: 'botc_rule' },
          { kind: 'arguments', truncated: false, text: JSON.stringify({
            mode: 'normal', reason: '结算', tools: [{ op: 'win', winner: 'good' }],
          }) }, 'day-ruling'),
        event('moderator', 'tool_dispatched', '2026-12-27T10:03:01.000Z',
          { modelRequest: 2, turn: 1, step: 1, tool: 'botc_rule' }, undefined, 'day-ruling'),
        event('moderator', 'engine_submit', '2026-12-27T10:03:01.000Z',
          { action: 'rule.adjudicate' }, undefined, 'day-ruling'),
        event('moderator', 'engine_receipt', '2026-12-27T10:03:02.000Z',
          { ok: true, replayed: false }, undefined, 'day-ruling'),
      ],
    },
  ])
  const timeline = buildTimeline(room)
  const message = timeline.find(item => item.title === '说书人告知 2 号玩家')
  assert.equal(message?.text, '你的伪装是小恶魔。')
  assert.equal(message?.source, '说书人裁定')
  assert.equal(message?.round, '第 1 天 · 夜晚 · 开局')
  assert.match(message?.status ?? '', /已受理/)
  const mark = timeline.find(item => item.title.includes('获得标记'))
  assert.equal(mark?.category, 'skill')
  assert.match(mark?.title ?? '', /1 号玩家/)
  assert.match(mark?.detail ?? '', /值：是/)
  const win = timeline.find(item => item.title.includes('善良阵营获胜'))
  assert.equal(win?.source, '说书人裁定')
  assert.equal(win?.round, '第 1 天 · 白天 · 日终')
})

test('会话里的本席技能问题和玩家选择能读出问题、候选与最终选择', () => {
  const room = view([{
    actor: 2, discarded: 0, active: false, events: [
      event(2, 'session_input', '2026-12-27T10:04:00.000Z', {},
        { kind: 'input', truncated: false, text: '选一项。\n' + JSON.stringify({
          question: '选择今晚要查看的玩家',
          candidates: [{ id: '1', label: '1 号玩家' }, { id: '2', label: '2 号玩家' }],
          recent: [{ cursor: 4, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'night', day: 2 } } }],
        }) }, 'choose-1'),
      event(2, 'model_tool', '2026-12-27T10:04:01.000Z', { modelRequest: 3, turn: 1, step: 1, tool: 'botc_choose' },
        { kind: 'arguments', truncated: false, text: JSON.stringify({ candidateId: '2' }) }, 'choose-1'),
      event(2, 'tool_dispatched', '2026-12-27T10:04:01.000Z', { modelRequest: 3, turn: 1, step: 1, tool: 'botc_choose' }, undefined, 'choose-1'),
      event(2, 'engine_submit', '2026-12-27T10:04:01.000Z', { action: 'rule.choose' }, undefined, 'choose-1'),
      event(2, 'engine_receipt', '2026-12-27T10:04:02.000Z', { ok: true, replayed: false }, undefined, 'choose-1'),
      event(2, 'tool_result', '2026-12-27T10:04:03.000Z', { tool: 'botc_view', modelRequest: 4, turn: 1, step: 1, toolError: false },
        { kind: 'result', truncated: false, text: '选一项。\n' + JSON.stringify({
          question: '选择今晚要查看的玩家', candidates: [{ id: '2', label: '2 号玩家' }],
          recent: [
            { cursor: 1, data: { type: 'rule.effect', kind: 'ability-question', data: { text: '选择今晚要查看的玩家' } } },
            { cursor: 2, data: { type: 'rule.effect', kind: 'player-died', data: { player: 1, cause: 'night' } } },
          ],
        }) }, 'choose-1'),
    ],
  }])
  const timeline = buildTimeline(room)
  const choice = timeline.find(item => item.category === 'skill' && item.source === '玩家选择')
  assert.match(choice?.text ?? '', /选择今晚要查看的玩家 → 选择：2 号玩家/)
  assert.equal(choice?.round, '第 2 天 · 夜晚')
  const question = timeline.find(item => item.title === '技能询问（本席获知）')
  assert.equal(question?.text, '选择今晚要查看的玩家')
  assert.equal(question?.status, '会话快照')
  assert.ok(timeline.some(item => item.title === '玩家死亡' && item.source === '系统事实' && item.text === '1 号玩家死亡（夜晚）'))
  assert.equal(timeline.filter(item => item.text === '选择今晚要查看的玩家').length, 1, '同一问题不重复显示')
})

test('合并各角色视图时保留各席会话与丢弃计数，只刷新最新房间状态', () => {
  const base = view([
    { actor: 'moderator', events: [event('moderator', 'decision_started', '2026-12-27T10:00:00.000Z')], discarded: 0, active: true },
    { actor: 2, events: [], discarded: 0, active: false },
  ])
  const seat: DeveloperRoomView = { ...base, capturedAt: 100, agents: [
    { actor: 'moderator', events: [], discarded: 0, active: false },
    { actor: 2, events: [event(2, 'session_input', '2026-12-27T10:00:01.000Z', {}, prompt([]))], discarded: 4, active: true },
  ] }
  const merged = mergeDeveloperViews([base, seat])
  assert.equal(merged?.capturedAt, 100)
  assert.deepEqual(merged?.agents.map(agent => [agent.actor, agent.events.length, agent.discarded, agent.active]), [
    ['moderator', 1, 0, false],
    [2, 1, 4, true],
  ])
  assert.equal(buildTimeline(merged).length, 0)
})

test('没有写入回执的裁定和回复不会出现在时间线', () => {
  const room = view([{
    actor: 'moderator', discarded: 0, active: false, events: [
      event('moderator', 'model_tool', '2026-12-27T10:05:00.000Z', { modelRequest: 1, turn: 1, step: 1, tool: 'botc_rule' },
        { kind: 'arguments', truncated: false, text: JSON.stringify({ mode: 'normal', tools: [{ op: 'message', audience: [1], text: '未写回的内容' }] }) }, 'bad-rule'),
      event('moderator', 'tool_dispatched', '2026-12-27T10:05:00.000Z', { modelRequest: 1, turn: 1, step: 1, tool: 'botc_rule' }, undefined, 'bad-rule'),
      event('moderator', 'engine_submit', '2026-12-27T10:05:00.000Z', { action: 'rule.adjudicate' }, undefined, 'bad-rule'),
      event('moderator', 'engine_receipt', '2026-12-27T10:05:01.000Z', { ok: false, code: 'NOT_ALLOWED' }, undefined, 'bad-rule'),
    ],
  }])
  assert.deepEqual(buildTimeline(room), [])
})

test('正文相同但属于不同动作时保留两条，快照副本不会覆盖已受理动作', () => {
  const sameText = '我会核对昨晚的选择。'
  const room = view([{
    actor: 2, discarded: 0, active: false, events: [
      event(2, 'session_input', '2026-12-27T10:06:00.000Z', {}, prompt([
        { kind: 'chat.private', from: 2, to: 3, at: 1, text: sameText },
      ])),
      ...acceptedChat(2, '2026-12-27T10:06:01.000Z', 'chat.private:3', sameText, 'chat-one', 'chat.private', 1),
      ...acceptedChat(2, '2026-12-27T10:06:02.000Z', 'chat.private:3', sameText, 'chat-two', 'chat.private', 2),
    ],
  }])
  const chats = buildTimeline(room).filter(item => item.category === 'chat' && item.text === sameText)
  assert.equal(chats.length, 2)
  assert.deepEqual(chats.map(item => item.id).sort(), [
    chats[0]!.id, chats[1]!.id,
  ])
  assert.notEqual(chats[0]!.id, chats[1]!.id)
})

test('旧消息快照显示消息时间或读取时间，不冒充本次动作的实际时间', () => {
  const messageTime = Date.parse('2026-12-27T10:00:00.000Z')
  const room = view([{
    actor: 2, discarded: 0, active: false, events: [
      event(2, 'session_input', '2026-12-27T10:07:00.000Z', {}, prompt([
        { kind: 'chat.public', from: 1, at: messageTime, text: '旧消息原文' },
      ], {
        evidence: [{
          ref: 'ABC123:2:chat:1', source: { kind: 'player', seat: 1 }, audience: 'public',
          text: '证据里的旧消息', status: 'claim',
        }],
      })),
    ],
  }])
  const timeline = buildTimeline(room)
  const message = timeline.find(item => item.text === '旧消息原文')
  assert.equal(message?.at, messageTime)
  assert.equal(message?.timeKind, 'message')
  const evidence = timeline.find(item => item.text === '证据里的旧消息')
  assert.equal(evidence?.at, Date.parse('2026-12-27T10:07:00.000Z'))
  assert.equal(evidence?.timeKind, 'snapshot')
  assert.match(evidence?.detail ?? '', /不是实际发生时间/)
  assert.equal(evidence?.status, '会话快照')
})

test('已受理技能选择明确标注仅受理，不描述为已结算', () => {
  const room = view([{
    actor: 2, discarded: 0, active: false, events: [
      event(2, 'session_input', '2026-12-27T10:08:00.000Z', {},
        { kind: 'input', truncated: false, text: '选择。\n' + JSON.stringify({ question: '选择目标', candidates: [{ id: '3', label: '3 号玩家' }] }) }, 'choose-note'),
      event(2, 'model_tool', '2026-12-27T10:08:01.000Z', { modelRequest: 1, turn: 1, step: 1, tool: 'botc_choose' },
        { kind: 'arguments', truncated: false, text: JSON.stringify({ candidateId: '3' }) }, 'choose-note'),
      event(2, 'tool_dispatched', '2026-12-27T10:08:01.000Z', { modelRequest: 1, turn: 1, step: 1, tool: 'botc_choose' }, undefined, 'choose-note'),
      event(2, 'engine_submit', '2026-12-27T10:08:01.000Z', { action: 'rule.choose' }, undefined, 'choose-note'),
      event(2, 'engine_receipt', '2026-12-27T10:08:02.000Z', { ok: true, replayed: false }, undefined, 'choose-note'),
    ],
  }])
  const choice = buildTimeline(room).find(item => item.source === '玩家选择')
  assert.equal(choice?.status, '服务端已受理')
  assert.match(choice?.note ?? '', /不代表技能效果或后续结算已完成/)
})
