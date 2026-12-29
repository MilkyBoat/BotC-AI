import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parameterSchemaSpecToJsonSchema, validateArgs } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { parseRuleCommand } from '../../../packages/contracts/src/rules.ts'
import type { GrimoireTool } from '../../../packages/contracts/src/rules.ts'
import { adjudicationToolParameters, adjudicationToolParametersFor } from '../src/dsh-rule-tool.ts'

const examples: { [Op in GrimoireTool['op']]: Extract<GrimoireTool, { op: Op }> } = {
  mark: { op: 'mark', id: 'note', target: 1, label: '已确认', value: { confirmed: true }, expires: null },
  effect: { op: 'effect', id: 'temporary', target: 2, status: 'protected', expires: { day: 1, phase: 'dawn' }, policy: 'persistent' },
  remove: { op: 'remove', id: 'note' },
  ability: { op: 'ability', target: 1, roleId: null },
  role: { op: 'role', target: 1, roleId: 'fixture-role' },
  alignment: { op: 'alignment', target: 1, alignment: 'good' },
  perceived: { op: 'perceived', target: 1, roleId: 'fixture-role', alignment: null },
  wake: { op: 'wake', target: 1, awake: true },
  kill: { op: 'kill', target: 1, cause: 'ability' },
  revive: { op: 'revive', target: 1, resetAbility: true },
  death: { op: 'death', target: 1, prevent: true },
  suppressDeaths: { op: 'suppressDeaths', suppressDemon: true },
  vote: { op: 'vote', target: 1, counts: false },
  nomination: { op: 'nomination', cancel: true },
  schedule: { op: 'schedule', target: 1, hook: 'night' },
  holdWin: { op: 'holdWin', hold: true },
  win: { op: 'win', winner: 'good' },
  ask: { op: 'ask', target: 1, question: '请选择', candidates: ['choice-a'] },
  message: { op: 'message', audience: [1, 'moderator'], text: '定向信息' },
}

const ruling = { mode: 'normal', reason: '按本次测试规则执行' }

test('裁定模型收到的工具模式覆盖现有规则契约，三个事务字段都必填', () => {
  const parameters = adjudicationToolParametersFor(Object.keys(examples) as GrimoireTool['op'][])
  const schema = parameterSchemaSpecToJsonSchema(parameters)
  assert.deepEqual(schema.required, ['mode', 'reason', 'tools'])
  const branches = schema.properties.tools?.items?.oneOf
  assert.equal(branches?.length, Object.keys(examples).length)
  for (const [op, example] of Object.entries(examples)) {
    const branch: JsonSchemaNode | undefined = branches?.find(item => item.properties?.op?.const === op)
    assert.equal(branch?.additionalProperties, false, op)
    assert.deepEqual(branch?.required?.toSorted(), Object.keys(example).toSorted(), op)
    const proposal = { ...ruling, tools: [example] }
    assert.deepEqual(validateArgs(parameters, proposal), [], op)
    assert.ok(parseRuleCommand({
      requestId: 'fixture', epoch: 0, action: {
        type: 'rule.adjudicate', windowId: 'fixture-window', ruling: { ...proposal, sources: ['fixture'] },
      },
    }), op)
  }
})

test('未声明的操作、错误字段及缺少必填字段的参数会被 Harness 拒绝', () => {
  const invalidProposals = [
    ruling,
    { ...ruling, tools: [{ op: 'setState', key: 'unknown' }] },
    { ...ruling, tools: [{ op: 'message', target: 1, text: '通知' }] },
    { ...ruling, tools: [{ ...examples.effect, expires: { day: '1', phase: 'dawn' } }] },
    { ...ruling, tools: [{ ...examples.wake, awake: 'true' }] },
    { ...ruling, tools: [{ ...examples.wake, unknown: false }] },
  ]
  for (const proposal of invalidProposals) {
    assert.notEqual(validateArgs(adjudicationToolParameters, proposal).length, 0)
  }
  assert.deepEqual(validateArgs(adjudicationToolParameters, { ...ruling, tools: [] }), [])
  assert.deepEqual(validateArgs(adjudicationToolParameters, { ...ruling,
    tools: [{ ...examples.message, audience: 'public' }] }), [])
})


test('裁定工具 schema 按窗口 allowedOps 生成：未声明保留旧操作但不暴露 suppressDeaths，显式声明才开放', () => {
  const full = parameterSchemaSpecToJsonSchema(adjudicationToolParameters)
  const legacyOps = full.properties.tools?.items?.oneOf?.map(branch => branch.properties?.op?.const)
  assert.deepEqual(legacyOps?.toSorted(), Object.keys(examples).filter(op => op !== 'suppressDeaths').toSorted())
  assert.notEqual(validateArgs(adjudicationToolParameters, { ...ruling, tools: [examples.suppressDeaths] }).length, 0)
  const declared = parameterSchemaSpecToJsonSchema(adjudicationToolParametersFor(['suppressDeaths', 'kill']))
  assert.deepEqual(declared.properties.tools?.items?.oneOf?.map(branch => branch.properties?.op?.const).toSorted(),
    ['kill', 'suppressDeaths'])
  assert.deepEqual(validateArgs(adjudicationToolParametersFor(['suppressDeaths', 'kill']), {
    ...ruling, tools: [examples.suppressDeaths, examples.kill],
  }), [])
  const restricted = parameterSchemaSpecToJsonSchema(adjudicationToolParametersFor(
    ['mark', 'message'], ['不能附带中毒或醉酒'],
  ))
  const branches = restricted.properties.tools?.items?.oneOf
  assert.deepEqual(branches?.map(branch => branch.properties?.op?.const).sort(), ['mark', 'message'])
  assert.match(restricted.properties.tools?.description ?? '', /不能附带中毒或醉酒/)
  const none = parameterSchemaSpecToJsonSchema(adjudicationToolParametersFor([]))
  assert.deepEqual(none.properties.tools?.items?.properties ?? {}, {})
  assert.deepEqual(validateArgs(adjudicationToolParametersFor(['mark']), { ...ruling, tools: [examples.mark] }), [])
  assert.notEqual(validateArgs(adjudicationToolParametersFor(['mark']), { ...ruling, tools: [examples.wake] }).length, 0)
})
