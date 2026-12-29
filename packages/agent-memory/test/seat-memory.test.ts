import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { RuleView } from '../../contracts/src/rules.ts'
import { SeatMemory } from '../src/seat-memory.ts'

test('按席保留已提交的原话、实际来源和可回查的承诺', () => {
  const memory = new SeatMemory(1)
  const moderator = new SeatMemory('moderator')
  const messages = [
    { id: 'public', from: 2, audience: 'public' as const, text: '我自称是主持。' },
    { id: 'own', from: 3, audience: [1, 3], text: '如果结果一致，我会公开。' },
    { id: 'other', from: 2, audience: [2, 3], text: '仅给三号。' },
  ]
  memory.observeMessages(messages)
  moderator.observeMessages(messages)
  assert.deepEqual(memory.context().messages.map(message => message.from), [2, 3])
  assert.deepEqual(moderator.context().messages, [messages[0]])
  assert.equal(memory.noteCommitment({ messageId: 'other', condition: '任何时候' }), false)
  assert.equal(memory.noteCommitment({ messageId: 'own', condition: '结果一致' }), true)
  memory.observeMessages(messages)

  assert.deepEqual(memory.context().commitments, [{ source: messages[1], condition: '结果一致' }])
  assert.equal(memory.context().messages.length, 2)
  memory.observeMessages([messages[0]!])
  assert.deepEqual(memory.context().commitments, [])
})

test('只接受本身份内游标连续的完整规则快照', () => {
  const memory = new SeatMemory(3)
  const event = { type: 'rule.effect' as const, kind: 'visible-clue', data: '已公开' }
  const view: RuleView = { viewer: 3, epoch: 0, windows: [], cursor: 1, events: [{ cursor: 1, data: event }] }
  assert.equal(memory.observeRules({ ...view, viewer: 1 }), false)
  assert.equal(memory.observeRules({ ...view, cursor: 2, events: [{ cursor: 2, data: event }] }), false)
  assert.deepEqual(memory.context().ruleEvents, [])
  assert.equal(memory.observeRules(view), true)
  assert.equal(memory.observeRules(view), true)
  assert.deepEqual(memory.context().ruleEvents, view.events)
})
