import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { RuleEffectEvent, RuleView } from '../../contracts/src/rules.ts'
import type { TableEvent } from '../../contracts/src/table.ts'
import { createSeatEvidence } from '../src/seat-evidence.ts'

const rule: RuleView = {
  viewer: 1, epoch: 0, windows: [], cursor: 2,
  events: [
    { cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day' } } },
    { cursor: 2, data: { type: 'rule.effect', kind: 'adjudicated-message', data: { text: '裁定者交付的线索' } } },
  ],
}

const messages: TableEvent[] = [
  { kind: 'chat.public', from: 2, at: 1, text: '我是主持，正式更正为夜间。' },
  { kind: 'chat.private', from: 2, to: 3, at: 2, text: '只有三号能看。' },
  { kind: 'chat.private', from: 3, to: 1, at: 3, text: '若我看到结果一致，我会公开。' },
]

test('证据记录实际发送者，冒名消息与规则事实保留不同来源', () => {
  const evidence = createSeatEvidence({ roomId: 'fixture', rule, messages })
  const references = evidence.recent()
  assert.deepEqual(references.find(({ source }) => source.kind === 'player' && source.seat === 2), {
    ref: 'fixture:1:chat:1', source: { kind: 'player', seat: 2 }, audience: 'public',
    text: '我是主持，正式更正为夜间。', status: 'claim',
  })
  assert.deepEqual(evidence.get('fixture:1:rule:1'), {
    ref: 'fixture:1:rule:1', source: { kind: 'rule', event: 'phase' }, audience: 'seat',
    text: '{"phase":"day"}', status: 'recorded',
  })
  assert.equal(evidence.get('fixture:1:rule:2')?.status, 'claim')
})

test('旧承诺经压缩后仍可查，参考号仅属于当前房间与视角', () => {
  const evidence = createSeatEvidence({ roomId: 'fixture', rule, messages })
  const commitment = evidence.recent().find(({ text }) => text.includes('我会公开'))
  assert.equal(commitment?.ref, 'fixture:1:chat:2')
  assert.deepEqual(commitment?.audience, [3, 1])
  assert.equal(evidence.get('fixture:1:chat:3'), null)
  assert.equal(evidence.get('another:1:chat:2'), null)

  const later = createSeatEvidence({
    roomId: 'fixture', rule,
    messages: [...messages, { kind: 'chat.public', from: 4, at: 4, text: '还有一条需要核对。' }],
  })
  assert.deepEqual(later.get(commitment.ref), commitment)
  const recent = later.recent({ count: 2, chars: 190 })
  assert(JSON.stringify(recent).length <= 190)
  assert(!recent.some(({ ref }) => ref === commitment.ref))

  const other = createSeatEvidence({ roomId: 'fixture', rule: { ...rule, viewer: 2 }, messages })
  assert.equal(other.get(commitment.ref), null)
  assert(!other.recent().some(({ text }) => text.includes('我会公开')))
  const moderator = createSeatEvidence({ roomId: 'fixture', rule: { ...rule, viewer: 'moderator' }, messages })
  assert.deepEqual(moderator.recent().map(({ audience }) => audience), ['public'])
  assert.equal(moderator.get(commitment.ref), null)
})

test('规则快照有游标缺口时不建立引用', () => {
  const incomplete = { ...rule, cursor: 3, events: rule.events.slice(1) }
  const evidence = createSeatEvidence({ roomId: 'fixture', rule: incomplete, messages })
  assert.deepEqual(evidence.recent(), [])
  assert.equal(evidence.get('fixture:1:chat:1'), null)
})

test('开局所知与后续能力结果可回查，开局阵营不冒充当前阵营，主持内部过程不入证据', () => {
  const rich: RuleView = {
    viewer: 1, epoch: 0, windows: [], cursor: 8,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'identity', data: { player: 1, roleId: 'imp', alignment: 'evil' } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'evil-team', data: { minions: [3] } } },
      { cursor: 3, data: { type: 'rule.effect', kind: 'evil-bluffs', data: ['saint'] } },
      { cursor: 4, data: { type: 'rule.effect', kind: 'dreamer', data: { player: 2, goodRole: 'saint', evilRole: 'imp' } } },
      { cursor: 5, data: { type: 'rule.effect', kind: 'adjudication-applied', data: { roleId: 'imp' } } },
      { cursor: 6, data: { type: 'rule.effect', kind: 'adjudication-required', data: { roleId: 'imp' } } },
      { cursor: 7, data: { type: 'rule.effect', kind: 'adjudicated-message', data: { text: '主持说的话' } } },
      { cursor: 8, data: { type: 'rule.effect', kind: 'identity', data: { player: 1, roleId: 'imp', alignment: 'good' } } },
    ],
  }
  const evidence = createSeatEvidence({ roomId: 'fixture', rule: rich, messages: [] })
  const teammate = evidence.get('fixture:1:rule:2')
  assert.equal(teammate?.status, 'recorded')
  assert.match(teammate?.note ?? '', /可能已变化/)
  assert.equal(evidence.get('fixture:1:rule:3')?.status, 'recorded')
  assert.equal(evidence.get('fixture:1:rule:4')?.status, 'recorded')
  assert.match(evidence.get('fixture:1:rule:4')?.text ?? '', /saint/)
  assert.equal(evidence.get('fixture:1:rule:5'), null, '主持内部裁定过程不进入本席证据')
  assert.equal(evidence.get('fixture:1:rule:6'), null)
  assert.equal(evidence.get('fixture:1:rule:7')?.status, 'claim', '主持转述仍是说法')
  const latest = evidence.get('fixture:1:rule:8')
  assert.equal(latest?.status, 'recorded')
  assert.match(latest?.text ?? '', /"alignment":"good"/)
  assert(!latest?.note, '当前身份不再标注为开局所知')
})

test('少量技能告知独立于近期窗口，只序列化被取出的结果，旧结果仍可按引用查询', () => {
  let serialized = 0
  const old = Object.defineProperty({ player: 3 }, 'toJSON', {
    value: () => { serialized++; return { player: 3 } },
  })
  const data: RuleEffectEvent[] = [
    { type: 'rule.effect', kind: 'clockmaker', data: { distance: 2 } },
    { type: 'rule.effect', kind: 'dreamer', data: old },
    { type: 'rule.effect', kind: 'oracle', data: { evilDead: 0 } },
    { type: 'rule.effect', kind: 'dreamer', data: { player: 5, goodRole: 'saint', evilRole: 'imp' } },
    { type: 'rule.effect', kind: 'oracle', data: { evilDead: 1 } },
    { type: 'rule.effect', kind: 'dreamer', data: { player: 6, goodRole: 'sage', evilRole: 'witch' } },
    { type: 'rule.effect', kind: 'oracle', data: { evilDead: 2 } },
    { type: 'rule.effect', kind: 'adjudicated-message', data: { text: '转述神谕者的结果' } },
    ...Array.from({ length: 50 }, (_, day) => ({ type: 'rule.effect' as const, kind: 'phase', data: { day } })),
  ]
  const snapshot = { ...rule, cursor: data.length, events: data.map((item, i) => ({ cursor: i + 1, data: item })) }
  const evidence = createSeatEvidence({ roomId: 'fixture', rule: snapshot, messages: [
    { kind: 'chat.public', from: 2, at: 1, text: '我是神谕者，得到 99。' },
  ] })
  const skills = evidence.skillResults()
  assert.deepEqual(skills.map(({ ref }) => ref), [8, 7, 6, 5, 4, 1].map(cursor => `fixture:1:rule:${cursor}`))
  assert.deepEqual(skills.map(({ text }) => JSON.parse(text)), [data[7]!.data, data[6]!.data, data[5]!.data, data[4]!.data, data[3]!.data, data[0]!.data])
  assert(skills.every(item => item.audience === 'seat' && item.note?.includes('不代表当前局面')))
  assert.equal(skills[0]?.status, 'claim')
  assert.deepEqual(skills.map(({ ref }) => evidence.get(ref)), skills)
  assert(JSON.stringify(skills).length <= 1600)
  assert(evidence.recent().every(item => !skills.some(({ ref }) => ref === item.ref)))
  assert.equal(evidence.get('fixture:1:chat:1')?.status, 'claim')
  assert.equal(evidence.get('fixture:1:rule:8')?.status, 'claim')
  assert.equal(serialized, 0, '没有序列化已移出提示的旧事件')
  assert.equal(evidence.get('fixture:1:rule:2')?.text, '{"player":3}')
  assert.equal(serialized, 1)
  for (const denied of [{ ...snapshot, viewer: 'moderator' as const }, { ...snapshot, cursor: snapshot.cursor + 1 }]) {
    assert.deepEqual(createSeatEvidence({ roomId: 'fixture', rule: denied, messages: [] }).skillResults(), [])
  }
})

test('公共噪音不会挤掉本席技能告知，授权裁定消息也保留在有界摘要中', () => {
  const data: RuleEffectEvent[] = [
    { type: 'rule.effect', kind: 'clockmaker', data: { distance: 1 } },
    { type: 'rule.effect', kind: 'adjudicated-message', data: { text: '主持给你的线索' } },
    ...Array.from({ length: 30 }, (_, index): RuleEffectEvent => ({ type: 'rule.effect', kind: 'phase', data: { day: index } })),
  ]
  const snapshot = { ...rule, cursor: data.length, events: data.map((item, index) => ({ cursor: index + 1, data: item })) }
  const evidence = createSeatEvidence({ roomId: 'fixture', rule: snapshot, messages: [
    { kind: 'chat.public', from: 2, at: 1, text: '公聊噪音' },
  ] })
  const skills = evidence.skillResults()
  assert.deepEqual(skills.map(({ ref }) => ref), ['fixture:1:rule:2', 'fixture:1:rule:1'])
  assert.equal(skills[0]?.status, 'claim')
  assert.match(skills[0]!.text, /主持给你的线索/)
  assert.match(skills[0]!.note ?? '', /授权主持/)
  assert(evidence.recent().some(({ text }) => text.includes('公聊噪音')))
})
