import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'

import { createSimulatedPlayer } from '../../../apps/agent-worker/src/simulated-player.ts'
import type { RuleCommand, RuleView, RuleViewer, RuleWindow } from '../../contracts/src/rules.ts'
import { RuleMatch } from '../../engine/src/rule-match.ts'
import type { RuleModule } from '../../engine/src/rule-module.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { RuleAgent } from '../src/rule-agent.ts'
import type { RuleAdapter, RuleDecision } from '../src/rule-agent.ts'

const parsed = parseScriptJson('["_demo"]')
assert.ok(parsed.ok)
const script = parsed.document
const binding = { moduleId: 'runner-test', version: '1' }
const window = (id: string, actor: RuleViewer): RuleWindow => ({
  id, actor, expiresAt: 100, candidates: [{ id: 'select', label: '演示选择' }],
})
const effect = (kind: string) => ({ type: 'rule.effect' as const, kind, data: null })

function startMatch() {
  const module: RuleModule<null> = {
    binding,
    roleIds: ['_demo'],
    assess: () => ({ outcome: 'covered' }),
    initialize: () => ({
      state: null, windows: [window('start', 3)],
      events: [
        { audience: [3], data: effect('ai-only') },
        { audience: [1], data: effect('human-only') },
        { audience: ['moderator'], data: effect('moderator-only') },
      ],
    }),
    resolve: (_, resolution) => ({
      state: null,
      windows: resolution.window.id === 'start' ? [window('follow-up', 1)] : [],
      events: [{ audience: 'public', data: effect('committed') }],
    }),
  }
  const result = RuleMatch.start({ script, seats: [1, 2, 3], binding, module }, 0)
  assert.ok(result.ok)
  return result.match
}

test('模拟 AI 按真实规则引擎的候选结算一次，真人接续下一窗口', async () => {
  const match = startMatch()
  const calls: RuleCommand[] = []
  const worker = createSimulatedPlayer({
    seat: 3, now: () => 0, view: () => match.view(3, 0),
    submit(command) {
      calls.push(command)
      const receipt = match.dispatch(3, command, 0)
      worker.wake()
      return receipt
    },
  })
  worker.wake()
  worker.wake()
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.action, { type: 'rule.choose', windowId: 'start', candidateId: 'select' })
  const sent = calls[0]!
  assert.deepEqual(match.dispatch(3, sent, 0), { ok: true, requestId: sent.requestId, replayed: true })
  assert.deepEqual(match.view(1, 0).windows.map(({ id }) => id), ['follow-up'])
  assert.deepEqual(match.view(2, 0).events.map(({ data }) => data), [effect('committed')])
  worker.stop()
})

function delayed() {
  let resolve!: (value: string | null) => void
  const result = new Promise<string | null>(complete => { resolve = complete })
  return { result, resolve }
}

function harness(decide: RuleAdapter) {
  let time = 0
  let view: RuleView | null = { viewer: 3, epoch: 0, windows: [window('open', 3)], cursor: 0, events: [] }
  const commands: RuleCommand[] = []
  const worker = new RuleAgent({
    viewer: 3, now: () => time, view: () => view, decide,
    submit(command) {
      commands.push(command)
      return { ok: false, requestId: command.requestId, code: 'NOT_ALLOWED' }
    },
  })
  return {
    worker,
    commands,
    setTime(value: number) { time = value },
    setView(value: RuleView | null) { view = value },
  }
}

test('控权切换取消旧响应，同席同窗口的新控权仍可决策', async () => {
  const first = delayed()
  const second = delayed()
  const signals: AbortSignal[] = []
  const { worker, commands, setView } = harness((decision, signal) => {
    signals.push(signal)
    return decision.epoch === 0 ? first.result : second.result
  })
  worker.wake()
  worker.wake()
  assert.equal(signals.length, 1)
  setView({ viewer: 3, epoch: 1, windows: [window('open', 3)], cursor: 0, events: [] })
  worker.wake()
  assert.equal(signals[0]?.aborted, true)
  first.resolve('select')
  second.resolve('select')
  await setImmediate()
  assert.equal(commands.length, 1)
  assert.equal(commands[0]?.epoch, 1)
  worker.wake()
  assert.equal(signals.length, 2)
  worker.stop()
})

test('截止时或候选被撤回时丢弃模型回包', async () => {
  const outdated = delayed()
  const late = delayed()
  const { worker, commands, setView, setTime } =
    harness(decision => decision.window.id === 'open' ? outdated.result : late.result)
  worker.wake()

  setView({
    viewer: 3, epoch: 0, windows: [{ ...window('open', 3), candidates: [{ id: 'other', label: '新选择' }] }],
    cursor: 0, events: [],
  })
  outdated.resolve('select')
  await setImmediate()
  assert.deepEqual(commands, [])

  setView({ viewer: 3, epoch: 0, windows: [window('new', 3)], cursor: 0, events: [] })
  worker.wake()
  setTime(100)
  late.resolve('select')
  await setImmediate()
  assert.deepEqual(commands, [])
  worker.stop()
})

test('只有当前身份的授权规则历史进入适配器', async () => {
  const match = startMatch()
  const contexts: RuleDecision[] = []
  let submitted = false
  let viewer: RuleViewer = 'moderator'
  const agent = new RuleAgent({
    viewer: 3, now: () => 0, view: () => match.view(viewer, 0),
    decide(context) { contexts.push(context); return null },
    submit({ requestId }) {
      submitted = true
      return { ok: false, requestId, code: 'NOT_ALLOWED' }
    },
  })
  agent.wake()
  assert.equal(contexts.length, 0)
  viewer = 3
  agent.wake()
  await setImmediate()
  assert.equal(contexts.length, 1)
  assert.deepEqual(contexts[0]?.memory.ruleEvents.map(event => event.data), [effect('ai-only')])
  assert.equal(submitted, false)
  agent.stop()
})
