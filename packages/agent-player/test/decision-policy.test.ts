import assert from 'node:assert/strict'
import { test } from 'node:test'

import { playerDecisionGuidance } from '../src/decision-policy.ts'

test('席位策略用相同权限约束保留不同协商偏好', () => {
  const instructions = [1, 2, 3].map(playerDecisionGuidance)
  assert.equal(new Set(instructions).size, 3)
  for (const instruction of instructions) {
    assert.match(instruction, /当前合法行动/)
    assert.match(instruction, /仍是普通发言/)
    assert.match(instruction, /先核对原话和成立条件/)
  }
  assert.equal(playerDecisionGuidance(4), instructions[0])
})
