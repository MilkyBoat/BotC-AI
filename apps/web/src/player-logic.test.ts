import assert from 'node:assert/strict'
import test from 'node:test'
import { activeNomination, canSendPrivate, currentTallySeat, currentVoteDeadline, executedThisDay, executionNoticeText, finalResult, isPublicSpeechAllowed, newStoryDeliveries, nominationConfirming, nonVoteTaskOutcomes, openingBluffs, openingNotices, ownPublicVote, phaseClock, playerTurn, playerWindows, publicDeathSeats, publicTimeline, publicVoteSeats, stageReadiness, storyActionText, storyLines, storyOutcomeExtras, voteCandidateLabel, voteChoiceLabel, voteSamplingPhase } from './present.ts'
import { taskActionKey } from './task-action-key.ts'
import type { TaskOutcome } from './present.ts'
import type { TableView } from '../../../packages/contracts/src/table.ts'
import type { Json, RuleWindow } from '../../../packages/contracts/src/rules.ts'

function base(over: Partial<TableView> = {}): TableView {
  return {
    roomId: 'ABC123', title: '暗流涌动', seatLimit: 7, phase: 'playing', viewer: 2, host: 1, epoch: 0,
    members: [
      { seat: 1, name: '甲', controller: 'human', ready: true },
      { seat: 2, name: '乙', controller: 'human', ready: true },
      { seat: 3, name: '丙', controller: 'human', ready: true },
    ],
    access: { role: 'player', seat: 2, name: '乙', isHost: false, canConfigure: false, canStart: false, canReady: false, canChatPublic: true, canChatPrivate: true, canAct: true },
    rule: { viewer: 2, epoch: 0, cursor: 0, windows: [], events: [] },
    materials: { book: { format: 'table-book/1', scriptName: '暗流涌动', rulesVersion: '1', publicRules: [], winConditions: [], roleCards: [{ id: 'role-imp', name: '小恶魔', team: 'demon', ability: '' }] } },
    events: [],
    ...over,
  }
}
function ev(cursor: number, kind: string, data: Json = {}, at?: number) {
  return { cursor, ...(at === undefined ? {} : { at }), data: { type: 'rule.effect' as const, kind, data } }
}

test('提名事件聚合成单卡：陈述、回应、公开确认赞成票与权威结果只记一次，放弃提名不进事件栏', () => {
  const view = base({
    rule: { viewer: 2, epoch: 0, cursor: 9, windows: [], events: [
      ev(1, 'phase', { phase: 'day', day: 1 }),
      ev(2, 'nomination', { actor: 2, target: 3 }),
      ev(3, 'nomination-reason', { actor: 2, target: 3, text: '他前后矛盾。' }),
      ev(4, 'nomination-response', { actor: 3, target: 2, text: '我解释过了。' }),
      ev(5, 'ballot-opened', { player: 3, ballotId: 'b1', voters: [3, 1, 2] }),
      ev(6, 'ballot-intent', { seat: 1, target: 3, choice: '赞成', ballotId: 'b1' }),
      ev(7, 'ballot-confirm', { seat: 3, target: 3, choice: '赞成', status: 'chosen', ballotId: 'b1' }),
      ev(8, 'ballot-confirm', { seat: 1, target: 3, choice: '反对', status: 'chosen', ballotId: 'b1' }),
      ev(9, 'ballot-confirm', { seat: 2, target: 3, choice: '赞成', status: 'chosen', ballotId: 'b1' }),
      ev(10, 'ballot-result', { player: 3, votes: 2, threshold: 2, qualifies: true, status: 'highest', ballotId: 'b1' }),
    ] },
    events: [{ kind: 'nomination.skip', day: 1, seat: 1, at: 10 }, { kind: 'nomination.timeout', day: 1, seat: 2, at: 20 }, { kind: 'nomination.unsubmitted', day: 1, seat: 3, phase: 'reason', at: 30 }],
  })
  const timeline = publicTimeline(view)
  assert.equal(timeline.filter(line => line.kind === 'nom').length, 1)
  const nom = timeline.find(line => line.kind === 'nom')!.nomination!
  assert.equal(nom.statement, '他前后矛盾。')
  assert.equal(nom.response, '我解释过了。')
  assert.deepEqual(nom.yesSeats, [3, 2])
  assert.deepEqual(nom.confirmedSeats, [3, 1, 2])
  assert.equal(nom.result?.votes, 2)
  assert.equal(nom.result?.status, 'highest')
  assert.equal(nom.pendingSeat, undefined)
  assert.equal(nom.executed, undefined, '达到门槛不是实际处决')
  assert(!timeline.some(line => /放弃今天的提名|提名操作超时/.test(line.text)), '放弃提名不进入人类事件栏')
  assert.deepEqual(activeNomination(view)?.yesSeats, [3, 2], '已结束的提名保留结果，但不再当作当前提名展示')
  assert.equal(activeNomination(view)?.result?.votes, 2)
})

test('实际处决公布后立即结束白天并停止展示未完成的提名操作', () => {
  const pre = base({
    day: { day: 1, stage: 'nomination', publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 3000, remainingNominators: [1], pendingExecution: null },
    rule: { viewer: 2, epoch: 0, cursor: 3, windows: [], events: [
      ev(1, 'phase', { phase: 'day', day: 1 }), ev(2, 'nomination', { actor: 2, target: 3 }), ev(3, 'ballot-opened', { player: 3, ballotId: 'b1', voters: [1, 2] }),
    ] },
  })
  assert.equal(executedThisDay(pre), false)
  const post = { ...pre, rule: { ...pre.rule!, events: [...pre.rule!.events, ev(4, 'player-executed', { player: 3 })] } }
  assert.equal(executedThisDay(post), true, '实际处决确认后立即关闭白天操作')
  const windows: RuleWindow[] = [{ id: 'w1', actor: 2, expiresAt: 3000, intent: 'nomination-turn', candidates: [{ id: '1', label: '1 号位' }] }]
  assert.equal(currentTallySeat(post, windows), null, '实际处决公布后撤下旧提名的计票指针，不再等待其他席位')
  const night = { ...post, rule: { ...post.rule!, events: [...post.rule!.events, ev(5, 'phase', { phase: 'night', day: 2 })] } }
  assert.equal(executedThisDay(night), false, '进入黑夜后恢复展示夜间待办')
})

test('死亡标记只跟公开确认事件，公开复活后撤掉，不改写主持文案', () => {
  const none = base({ events: [{ kind: 'host.speech', at: 1, text: '3 号昨晚倒在了血泊里。' }] })
  assert.deepEqual([...publicDeathSeats(none)], [], '主持文案不触发死亡标记')
  const dead = base({ rule: { viewer: 2, epoch: 0, cursor: 2, windows: [], events: [ev(1, 'player-died', { player: 3 }), ev(2, 'player-executed', { player: 1 })] } })
  assert.deepEqual([...publicDeathSeats(dead)].sort(), [3])
  const revived = base({ rule: { viewer: 2, epoch: 0, cursor: 3, windows: [], events: [...dead.rule!.events, ev(3, 'player-revived', { player: 3 })] } })
  assert.deepEqual([...publicDeathSeats(revived)], [])
})

test('首夜告知只使用授权开局材料：敌方阵营/不在场角色显示中文名，可同步到恶魔托盘', () => {
  const view = base({
    roleNames: { 'role-imp': '小恶魔', 'role-poison': '投毒者', 'role-cook': '厨师', 'role-empath': '共情者', 'role-undertaker': '送葬者' },
    materials: {
      book: { format: 'table-book/1', scriptName: '暗流涌动', rulesVersion: '1', publicRules: [], winConditions: [], roleCards: [] },
      openingKnowledge: [
        { ref: 'ABC123:2:rule:2', kind: 'evil-team', data: { demons: [1], minions: [2] }, note: '开局' },
        { ref: 'ABC123:2:rule:3', kind: 'evil-bluffs', data: ['role-cook', 'role-empath', 'role-undertaker'], note: '开局' },
      ],
    },
  })
  const notice = openingNotices(view)
  assert.deepEqual(notice.map(item => item.title), ['邪恶阵营告知', '不在场角色'])
  assert.match(notice[0]!.text, /恶魔：1 号 甲/)
  assert.match(notice[0]!.text, /爪牙：2 号 乙/)
  assert.deepEqual(openingBluffs(view), ['role-cook', 'role-empath', 'role-undertaker'])
  assert.deepEqual(storyLines(view).map(line => line.kind), ['notice', 'notice'], '没有待办时不出现提交按钮或虚构回复')
  const other = base({ rule: { viewer: 3, epoch: 0, cursor: 0, windows: [], events: [] } })
  assert.deepEqual(storyLines(other), [], '未获授权席位不会看到其他席的邪恶告知')
  assert.deepEqual(openingBluffs(other), [], '普通席位不显示恶魔诈称托盘')
})

test('本人实际提交成功的待办写入说书人会话，按规则游标去重且只显示对应内容', () => {
  const view = base({
    rule: { viewer: 2, epoch: 0, cursor: 5, windows: [], events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'adjudicated-message', data: { text: '你的角色是占卜师。' } } },
      { cursor: 2, data: { type: 'rule.choice', window: { id: 'w1', actor: 2, expiresAt: 99, input: 'choose', candidates: [{ id: '3', label: '3 号位' }] }, candidateId: '3', at: 1 } },
      { cursor: 3, data: { type: 'rule.choice', window: { id: 'w2', actor: 2, expiresAt: 99, input: 'speak', candidates: [{ id: '跳过', label: '跳过' }] }, candidateId: null, at: 2, text: '我选择相信 2 号位。' } },
      { cursor: 4, data: { type: 'rule.choice', window: { id: 'w3', actor: 2, expiresAt: 99, intent: 'nomination-reason', input: 'speak', candidates: [{ id: '跳过陈述', label: '跳过陈述' }] }, candidateId: '跳过陈述', at: 3 } },
      { cursor: 5, data: { type: 'rule.choice', window: { id: 'w4', actor: 2, expiresAt: 99, intent: 'ballot-intent', candidates: [{ id: '赞成', label: '赞成' }] }, candidateId: '赞成', at: 4 } },
    ] },
  })
  assert.deepEqual(storyLines(view).map(line => line.text), [
    '你的角色是占卜师。',
    '你已提交：3 号位',
    '你已提交公开陈述：我选择相信 2 号位。',
    '你已跳过提名陈述',
    '你已提交投票意向：赞成（未计票，可改票）',
  ])
  const again = new Set(storyLines(view).map(line => line.id))
  assert.equal(again.size, storyLines(view).length, '按稳定游标去重')
})

test('计票指针只读服务端当前采样席；公开提前票可改票，锁定票不再算提前票', () => {
  const opened = base({
    day: { day: 1, stage: 'nomination', publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 3000, remainingNominators: [1], pendingExecution: null },
    rule: { viewer: 2, epoch: 0, cursor: 4, windows: [], events: [
      ev(1, 'phase', { phase: 'day', day: 1 }), ev(2, 'nomination', { actor: 2, target: 3 }),
      ev(3, 'ballot-opened', { player: 3, ballotId: 'b1', voters: [1, 2], state: 'statements' }),
      ev(4, 'ballot-intent', { seat: 1, target: 3, choice: '赞成', ballotId: 'b1' }),
      ev(5, 'ballot-intent', { seat: 1, target: 3, choice: '反对', ballotId: 'b1' }),
      ev(6, 'ballot-sampling', { ballotId: 'b1', player: 3, phase: 'buffer', startsAt: 300, currentSeat: null, currentDeadline: null, order: [1, 2, 3], skipped: [] }),
    ] },
  })
  const sampling = (currentSeat: number | null, currentDeadline: number | null) => base({
    ...opened,
    rule: { ...opened.rule!, events: [...opened.rule!.events, ev(7, 'ballot-sampling', { ballotId: 'b1', player: 3, phase: currentSeat === null ? 'finished' : 'sampling', startsAt: 300, currentSeat, currentDeadline, order: [1, 2, 3], skipped: [] })] },
  })
  // 兼容旧 fixture：没有新 state 字段时不再根据 thinkUntil/本地时间推断指针。
  assert.equal(currentTallySeat(base({ rule: { viewer: 2, epoch: 0, cursor: 4, windows: [], events: [ev(1, 'phase', { phase: 'day', day: 1 }), ev(2, 'nomination', { actor: 2, target: 3 }), ev(3, 'ballot-opened', { player: 3, ballotId: 'b1', voters: [1, 2], thinkUntil: 250 })] } }), [], 300), null)
  const intentWindow: RuleWindow = { id: 'w-intent', actor: 2, expiresAt: 100, intent: 'ballot-intent', ballotId: 'b1', ballot: { ballotId: 'b1', target: 3, voter: 2, order: [1, 2, 3], position: 1, votes: 0, threshold: 2, pendingSeats: [1, 2, 3], pendingExecution: null, phase: 'think', state: 'statements', samplingStartsAt: null, currentSeat: null, currentDeadline: null, skipped: [], intents: [{ seat: 1, choice: '反对' }], samples: [] }, candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] }
  assert.equal(currentTallySeat(opened, [intentWindow], 100), null, '发言阶段不显示计票指针')
  assert.equal(voteSamplingPhase(opened, [intentWindow]), 'buffer', '缓冲阶段只按服务端阶段展示')
  assert.equal(currentVoteDeadline(opened, [intentWindow]), null, '尚未采样没有当前截止，不用本地时间制造')
  assert.deepEqual(publicVoteSeats(opened, [intentWindow]), [{ seat: 1, choice: '反对' }], '公开提前票以最新意向覆盖，未锁票不显示已计票')
  const samplingView = sampling(1, 700)
  assert.equal(currentTallySeat(samplingView, [], 100), 1, '指针只跟随服务端当前计票席')
  assert.equal(currentVoteDeadline(samplingView, []), 700, '截止只读服务端权威字段')
  const locked = base({ ...samplingView, rule: { ...samplingView.rule!, events: [...samplingView.rule!.events, ev(8, 'ballot-confirm', { ballotId: 'b1', seat: 1, target: 3, choice: '反对', status: 'chosen' })] } })
  assert.deepEqual(publicVoteSeats(locked, []), [], '锁定后圆环不再显示提前票图标')
  assert.equal(activeNomination(locked)?.samples?.[0]?.choice, '反对')
  const lockedYes = base({ ...samplingView, rule: { ...samplingView.rule!, events: [...samplingView.rule!.events, ev(8, 'ballot-confirm', { ballotId: 'b1', seat: 1, target: 3, choice: '赞成', status: 'chosen' })] } })
  assert.deepEqual(activeNomination(lockedYes)?.yesSeats, [1], '只有锁定的赞成才计入有效赞成')
  assert.equal(activeNomination(lockedYes)?.samples?.[0]?.choice, '赞成')
})

test('投票按钮只认权威提前票；发言阶段无投票截止，拒收改票不覆盖旧票', () => {
  const ballot = { ballotId: 'b1', target: 3, voter: 2, order: [2, 1], position: 0, votes: 0, threshold: 2, pendingSeats: [2, 1], pendingExecution: null, phase: 'think' as const, state: 'statements' as const, startsAt: null, samplingStartsAt: null, currentSeat: null, currentDeadline: null, skipped: [], intents: [{ seat: 2, choice: '赞成' as const }], samples: [] }
  const window: RuleWindow = { id: 'intent-2', actor: 2, expiresAt: 86_400_000, intent: 'ballot-intent', ballotId: 'b1', ballot, candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] }
  const view = base({
    day: { day: 1, stage: 'nomination', publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 86_400_000, remainingNominators: [1], pendingExecution: null },
    rule: { viewer: 2, epoch: 0, cursor: 3, windows: [window], events: [ev(1, 'nomination', { actor: 2, target: 3 }), ev(2, 'ballot-opened', { player: 3, ballotId: 'b1', voters: [2, 1], state: 'statements' }), ev(3, 'ballot-intent', { seat: 2, target: 3, choice: '赞成', ballotId: 'b1' })] },
  })
  assert.equal(voteSamplingPhase(view, [window]), 'statements')
  assert.equal(currentVoteDeadline(view, [window]), null, '正式陈述阶段没有服务端公开的投票截止')
  assert.equal(ownPublicVote(view, [window]), '赞成')
  // 拒收的改票不会产生新的公开提前票事件，按钮仍保持之前的权威票。
  assert.equal(ownPublicVote(view, [window]), '赞成', '拒收改票不覆盖之前的权威票')
  assert.equal(ownPublicVote(base({ ...view, rule: { ...view.rule!, windows: [] } }), []), '赞成', '发言阶段也读已公开的权威提前票')
})

test('同局恢复：服务端重新下发的公开提前票与稳定窗口可继续显示和改票', () => {
  const snapshot = base({
    day: { day: 1, stage: 'nomination', publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 900, remainingNominators: [1], pendingExecution: null },
    rule: { viewer: 2, epoch: 0, cursor: 5, windows: [{
      id: 'intent-2', actor: 2, expiresAt: 900, intent: 'ballot-intent', ballotId: 'b1',
      ballot: { ballotId: 'b1', target: 3, voter: 2, order: [2, 3, 1], position: 0, votes: 0, threshold: 2, pendingSeats: [2, 3, 1], pendingExecution: null, phase: 'think', state: 'statements', samplingStartsAt: null, currentSeat: null, currentDeadline: null, skipped: [], intents: [{ seat: 2, choice: '赞成' }], samples: [] },
      candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }],
    }], events: [
      ev(1, 'phase', { phase: 'day', day: 1 }), ev(2, 'nomination', { actor: 2, target: 3 }),
      ev(3, 'ballot-opened', { player: 3, ballotId: 'b1', voters: [2, 3, 1], state: 'statements' }),
      ev(4, 'ballot-intent', { seat: 2, target: 3, choice: '赞成', ballotId: 'b1' }),
    ] },
  })
  assert.deepEqual(playerWindows(snapshot).map(item => item.id), ['intent-2'], '恢复后稳定窗口仍在，可继续改票')
  assert.deepEqual(publicVoteSeats(snapshot, playerWindows(snapshot)), [{ seat: 2, choice: '赞成' }], '恢复后公开提前票仍从权威快照恢复')
  assert.equal(currentTallySeat(snapshot, playerWindows(snapshot), 999), null, '未到服务端采样时不能本地推进指针')
})

test('指针只跟随服务端事件序列：缓冲 5 秒、每席 2 秒、服务端跳过无资格席，不在本地推进', () => {
  const events = (phase: 'buffer' | 'sampling' | 'finished', seat: number | null, deadline: number | null) => base({
    day: { day: 1, stage: 'nomination', publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 5000, remainingNominators: [1], pendingExecution: null },
    rule: { viewer: 2, epoch: 0, cursor: 3, windows: [], events: [
      ev(1, 'phase', { phase: 'day', day: 1 }),
      ev(2, 'nomination', { actor: 2, target: 3 }),
      ev(3, 'ballot-opened', { player: 3, ballotId: 'b1', voters: [2, 3], state: 'statements' }),
      ev(4, 'ballot-sampling', { ballotId: 'b1', player: 3, phase, startsAt: 1000, currentSeat: seat, currentDeadline: deadline, order: [2, 3], skipped: [1] }),
    ] },
  })
  const buffer = events('buffer', null, null)
  assert.equal(currentTallySeat(buffer, [], 1000), null, '缓冲阶段没有指针')
  assert.equal(currentVoteDeadline(buffer, []), null, '缓冲阶段不拿本地时间生成采样截止')
  const first = events('sampling', 2, 7000)
  assert.equal(currentTallySeat(first, [], 5000), 2, '进入采样后只跟当前席')
  assert.equal(currentVoteDeadline(first, []), 7000, '每席截止由服务端给出')
  const target = events('sampling', 3, 9000)
  assert.equal(currentTallySeat(target, [], 7000), 3, '下一席由服务端切换，且跳过的席位不显示')
  assert.equal(currentVoteDeadline(target, []), 9000)
  assert.equal(currentTallySeat(events('finished', null, null), [], 9000), null, '完成阶段撤下指针')
  assert.equal(currentTallySeat(first, [], 999999), 2, '本地时间前进不会自己换指针')
})

test('本席窗口始终可改票；提交成功不等于锁票，服务端移除窗口才算锁定', () => {
  const ballot = { ballotId: 'b1', target: 3, voter: 2, order: [2, 1], position: 0, votes: 0, threshold: 2, pendingSeats: [2, 1], pendingExecution: null, phase: 'think' as const, state: 'statements' as const, samplingStartsAt: null, currentSeat: null, currentDeadline: null, skipped: [], intents: [], samples: [] }
  const window: RuleWindow = { id: 'intent-2', actor: 2, expiresAt: 900, intent: 'ballot-intent', ballotId: 'b1', ballot, candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] }
  const day = { day: 1, stage: 'nomination' as const, publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 900, remainingNominators: [1], pendingExecution: null }
  const view = base({ day, rule: { viewer: 2, epoch: 0, cursor: 2, windows: [window], events: [] } })
  assert.deepEqual(playerWindows(view).map(item => item.id), ['intent-2'], '正式提名起本席可投/改票')
  const whileSpeaking = { ...view, rule: { ...view.rule!, windows: [window, { id: 'reason', actor: 2, expiresAt: 500, intent: 'nomination-reason' as const, input: 'speak' as const, candidates: [{ id: '跳过陈述', label: '跳过陈述' }] }] } }
  assert.deepEqual(playerWindows(whileSpeaking).map(item => item.id), ['intent-2', 'reason'], '本人仍要发言时投票和发言能同屏')
  const finished = { ...view, rule: { ...view.rule!, windows: [], events: [ev(1, 'nomination', { actor: 2, target: 3 }), ev(2, 'ballot-confirm', { ballotId: 'b1', seat: 2, target: 3, choice: '赞成', status: 'chosen', sampledAt: 900 })] } }
  assert.equal(playerWindows(finished).length, 0, '被采样后窗口消失，不能继续改票')
})


test('刷新时只回看历史，新回复和告知按本席游标弹出一次，不把操作或问题当作答复', () => {
  const history = [ev(1, 'artistAnswer', '是')]
  const snapshot = (events: NonNullable<TableView['rule']>['events']) => base({
    rule: { ...base().rule!, events },
  })
  const seen = new Set(storyLines(snapshot(history)).map(line => line.id))
  assert.deepEqual(newStoryDeliveries(storyLines(snapshot(history)), seen), [])
  const question = ev(2, 'privateQuestion', '我看到的是蓝色吗？')
  const prompt = ev(3, 'ability-question', { text: '请选择一项' })
  assert.deepEqual(newStoryDeliveries(storyLines(snapshot([...history, question, prompt])), seen), [])
  const reply = ev(4, 'artistAnswer', '是') // 原文相同，但这是新的规则游标。
  const notice = ev(5, 'evil-team', { demons: [3] })
  const update = snapshot([...history, question, prompt, reply, notice])
  assert.deepEqual(newStoryDeliveries(storyLines(update), seen).map(line => [line.id, line.kind]), [
    ['rule-4', 'reply'], ['rule-5', 'notice'],
  ])
  assert.deepEqual(newStoryDeliveries(storyLines(update), seen), [])
  // 同一条告知由开局材料再次投影时，不当作新事件。
  const materials = { ...update.materials!, openingKnowledge: [
    { ref: 'ABC123:2:rule:5', kind: 'evil-team' as const, data: { demons: [3] }, note: '开局' },
  ] }
  assert.deepEqual(newStoryDeliveries(storyLines({ ...update, materials }), seen), [])
  assert.deepEqual(storyLines({ ...update, access: { ...update.access!, seat: null } }), [])
  assert.deepEqual(storyLines({ ...update, rule: { ...update.rule!, viewer: 3 } }), [])
})

test('本席说书人记录不混入全桌告知或发给别席的回答', () => {
  const publicMessage = ev(1, 'adjudicated-message', { text: '全桌提示' })
  const view = base({
    publicRule: { cursor: 1, events: [publicMessage] },
    rule: { ...base().rule!, events: [
      publicMessage, ev(2, 'ability-answer', { target: 3, answer: '其他席回答' }),
      ev(3, 'adjudicated-message', { text: '本席答复' }),
    ] },
  })
  assert.deepEqual(newStoryDeliveries(storyLines(view), new Set()).map(line => line.text), ['本席答复'])
})


test('首夜材料与规则事件取并集：恶魔先收到阵营、后到可诈称名单时合并出新告知，重复播送不再弹且普通席位不泄露', () => {
  const roleNames = { 'role-phil': '哲学家', 'role-announcer': '城镇公告员', 'role-clock': '钟表匠' }
  const book = { format: 'table-book/1' as const, scriptName: '梦殒春宵', rulesVersion: '1', publicRules: [], winConditions: [], roleCards: [] }
  const early = base({
    viewer: 1,
    access: { ...base().access!, seat: 1, name: '甲' },
    roleNames,
    materials: { book, openingKnowledge: [{ ref: 'ABC123:1:rule:14', kind: 'evil-team', data: { minions: [2] }, note: '开局' }] },
    rule: { viewer: 1, epoch: 0, cursor: 14, windows: [], events: [ev(14, 'evil-team', { minions: [2] })] },
  })
  const seen = new Set(storyLines(early).map(line => line.id))
  assert.equal(storyLines(early)[0]!.kind, 'notice')
  assert.match(storyLines(early)[0]!.text, /爪牙：2 号/)
  // 后续快照先给出空名单（材料里还存在）再补上真实名单，仍必须出现新的可诈称告知。
  const empty = { ...early, materials: { book, openingKnowledge: [{ ref: 'ABC123:1:rule:14', kind: 'evil-team' as const, data: { minions: [2] }, note: '开局' }, { ref: 'ABC123:1:rule:18', kind: 'evil-bluffs' as const, data: null, note: '开局' }] }, rule: { viewer: 1, epoch: 0, cursor: 18, windows: [], events: [...early.rule!.events, ev(18, 'evil-bluffs', null)] } }
  assert.deepEqual(newStoryDeliveries(storyLines(empty), seen), [], '空名单不弹出无意义卡片')
  const filled = { ...empty, materials: { book, openingKnowledge: [{ ref: 'ABC123:1:rule:14', kind: 'evil-team' as const, data: { minions: [2] }, note: '开局' }, { ref: 'ABC123:1:rule:18', kind: 'evil-bluffs' as const, data: ['role-phil', 'role-announcer', 'role-clock'], note: '开局' }] }, rule: { viewer: 1, epoch: 0, cursor: 18, windows: [], events: [...early.rule!.events, ev(18, 'evil-bluffs', ['role-phil', 'role-announcer', 'role-clock'])] } }
  const fresh = newStoryDeliveries(storyLines(filled), seen)
  assert.deepEqual(fresh.map(line => [line.id, line.title]), [['rule-18', '不在场角色']], '恶魔本人得到新的可诈称告知')
  assert.match(fresh[0]!.text, /哲学家、城镇公告员、钟表匠/)
  assert.deepEqual(openingBluffs(filled), ['role-phil', 'role-announcer', 'role-clock'])
  assert.equal(storyLines(filled).filter(line => line.id === 'rule-18').length, 1, '同一游标重放不重复')
  assert.deepEqual(newStoryDeliveries(storyLines(filled), seen), [], '已展示的同记录不重复弹')
  // 只有开局材料或只有规则事件都要能补出相同告知，不依赖单一来源。
  const onlyRule = base({ viewer: 1, access: { ...base().access!, seat: 1, name: '甲' }, roleNames, materials: { book }, rule: filled.rule })
  assert.deepEqual(openingBluffs(onlyRule), ['role-phil', 'role-announcer', 'role-clock'])
  assert.deepEqual(openingNotices(onlyRule).map(n => n.title), ['邪恶阵营告知', '不在场角色'])
  const onlyMaterial = base({ viewer: 1, access: { ...base().access!, seat: 1, name: '甲' }, roleNames, materials: filled.materials, rule: { viewer: 1, epoch: 0, cursor: 0, windows: [], events: [] } })
  assert.deepEqual(openingBluffs(onlyMaterial), ['role-phil', 'role-announcer', 'role-clock'])
  // 普通席位、旁观者、其他席位的视图不得到告知。
  assert.deepEqual(storyLines({ ...filled, materials: { book }, rule: { viewer: 3, epoch: 0, cursor: 0, windows: [], events: [] }, access: { ...filled.access!, seat: 3 } }), [], '其他席位的授权视图没有这些材料或事件')
  assert.deepEqual(openingNotices({ ...filled, materials: { book }, rule: { viewer: 3, epoch: 0, cursor: 0, windows: [], events: [] } }), [], '非本席视角拿不到开局材料时不泄露')
  assert.deepEqual(openingBluffs({ ...filled, access: { ...filled.access!, seat: null }, viewer: 0 }), [])
})

test('阶段与权威剩余时间：展开对话期间仍能读到阶段，只在真实终局显示对局已结束', () => {
  const now = 10_000
  const day = { day: 2, stage: 'nomination' as const, publicStartsAt: 1000, discussionEndsAt: 9000, nominationsEndsAt: 40_000, remainingNominators: [2], pendingExecution: null, dayOpen: true, executedPlayer: null }
  const view = base({ day, rule: { viewer: 2, epoch: 0, cursor: 1, windows: [], events: [ev(1, 'phase', { phase: 'day', day: 2 })] } })
  assert.deepEqual(phaseClock(view, [], now), { label: '第 2 天 · 提名', deadline: 40_000, remainingMs: 30_000 })
  // 服务端仍给窗口时取窗口与阶段中更早的权威截止。
  const window: RuleWindow = { id: 'w1', actor: 2, intent: 'nomination-turn', expiresAt: 30_000, candidates: [] }
  assert.equal(phaseClock(view, [window], now).remainingMs, 20_000)
  // 正式陈述阶段只有投票意向窗时，不把占位有效期当成发言倒计时；仍可显示当天阶段截止。
  const placeholderVote: RuleWindow = { id: 'intent-placeholder', actor: 2, intent: 'ballot-intent', expiresAt: 86_400_000,
    ballot: { ballotId: 'b1', target: 3, voter: 2, order: [2, 3], position: 0, votes: 0, threshold: 2, pendingSeats: [2, 3], pendingExecution: null, phase: 'think', state: 'statements', samplingStartsAt: null, currentSeat: null, currentDeadline: null, skipped: [], intents: [], samples: [] },
    candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] }
  assert.equal(phaseClock(view, [placeholderVote], now).remainingMs, 30_000, '只使用当天阶段真实截止')
  const samplingVote: RuleWindow = { ...placeholderVote, expiresAt: 86_400_000,
    ballot: { ...placeholderVote.ballot!, state: 'sampling', samplingStartsAt: 30_000, currentSeat: 2, currentDeadline: 35_000 } }
  assert.equal(phaseClock(view, [samplingVote], now).remainingMs, 25_000, '采样阶段使用服务端当前计票截止')
  // 没有待办窗口（比如等待其他人）不等于结束，阶段时间照常显示。
  assert.equal(phaseClock(view, [], now).label, '第 2 天 · 提名')
  const ended = base({ phase: 'ended', day, rule: view.rule })
  assert.deepEqual(phaseClock(ended, [window], now), { label: '对局已结束', deadline: null, remainingMs: null })
  const gameOver = base({ day, rule: { ...view.rule!, events: [ev(1, 'phase', { phase: 'day', day: 2 }), ev(2, 'game-over', { winner: 'good' })] } })
  assert.deepEqual(phaseClock(gameOver, [], now), { label: '对局结束 · 善良阵营获胜', deadline: null, remainingMs: null })
  // 引擎确认实际处决后当天操作关闭，不再显示剩余时间。
  const executed = base({ day, rule: { ...view.rule!, events: [...view.rule!.events, ev(2, 'player-executed', { player: 3 })] } })
  assert.equal(phaseClock(executed, [window], now).remainingMs, null)
  // 服务端明确 dayOpen=false 时即使尚未投影处决事件，也不再显示当天倒计时。
  assert.equal(phaseClock(base({ day: { ...day, dayOpen: false }, rule: view.rule }), [window], now).remainingMs, null)
  assert.deepEqual(playerWindows(base({ day: { ...day, dayOpen: false }, rule: { viewer: 2, epoch: 0, cursor: 2, windows: [window], events: [] } })), [])
})

test('本席可见待办：意向窗缺少表决上下文时不隐藏，处决公布后全部撤下', () => {
  const day = { day: 1, stage: 'nomination' as const, publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 3000, remainingNominators: [1], pendingExecution: null }
  const intent: RuleWindow = { id: 'intent', actor: 2, intent: 'ballot-intent', expiresAt: 2000, candidates: [{ id: '赞成', label: '赞成' }] }
  const confirm: RuleWindow = { ...intent, id: 'confirm', intent: 'ballot-confirm', ballot: { ballotId: 'b1', target: 3, voter: 2, order: [2], position: 0, votes: 0, threshold: 2, pendingSeats: [2], pendingExecution: null, phase: 'confirm', state: 'sampling', samplingStartsAt: 0, currentSeat: null, currentDeadline: null, skipped: [], intents: [], samples: [] } }
  const think: RuleWindow = { ...intent, id: 'think', ballot: { ...confirm.ballot!, phase: 'think' } }
  const view = base({ day, access: { ...base().access!, seat: 2, canAct: true }, rule: { ...base().rule!, viewer: 2, windows: [intent, confirm, think], events: [] } })
  assert.deepEqual(playerWindows(view).map(w => w.id), ['intent', 'confirm', 'think'], '保留本席待办，只隐藏确认阶段的旧意向窗')
  const after = { ...view, rule: { ...view.rule!, events: [ev(1, 'player-executed', { player: 3 })] } }
  assert.deepEqual(playerWindows(after), [], '处决公布后不再展示本席其他待办')
  const other = { ...view, rule: { ...view.rule!, windows: [{ ...intent, actor: 3 }] } }
  assert.deepEqual(playerWindows(other), [], '不属于本席的窗口不展示')
})


test('终局和处决文案按公开胜方显示，强制结束不计胜负，普通处决不冒充终局', () => {
  const day = { day: 2, stage: 'nomination' as const, publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 3, remainingNominators: [2], pendingExecution: null, dayOpen: true }
  const good = base({ day, rule: { viewer: 2, epoch: 0, cursor: 2, windows: [], events: [ev(1, 'phase', { phase: 'day', day: 2 }), ev(2, 'game-over', { winner: 'good' })] } })
  assert.deepEqual(finalResult(good), { title: '对局结束', result: '善良阵营获胜', winner: 'good', stopped: false })
  assert.equal(phaseClock(good, [], 10).label, '对局结束 · 善良阵营获胜')
  assert.equal(executionNoticeText(good), '已处决 · 善良阵营获胜')
  const stopped = base({ phase: 'ended', rule: { viewer: 2, epoch: 0, cursor: 1, windows: [], events: [ev(1, 'game-stopped')] } })
  assert.deepEqual(finalResult(stopped), { title: '对局已强制结束', result: '不计胜负', winner: null, stopped: true })
  const blocked = base({ phase: 'ended', rule: { viewer: 2, epoch: 0, cursor: 1, windows: [], events: [ev(1, 'game-stopped', { reason: 'adjudication-blocked', seat: 2, roleId: 'role-imp', hook: 'day', windowId: 'w1' })] } })
  assert.deepEqual(finalResult(blocked), { title: '本局已中止 · 不计胜负', result: null, winner: null, stopped: true, note: '说书人未能完成必要裁定。' })
  assert.equal(phaseClock(blocked, [], 10).label, '本局已中止 · 不计胜负')
  const blockedTimeline = publicTimeline(blocked)
  assert.equal(blockedTimeline.at(-1)?.text, '本局已中止 · 不计胜负')
  assert(!blockedTimeline.at(-1)?.text.includes('role-imp'), '不暴露隐藏角色')
  assert(!blockedTimeline.at(-1)?.text.includes('w1'), '不暴露窗口')
  assert.equal(executionNoticeText(base({ day, rule: { viewer: 2, epoch: 0, cursor: 2, windows: [], events: [ev(1, 'phase', { phase: 'day', day: 2 }), ev(2, 'player-executed', { player: 3 })] } }), true), '已处决 · 即将入夜')
  assert.equal(executionNoticeText(good, true), '已处决 · 善良阵营获胜')
})

test('准备状态只读人数和本席状态，可撤回且不阻止继续发言和私聊', () => {
  const day = { day: 1, stage: 'private' as const, publicStartsAt: 100, discussionEndsAt: 200, nominationsEndsAt: 300, remainingNominators: [1], pendingExecution: null, readyCount: 1, readyTotal: 3, selfReady: true }
  const v = base({ day })
  assert.deepEqual(stageReadiness(v), { stage: 'private', ready: true, count: 1, total: 3, label: '可以进公聊', nextLabel: '公聊' })
  assert.equal(canSendPrivate(v), true, '已准备仍可继续发私聊')
  assert.equal(canSendPrivate({ ...v, day: { ...day, selfReady: false } }), true)
  const free = { ...day, stage: 'free' as const, selfReady: true }
  assert.equal(isPublicSpeechAllowed({ ...v, day: free }), true, '已准备仍可继续公聊')
  assert.deepEqual(stageReadiness({ ...v, day: free }), { stage: 'public', ready: true, count: 1, total: 3, label: '可以进提名', nextLabel: '提名' })
  const spectator = base({ viewer: 0, access: { role: 'spectator', seat: null, name: '旁观', isHost: false, canConfigure: false, canStart: false, canReady: false, canChatPublic: false, canChatPrivate: false, canAct: false }, day })
  assert.equal(stageReadiness(spectator), null)
  const { selfReady: _selfReady, ...withoutSelfReady } = day
  assert.equal(stageReadiness({ ...v, day: withoutSelfReady }), null, '服务端未给本席准备状态时不提供准备按钮')
  assert.deepEqual(stageReadiness(base({ day: { ...day, stage: 'nomination' }, rule: { viewer: 2, epoch: 0, cursor: 1, windows: [], events: [] } })), null)
})

test('轮到你入口覆盖本席规则窗口和公聊轮询，处决后与旁观者不提示', () => {
  const window: RuleWindow = { id: 'reason', actor: 2, expiresAt: 50, intent: 'nomination-reason', input: 'speak', candidates: [{ id: '跳过陈述', label: '跳过陈述' }] }
  const day = { day: 1, stage: 'nomination' as const, publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 100, remainingNominators: [1, 2], pendingExecution: null }
  const v = base({ day, rule: { viewer: 2, epoch: 0, cursor: 1, windows: [window], events: [] } })
  assert.deepEqual(playerTurn(v, [window]), { kind: 'action', windowId: 'reason', title: '说明提名理由' })
  const poll = base({ access: { ...base().access!, canChatPublic: true }, day: { ...day, stage: 'poll', speechTurn: { seat: 2, deadline: 100 } } })
  assert.deepEqual(playerTurn(poll, []), { kind: 'speech', title: '公聊发言' })
  const executed = base({ day, rule: { viewer: 2, epoch: 0, cursor: 2, windows: [window], events: [ev(1, 'player-executed', { player: 3 })] } })
  assert.equal(playerTurn(executed, [window]), null)
  assert.equal(playerTurn(base({ access: { role: 'spectator', seat: null, name: '旁观', isHost: false, canConfigure: false, canStart: false, canReady: false, canChatPublic: false, canChatPrivate: false, canAct: false }, day }), [window]), null)
  const terminal = base({ day, rule: { viewer: 2, epoch: 0, cursor: 3, windows: [], events: [ev(1, 'phase', { phase: 'day', day: 1 }), ev(2, 'nomination', { actor: 1, target: 2 }), ev(3, 'game-over', { winner: 'evil' })] } })
  assert.equal(playerTurn(terminal, [window]), null)
})

test('非投票待办只回看真实提交和超时，投票与空点击不混入结果', () => {
  const vote: RuleWindow = { id: 'vote', actor: 2, expiresAt: 99, intent: 'ballot-intent', ballotId: 'b1', candidates: [{ id: '赞成', label: '赞成' }] }
  const view = base({ rule: { viewer: 2, epoch: 0, cursor: 4, windows: [], events: [
    { cursor: 1, data: { type: 'rule.choice', window: { id: 'w1', actor: 2, expiresAt: 99, input: 'choose', candidates: [{ id: '3', label: '3 号位' }] }, candidateId: '3', at: 11 } },
    { cursor: 2, data: { type: 'rule.choice', window: { id: 'w2', actor: 2, expiresAt: 99, input: 'speak', candidates: [{ id: '跳过', label: '跳过' }] }, candidateId: null, at: 12 } },
    { cursor: 3, data: { type: 'rule.choice', window: { id: 'w3', actor: 2, expiresAt: 99, intent: 'nomination-turn', candidates: [{ id: '1', label: '1 号位' }, { id: '跳过提名', label: '跳过提名' }] }, candidateId: '跳过提名', at: 13 } },
    { cursor: 4, data: { type: 'rule.choice', window: vote, candidateId: '赞成', at: 14 } },
  ] } })
  assert.deepEqual(nonVoteTaskOutcomes(view).map(item => [item.status, item.text]), [
    ['confirmed', '你已提交：3 号位'],
    ['expired', '超时未提交'],
    ['confirmed', '你选择本轮不提名'],
  ])
  assert(!nonVoteTaskOutcomes(view).some(item => item.text.includes('赞成')))
})


test('投票 UI 直接显示赞成与反对，提交仍用真实候选 ID；超时与主动反对分开', () => {
  assert.equal(voteCandidateLabel({ id: '赞成', label: '赞成' }), '赞成')
  assert.equal(voteCandidateLabel({ id: '反对', label: '反对' }), '反对')
  assert.equal(voteChoiceLabel('反对'), '反对')
  assert.equal(voteChoiceLabel('赞成'), '赞成')
  const window: RuleWindow = { id: 'confirm', actor: 2, expiresAt: 99, intent: 'ballot-confirm', ballotId: 'b1', candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] }
  assert.equal(storyActionText({ type: 'rule.choice', window, candidateId: '反对', at: 1 }, base()), '你已确认投票：反对')
  // 空候选是超时/未提交路径，不能被显示成主动反对。
  assert.equal(storyActionText({ type: 'rule.choice', window, candidateId: null, at: 1 }, base()), null)
})


test('实际处决后撤下本席所有合法白天操作，仅历史提名可在事件回顾回看', () => {
  const day = { day: 1, stage: 'nomination' as const, publicStartsAt: 1, discussionEndsAt: 2, nominationsEndsAt: 3000, remainingNominators: [2], pendingExecution: null, readyCount: 1, readyTotal: 3, selfReady: false }
  const window: RuleWindow = { id: 'nomination-turn', actor: 2, expiresAt: 3000, intent: 'nomination-turn', candidates: [{ id: '1', label: '1 号位' }, { id: '跳过提名', label: '跳过提名' }] }
  const view = base({
    day,
    rule: { viewer: 2, epoch: 0, cursor: 2, windows: [window], events: [
      ev(1, 'phase', { phase: 'day', day: 1 }, 1),
      ev(2, 'nomination', { actor: 2, target: 3 }, 2),
      ev(3, 'player-executed', { player: 3 }, 3),
    ] },
  })
  assert.equal(executedThisDay(view), true)
  assert.deepEqual(playerWindows(view), [], '本席提名窗口撤下')
  assert.equal(playerTurn(view, [window]), null, '不再提示轮到你')
  assert.equal(isPublicSpeechAllowed(view), false, '不再允许公聊')
  assert.equal(canSendPrivate(view), false, '不再允许私聊')
  assert.equal(stageReadiness(view), null, '不再显示准备按钮')
  const timeline = publicTimeline(view)
  assert.equal(timeline.filter(line => line.kind === 'nom').length, 1, '历史提名仍留在事件回顾')
  assert.equal(timeline.find(line => line.kind === 'execution')?.text, '丙 被处决')
})

test('事件回顾按真实写入时刻混排主持与规则，同毫秒保规则因果与各来源原序，迟到口述不改写提名事实', () => {
  const v = base({
    day: { day: 2, stage: 'nomination' as const, publicStartsAt: 100, discussionEndsAt: 200, nominationsEndsAt: 300, remainingNominators: [1], pendingExecution: null, dayOpen: false },
    rule: { viewer: 2, epoch: 0, cursor: 8, windows: [], events: [
      ev(1, 'phase', { phase: 'day', day: 2 }, 100),
      ev(2, 'nomination', { actor: 2, target: 3 }, 120),
      ev(3, 'nomination-reason', { actor: 2, target: 3, text: '理由' }, 130),
      ev(4, 'player-executed', { player: 3 }, 140),
      ev(5, 'phase', { phase: 'night', day: 3 }, 150),
    ] },
    events: [
      { kind: 'host.speech', at: 50, text: '昨天较早的口述' },
      { kind: 'host.speech', at: 100, text: '白天开始时同刻的提醒' },
      { kind: 'host.speech', at: 125, text: '提名后的补充' },
      { kind: 'host.speech', at: 140, text: '处决同刻的提醒' },
      { kind: 'host.speech', at: 145, text: '入夜后的迟到说明' },
      { kind: 'host.speech', at: 145, text: '入夜后的另一条说明' },
    ],
  })
  const timeline = publicTimeline(v)
  assert.deepEqual(timeline.map(item => item.kind), ['host', 'day', 'host', 'nom', 'host', 'execution', 'host', 'host', 'host', 'night'])
  assert.deepEqual(timeline.filter(item => item.kind === 'host').map(item => item.text), [
    '说书人：昨天较早的口述',
    '说书人：白天开始时同刻的提醒',
    '说书人：提名后的补充',
    '说书人：处决同刻的提醒',
    '说书人：入夜后的迟到说明',
    '说书人：入夜后的另一条说明',
  ])
  const nom = timeline.find(item => item.kind === 'nom')!.nomination!
  assert.equal(nom.statement, '理由')
  assert.equal(timeline.filter(item => item.kind === 'nom').length, 1)
  assert.equal(timeline.filter(item => item.kind === 'execution').length, 1)
  assert.equal(nom.executed, true, '只由规则处决事件标卡，迟到主持口述不改变提名事实')
  assert.equal(timeline.find(item => item.kind === 'nom')!.nomination!.statement, '理由')
})

test('同一毫秒多规则保持规则游标顺序、多主持保持原顺序，规则先于主持，不靠估算时戳', () => {
  const v = base({
    rule: { viewer: 2, epoch: 0, cursor: 5, windows: [], events: [
      ev(1, 'phase', { phase: 'day', day: 1 }, 10),
      ev(2, 'nomination', { actor: 1, target: 2 }, 10),
      ev(3, 'nomination-reason', { actor: 1, target: 2, text: '同刻理由' }, 10),
      ev(4, 'player-executed', { player: 2 }, 10),
      ev(5, 'phase', { phase: 'night', day: 2 }, 10),
    ] },
    events: [
      { kind: 'host.speech', at: 10, text: '主持第一句' },
      { kind: 'host.speech', at: 10, text: '主持第二句' },
    ],
  })
  const timeline = publicTimeline(v)
  assert.deepEqual(timeline.map(item => item.kind), ['day', 'nom', 'execution', 'night', 'host', 'host'])
  assert.deepEqual(timeline.map(item => item.text).slice(4), ['说书人：主持第一句', '说书人：主持第二句'])
  assert.equal(timeline.find(item => item.kind === 'nom')!.nomination!.statement, '同刻理由')
})

test('多日记录按各自实际写入时刻排序，跨夜主持与规则保持真实位置', () => {
  const v = base({
    rule: { viewer: 2, epoch: 0, cursor: 7, windows: [], events: [
      ev(1, 'phase', { phase: 'day', day: 1 }, 100),
      ev(2, 'nomination', { actor: 2, target: 3 }, 110),
      ev(3, 'player-executed', { player: 3 }, 120),
      ev(4, 'phase', { phase: 'night', day: 2 }, 200),
      ev(5, 'player-died', { player: 1 }, 220),
      ev(6, 'phase', { phase: 'day', day: 2 }, 300),
      ev(7, 'nomination', { actor: 1, target: 2 }, 310),
    ] },
    events: [
      { kind: 'host.speech', at: 115, text: '第一天提名说明' },
      { kind: 'host.speech', at: 210, text: '第一夜说明' },
      { kind: 'host.speech', at: 305, text: '第二天开日说明' },
    ],
  })
  const timeline = publicTimeline(v)
  assert.deepEqual(timeline.map(item => item.kind), ['day', 'nom', 'host', 'execution', 'night', 'host', 'death', 'day', 'host', 'nom'])
  assert.equal(timeline[0]!.text, '第 1 天')
  assert.equal(timeline[3]!.kind, 'execution')
  assert.equal(timeline[7]!.text, '第 2 天')
})

test('多日回放中的旧处决卡只关联自己之后的阶段与胜负，不用当前终局获胜方覆盖历史卡', () => {
  const v = base({
    phase: 'ended',
    rule: { viewer: 2, epoch: 0, cursor: 14, windows: [], events: [
      ev(1, 'phase', { phase: 'day', day: 1 }, 100),
      ev(2, 'nomination', { actor: 1, target: 2 }, 110),
      ev(3, 'nomination-reason', { actor: 1, target: 2, text: '首日理由' }, 111),
      ev(4, 'nomination-response', { actor: 2, target: 1, text: '首日回应' }, 112),
      ev(5, 'ballot-opened', { player: 2, ballotId: 'b1', voters: [2, 3, 1], state: 'statements' }, 113),
      ev(6, 'ballot-result', { player: 2, votes: 2, threshold: 2, qualifies: true, status: 'highest', ballotId: 'b1' }, 114),
      ev(7, 'player-executed', { player: 2 }, 120),
      ev(8, 'player-died', { player: 2, cause: 'execution' }, 121),
      ev(9, 'phase', { phase: 'night', day: 2 }, 200),
      ev(10, 'phase', { phase: 'day', day: 2 }, 300),
      ev(11, 'nomination', { actor: 2, target: 3 }, 310),
      ev(12, 'player-executed', { player: 3 }, 320),
      ev(13, 'player-died', { player: 3, cause: 'execution' }, 321),
      ev(14, 'game-over', { winner: 'good' }, 330),
    ] },
  })
  assert.deepEqual(finalResult(v), { title: '对局结束', result: '善良阵营获胜', winner: 'good', stopped: false })
  const timeline = publicTimeline(v)
  const nominations = timeline.filter(item => item.kind === 'nom' && item.nomination).map(item => item.nomination!)
  assert.equal(nominations.length, 2)
  assert.equal(nominations[0]!.day, 1)
  assert.equal(nominations[0]!.executed, true)
  assert.deepEqual(nominations[0]!.executionOutcome, { kind: 'continued' })
  assert.equal(executionNoticeText(v, true, nominations[0]!.executionOutcome), '已处决')
  assert.equal(nominations[1]!.day, 2)
  assert.equal(nominations[1]!.executed, true)
  assert.equal(nominations[1]!.executionOutcome?.kind, 'final')
  assert.equal(nominations[1]!.executionOutcome?.final?.winner, 'good')
  assert.equal(executionNoticeText(v, true, nominations[1]!.executionOutcome), '已处决 · 善良阵营获胜')
  const executionLines = timeline.filter(item => item.kind === 'execution')
  assert.equal(executionLines.length, 2)
  assert.deepEqual(executionLines.map(item => item.executionOutcome?.kind), ['continued', 'final'])
  assert.equal(timeline.at(-1)?.text, '善良阵营获胜', '中央/顶部仍保留真正终局事件')
})

test('不在场角色替换首夜告知文案，仍只给获授权本席', () => {
  const view = base({
    roleNames: { 'role-cook': '厨师', 'role-empath': '共情者' },
    materials: { book: { format: 'table-book/1', scriptName: '暗流涌动', rulesVersion: '1', publicRules: [], winConditions: [], roleCards: [] }, openingKnowledge: [{ ref: 'ABC123:2:rule:2', kind: 'evil-bluffs', data: ['role-cook', 'role-empath'], note: '开局' }] },
  })
  assert.deepEqual(openingNotices(view).map(item => item.title), ['不在场角色'])
  assert.match(openingNotices(view)[0]!.text, /不在场角色：厨师、共情者/)
  assert.equal(storyLines(view).find(line => line.kind === 'notice')!.title, '不在场角色')
})

test('公开提名确认中：只认当前提名放行，取消、下一轮、处决、入夜和终局不残留', () => {
  const nominated = ev(1, 'nomination', { actor: 2, target: 3 })
  const snapshot = (...more: ReturnType<typeof ev>[]) => base({ publicRule: { cursor: more.at(-1)?.cursor ?? 1, events: [nominated, ...more] } })
  assert.equal(nominationConfirming(activeNomination(snapshot())), true)
  assert.equal(currentTallySeat(snapshot(), [], 999_999), null, '不能用本地时间推进')
  assert.equal(nominationConfirming(activeNomination(snapshot(ev(2, 'ballot-opened', { player: 1, ballotId: 'other' })))), true)
  assert.equal(nominationConfirming(activeNomination(snapshot(ev(2, 'ballot-opened', { player: 3, ballotId: 'current' })))), false)
  const cancelled = snapshot(ev(2, 'nomination-status', { actor: 2, target: 3, status: 'cancelled' }))
  assert.equal(activeNomination(cancelled), null)
  assert.equal(publicTimeline(cancelled).filter(line => line.kind === 'nom')[0]?.nomination?.cancelled, true)
  const retired = [ev(2, 'nomination-turn', { actor: 1 }), ev(2, 'player-executed', { player: 2 }),
    ev(2, 'night-start', { day: 2 }), ev(2, 'game-stopped', { reason: 'adjudication-blocked' }), ev(2, 'game-over', { winner: 'evil' })]
  for (const end of retired) assert.equal(activeNomination(snapshot(end)), null, end.data.kind)
})

test('本席异常回执与权威成功/超时去重；同文异窗、确定拒绝及未核实操作不冒充成功', () => {
  const window: RuleWindow = { id: 'w1', actor: 2, expiresAt: 300, input: 'speak', candidates: [] }
  const ok = { type: 'rule.choice' as const, window, text: '同一内容', candidateId: null, at: 100 }
  const timeout = { type: 'rule.choice' as const, window: { ...window, id: 'w3' }, candidateId: null, at: 300 }
  const view = base({ rule: { viewer: 2, epoch: 0, cursor: 3, windows: [], events: [
    { cursor: 1, data: ok }, { cursor: 2, data: timeout }, { cursor: 3, data: { ...timeout, window: { ...timeout.window, actor: 3 } } },
  ] } })
  const attempt = (key: string, windowId: string, status: TaskOutcome['status'], afterCursor = 0): TaskOutcome => ({
    key, windowId, status, afterCursor, title: '陈述', text: '同一内容', at: 90,
    actionKey: taskActionKey({ type: 'rule.speak', windowId, text: '同一内容' })!,
  })
  const different = attempt('different', 'w2', 'uncertain')
  const attempts = [attempt('matched', 'w1', 'uncertain'), different, different, attempt('reject', 'w1', 'rejected'),
    attempt('later', 'w1', 'uncertain', 1), attempt('expired', 'w3', 'expired')]
  assert.deepEqual(storyOutcomeExtras(view, attempts).map(item => item.key), ['different', 'reject', 'later', 'choice-2'])
  assert.equal(storyLines(view).filter(line => line.kind === 'action').length, 1)
  assert.deepEqual(storyOutcomeExtras({ ...view, access: { ...view.access!, seat: null, role: 'spectator' } }, attempts), [])
})
