import assert from 'node:assert/strict'
import test from 'node:test'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { makeRuleDraft, ruleModuleFromDraft } from '../src/rule-draft.ts'
import { RuleMatch } from '../src/rule-match.ts'

const parsed = parseScriptJson('["tester"]')
assert(parsed.ok)
const script = parsed.document
const seats = [1, 2]
const result = {
  candidates: [{ roleId: 'tester', sources: ['text:1:rules.txt'], trigger: 'opening', conditions: [],
    target: 'seat 1', effects: ['show selected message'], audience: 'seat 1' }],
  gaps: [],
  privateOpeningChoice: {
    roleId: 'tester', seat: 1, timeoutMs: 1000,
    options: [{ id: 'blue', label: 'Blue', message: 'blue selected' }],
  },
}

test('a rule draft requires review of the exact script and seats before running its private action', () => {
  const draft = makeRuleDraft(result, script, ['text:1:rules.txt'])
  const config = { script, seats, binding: draft.binding }
  assert.equal(RuleMatch.start({ ...config, module: ruleModuleFromDraft(draft) }, 0).ok, false)
  assert.throws(() => ruleModuleFromDraft({ ...draft, reviewedSeats: seats,
    privateOpeningChoice: { ...result.privateOpeningChoice, options: [{ id: 'blue', label: 'Blue', message: 'changed' }] },
  }), /版本不匹配/)

  const module = ruleModuleFromDraft({ ...draft, reviewedSeats: seats })
  assert.equal(RuleMatch.start({ ...config, seats: [1, 3], module }, 0).ok, false)
  const replaced = parseScriptJson('[{"id":"_meta","name":"Different"},"tester"]')
  assert(replaced.ok)
  assert.equal(RuleMatch.start({ ...config, script: replaced.document, module }, 0).ok, false)

  const started = RuleMatch.start({ ...config, module }, 0)
  assert(started.ok)
  const { match } = started
  const [window] = match.view(1, 0).windows
  assert(window)
  assert.deepEqual(match.view(2, 0).windows, [])
  const receipt = match.dispatch(1, { requestId: 'choose-blue', epoch: 0,
    action: { type: 'rule.choose', windowId: window.id, candidateId: 'blue' },
  }, 500)
  assert(receipt.ok)
  assert.deepEqual(match.view(1, 500).events.map(event => event.data.type), ['rule.choice', 'rule.effect'])
  assert.deepEqual(match.view(2, 500).events, [])
})

test('unbound candidates remain observable and omitted roles are reported', () => {
  const multiRole = parseScriptJson('["tester","other"]')
  assert(multiRole.ok)
  const draft = makeRuleDraft(result, multiRole.document, ['text:1:rules.txt'])
  assert.deepEqual(draft.gaps.map(issue => issue.roleId), ['other'])
  const started = RuleMatch.start({ script: multiRole.document, seats, binding: draft.binding,
    module: ruleModuleFromDraft({ ...draft, reviewedSeats: seats }),
  }, 0)
  assert(!started.ok)
  assert(started.coverage.issues.some(issue => issue.code === 'ROLE_UNBOUND' && issue.roleIds.includes('other')))
  assert(started.coverage.issues.some(issue => issue.code === 'INTERACTION_UNVERIFIED'))
})
