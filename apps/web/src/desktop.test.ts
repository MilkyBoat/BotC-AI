import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutRing } from './ring-layout.ts'
import { publicTimeline, storyLines, isPublicSpeechAllowed, canSendPrivate, roleCountsForStandard, publicRoles } from './present.ts'
import type { TableView } from '../../../packages/contracts/src/table.ts'

function view(overrides: Partial<TableView> = {}): TableView {
  return {
    roomId: 'ABC123', title: '暗流涌动', seatLimit: 8, phase: 'playing', viewer: 1, host: 1, epoch: 0,
    members: [
      { seat: 1, name: '甲', controller: 'human', ready: true },
      { seat: 2, name: '乙', controller: 'human', ready: true },
      { seat: 3, name: '丙', controller: 'human', ready: true },
    ],
    access: { role: 'host', seat: 1, name: '甲', isHost: true, canConfigure: false, canStart: false, canReady: false, canChatPublic: true, canChatPrivate: false, canAct: true },
    materials: { book: { format: 'table-book/1', scriptName: '暗流涌动', rulesVersion: '1', publicRules: [], winConditions: [], roleCards: [] } },
    rule: { viewer: 1, epoch: 0, cursor: 0, windows: [], events: [] }, events: [],
    ...overrides,
  }
}

test('8/12/15 席在四档验收窗口保持正圆、标记不盖相邻座位且不出界', () => {
  const sizes = [[1440, 900], [1280, 720], [1024, 640], [760, 900]] as const
  for (const seats of [8, 12, 15]) for (const [w, h] of sizes) {
    const roles = Array.from({ length: seats }, (_, i) => ({ name: i === 0 ? '我' : `玩家 ${i + 1}`, tokens: i === 0 ? 6 : 0 }))
    const layout = layoutRing(w, h, Math.min(108, Math.max(70, h * 0.112)), roles)
    assert.equal(layout.seats.length, seats, `${seats} 席布局数量`)
    assert(layout.fits, `${seats} 席 ${w}×${h} 需完整容纳角色与标记`)
    // 每席半径相同（正圆），圆牌不相互重叠且不超出可用区域。
    assert.ok(Math.abs(layout.seats[0]!.sx - w / 2) < 0.01, '首选手在正上方')
    for (const seat of layout.seats) {
      assert.ok(seat.sx - layout.T / 2 >= 0 && seat.sx + layout.T / 2 <= w, '左右不越界')
      assert.ok(seat.sy - layout.T / 2 >= 0 && seat.sy + layout.T / 2 <= h, '上下不越界')
    }
    for (let i = 0; i < seats; i++) for (let j = i + 1; j < seats; j++) {
      const a = layout.seats[i]!, b = layout.seats[j]!
      assert.ok(Math.hypot(a.sx - b.sx, a.sy - b.sy) >= layout.T, '圆牌不重叠')
    }
    for (const token of layout.seats[0]!.tokens.slice(0, 4)) {
      assert.ok(token.x - token.r >= 0 && token.x + token.r <= w && token.y - token.r >= 0 && token.y + token.r <= h, '标记不越界')
    }
  }
})

test('公开时间线只包含已确认公开结果，不放私聊、手记与说书人私密回复', () => {
  const v = view({
    rule: { viewer: 1, epoch: 0, cursor: 1, windows: [], events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'nomination', data: { actor: 1, target: 2 } } },
      { cursor: 3, data: { type: 'rule.effect', kind: 'adjudicated-message', data: { text: '只有本席看见' } } },
      { cursor: 4, data: { type: 'rule.effect', kind: 'player-executed', data: { player: 2 } } },
    ] },
    events: [
      { from: 1, at: 10, kind: 'chat.public', text: '公开消息' },
      { from: 1, to: 2, at: 20, kind: 'chat.private', text: '私聊消息' },
    ],
  })
  const lines = publicTimeline(v)
  assert(lines.some(line => line.kind === 'day' && line.text === '第 1 天'))
  assert(lines.some(line => line.kind === 'nom' && line.text === '甲 提名 乙'))
  assert(lines.some(line => line.kind === 'execution' && line.text === '乙 被处决'))
  assert(!lines.some(line => line.text.includes('私聊消息')))
  assert(!lines.some(line => line.text.includes('公开消息')))
  assert(!lines.some(line => line.text.includes('只有本席看见')))
  assert.deepEqual(storyLines(v).map(line => line.text), ['只有本席看见'])
})

test('发言与私聊权限同时读取服务端 access 与阶段，不靠隐藏按钮做权限', () => {
  const day = { day: 1, stage: 'private' as const, publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 2, remainingNominators: [1], pendingExecution: null }
  const base = view({ access: { ...view().access!, canChatPrivate: true }, day })
  assert.equal(canSendPrivate(base), true)
  assert.equal(isPublicSpeechAllowed(base), false)
  const restricted = view({ access: { ...base.access!, canChatPrivate: false }, day })
  assert.equal(canSendPrivate(restricted), false, '服务端受限时即使阶段允许也不可发送')
  const poll = view({ access: { ...view().access!, canChatPublic: true }, day: { day: 1, stage: 'poll', publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 2, speechTurn: { seat: 2, deadline: 10 }, remainingNominators: [1], pendingExecution: null } })
  assert.equal(isPublicSpeechAllowed(poll), false, '公聊轮询只轮到当前席位')
  assert.equal(isPublicSpeechAllowed({ ...poll, day: { ...poll.day!, speechTurn: { seat: 1, deadline: 10 } } }), true)
  const spectator = view({ viewer: 0, access: { role: 'spectator', seat: null, name: '旁观', isHost: false, canConfigure: false, canStart: false, canReady: false, canChatPublic: false, canChatPrivate: false, canAct: false } })
  assert.equal(isPublicSpeechAllowed(spectator), false)
  assert.equal(canSendPrivate(spectator), false)
  assert.deepEqual(roleCountsForStandard(8), [5, 1, 1, 1])
  assert.deepEqual(publicRoles(view()), [])
})
