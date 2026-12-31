import assert from 'node:assert/strict'
import test from 'node:test'
import type { RuleWindow } from '../../../packages/contracts/src/rules.ts'
import { ruleEventLine, tableEventLine } from './table-events.ts'
import type { TableView } from '../../../packages/contracts/src/table.ts'

const view: TableView = {
  roomId: 'ABCDEF', title: '呈现测试', seatLimit: 3, phase: 'playing', viewer: 1, host: 1, epoch: 0,
  members: [{ seat: 1, name: '甲', controller: 'human', ready: true },
    { seat: 2, name: '乙', controller: 'human', ready: true },
    { seat: 3, name: '丙', controller: 'human', ready: true }],
  rule: null, events: [],
}

const window = (id: string, intent: NonNullable<RuleWindow['intent']>, speech = false): RuleWindow => ({
  id, actor: 1, expiresAt: 1, intent, ...(speech ? { speech: true as const } : {}),
  candidates: intent === 'nomination-reason' || intent === 'nomination-response'
    ? [{ id: '跳过', label: '跳过' }]
    : [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }],
})

test('陈述回执不显示成超时，A/B 跳过、公开陈述与意向/确认分开呈现', () => {
  assert.equal(ruleEventLine({ type: 'rule.choice', window: window('r', 'nomination-reason', true),
    candidateId: null, at: 1, text: '他发言有矛盾' }, view), '已提交陈述：他发言有矛盾')
  assert.equal(ruleEventLine({ type: 'rule.choice', window: window('r', 'nomination-reason', true),
    candidateId: '跳过', at: 1 }, view), '已跳过提名理由陈述')
  assert.equal(ruleEventLine({ type: 'rule.choice', window: window('b', 'nomination-response', true),
    candidateId: '跳过', at: 1 }, view), '已跳过被提名者回应')
  assert.equal(ruleEventLine({ type: 'rule.choice', window: window('i', 'ballot-intent'), candidateId: '赞成', at: 1 }, view),
    '已提交公开意向：赞成（不等于有效票）')
  assert.equal(ruleEventLine({ type: 'rule.choice', window: window('c', 'ballot-confirm'), candidateId: '反对', at: 1 }, view),
    '已确认有效票：本次不投')
  assert.equal(ruleEventLine({ type: 'rule.choice', window: window('c', 'ballot-confirm'), candidateId: null, at: 1 }, view),
    '操作已超时')
  assert.equal(ruleEventLine({ type: 'rule.effect', kind: 'nomination-reason',
    data: { actor: 1, target: 2, text: '他发言有矛盾' } }, view), '甲 陈述提名 乙 的理由：他发言有矛盾')
  assert.equal(ruleEventLine({ type: 'rule.effect', kind: 'nomination-response',
    data: { actor: 2, target: 1, text: '我昨晚在房间' } }, view), '乙 回应 甲 的提名：我昨晚在房间')
  assert.equal(ruleEventLine({ type: 'rule.effect', kind: 'ballot-intent',
    data: { ballotId: 'b-1', seat: 2, target: 3, choice: '赞成' } }, view),
  '乙 公开意向：对 丙 赞成（仅意向，未计票）')
  assert.equal(ruleEventLine({ type: 'rule.effect', kind: 'ballot-confirm',
    data: { ballotId: 'b-1', seat: 2, target: 3, choice: '赞成', status: 'chosen' } }, view),
  '乙 确认对 丙的有效票：赞成')
  assert.equal(ruleEventLine({ type: 'rule.effect', kind: 'ballot-confirmed',
    data: { ballotId: 'b-1', seat: 2, target: 3, choice: '反对' } }, view),
  '乙 确认对 丙的有效票：本次不投')
  assert.equal(ruleEventLine({ type: 'rule.effect', kind: 'ballot-result',
    data: { player: 3, votes: 2 } }, view), '丙 获得 2 张赞成票')
  assert.equal(ruleEventLine({ type: 'rule.effect', kind: 'game-stopped',
    data: { reason: 'adjudication-blocked', seat: 2, roleId: 'imp', hook: 'day', windowId: 'w1' } }, view),
  '本局已中止 · 不计胜负')
  assert.equal(ruleEventLine({ type: 'rule.effect', kind: 'game-stopped', data: null }, view), '对局已强制结束')
})

test('nomination.unsubmitted 区分未提名、未陈述理由、未回应', () => {
  const lines = (['nomination', 'reason', 'response'] as const).map(phase =>
    tableEventLine({ kind: 'nomination.unsubmitted', day: 1, seat: 2, phase, at: 1 }, view))
  assert.deepEqual(lines, ['乙 未完成提名', '乙 未提交提名理由', '乙 未提交回应'])
})


test('猜测回执按输入用途显示，私下零组不标成公开或超时', () => {
  const guess: RuleWindow = { id: 'guess', actor: 1, expiresAt: 10, input: 'guess', visibility: 'private', candidates: [] }
  const event = { type: 'rule.choice' as const, window: guess, candidateId: null, at: 1, guesses: [] }
  assert.equal(ruleEventLine(event, view), '已提交零组私下猜测')
  assert.equal(ruleEventLine({ ...event, guesses: [{ seat: 2, roleId: '7' }] }, view), '已提交私下猜测：乙=7')
  assert.equal(ruleEventLine({ ...event, window: { ...guess, visibility: 'public' } }, view), '已提交零组公开猜测')
})
