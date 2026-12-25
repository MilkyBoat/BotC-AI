import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { RuleView } from '../../contracts/src/rules.ts'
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
