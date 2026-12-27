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

test('说书人的指令受理按目标和轮次展示，真实规则事件另行区分', () => {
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
  const message = timeline.find(item => item.title === '说书人指令：向 2 号玩家 发送规则告知')
  assert.equal(message?.text, '你的伪装是小恶魔。')
  assert.equal(message?.source, '说书人裁定')
  assert.match(message?.note ?? '', /仅表示服务端受理该指令/)
  assert.equal(message?.round, '第 1 天 · 夜晚 · 开局')
  assert.match(message?.status ?? '', /已受理/)
  const mark = timeline.find(item => item.title.includes('提交标记'))
  assert.equal(mark?.category, 'ruling')
  assert.match(mark?.title ?? '', /1 号玩家/)
  assert.match(mark?.detail ?? '', /值：是/)
  const win = timeline.find(item => item.title.includes('提交胜负结算'))
  assert.equal(win?.source, '说书人裁定')
  assert.match(win?.title ?? '', /善良阵营/)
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
  assert.equal(chats.length, 3)
  assert.equal(chats.filter(item => item.status === '服务端已受理').length, 2)
  assert.equal(chats.filter(item => item.timeKind === 'message').length, 1)
  assert.equal(new Set(chats.map(item => item.id)).size, 3)
  assert.equal(chats.filter(item => item.id.startsWith('proposal:')).length, 2)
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


test('首个工具调用截断或无法解析时仍占队列，已受理回执不会错配给第二条', () => {
  const room = view([{
    actor: 'moderator', discarded: 0, active: false, events: [
      event('moderator', 'session_input', '2026-12-27T11:00:00.000Z', {},
        { kind: 'input', truncated: false, text: '处理裁定。\n' + JSON.stringify({ window: { id: 'w', hook: 'setup', seat: 2, roleId: 'role-imp' }, grimoire: { phase: 'night', day: 1 } }) }, 'd1'),
      event('moderator', 'model_tool', '2026-12-27T11:00:01.000Z',
        { modelRequest: 1, turn: 1, step: 1, tool: 'botc_rule' },
        { kind: 'arguments', truncated: true, text: '{"tools":[{"op":"message","audience":[2' }, 'd1'),
      event('moderator', 'model_tool', '2026-12-27T11:00:01.000Z',
        { modelRequest: 1, turn: 1, step: 1, tool: 'botc_rule' },
        { kind: 'arguments', truncated: false, text: JSON.stringify({ mode: 'normal', tools: [{ op: 'message', audience: [2], text: '第二条不应获奖' }] }) }, 'd1'),
      event('moderator', 'tool_dispatched', '2026-12-27T11:00:02.000Z',
        { modelRequest: 1, turn: 1, step: 1, tool: 'botc_rule', toolIndex: 1 }, undefined, 'd1'),
      event('moderator', 'engine_submit', '2026-12-27T11:00:02.000Z', { action: 'rule.adjudicate' }, undefined, 'd1'),
      event('moderator', 'engine_receipt', '2026-12-27T11:00:02.000Z', { ok: true, replayed: false }, undefined, 'd1'),
    ],
  }])
  const items = buildTimeline(room)
  const unknown = items.find(item => item.title === '说书人指令（参数不可确认）')
  assert.ok(unknown)
  assert.match(unknown?.text ?? '', /无法解析，或回执无法唯一对应/)
  assert.equal(items.filter(item => item.text?.includes('第二条不应获奖')).length, 0)
  assert.equal(items.filter(item => item.status === '指令已受理').length, 1)
})

test('规则命令只叫指令已受理，真实规则事件才出现死亡和胜负；旧快照不套此刻轮次', () => {
  const room = view([
    {
      actor: 'moderator', discarded: 0, active: false, events: [
        event('moderator', 'session_input', '2026-12-27T11:01:00.000Z', {},
          { kind: 'input', truncated: false, text: '提交。\n' + JSON.stringify({ window: { id: 'w', hook: 'dayEnd', seat: 2 }, grimoire: { phase: 'day', day: 1 } }) }, 'd1'),
        event('moderator', 'model_tool', '2026-12-27T11:01:01.000Z', { modelRequest: 1, turn: 1, step: 1, tool: 'botc_rule' },
          { kind: 'arguments', truncated: false, text: JSON.stringify({ mode: 'normal', tools: [{ op: 'kill', target: 2, cause: 'demon' }, { op: 'win', winner: 'good' }] }) }, 'd1'),
        event('moderator', 'tool_dispatched', '2026-12-27T11:01:01.000Z', { modelRequest: 1, turn: 1, step: 1, tool: 'botc_rule' }, undefined, 'd1'),
        event('moderator', 'engine_submit', '2026-12-27T11:01:01.000Z', { action: 'rule.adjudicate' }, undefined, 'd1'),
        event('moderator', 'engine_receipt', '2026-12-27T11:01:01.000Z', { ok: true, replayed: false }, undefined, 'd1'),
      ],
    },
    {
      actor: 2, discarded: 0, active: false, events: [
        event(2, 'session_input', '2026-12-27T11:02:00.000Z', {},
          { kind: 'input', truncated: false, text: '本席快照。\n' + JSON.stringify({
            recent: [
              { cursor: 7, data: { type: 'rule.effect', kind: 'player-died', data: { player: 2, cause: 'night' } } },
              { cursor: 8, data: { type: 'rule.effect', kind: 'game-over', data: { winner: 'good' } } },
            ], grimoire: { phase: 'day', day: 3 },
          }) }, 'seat-2'),
      ],
    },
  ])
  const items = buildTimeline(room)
  const commands = items.filter(item => item.status === '指令已受理')
  assert.equal(commands.length, 2)
  assert.match(commands[0]!.title, /提交击杀操作/)
  assert.doesNotMatch(commands[0]!.title, /死亡/)
  assert.match(commands[1]!.title, /提交胜负结算/)
  assert.equal(commands[0]!.round, '第 1 天 · 白天 · 日终')
  const facts = items.filter(item => item.source === '系统事实')
  assert.equal(facts.length, 2)
  assert.ok(facts.some(item => item.title === '玩家死亡' && item.text === '2 号玩家死亡（夜晚）'))
  assert.ok(facts.some(item => item.title === '对局结束' && item.text === '善良阵营获胜'))
  assert.equal(facts.some(item => item.round !== undefined), false)
})

test('没有稳定消息时间、证据引用或规则游标的同文视图快照分别保留并标明', () => {
  const same = '同一句旧话。'
  const room = view([{
    actor: 2, discarded: 0, active: false, events: [
      event(2, 'session_input', '2026-12-27T11:03:00.000Z', {}, {
        kind: 'input', truncated: false, text: '快照一。\n' + JSON.stringify({
          messages: [{ kind: 'chat.private', from: 2, to: 3, text: same }],
          evidence: [{ ref: 'ABC123:2:chat:1', source: { kind: 'player', seat: 2 }, audience: [2, 3], text: same, status: 'claim' }],
          recent: [
            { data: { type: 'rule.effect', kind: 'player-died', data: { player: 1, cause: 'night' } } },
          ],
        }),
      }, 's1'),
      event(2, 'session_input', '2026-12-27T11:04:00.000Z', {}, {
        kind: 'input', truncated: false, text: '快照二。\n' + JSON.stringify({
          messages: [{ kind: 'chat.private', from: 2, to: 3, text: same }],
          evidence: [{ source: { kind: 'player', seat: 2 }, audience: [2, 3], text: same, status: 'claim' }],
          recent: [
            { data: { type: 'rule.effect', kind: 'player-died', data: { player: 1, cause: 'night' } } },
          ],
        }),
      }, 's2'),
      event(2, 'session_input', '2026-12-27T11:05:00.000Z', {}, {
        kind: 'input', truncated: false, text: '快照三。\n' + JSON.stringify({
          messages: [{ kind: 'chat.private', from: 2, to: 3, text: same }],
          evidence: [{ source: { kind: 'player', seat: 2 }, audience: [2, 3], text: same, status: 'claim' }],
          recent: [
            { data: { type: 'rule.effect', kind: 'player-died', data: { player: 1, cause: 'night' } } },
          ],
        }),
      }, 's3'),
    ],
  }])
  const items = buildTimeline(room)
  const messages = items.filter(item => item.category === 'chat' && item.text === same)
  assert.equal(messages.length, 6)
  assert.ok(messages.every(item => item.status === '会话快照'))
  assert.equal(messages.filter(item => item.timeKind === 'snapshot').length, 6)
  const deaths = items.filter(item => item.title === '玩家死亡')
  assert.equal(deaths.length, 3)
  assert.ok(deaths.every(item => item.status === '会话快照' && item.round === undefined))
  // 同一位置有证据引用时保留，而无引用时不同时间点保留三份独立视图快照。
  assert.equal(messages.filter(item => item.detail?.includes('无证据引用')).length, 2)
  assert.equal(messages.filter(item => item.detail?.includes('（证据引用 ABC123:2:chat:1）')).length, 1)
  assert.equal(messages.filter(item => item.detail?.includes('缺消息时间')).length, 3)
})


test('同票数等相同规则事件在不同游标时分别保留', () => {
  const room = view([{
    actor: 2, discarded: 0, active: false, events: [
      event(2, 'session_input', '2026-12-27T11:06:00.000Z', {}, {
        kind: 'input', truncated: false, text: '快照。\n' + JSON.stringify({
          recent: [
            { cursor: 4, data: { type: 'rule.effect', kind: 'ballot-result', data: { yesVotes: [1, 2], executed: false } } },
            { cursor: 9, data: { type: 'rule.effect', kind: 'ballot-result', data: { yesVotes: [1, 2], executed: false } } },
          ],
        }),
      }, 's1'),
    ],
  }])
  const results = buildTimeline(room).filter(item => item.title === '投票结果')
  assert.equal(results.length, 2)
  assert.match(results[0]!.detail ?? '', /规则游标 4/)
  assert.match(results[1]!.detail ?? '', /规则游标 9/)
  assert.ok(results.every(item => item.round === undefined))
})

test('同一决策先校验失败再提交成功，只把回执关联到实际提交的选择', () => {
  const at = '2026-12-27T11:07:00.000Z'
  const tool = 'botc_choose'
  const args = (candidateId: string) => ({ kind: 'arguments' as const, text: JSON.stringify({ candidateId }), truncated: false })
  for (const scenario of ['独立请求', '同一请求', '缺调用结束记录']) {
    const sameRequest = scenario === '同一请求'
    const first = { tool, modelRequest: 'first', turn: 1, step: 1 }
    const second = sameRequest ? first : { tool, modelRequest: 'second', turn: 1, step: 2 }
    const secondCall = event(2, 'model_tool', at, second, args('合法选项'))
    const items = buildTimeline(view([{ actor: 2, discarded: 0, active: false, events: [
      event(2, 'model_tool', at, first, args('非法选项')),
      ...(sameRequest ? [secondCall] : []),
      event(2, 'tool_dispatched', at, { ...first, toolIndex: 1 }),
      event(2, 'command_validation', at, { ok: false, reason: 'invalid_rule_command' }),
      ...(scenario === '缺调用结束记录' ? [] : [event(2, 'tool_result', at, { ...first, toolIndex: 1, toolError: true })]),
      ...(!sameRequest ? [secondCall] : []),
      event(2, 'tool_dispatched', at, { ...second, toolIndex: 2 }),
      event(2, 'engine_submit', at, { action: 'rule.choose' }),
      event(2, 'engine_receipt', at, { ok: true, replayed: false }),
      event(2, 'tool_result', at, { ...second, toolIndex: 2, toolError: false }),
    ] }]))
    assert.equal(items.length, 1)
    assert.equal(items[0]?.status, '服务端已受理')
    assert.doesNotMatch(items[0]?.text ?? '', /非法选项/)
    if (scenario !== '独立请求') {
      assert.match(items[0]?.title ?? '', /参数不可确认/)
      assert.doesNotMatch(items[0]?.text ?? '', /合法选项/)
    } else {
      assert.equal(items[0]?.text, '选择：合法选项')
    }
  }
})


test('缺提交记录时仍展示受理回执，不采用已分派调用的参数', () => {
  const at = '2026-12-27T11:08:00.000Z'
  const call = { tool: 'botc_choose', modelRequest: 'request', turn: 1, step: 1 }
  const items = buildTimeline(view([{ actor: 2, discarded: 0, active: false, events: [
    event(2, 'model_tool', at, call, { kind: 'arguments', text: '{"candidateId":"未确认选项"}', truncated: false }),
    event(2, 'tool_dispatched', at, { ...call, toolIndex: 1 }),
    event(2, 'engine_receipt', at, { ok: true, replayed: false }),
  ] }]))
  assert.equal(items.length, 1)
  assert.equal(items[0]?.source, '服务端回执')
  assert.equal(items[0]?.status, '服务端已受理')
  assert.match(items[0]?.title ?? '', /参数不可确认/)
  assert.doesNotMatch(items[0]?.text ?? '', /未确认选项/)
})
