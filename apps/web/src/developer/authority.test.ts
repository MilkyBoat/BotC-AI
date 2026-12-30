import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
  DeveloperEvent, DeveloperRoomEventEnvelope, DeveloperRoomView, DeveloperRuleEventEnvelope,
} from '../../../../packages/contracts/src/developer.ts'
import type { Json, RuleViewer } from '../../../../packages/contracts/src/rules.ts'
import { authorityOf, chatGroups, collectRuleFacts, sessionDecisions } from './model.ts'
import { buildExecutions, buildNominations, buildRuleEffects, buildStorytellerItems } from './views.ts'

const names = { '3_72': '钟表匠', '3_64': '女裁缝' }
const T = (iso: string) => Date.parse(`2026-12-30T${iso}.000Z`)
const ev = (actor: RuleViewer, event: string, at: string, details: Record<string, unknown> = {},
  content?: DeveloperEvent['content'], decisionId = 'd1'): DeveloperEvent => ({
  actor, event, at, decisionId, windowId: 'w1', details, ...(content ? { content } : {}),
})
const input = (text: unknown) => ({ kind: 'input' as const, truncated: false, text: '请行动。\n' + JSON.stringify(text) })

const chat = (cursor: number, kind: 'chat.public' | 'chat.private', from: number, text: string, at: number,
  extra: { to?: number; audience?: readonly number[] } = {}): DeveloperRoomEventEnvelope => (
    kind === 'chat.public'
      ? { cursor, kind, from, at, text, audience: extra.audience ?? 'public' }
      : { cursor, kind, from, at, text, to: extra.to!, audience: extra.audience ?? [from, extra.to!] }
  )
const effect = (cursor: number, kind: string, data: Json, at?: number,
  audience: DeveloperRuleEventEnvelope['audience'] = 'public'): DeveloperRuleEventEnvelope => ({
  cursor, audience, data: { type: 'rule.effect', kind, data: data as Json },
  ...(at === undefined ? {} : { at }),
})

const base = (agents: DeveloperRoomView['agents'], extra: Partial<DeveloperRoomView> = {}): DeveloperRoomView => ({
  roomId: 'ABC123', title: '梦殒春宵', phase: 'playing', capturedAt: 0, worker: 'running', agents, grimoire: null,
  roleNames: names, ...extra,
})

test('权威 roomEvents 优先：含真人发言，按 cursor 排序且同一正文两次真实发送保留两条', () => {
  const view = base([
    // 旧 IPC 记录里同一条 AI 消息出现多次，权威字段出现后不再用它去重拼装
    { actor: 2, discarded: 0, active: false, events: [
      ev(2, 'session_input', '2026-12-30T10:00:09.000Z', {}, input({ messages: [{ kind: 'chat.public', from: 2, at: T('10:00:01'), text: '同句' }] })),
    ] },
  ], {
    roomEvents: [
      chat(1, 'chat.public', 1, '真人先说', T('10:00:00')),
      chat(2, 'chat.public', 2, '同句', T('10:00:01')),
      chat(3, 'chat.public', 2, '同句', T('10:00:05')),
      chat(4, 'chat.private', 3, 'A 对 B', T('10:00:06'), { to: 5 }),
      chat(5, 'chat.private', 5, 'B 对 A', T('10:00:07'), { to: 3 }),
    ],
    ruleEvents: [],
  })
  const groups = chatGroups(view, null)
  const pub = groups.find(g => g.kind === 'public')!
  assert.equal(pub.authoritative, true)
  assert.deepEqual(pub.messages.map(m => [m.from, m.text, m.at]), [
    [1, '真人先说', T('10:00:00')],
    [2, '同句', T('10:00:01')],
    [2, '同句', T('10:00:05')],
  ])
  const dm = groups.find(g => g.kind === 'private')!
  assert.equal(dm.title, '3 号 ↔ 5 号')
  assert.deepEqual(dm.messages.map(m => [m.from, m.to, m.text]), [[3, 5, 'A 对 B'], [5, 3, 'B 对 A']])
  assert.equal(groups.length, 2)
})

test('权威 roomEvents 按房间游标排序，不按数组下标或打乱的时间排；游标外的顺序以 cursor 为准', () => {
  const view = base([], {
    roomEvents: [
      chat(4, 'chat.public', 3, '第四条', T('10:00:04')),
      chat(2, 'chat.public', 2, '第二条', T('10:00:02')),
      chat(6, 'chat.public', 4, '第六条', T('10:00:06')),
      chat(1, 'chat.public', 1, '第一条', T('10:00:01')),
    ],
    ruleEvents: [],
  })
  const messages = chatGroups(view, null).find(g => g.kind === 'public')!.messages
  assert.deepEqual(messages.map(m => m.text), ['第一条', '第二条', '第四条', '第六条'])
  assert.deepEqual(messages.map(m => m.text), ['第一条', '第二条', '第四条', '第六条'])
})

test('权威 roomEvents 缺事件本体字段的行被跳过；字段确实未下发时退回会话投影', () => {
  const view = base([
    { actor: 2, discarded: 0, active: false, events: [
      ev(2, 'session_input', '2026-12-30T10:00:00.000Z', {}, input({ messages: [{ kind: 'chat.public', from: 2, at: 10, text: '投影里的消息' }] })),
    ] },
  ], {
    roomEvents: [{ cursor: 9, kind: 'chat.public', from: 2, at: T('10:00:09'), text: '缺受众也算已确认' } as DeveloperRoomEventEnvelope],
    ruleEvents: [],
  })
  assert.deepEqual(chatGroups(view, null).find(g => g.kind === 'public')!.messages.map(m => m.text), ['缺受众也算已确认'])
  assert.equal(authorityOf(base([])).present, false, '两个字段都未下发时 present 为 false')
  assert.equal(authorityOf(view).present, true)
})

test('权威 ruleEvents 用记录自带 at 作为发生时间，不拿首个会话抓取时间冒充', () => {
  const t0 = T('10:00:00')
  const view = base([
    { actor: 2, discarded: 0, active: false, events: [
      ev(2, 'session_input', '2026-12-30T10:00:09.000Z', {}, input({ recent: [
        { cursor: 1, data: { type: 'rule.effect', kind: 'dreamer', data: { player: 3, goodRole: '3_72', evilRole: '3_64' } } },
      ] })),
    ] },
  ], {
    roomEvents: [],
    ruleEvents: [effect(1, 'dreamer', { player: 3, goodRole: '3_72', evilRole: '3_64' }, t0, [2])],
  })
  const facts = collectRuleFacts(view, null)
  assert.equal(facts.length, 1)
  assert.equal(facts[0]!.at, t0)
  assert.equal(facts[0]!.timeAuthoritative, true)
  assert.equal(facts[0]!.firstSeenAt, t0, '权威时间不被会话读取时间覆盖')
  assert.deepEqual(facts[0]!.observers, [2])
  const effects = buildRuleEffects(view, facts, names)
  assert.equal(effects[0]!.timeAuthoritative, true)
  assert.equal(effects[0]!.privateTo, 2)
  assert.match(effects[0]!.note, /权威规则记录标明只发给 2 号/)
})

test('权威规则记录保留合法受众：公开记录读作公开，无会话投影时不推断谁已知', () => {
  const t0 = T('10:00:00')
  const view = base([], {
    roomEvents: [],
    ruleEvents: [
      effect(1, 'dreamer', { player: 3, goodRole: '3_72', evilRole: '3_64' }, t0, [2]),
      effect(2, 'player-died', { player: 4, cause: 'night' }, t0 + 1000, 'public'),
    ],
  })
  const facts = collectRuleFacts(view, null)
  assert.equal(facts.length, 2)
  const effects = buildRuleEffects(view, facts, names)
  const dreamer = effects.find(item => item.kind === 'dreamer')!
  assert.equal(dreamer.privateTo, 2, '受众列表只有 2 号，标为私密')
  assert.match(dreamer.note, /标明只发给 2 号/)
  const died = effects.find(item => item.kind === 'player-died')!
  assert.match(died.note, /标明为公开结果/)
})

test('权威规则记录缺 at 时不伪造发生时间，按 cursor 排序并保留未知时间', () => {
  const view = base([], {
    roomEvents: [],
    ruleEvents: [
      effect(3, 'ballot-result', { ballotId: 'b1', player: 3, votes: 2, threshold: 2, qualifies: true, status: 'highest' }, T('10:00:05')),
      effect(1, 'nomination', { actor: 2, target: 3 }, undefined),
      effect(2, 'nomination-reason', { actor: 2, target: 3, text: '理由', ballotId: 'b1' }, undefined),
    ],
  })
  const facts = collectRuleFacts(view, null)
  assert.deepEqual(facts.map(f => f.kind), ['nomination', 'nomination-reason', 'ballot-result'])
  assert.equal(facts[0]!.timeAuthoritative, false)
  assert.equal(facts[0]!.at, undefined)
  const nominations = buildNominations(view, facts)
  assert.equal(nominations.length, 1)
  assert.equal(nominations[0]!.reason?.text, '理由')
  assert.equal(nominations[0]!.result?.status, 'highest')
  assert.equal(nominations[0]!.timeAuthoritative, true, '同一提名卡只要有一条带权威时间就按权威时间显示')
})

test('提名与处决、说书人告知使用权威规则记录；被拒的模型尝试不进入权威消息列表', () => {
  const t0 = T('10:00:00')
  const view = base([
    { actor: 2, discarded: 0, active: false, events: [
      ev(2, 'model_tool', '2026-12-30T10:00:01.000Z', { modelRequest: 'r', turn: 1, step: 1, tool: 'botc_chat' },
        { kind: 'arguments', truncated: false, text: JSON.stringify({ choice: 'chat.public', text: '被拒绝的话' }) }),
      ev(2, 'tool_dispatched', '2026-12-30T10:00:01.000Z', { modelRequest: 'r', turn: 1, step: 1, tool: 'botc_chat' }),
      ev(2, 'engine_submit', '2026-12-30T10:00:01.000Z', { action: 'chat.public' }),
      ev(2, 'engine_receipt', '2026-12-30T10:00:02.000Z', { ok: false, code: 'NOT_ALLOWED' }),
    ] },
  ], {
    roomEvents: [chat(1, 'chat.public', 1, '只显示权威记录', t0)],
    ruleEvents: [
      effect(1, 'nomination', { actor: 2, target: 3 }, t0 + 100),
      effect(2, 'nomination-reason', { actor: 2, target: 3, text: '理由', ballotId: 'b1' }, t0 + 200),
      effect(3, 'ballot-confirm', { ballotId: 'b1', seat: 2, target: 3, choice: '赞成', status: 'chosen' }, t0 + 300),
      effect(4, 'ballot-result', { ballotId: 'b1', player: 3, votes: 1, threshold: 2, qualifies: false, status: 'below-threshold' }, t0 + 400),
      effect(5, 'adjudicated-message', { text: '只给 2 号的线索' }, t0 + 500, [2]),
      effect(6, 'player-executed', { player: 4 }, t0 + 600),
    ],
  })
  const pub = chatGroups(view, null).find(g => g.kind === 'public')!
  assert.deepEqual(pub.messages.map(m => m.text), ['只显示权威记录'])
  const facts = collectRuleFacts(view, null)
  const nominations = buildNominations(view, facts)
  assert.equal(nominations.length, 1)
  assert.equal(nominations[0]!.timeAuthoritative, true)
  assert.equal(nominations[0]!.observedAt, t0 + 100)
  assert.deepEqual(nominations[0]!.reason?.text, '理由')
  const executions = buildExecutions(facts)
  assert.equal(executions.length, 1)
  assert.equal(executions[0]!.timeAuthoritative, true)
  const stories = buildStorytellerItems(view, facts, names)
  const privateStory = stories.find(item => item.kind === 'private-message')!
  assert.equal(privateStory.timeAuthoritative, true)
  assert.equal(privateStory.observedAt, t0 + 500)
  // 会话视角输入仍只来自该会话本身
  const decisions = sessionDecisions(view, 2, names, null)
  assert.equal(decisions[0]!.attempts[0]!.status, 'rejected')
})
