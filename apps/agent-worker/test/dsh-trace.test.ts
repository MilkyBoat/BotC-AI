import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { DeveloperEvent } from '../../../packages/contracts/src/developer.ts'
import type { RoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'
import { DshSyntheticAdapter } from '../src/dsh-stub.ts'
import type { DshTrace } from '../src/dsh-trace.ts'

function port(): RoomAgentPort {
  return {
    viewer: 'moderator',
    roomId: '0ABC12',
    async read() {
      return {
        rule: {
          viewer: 'moderator', epoch: 1, cursor: 0, events: [], grimoire: { secret: 'HIDDEN_GRIMOIRE' },
          windows: [{
            id: 'test-window', actor: 'moderator', expiresAt: Date.now() + 5000, candidates: [],
            adjudication: {
              seat: 3, roleId: 'HIDDEN_ROLE', hook: 'setup', rules: 'HIDDEN_RULES', reminders: [], sources: ['HIDDEN_SOURCE'],
            },
          }],
        },
        messages: [],
      }
    },
    async submit(command): Promise<Receipt> {
      return { ok: false, code: 'NOT_ALLOWED', requestId: command.requestId }
    },
  }
}

test('脱敏诊断区分模型发出工具、框架拒绝参数和引擎拒绝提交', { timeout: 5000 }, async () => {
  const trace: DshTrace[] = []
  const privateEvents: DeveloperEvent[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(() => [
      { name: 'HIDDEN_WRONG_TOOL', args: { HIDDEN_FIELD: 'HIDDEN_CONTENT' } },
      { name: 'botc_view', args: {} },
      { name: 'botc_rule', args: { mode: 'normal', reason: 'HIDDEN_REASON', tools: [{op: 'wake', target: 'HIDDEN_TARGET'}] } },
      { name: 'botc_rule', args: { mode: 'normal', reason: 'HIDDEN_REASON', tools: [] } },
    ]),
  })
  try {
    const actor = runtime.bind({ port: port(), onTrace: event => trace.push(event), onDeveloperEvent: event => privateEvents.push(event) })
    await actor.poll()
    await actor.whenIdle()
    const names = trace.map(event => event.event)
    assert.ok(names.includes('model_started'))
    assert.ok(names.includes('model_finish'))
    assert.ok(names.includes('tool_dispatched'))
    assert.ok(names.includes('tool_result'))
    const toolResults = trace.filter(event => event.event === 'tool_result')
    assert.ok(toolResults.some(event => event.tool === 'botc_rule' && event.code === 'INVALID_ARGS'), JSON.stringify(toolResults))
    assert.ok(trace.some(event => event.event === 'engine_submit' && event.action === 'rule.adjudicate'))
    assert.ok(trace.some(event => event.event === 'engine_receipt' && event.ok === false && event.code === 'NOT_ALLOWED'))
    assert.ok(trace.some(event => event.event === 'tool_result' && event.code === 'UNKNOWN_TOOL'))
    assert.equal(new Set(trace.map(event => event.decisionId)).size, 1)
    assert.ok(trace.every(event => event.windowId === 'test-window' && event.actor === 'moderator'))
    assert.doesNotMatch(JSON.stringify(trace), /HIDDEN_/)
    assert.match(privateEvents.find(event => event.event === 'session_input')?.content?.text ?? '', /HIDDEN_GRIMOIRE/)
    assert.match(privateEvents.find(event => event.event === 'tool_result' && event.details.tool === 'botc_view')?.content?.text ?? '', /HIDDEN_GRIMOIRE/)
    assert.match(privateEvents.find(event => event.event === 'model_tool' && event.details.tool === 'botc_rule')?.content?.text ?? '', /HIDDEN_REASON/)
    assert.doesNotMatch(JSON.stringify(privateEvents), /HIDDEN_WRONG_TOOL|HIDDEN_CONTENT/)
  } finally {
    await runtime.close()
  }
})

test('模型完整结束但没有调用工具时保留明确记录', { timeout: 5000 }, async () => {
  const trace: DshTrace[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(() => undefined) })
  try {
    const actor = runtime.bind({ port: port(), onTrace: event => trace.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.ok(trace.some(event => event.event === 'model_ended' && event.finish === 'stop' && event.toolCalls === 0))
    assert.ok(trace.some(event => event.event === 'decision_ended' && event.attemptedSubmission === false))
    assert.ok(!trace.some(event => event.event === 'engine_submit'))
  } finally {
    await runtime.close()
  }
})
