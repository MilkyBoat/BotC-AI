import assert from 'node:assert/strict'
import test from 'node:test'
import type { TableEvent, TableView } from '../../../packages/contracts/src/table.ts'
import type { StoryLine } from './present.ts'
import { chatHistory, initialReadMessages, markChatRead, unreadMessages } from './chat-history.ts'

const snapshot = (events: TableEvent[]): TableView => ({ roomId: 'ROOM', title: '测试', seatLimit: 3, phase: 'playing', viewer: 1,
  host: 1, epoch: 0, members: [], rule: null, events })
const old: TableEvent = { kind: 'chat.public', from: 2, text: '旧公聊', at: 1 }
const repeat: TableEvent = { kind: 'chat.public', from: 2, text: '同文', at: 2 }
const story: StoryLine[] = [{ id: 'rule-2', kind: 'notice', text: '本席告知', seq: 2, at: 2 },
  { id: 'choice-3', kind: 'action', text: '本人回执', seq: 3, at: 3 }]
const after = [old, repeat, repeat, { kind: 'chat.public', from: 1, text: '本人公聊', at: 2 },
  { kind: 'chat.private', from: 2, to: 1, text: '甲私聊', at: 3 }, { kind: 'chat.private', from: 3, to: 1, text: '乙私聊', at: 3 },
  { kind: 'chat.private', from: 2, to: 3, text: '非本席私聊', at: 3 }, { kind: 'host.speech', text: '公开播报', at: 4 }] satisfies TableEvent[]
const ready = { open: true, foreground: true, reachedLatest: true }

test('收起也能计算各会话未读；同一快照重放不重复，同时间同文但独立的消息分别计数', () => {
  const read = initialReadMessages(chatHistory(snapshot([old]), []))
  const history = chatHistory(snapshot(after), story)
  assert.deepEqual(Object.fromEntries(Object.entries(history).map(([id, msgs]) => [id, unreadMessages(msgs, read[id]).length])),
    { public: 3, '2': 1, '3': 1, story: 1 })
  assert.equal(history['2']!.length, 1, '他席私聊不出现在本席')
  const clicked = markChatRead(read, 'public', history.public!, ready)
  const reconnected = chatHistory(snapshot(structuredClone(after)), structuredClone(story))
  assert.deepEqual(reconnected, history)
  assert.equal(unreadMessages(reconnected.public!, clicked.public).length, 0)
  assert.equal(reconnected.public!.length, 5, '已读保留历史，自己的消息没有未读')
  assert.equal(unreadMessages(reconnected['2']!, clicked['2']).length, 1)
})

test('前台、展开、抵达当前会话末尾才标已读；本人动作不计，旁观不获得私聊或说书人材料', () => {
  const history = chatHistory(snapshot(after), story)
  const read = {}
  for (const spec of [{ ...ready, open: false }, { ...ready, foreground: false }, { ...ready, reachedLatest: false }]) {
    assert.equal(markChatRead(read, 'story', history.story!, spec), read)
  }
  const activated = markChatRead(read, 'story', history.story!, ready)
  assert.deepEqual([...activated.story!], ['rule-2'])
  assert.equal(unreadMessages(history.public!, activated.public).length, 4)
  const spectator = chatHistory({ ...snapshot(after), viewer: 0 }, story)
  assert.deepEqual(Object.keys(spectator), ['public', 'story'])
  assert.equal(spectator.story!.length, 0)
})
