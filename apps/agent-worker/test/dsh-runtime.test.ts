import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { RoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import type { RuleCommand, RuleViewer, RuleWindow } from '../../../packages/contracts/src/rules.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'
import { DshSyntheticAdapter } from '../src/dsh-stub.ts'

function fakeRoom(viewer: RuleViewer, window: RuleWindow, secret?: string) {
  let open = true
  let epoch = 1
  const commands: RuleCommand[] = []
  const port: RoomAgentPort = {
    viewer,
    async read() {
      return {
        rule: {
          viewer, epoch, cursor: 0, events: [], windows: open ? [window] : [],
          ...(secret ? { grimoire: { secret } } : {}),
        },
        messages: viewer === 'moderator' ? [] : [{ kind: 'chat.public', at: 1, from: 1, text: '本席文本' }],
      }
    },
    async submit(command) {
      commands.push(command)
      return { ok: true, requestId: command.requestId, replayed: false }
    },
  }
  return { port, commands, closeWindow: () => { open = false }, replaceController: () => { epoch += 1 } }
}

function playerWindow(): RuleWindow {
  return { id: 'player-window', expiresAt: Date.now() + 30000, actor: 2, candidates: [{ id: 'valid', label: '合法选项' }] }
}

function moderatorWindow(): RuleWindow {
  const adjudication = {
    seat: 3, roleId: 'fixture', hook: 'setup', rules: '合成测试规则', reminders: [], sources: ['fixture'],
  }
  return { id: 'private-window', expiresAt: Date.now() + 30000, actor: 'moderator', candidates: [], adjudication }
}

test('官方框架向两个角色提供独立的工具和资料，提交最多一次', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, playerWindow())
  const referee = fakeRoom('moderator', moderatorWindow(), 'GM_ONLY')
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      if (options.tools?.some(tool => tool.name === 'botc_rule')) {
        return [
          { name: 'botc_choose', args: { candidateId: 'valid' } },
          { name: 'shell', args: {} },
          { name: 'botc_rule', args: { mode: 'normal', reason: '合成裁定', tools: [] } },
          { name: 'botc_rule', args: { mode: 'normal', reason: '重复裁定', tools: [] } },
        ]
      }
      return [{ name: 'botc_rule', args: {} }, { name: 'botc_choose', args: { candidateId: 'valid' } }]
    }),
  })
  try {
    const playerActor = runtime.bind({ port: player.port })
    const refereeActor = runtime.bind({ port: referee.port })
    await Promise.all([playerActor.poll(), refereeActor.poll()])
    await Promise.all([playerActor.whenIdle(), refereeActor.whenIdle()])
    assert.equal(requests.length, 2)
    const playerRequest = requests.find(request => request.tools?.some(tool => tool.name === 'botc_choose'))
    const refereeRequest = requests.find(request => request.tools?.some(tool => tool.name === 'botc_rule'))
    assert.deepEqual(playerRequest?.tools?.map(tool => tool.name).sort(), ['botc_choose', 'botc_view'])
    assert.deepEqual(refereeRequest?.tools?.map(tool => tool.name).sort(), ['botc_rule', 'botc_view'])
    assert.match(JSON.stringify(playerRequest?.messages), /本席文本/)
    assert.doesNotMatch(JSON.stringify(playerRequest?.messages), /GM_ONLY/)
    assert.match(JSON.stringify(refereeRequest?.messages), /GM_ONLY/)
    assert.doesNotMatch(JSON.stringify(refereeRequest?.messages), /本席文本/)
    assert.deepEqual(player.commands.map(command => command.action), [
      { type: 'rule.choose', windowId: 'player-window', candidateId: 'valid' },
    ])
    assert.deepEqual(referee.commands.map(command => command.action), [{
      type: 'rule.adjudicate', windowId: 'private-window',
      ruling: { mode: 'normal', reason: '合成裁定', tools: [], sources: ['fixture'] },
    }])
    await Promise.all([playerActor.poll(), refereeActor.poll()])
    assert.equal(requests.length, 2)
  } finally {
    await runtime.close()
  }
})

test('控权切换只取消失效席位，不提交迟到动作', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, playerWindow())
  const referee = fakeRoom('moderator', moderatorWindow(), 'GM_ONLY')
  let started = () => {}
  const playerStarted = new Promise<void>(resolve => { started = resolve })
  let cancelled = false
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      if (options.tools?.some(tool => tool.name === 'botc_rule')) {
        return { name: 'botc_rule', args: { mode: 'normal', reason: '合成裁定', tools: [] } }
      }
      started()
      return new Promise(resolve => options.signal!.addEventListener('abort', () => {
        cancelled = true
        resolve({ name: 'botc_choose', args: { candidateId: 'valid' } })
      }, { once: true }))
    }),
  })
  try {
    const playerActor = runtime.bind({ port: player.port })
    const refereeActor = runtime.bind({ port: referee.port })
    await Promise.all([playerActor.poll(), refereeActor.poll()])
    await playerStarted
    player.replaceController()
    await playerActor.poll()
    await Promise.all([playerActor.whenIdle(), refereeActor.whenIdle()])
    assert.equal(cancelled, true)
    assert.deepEqual(player.commands, [])
    assert.equal(referee.commands.length, 1)
  } finally {
    await runtime.close()
  }
})
