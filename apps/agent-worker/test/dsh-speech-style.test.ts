import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { RoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import type { RuleWindow } from '../../../packages/contracts/src/rules.ts'
import type { AgentConversationOpportunity, DayStatus } from '../../../packages/contracts/src/table.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'
import { createDshPublicHostRuntime, type PublicHostPort } from '../src/dsh-public-host.ts'
import { DshSyntheticAdapter } from '../src/dsh-stub.ts'
import { selectDiscussionLeaders } from '../src/discussion-leaders.ts'
import { dailySpeechGuidance, demonLowProfileGuidance, followUpGuidance, privateFollowUpGuidance } from '../src/speech-style.ts'
import { readStrategyLibrary, selectPlayerStrategy } from '../../../packages/agent-player/src/strategy-library.ts'
import { readFileSync } from 'node:fs'

const strategyLibrary = readStrategyLibrary(JSON.parse(readFileSync(new URL('../../../data/rule/strategies.json', import.meta.url), 'utf8')))
const playerStrategy = selectPlayerStrategy(strategyLibrary)

function userText(options: GenerateOptions): string {
  return options.messages.filter(message => message.role === 'user').at(-1)?.content
    .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
}

function conversationRoom(viewer: number, day: DayStatus, conversation: AgentConversationOpportunity, name: string) {
  const commands: unknown[] = []
  const port: RoomAgentPort = {
    viewer,
    async read() { return { rule: { viewer, epoch: 1, cursor: 0, events: [], windows: [] }, messages: [], day, conversation } },
    async submit(command) { commands.push(command); return { ok: true, requestId: command.requestId, replayed: false } },
    async submitConversation(command) { commands.push(command); return { ok: true, requestId: command.requestId, replayed: false } },
  }
  return { port, commands, name }
}

test('日常短句和不原样重复但允许追问的提示覆盖私聊、自由公聊与提名双方陈述', { timeout: 8000 }, async () => {
  const requests: Record<string, GenerateOptions[]> = { private: [], free: [], reason: [], response: [] }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      const key = options.tools?.some(tool => tool.name === 'botc_speak') ? 'speech' : 'chat'
      if (key === 'chat') {
        const text = userText(options)
        const bucket = text.includes('"stage":"private"') ? 'private' : 'free'
        requests[bucket]!.push(options)
        return { name: 'botc_chat', args: { choice: bucket === 'free' ? 'chat.public' : 'chat.private:1', text: '我觉得 3 号更像爪牙。' } }
      }
      const text = userText(options)
      const bucket = text.includes('公开回应') ? 'response' : 'reason'
      requests[bucket]!.push(options)
      return { name: 'botc_speak', args: { text: '我提名 2 号，因为他的说法前后对不上。' } }
    }),
  })
  const now = Date.now()
  try {
    const privateRoom = conversationRoom(2, {
      day: 1, stage: 'private', publicStartsAt: now + 60_000, discussionEndsAt: now + 120_000,
      nominationsEndsAt: now + 120_000, remainingNominators: [1, 2], pendingExecution: null,
    }, { id: 'p', expiresAt: now + 20_000, actions: [{ type: 'chat.private', seat: 1 }, { type: 'chat.ready', stage: 'private', ready: true }] }, 'private')
    const freeRoom = conversationRoom(2, {
      day: 1, stage: 'free', publicStartsAt: now - 60_000, discussionEndsAt: now + 120_000,
      nominationsEndsAt: now + 120_000, remainingNominators: [1, 2], pendingExecution: null,
    }, { id: 'f', expiresAt: now + 20_000, actions: [{ type: 'chat.public' }, { type: 'chat.ready', stage: 'public', ready: true }] }, 'free')
    for (const room of [privateRoom, freeRoom]) {
      const actor = runtime.bind({ port: room.port })
      await actor.poll()
      await actor.whenIdle()
    }

    const window = (id: string, intent: 'nomination-reason' | 'nomination-response'): RuleWindow => ({
      id, actor: 2, expiresAt: now + 20_000, intent, input: 'speak', ballotId: 'b1', candidates: [{ id: '跳过', label: '跳过' }],
    })
    const rulePort = (windowValue: RuleWindow): RoomAgentPort => ({
      viewer: 2,
      async read() { return { rule: { viewer: 2, epoch: 1, cursor: 0, events: [], windows: [windowValue] }, messages: [] } },
      async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
    })
    for (const intent of ['nomination-reason', 'nomination-response'] as const) {
      const actor = runtime.bind({ port: rulePort(window(intent, intent)) })
      await actor.poll()
      await actor.whenIdle()
    }

    for (const bucket of ['private', 'free', 'reason', 'response'] as const) {
      assert.equal(requests[bucket]!.length, 1, `${bucket} 应产生一次请求`)
      const text = userText(requests[bucket]![0]!)
      assert.match(text, /日常中文和短句/, `${bucket} 缺日常表达`)
      assert.match(text, /先说结论/, `${bucket} 缺先结论`)
    }
    assert.match(userText(requests.private![0]!), /不要原样重复提问/)
    assert.match(userText(requests.private![0]!), /追问还没答清楚的部分/)
    assert.equal(privateFollowUpGuidance.includes('公屏'), false)
    assert.match(userText(requests.free![0]!), /不要重复提问/)
    assert.match(userText(requests.free![0]!), /追问还没答清楚的部分/)
    assert.match(followUpGuidance, /质疑前后矛盾/)
    assert.match(dailySpeechGuidance, /少用抽象术语/)
  } finally {
    await runtime.close()
  }
})

test('正式运行时选项按房间公开人数与 AI 席位选择讨论引导者', { timeout: 8000 }, async () => {
  const now = Date.now()
  const requests: Record<number, string[]> = {}
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      const text = userText(options)
      const seat = Number(/"windowId":"free-(\d+)"/.exec(text)?.[1] ?? 0)
      if (seat) (requests[seat] ??= []).push(text)
      return { name: 'botc_chat', args: { choice: 'chat.public', text: '先说结论。' } }
    }),
  }, { roomId: 'ABCDEF', playerCount: 10, aiSeats: [2, 3, 4, 5, 6, 7, 8, 9, 10] })
  try {
    const day: DayStatus = {
      day: 1, stage: 'free', publicStartsAt: now - 60_000, discussionEndsAt: now + 120_000,
      nominationsEndsAt: now + 120_000, remainingNominators: [1, 2, 3, 4], pendingExecution: null,
    }
    const port = (viewer: number): RoomAgentPort => ({
      viewer,
      async read() {
        return {
          rule: { viewer, epoch: 1, cursor: 0, events: [], windows: [] }, messages: [], day,
          conversation: { id: `free-${viewer}`, expiresAt: now + 30_000, actions: [{ type: 'chat.public' }, { type: 'chat.ready', stage: 'public', ready: true }] },
        }
      },
      async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
      async submitConversation(command) { return { ok: true, requestId: command.requestId, replayed: false } },
    })
    const actors = [2, 3, 4, 5, 6, 7, 8, 9, 10].map(viewer => runtime.bind({ port: port(viewer) }))
    await Promise.all(actors.map(actor => actor.poll()))
    await Promise.all(actors.map(actor => actor.whenIdle()))
    const leaders = [2, 3, 4, 5, 6, 7, 8, 9, 10].filter(seat => (requests[seat]?.[0] ?? '').includes('带动讨论的倾向'))
    assert(leaders.length >= 1 && leaders.length <= 2, '从传入的 10 人桌 AI 席位选 1～2 个')
  } finally {
    await runtime.close()
  }
})

test('公开主持的说明与公开请求都带日常表达要求，且不改变公开投影字段', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
  const port: PublicHostPort = {
    roomId: '0ABC12',
    async read() {
      return {
        roomId: '0ABC12', title: '公开桌', phase: 'playing',
        members: [{ seat: 1, name: '甲', controller: 'human', ready: true }],
        rule: { cursor: 2, events: [] },
        day: { day: 1, stage: 'free', publicStartsAt: 500, discussionEndsAt: 1000, nominationsEndsAt: 1000, remainingNominators: [1], pendingExecution: null },
        messages: [{ kind: 'chat.public', from: 1, at: 10, text: '公开讨论' }],
        hostSpeech: [],
      }
    },
    async speak(text) { return { ok: true, requestId: 'req', replayed: false } },
  }
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => { requests.push(options); return undefined }),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0 })
    await actor.poll()
    await actor.whenIdle()
    const text = JSON.stringify(requests[0]?.messages)
    assert.match(text, /日常中文和短句/)
    assert.match(text, /不改变规则、真假或裁定含义/)
    assert.match(text, /公开讨论/)
    assert.doesNotMatch(text, /grimoire|privateChat|HIDDEN_/)
  } finally {
    await runtime.close()
  }
})

test('10 人桌按房间稳定选 1～2 个 AI 讨论引导者，其他人数桌不启用，不读角色阵营', () => {
  const aiSeats = [2, 3, 4, 5, 6, 7, 8, 9, 10]
  const first = selectDiscussionLeaders({ roomId: 'ABCDEF', playerCount: 10, aiSeats })
  const second = selectDiscussionLeaders({ roomId: 'ABCDEF', playerCount: 10, aiSeats: [...aiSeats].reverse() })
  assert.deepEqual([...first], [...second], '重排输入得到同一组')
  assert(first.size >= 1 && first.size <= 2)
  for (const seat of first) assert(aiSeats.includes(seat))
  const otherRoom = selectDiscussionLeaders({ roomId: '123456', playerCount: 10, aiSeats })
  assert.equal(otherRoom.size >= 1 && otherRoom.size <= 2, true)
  assert.equal(selectDiscussionLeaders({ roomId: 'ABCDEF', playerCount: 9, aiSeats: [1, 2, 3, 4, 5, 6, 7, 8, 9] }).size, 0)
  assert.equal(selectDiscussionLeaders({ roomId: 'ABCDEF', playerCount: 10, aiSeats: [3] }).size, 1)
  const withHuman = selectDiscussionLeaders({ roomId: 'ABCDEF', playerCount: 10, aiSeats: [2, 3] })
  assert(withHuman.size >= 1 && withHuman.size <= 2, '两名 AI 时至少选一名，至多两人')
  for (const seat of withHuman) assert([2, 3].includes(seat), '只从 AI 席选择')
  assert.equal(selectDiscussionLeaders({ roomId: '', playerCount: 10, aiSeats }).size, 0)
})

test('讨论引导倾向只出现在自由公聊提示，不增加工具、候选或权限，也不影响其他 AI', { timeout: 8000 }, async () => {
  const requests: Record<number, GenerateOptions[]> = { 2: [], 3: [] }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      const text = options.messages.findLast(message => message.role === 'user')?.content
        .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
      const seat = text.includes('"windowId":"free-2"') ? 2 : 3
      requests[seat]!.push(options)
      return { name: 'botc_chat', args: { choice: 'chat.public', text: '先说结论：我觉得 3 号可疑。' } }
    }),
  }, { discussionLeaders: new Set([2]) })
  const now = Date.now()
  try {
    const day: DayStatus = {
      day: 1, stage: 'free', publicStartsAt: now - 60_000, discussionEndsAt: now + 120_000,
      nominationsEndsAt: now + 120_000, remainingNominators: [1, 2, 3], pendingExecution: null,
    }
    const port = (viewer: number): RoomAgentPort => ({
      viewer,
      async read() {
        return {
          rule: { viewer, epoch: 1, cursor: 0, events: [], windows: [] }, messages: [], day,
          conversation: { id: `free-${viewer}`, expiresAt: now + 30_000, actions: [{ type: 'chat.public' }, { type: 'chat.ready', stage: 'public', ready: true }] },
        }
      },
      async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
      async submitConversation(command) { return { ok: true, requestId: command.requestId, replayed: false } },
    })
    const leader = runtime.bind({ port: port(2) })
    const other = runtime.bind({ port: port(3) })
    await Promise.all([leader.poll(), other.poll()])
    await Promise.all([leader.whenIdle(), other.whenIdle()])
    const leaderText = userText(requests[2]![0]!)
    const otherText = userText(requests[3]![0]!)
    assert.match(leaderText, /带动讨论的倾向/)
    assert.doesNotMatch(otherText, /带动讨论的倾向/)
    assert.deepEqual(requests[2]![0]?.tools?.map(tool => tool.name).sort(), ['botc_chat', 'botc_view'])
    assert.deepEqual(requests[3]![0]?.tools?.map(tool => tool.name).sort(), ['botc_chat', 'botc_view'])
    assert.match(otherText, /日常中文和短句/)
  } finally {
    await runtime.close()
  }
})


test('恶魔低调提示仅本席感知为恶魔时附加，善良/爪牙/无身份与公开视角都不获得', { timeout: 8000 }, async () => {
  const book = {
    format: 'table-book/1' as const, scriptName: '合成剧本', rulesVersion: 'fixture/1',
    publicRules: ['公开规则'], winConditions: ['公开胜负'],
    roleCards: [
      { id: 'demon', name: '恶魔甲', team: '恶魔', ability: '恶魔技能' },
      { id: 'minion', name: '爪牙甲', team: '爪牙', ability: '爪牙技能' },
      { id: 'townsfolk', name: '镇民甲', team: '镇民', ability: '首夜得到一条信息。' },
    ],
  }
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_choose', args: { candidateId: 'valid' } }
    }),
  })
  try {
    const make = async (identity: string, alignment: 'evil' | 'good') => {
      const w = { id: `w-${identity}`, actor: 2, expiresAt: Date.now() + 30_000, candidates: [{ id: 'valid', label: '合法选项' }] }
      const port: RoomAgentPort = {
        viewer: 2,
        async read() {
          return {
            rule: { viewer: 2, epoch: 1, cursor: 0, events: [], windows: [w] },
            messages: [],
            materials: {
              book,
              identity: { roleId: identity, name: identity, ability: '技能' },
              perceivedAlignment: alignment,
              strategy: playerStrategy,
            },
          }
        },
        async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
      }
      const before = requests.length
      const actor = runtime.bind({ port })
      await actor.poll(); await actor.whenIdle()
      return userText(requests[before]!)
    }
    const demonText = await make('demon', 'evil')
    const minionText = await make('minion', 'evil')
    const goodText = await make('townsfolk', 'good')
    assert.match(demonText, /优先保命、控制暴露/)
    assert.match(demonText, /嫌疑低于爪牙/)
    assert.match(demonText, /仍可正常公聊、合法提名和投票/)
    assert.match(demonText, /不向其他玩家透露/)
    assert.doesNotMatch(minionText, /优先保命、控制暴露/)
    assert.doesNotMatch(goodText, /优先保命、控制暴露/)
    assert.equal(demonLowProfileGuidance.includes('授予额外信息、权限'), true)
  } finally {
    await runtime.close()
  }
})

test('公共与公开主持输入不包含恶魔低调策略，仅本席材料生效', async () => {
  // demonLowProfileGuidance 是静态 Worker 提示，不应出现在公开主持或普通谈话的中性输入里
  const { createDshPublicHostRuntime } = await import('../src/dsh-public-host.ts')
  const requests: GenerateOptions[] = []
  const port: PublicHostPort = {
    roomId: '0ABC12',
    async read() {
      return {
        roomId: '0ABC12', title: '公开桌', phase: 'playing',
        members: [{ seat: 1, name: '甲', controller: 'human', ready: true }],
        rule: { cursor: 2, events: [] },
        day: { day: 1, stage: 'free', publicStartsAt: 500, discussionEndsAt: 1000, nominationsEndsAt: 1000, remainingNominators: [1], pendingExecution: null },
        messages: [{ kind: 'chat.public', from: 1, at: 10, text: '公开讨论' }],
        hostSpeech: [],
      }
    },
    async speak() { return { ok: true, requestId: 'x', replayed: false } },
  }
  const runtime = await createDshPublicHostRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => { requests.push(options); return undefined }) })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0 })
    await actor.poll(); await actor.whenIdle()
    assert.doesNotMatch(JSON.stringify(requests[0]?.messages), /优先保命、控制暴露/)
  } finally {
    await runtime.close()
  }
})
