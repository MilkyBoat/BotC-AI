import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { createMechanismModule, mechanismScriptDigest, readBaseMechanisms } from '../src/mechanism-rules.ts'
import type { Expression, MechanismRules, RoleMechanism, Step } from '../src/mechanism-schema.ts'
import { RuleMatch } from '../src/rule-match.ts'

const base = readBaseMechanisms(JSON.parse(await readFile(new URL('../../../data/rule/game-mechanisms.json', import.meta.url), 'utf8')))
const actor: Expression = { fn: 'actor', args: [] }
const players: Expression = { fn: 'players', args: [] }
const get = (key: string): Expression => ({ fn: 'get', args: [key] })
const set = (key: string, value: Expression): Step => ({ op: 'set', key, value })
const emit = (kind: string, data: Expression): Step => ({ op: 'emit', audience: ['moderator'], kind, data })
const role = (id: string, steps: Partial<RoleMechanism['steps']> = {}): RoleMechanism => ({
  id, sources: ['script:fixture.json'], assumptions: [], gaps: [],
  steps: { setup: [], firstNight: [], night: [], day: [], dawn: [], death: [], dayEnd: [],
    beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [], ...steps },
})

test('真实首夜锚点：哲学家复制的更早顺位能力必须在邪恶信息之后执行', () => {
  const definitions = [
    { id: '3_63', name: '哲学家', team: 'townsfolk', firstNight: 2 },
    { id: 'r3', name: '早顺位能力', team: 'townsfolk', firstNight: 3 },
    { id: 'a', name: '镇民甲', team: 'townsfolk', firstNight: 10 },
    { id: 'b', name: '镇民乙', team: 'townsfolk', firstNight: 11 },
    { id: 'c', name: '镇民丙', team: 'townsfolk', firstNight: 12 },
    { id: 'd', name: '镇民丁', team: 'townsfolk', firstNight: 13 },
    { id: 'minion', name: '爪牙', team: 'minion', firstNight: 20 },
    { id: 'demon', name: '恶魔', team: 'demon', firstNight: 21 },
    { id: 'x', name: '未在场甲', team: 'townsfolk' },
    { id: 'y', name: '未在场乙', team: 'townsfolk' },
    { id: 'z', name: '未在场丙', team: 'townsfolk' },
  ]
  const parsed = parseScriptJson(JSON.stringify(definitions.map(item => ({ ...item, ability: '测试规则' }))))
  assert(parsed.ok)
  const philosopher = { ...role('3_63', {
    firstNight: [
      { op: 'choose', actor, candidates: ['r3'], save: 'copy', timeoutMs: 10_000 },
      { op: 'ability', target: actor, role: get('copy') },
      { op: 'schedule', target: actor, hook: 'firstNight' },
    ],
  }), firstNightSlot: 'beforeMinion' as const, acquiredNightStart: true as const }
  const acted = (id: string): RoleMechanism => role(id, { firstNight: [emit(`acted-${id}`, actor)] })
  const rules: MechanismRules = {
    format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document),
    inputs: ['script:fixture.json'], game: structuredClone(base),
    roles: [philosopher, acted('r3'), acted('a'), acted('b'), acted('c'), acted('d'),
      role('minion'), role('demon'), role('x'), role('y'), role('z')],
  }
  rules.game.flows.find(flow => flow.id === 'start')!.steps = [
    set('dayNumber', 1), set('phase', 'night'),
    { op: 'hook', hook: 'firstNight', players, track: 'woke' },
  ]
  const deal = ['3_63', 'minion', 'demon', 'a', 'b', 'c', 'd']
  const module = createMechanismModule(rules, deal)
  const started = RuleMatch.start({ script: parsed.document, seats: deal.map((_, index) => index + 1), binding: module.binding, module }, 0)
  assert(started.ok, JSON.stringify(started.coverage))
  const match = started.match
  const pick = match.view(1, 0).windows.find(window => window.candidates.some(candidate => candidate.id === 'r3'))
  assert(pick, '哲学家首夜应收到选角窗口')
  assert(match.dispatch(1, { requestId: 'copy-r3', epoch: 0,
    action: { type: 'rule.choose', windowId: pick.id, candidateId: 'r3' } }, 1).ok)
  const remainingBluffs = ['r3', 'x', 'y', 'z']
  const pickedBluffs: string[] = []
  for (let pick = 0; pick < 3; pick++) {
    const choice = match.pendingWindow
    assert(choice && choice.actor === 'moderator' && !choice.adjudication, '恶魔伪装应逐个交给私密主持选择')
    assert.deepEqual(choice.candidates.map(candidate => candidate.id).sort(), [...remainingBluffs].sort())
    const chosen = remainingBluffs.shift()!
    pickedBluffs.push(chosen)
    assert(match.dispatch('moderator', { requestId: `bluff-${pick}`, epoch: 0,
      action: { type: 'rule.choose', windowId: choice.id, candidateId: chosen } }, 1).ok)
  }
  assert.equal(new Set(pickedBluffs).size, 3, '三次伪装选择互不重复')
  const kinds = match.view('moderator', 1).events.flatMap(event => event.data.type === 'rule.effect' ? [event.data.kind] : [])
  const evilTeam = kinds.indexOf('evil-team')
  const evilBluffs = kinds.indexOf('evil-bluffs')
  const copied = kinds.indexOf('acted-r3')
  assert(evilTeam >= 0 && evilBluffs > evilTeam, `首夜锚点应先发出邪恶信息：${JSON.stringify(kinds)}`)
  assert(copied > evilBluffs, `更早顺位的复制能力不能越过邪恶信息：${JSON.stringify(kinds)}`)
  assert.deepEqual(kinds.filter(kind => kind.startsWith('acted-')),
    ['acted-r3', 'acted-a', 'acted-b', 'acted-c', 'acted-d'], `复制能力按原顺位插入：${JSON.stringify(kinds)}`)
})
