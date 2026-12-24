import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { createMechanismModule, mechanismScriptDigest, readMechanismRules } from '../src/mechanism-rules.ts'
import type { Expression, MechanismRules } from '../src/mechanism-schema.ts'
import { RuleMatch } from '../src/rule-match.ts'

const parsed = parseScriptJson(JSON.stringify([
  { id: 'signal', name: '信使', team: 'a', ability: '首夜选择一个玩家，给他发送私有信号。' },
  { id: 'receiver', name: '接收者', team: 'b', ability: '等待信号。' },
]))
assert(parsed.ok)
const script = parsed.document
const actor: Expression = { fn: 'actor', args: [] }
const selected: Expression = { fn: 'get', args: ['selected'] }

const rules: MechanismRules = {
  format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script), inputs: ['script:fixture.json'],
  game: { version: 'fixture/1', contract: '先运行首夜角色规则。', flows: [{
    id: 'start', steps: [{ op: 'hook', hook: 'firstNight', players: { fn: 'players', args: [] }, track: null }],
  }] },
  roles: [{
    id: 'signal', sources: ['script:fixture.json'], assumptions: [], gaps: [],
    steps: { setup: [], night: [], day: [], dawn: [], death: [], dayEnd: [], firstNight: [
      { op: 'choose', actor, save: 'selected', candidates: [2], timeoutMs: 10 },
      { op: 'if', test: { fn: 'not', args: [{ fn: 'eq', args: [selected, null] }] }, no: [],
        yes: [{ op: 'emit', kind: 'private-signal', audience: [selected], data: '收到信号' }] },
    ] },
  }, {
    id: 'receiver', sources: ['script:fixture.json'], assumptions: [], gaps: [],
    steps: { setup: [], firstNight: [], night: [], day: [], dawn: [], death: [], dayEnd: [] },
  }],
}
const seats = [1, 2]

test('external JSON opens a private choice and commits its effects through the authority', () => {
  const module = createMechanismModule(JSON.parse(JSON.stringify(rules)), ['signal', 'receiver'])
  const result = RuleMatch.start({ script, seats, binding: module.binding, module }, 0)
  assert(result.ok)
  const window = result.match.view(1, 0).windows[0]!
  const command = { requestId: 'pick-player', epoch: 0,
    action: { type: 'rule.choose', windowId: window.id, candidateId: '2' } }
  assert.equal(result.match.dispatch(2, command, 1).ok, false)
  assert.equal(result.match.dispatch(1, command, 1).ok, true)
  assert.equal(result.match.view(2, 1).events.at(-1)?.data.type, 'rule.effect')
  assert.deepEqual(result.match.view(2, 1).events.at(-1)?.data,
    { type: 'rule.effect', kind: 'private-signal', data: '收到信号' })
  assert(!result.match.view(1, 1).events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'private-signal'))

  const late = RuleMatch.start({ script, seats, binding: module.binding, module }, 0)
  assert(late.ok)
  assert.equal(late.match.dispatch(1, command, 10).ok, false)
  assert(!late.match.view(2, 10).events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'private-signal'))
})

test('invalid operations and unresolved rules do not create an automatic match', () => {
  const invalid = { ...rules, game: { ...rules.game, flows: [{ id: 'start', steps: [{ op: 'execute' }] }] } }
  assert.throws(() => readMechanismRules(invalid), /规则 JSON 无效/)
  const incomplete = structuredClone(rules)
  incomplete.roles[0]!.gaps.push('当前资料无法确定受众')
  const module = createMechanismModule(incomplete, ['signal', 'receiver'])
  const result = RuleMatch.start({ script, seats, binding: module.binding, module }, 0)
  assert(!result.ok)
  assert(result.coverage.issues.some(issue => issue.code === 'ROLE_UNVERIFIED'))
})
