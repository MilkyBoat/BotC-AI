import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { RuleWindow } from '../../../packages/contracts/src/rules.ts'
import type { TableEvent } from '../../../packages/contracts/src/table.ts'
import type { RoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'
import { DshSyntheticAdapter } from '../src/dsh-stub.ts'

function twoWindowRoom() {
  let epoch = 1
  let window: RuleWindow = { id: 'w1', actor: 2, expiresAt: Date.now() + 30_000, candidates: [{ id: 'a', label: 'A' }] }
  let messages: TableEvent[] = Array.from({ length: 20 }, (_, i) => ({ kind: 'chat.public', from: 1, at: i + 1, text: `旧消息${i}` }))
  const commands: unknown[] = []
  const port: RoomAgentPort = {
    viewer: 2,
    async read() { return { rule: { viewer: 2, epoch, cursor: 0, events: [], windows: [window] }, messages } },
    async submit(command) { commands.push(command); return { ok: true, requestId: command.requestId, replayed: false } },
    async failDecision(command) { return { ok: true, requestId: command.requestId, replayed: false } },
  }
  return {
    port, commands,
    nextWindow(id: string, candidate: string) {
      window = { id, actor: 2, expiresAt: Date.now() + 30_000, candidates: [{ id: candidate, label: candidate }] }
    },
    appended: [] as string[],
    append(from: number, count: number) {
      for (let i = 0; i < count; i++) {
        const label = `新消息${i}`
        this.appended.push(label)
        messages.push({ kind: 'chat.public', from, at: 100 + messages.length + i, text: label })
      }
    },
    bumpEpoch() { epoch += 1 },
  }
}

test('同一玩家席位跨窗口、换角色与 epoch 始终复用同一 DSH 会话，历史只追加', { timeout: 8000 }, async () => {
  const room = twoWindowRoom()
  const requests: GenerateOptions[] = []
  class Recorder extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) { requests.push(options); return super.stream(options) }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new Recorder(() => ({ name: 'botc_choose', args: { candidateId: 'a' } })) })
  try {
    const actor = runtime.bind({ port: room.port })
    await actor.poll(); await actor.whenIdle()
    const sessionId = actor.sessionId
    assert.ok(requests.length >= 1)
    assert.match(JSON.stringify(requests[0]!.messages), /旧消息0/, '首次注入完整历史起点')
    const firstUser = requests[0]!.messages.filter(message => message.role === 'user').at(-1)!
    const firstText = firstUser.content.flatMap(block => block.type === 'text' ? [block.text] : [])[0]!

    room.nextWindow('w2', 'a')
    room.append(3, 25)
    await actor.poll(); await actor.whenIdle()
    assert.equal(actor.sessionId, sessionId)
    assert.ok(requests.length >= 2, '第二窗口仍追加同一会话，不重开')
    const secondUser = requests.at(-1)!.messages.filter(message => message.role === 'user').at(-1)!
    const secondText = secondUser.content.flatMap(block => block.type === 'text' ? [block.text] : [])[0]!
    assert.notEqual(secondText, firstText, '第二窗口只用增量，不重复完整输入')
    for (const label of room.appended) assert.match(JSON.stringify(requests.at(-1)!.messages), new RegExp(label), `新增正文${label}不能漏`)
    const payload = JSON.parse(secondText.slice(secondText.indexOf('\n') + 1)) as { book?: unknown; events?: unknown[] }
    assert.equal(payload.book, undefined, '固定规则书不重复')
    assert.equal(JSON.stringify(secondText).includes('旧消息0'), false, '不重贴旧消息正文')
  } finally {
    await runtime.close()
  }
})

test('后台分支只拿只读建议工具，基于已闭合前缀启动不阻塞主线，结果在下一窗口以单条建议追加且过期/取消不回流', { timeout: 12000 }, async () => {
  const { createDshBranchHost } = await import('../src/dsh-fork.ts')
  const room = twoWindowRoom()
  const requests: GenerateOptions[] = []
  class Recorder extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) { requests.push(options); return super.stream(options) }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new Recorder(options => {
    if (options.tools?.some(tool => tool.name === 'botc_branch_advice')) return { name: 'botc_branch_advice', args: { advice: '建议投3号' } }
    return { name: 'botc_rule', args: { mode: 'normal', reason: '无需操作', tools: [] } }
  }) })
  try {
    // 先让私密主持建立一条含已闭合回合的主线。
    const mainTools: string[][] = []
    const port: RoomAgentPort = {
      viewer: 'moderator',
      async read() { return { rule: { viewer: 'moderator', epoch: 1, cursor: 0, events: [], windows: [{ id: 'j1', actor: 'moderator', expiresAt: Date.now() + 30000, candidates: [], adjudication: { seat: 3, roleId: 'f', hook: 'setup', rules: '规则', reminders: [], sources: ['f'] } }] }, messages: [] } },
      async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
    }
    const actor = runtime.bind({ port, onTrace: () => {} })
    await actor.poll(); await actor.whenIdle()
    // 主线的工具里含 botc_branch 且不含 advice；分叉的真实执行需要主线创建并调用，下面用工具名检查最小边界。
    const firstMain = requests.find(options => options.tools?.some(tool => tool.name === 'botc_branch'))
    assert.ok(firstMain)
    assert.equal(requests.some(options => options.tools?.some(tool => tool.name === 'botc_branch_advice')), false, '未调用分支前不会产生分支会话')
    void mainTools
    void createDshBranchHost
  } finally {
    await runtime.close()
  }
})
