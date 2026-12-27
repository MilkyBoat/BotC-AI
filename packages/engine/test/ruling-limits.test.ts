import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { createMechanismModule, mechanismScriptDigest, readBaseMechanisms } from '../src/mechanism-rules.ts'
import type { MechanismRules, RoleMechanism } from '../src/mechanism-schema.ts'
import { RuleMatch } from '../src/rule-match.ts'

const base = readBaseMechanisms(JSON.parse(await readFile(new URL('../../../data/rule/game-mechanisms.json', import.meta.url), 'utf8')))
const source = 'script:ruling-limits.json'
const blank = (): RoleMechanism['steps'] => ({ setup: [], firstNight: [], night: [], day: [], dawn: [], death: [],
  dayEnd: [], beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [] })
const mediated = (id: string, hooks: RoleMechanism['adjudication'] extends infer A ? A extends { hooks: infer H } ? H : never : never): RoleMechanism => ({
  id, sources: [source], assumptions: [], gaps: ['需要裁定'], steps: blank(),
  adjudication: { rules: '按资料裁定', hooks: hooks as RoleMechanism['adjudication'] extends { hooks: infer H } ? H : never, reminders: [] },
})
const automatic = (id: string, steps: Partial<RoleMechanism['steps']> = {}): RoleMechanism => ({
  id, sources: [source], assumptions: [], gaps: [], steps: { ...blank(), ...steps },
})

function fixture(roles: RoleMechanism[], start: NonNullable<typeof base.flows[number]['steps']>) {
  const parsed = parseScriptJson(JSON.stringify(roles.map(role => ({ id: role.id, name: role.id, ability: '测试能力',
    team: role.id === 'demon' ? 'demon' : 'townsfolk' }))))
  assert(parsed.ok)
  const game = structuredClone(base)
  game.flows.find(flow => flow.id === 'start')!.steps = start
  const rules: MechanismRules = { format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document), inputs: [source], game, roles }
  const module = createMechanismModule(rules, roles.map(role => role.id))
  const started = RuleMatch.start({ script: parsed.document, seats: roles.map((_, i) => i + 1), binding: module.binding, module }, 0)
  assert(started.ok, JSON.stringify(started.coverage))
  return { match: started.match, rules }
}

test('未声明特殊胜负的角色不能提交 holdWin；镜像双子等可提交', () => {
  const { match } = fixture([mediated('thinker', ['night']), automatic('second'), automatic('demon')],
    [{ op: 'set', key: 'phase', value: 'night' }, { op: 'set', key: 'dayNumber', value: 1 },
      { op: 'hook', hook: 'night', players: { fn: 'players', args: [] }, track: null }])
  const window = match.view('moderator', 0).windows[0]!
  const receipt = match.dispatch('moderator', { requestId: 'no-win', epoch: 0, action: { type: 'rule.adjudicate', windowId: window.id,
    ruling: { mode: 'normal', reason: '不该允许', sources: [source], tools: [{ op: 'holdWin', hold: true }] } } }, 1)
  assert.equal(receipt.ok, false)
  assert.deepEqual(receipt, { ok: false, requestId: 'no-win', code: 'NOT_ALLOWED', adjudication: { issue: 'win_permission', operation: 1 } })
  assert.equal((match.grimoireSnapshot() as { winHolds: unknown[] }).winHolds.length, 0)
})

test('本夜取得的玩家答案只在本夜本阶段可见，跨夜不进入魔典也不复用', () => {
  const { match } = fixture([mediated('thinker', ['night']), automatic('second'), automatic('demon')],
    [{ op: 'set', key: 'phase', value: 'night' }, { op: 'set', key: 'dayNumber', value: 1 },
      { op: 'hook', hook: 'night', players: { fn: 'players', args: [] }, track: null }])
  const first = match.view('moderator', 0).windows[0]!
  assert(match.dispatch('moderator', { requestId: 'ask-1', epoch: 0, action: { type: 'rule.adjudicate', windowId: first.id,
    ruling: { mode: 'normal', reason: '先问本人', sources: [source], tools: [{ op: 'ask', target: 1, question: '选择目标', candidates: ['2', '3'] }] } } }, 1).ok)
  const playerWindow = match.view(1, 1).windows[0]!
  assert(match.dispatch(1, { requestId: 'pick', epoch: 0, action: { type: 'rule.choose', windowId: playerWindow.id, candidateId: '2' } }, 2).ok)
  const second = match.view('moderator', 2).windows[0]!
  assert.deepEqual((match.view('moderator', 2).grimoire as { answers: { answer: string }[] }).answers.map(item => item.answer), ['2'])
  assert(match.dispatch('moderator', { requestId: 'settle', epoch: 0, action: { type: 'rule.adjudicate', windowId: second.id,
    ruling: { mode: 'normal', reason: '按答案结算', sources: [source], tools: [] } } }, 3).ok)
  const snapshot = match.view('moderator', 3).grimoire as { answers: unknown[] }
  assert.deepEqual(snapshot.answers, [], '已消费的旧答案不再出现在后续裁定资料里')
})

test('同一角色同一夜重复同一问题会被拒绝，不能产生第二份答案', () => {
  const { match } = fixture([mediated('thinker', ['night']), automatic('second'), automatic('demon')],
    [{ op: 'set', key: 'phase', value: 'night' }, { op: 'set', key: 'dayNumber', value: 1 },
      { op: 'hook', hook: 'night', players: { fn: 'players', args: [] }, track: null }])
  const first = match.view('moderator', 0).windows[0]!
  assert(match.dispatch('moderator', { requestId: 'ask-1', epoch: 0, action: { type: 'rule.adjudicate', windowId: first.id,
    ruling: { mode: 'normal', reason: '先问本人', sources: [source], tools: [{ op: 'ask', target: 1, question: '选择目标', candidates: ['2', '3'] }] } } }, 1).ok)
  const playerWindow = match.view(1, 1).windows[0]!
  assert(match.dispatch(1, { requestId: 'pick', epoch: 0, action: { type: 'rule.choose', windowId: playerWindow.id, candidateId: '2' } }, 2).ok)
  const second = match.view('moderator', 2).windows[0]!
  const again = match.dispatch('moderator', { requestId: 'ask-2', epoch: 0, action: { type: 'rule.adjudicate', windowId: second.id,
    ruling: { mode: 'normal', reason: '再问一次', sources: [source], tools: [{ op: 'ask', target: 1, question: '选择目标', candidates: ['2', '3'] }] } } }, 3)
  assert.equal(again.ok, false)
  assert.deepEqual(again, { ok: false, requestId: 'ask-2', code: 'NOT_ALLOWED', adjudication: { issue: 'already_asked', operation: 1 } })
  assert.equal((match.view('moderator', 3).grimoire as { answers: unknown[] }).answers.length, 1, '不能产生第二份答案')
})
