import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { RuleCommand, RuleEffectEvent, RuleView, RuleViewer, RuleWindow } from '../../../packages/contracts/src/rules.ts'
import type { AgentConversationCommand, AgentConversationOpportunity, DayStatus, TableEvent } from '../../../packages/contracts/src/table.ts'
import type { AdjudicatorMaterials, SeatMaterials } from '../../../packages/contracts/src/materials.ts'
import { projectEvents } from '../../../packages/visibility/src/events.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'
import { DshSyntheticAdapter } from '../src/dsh-stub.ts'
import { readModeratorReasoning } from '../src/dsh-model-budget.ts'
import type { RoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import { readStrategyLibrary, selectPlayerStrategy, selectAdjudicatorStrategy, selectPublicHostStrategy } from '../../../packages/agent-player/src/strategy-library.ts'
import { readFileSync } from 'node:fs'

const strategyLibrary = readStrategyLibrary(JSON.parse(readFileSync(new URL('../../../data/rule/strategies.json', import.meta.url), 'utf8')))
const playerStrategy = selectPlayerStrategy(strategyLibrary)
const adjudicatorStrategy = selectAdjudicatorStrategy(strategyLibrary, ['fixture', '3_52'])
const strategyBook = { format: 'table-book/1' as const, scriptName: '合成剧本', rulesVersion: 'fixture/1',
  publicRules: ['公开规则'], winConditions: ['公开胜负'], roleCards: [{ id: 'townsfolk', name: '镇民甲', team: '镇民', ability: '首夜得到一条信息。' }] }

function fakeRoom(viewer: RuleViewer, initialWindow?: RuleWindow, secret?: string, roomId?: string) {
  let window = initialWindow
  let conversation: AgentConversationOpportunity | undefined
  let materials: SeatMaterials | AdjudicatorMaterials | undefined
  let epoch = 1
  let projection: Pick<RuleView, 'cursor' | 'events'> = { cursor: 0, events: [] }
  let messages: TableEvent[] = viewer === 'moderator' ? [] : [{ kind: 'chat.public', at: 1, from: 1, text: '本席文本' }]
  let day: DayStatus | undefined
  const commands: RuleCommand[] = []
  const social: AgentConversationCommand[] = []
  const failed: string[] = []
  const port: RoomAgentPort = {
    viewer,
    ...(roomId ? { roomId } : {}),
    async read() {
      return {
        rule: {
          viewer, epoch, ...projection, windows: window ? [window] : [],
          ...(secret ? { grimoire: { secret } } : {}),
        },
        messages,
        ...(day ? { day } : {}),
        ...(conversation ? { conversation } : {}),
        ...(materials ? { materials } : {}),
      }
    },
    async submit(command) {
      commands.push(command)
      return { ok: true, requestId: command.requestId, replayed: false }
    },
    async submitConversation(command) {
      social.push(command)
      return { ok: true, requestId: command.requestId, replayed: false }
    },
    async failDecision(command) {
      failed.push(command.windowId)
      return { ok: true, requestId: command.requestId, replayed: false }
    },
  }
  return {
    port, commands, social, failed,
    setWindow: (next: RuleWindow) => { window = next },
    setConversation: (next: AgentConversationOpportunity) => { conversation = next },
    setProjection: (next: typeof projection) => { projection = next },
    setMessages: (next: TableEvent[]) => { messages = next },
    setMaterials: (next: SeatMaterials | AdjudicatorMaterials) => { materials = next },
    setDay: (next: DayStatus) => { day = next },
    replaceController: () => { epoch += 1 },
  }
}

function userText(options: GenerateOptions): string {
  return options.messages.filter(message => message.role === 'user').at(-1)?.content
    .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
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
    assert.deepEqual(refereeRequest?.tools?.map(tool => tool.name).sort(), ['botc_branch', 'botc_rule', 'botc_view'])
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

test('明确拒绝后允许在原裁定窗口修正，接受后拦截重复提交', async () => {
  const referee = fakeRoom('moderator', moderatorWindow())
  const submit = referee.port.submit
  referee.port.submit = async command => {
    assert.equal(command.action.type, 'rule.adjudicate')
    if (command.action.ruling.tools.length) {
      referee.commands.push(command)
      return { ok: false, requestId: command.requestId, code: 'NOT_ALLOWED', adjudication: { issue: 'hook', operation: 1 } }
    }
    return submit(command)
  }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(() => [
      { name: 'botc_rule', args: { mode: 'normal', reason: '原提案', tools: [{ op: 'death', target: 3, prevent: true }] } },
      { name: 'botc_rule', args: { mode: 'normal', reason: '修正提案', tools: [] } },
      { name: 'botc_rule', args: { mode: 'normal', reason: '重复提案', tools: [] } },
    ]),
  })
  try {
    const results: string[] = []
    const actor = runtime.bind({ port: referee.port, onResult: result => results.push(result) })
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(results, ['rejected', 'settled'])
    assert.equal(referee.commands.length, 2)
    assert.equal(referee.commands[0]?.requestId, referee.commands[1]?.requestId)
  } finally {
    await runtime.close()
  }
})

test('对话只提供当前席位可见资料，授权收件人只提交一次', { timeout: 5000 }, async () => {
  const player = fakeRoom(2)
  player.setConversation({
    id: 'incoming-1', expiresAt: Date.now() + 30000, actions: [{ type: 'chat.private', seat: 1 }],
  })
  player.setMessages([
    { kind: 'chat.public', from: 3, at: 1, text: '公开资料' },
    { kind: 'chat.private', from: 1, to: 2, at: 2, text: '授权私聊' },
    { kind: 'chat.private', from: 1, to: 3, at: 3, text: '他席私聊' },
  ])
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return [
        { name: 'botc_choose', args: { candidateId: 'invalid' } },
        { name: 'botc_chat', args: { choice: 'chat.private:3', text: '非法收件人' } },
        { name: 'botc_chat', args: { choice: 'chat.private:1', text: '请说一下你的依据。' } },
        { name: 'botc_chat', args: { choice: 'chat.private:1', text: '重复动作' } },
      ]
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    await actor.poll()
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0]?.tools?.map(tool => tool.name).sort(), ['botc_chat', 'botc_view'])
    const input = JSON.stringify(requests[0]?.messages)
    assert.match(input, /授权私聊/)
    assert.doesNotMatch(input, /他席私聊/)
    assert.deepEqual(player.commands, [])
    assert.deepEqual(player.social.map(({ opportunityId, epoch, action }) => ({ opportunityId, epoch, action })), [{
      opportunityId: 'incoming-1', epoch: 1, action: { type: 'chat.private', seat: 1, text: '请说一下你的依据。' },
    }])
  } finally {
    await runtime.close()
  }
})

test('新的规则窗口取消同席在途发言，随后按规则候选提交', { timeout: 5000 }, async () => {
  const player = fakeRoom(2)
  player.setConversation({
    id: 'public-trigger', expiresAt: Date.now() + 30000, actions: [{ type: 'chat.public' }],
  })
  let started = () => {}
  const conversationStarted = new Promise<void>(resolve => { started = resolve })
  let cancelled = false
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      if (options.tools?.some(tool => tool.name === 'botc_choose')) {
        return { name: 'botc_choose', args: { candidateId: 'valid' } }
      }
      started()
      return new Promise(resolve => options.signal!.addEventListener('abort', () => {
        cancelled = true
        resolve({ name: 'botc_chat', args: { choice: 'chat.public', text: '窗口已失效' } })
      }, { once: true }))
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await conversationStarted
    player.setWindow(playerWindow())
    await actor.poll()
    await actor.whenIdle()
    assert.equal(cancelled, true)
    assert.deepEqual(player.social, [])
    await actor.poll()
    await actor.whenIdle()
    assert.equal(player.commands.length, 1)
  } finally {
    await runtime.close()
  }
})

test('玩家可回查近期上下文外的本席证据，他席引用无法读取', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, undefined, undefined, '0ABC12')
  player.setConversation({
    id: 'public-trigger', expiresAt: Date.now() + 30000, actions: [{ type: 'chat.public' }],
  })
  player.setMessages([
    { kind: 'chat.private', from: 1, to: 2, at: 1, text: '早期合法承诺' },
    { kind: 'chat.private', from: 1, to: 3, at: 2, text: '不能访问的消息' },
    ...Array.from({ length: 12 }, (_, index): TableEvent => ({
      kind: 'chat.public', from: 1, at: index + 3, text: `近期线索 ${index}`,
    })),
  ])
  const requests: GenerateOptions[] = []
  class RecordingAdapter extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) {
      requests.push(options)
      return super.stream(options)
    }
  }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new RecordingAdapter(() => [
      { name: 'botc_evidence', args: { ref: '0ABC12:3:chat:1' } },
      { name: 'botc_evidence', args: { ref: '0ABC12:2:chat:1' } },
      { name: 'botc_chat', args: { choice: 'chat.public', text: '我想核对一条线索。' } },
    ]),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(requests[0]?.tools?.map(tool => tool.name).sort(), ['botc_chat', 'botc_evidence', 'botc_view'])
    assert.match(JSON.stringify(requests[0]?.messages), /早期合法承诺/)
    assert.match(JSON.stringify(requests[1]?.messages), /早期合法承诺/)
    assert.match(JSON.stringify(requests[1]?.messages), /该引用在当前席位不可用/)
    assert.doesNotMatch(JSON.stringify(requests.map(request => request.messages)), /不能访问的消息/)
    assert.equal(player.social.length, 1)
  } finally {
    await runtime.close()
  }
})

test('模型实际输入带上本桌公开规则和本席感知身份，裁定只带当次授权材料', { timeout: 5000 }, async () => {
  const book = {
    format: 'table-book/1' as const, scriptName: '合成剧本', rulesVersion: 'fixture/1',
    publicRules: ['公开规则甲'], winConditions: ['公开胜负乙'],
    roleCards: [
      { id: 'saint', name: '圣人', team: '外来者', ability: '公开角色卡上的圣人技能。' },
      { id: 'imp', name: '小恶魔', team: '恶魔', ability: '公开角色卡上的小恶魔技能。' },
      { id: 'oracle', name: '神谕者', team: '镇民', ability: '公开角色卡上的神谕者技能。' },
    ],
  }
  const player = fakeRoom(2, playerWindow())
  player.port.read = ((read) => async (signal?: AbortSignal) => {
    const snapshot = await read(signal)
    return snapshot && {
      ...snapshot,
      materials: { book, identity: { roleId: 'imp', name: '小恶魔', ability: book.roleCards[1]!.ability },
        openingKnowledge: [{ ref: '0ABC12:2:rule:2', kind: 'evil-team', data: { minions: [3] }, note: '开局时得知，之后可能已变化' }] } satisfies SeatMaterials,
    }
  })(player.port.read.bind(player.port))
  const referee = fakeRoom('moderator', moderatorWindow(), 'GM_ONLY')
  referee.port.read = ((read) => async (signal?: AbortSignal) => {
    const snapshot = await read(signal)
    return snapshot && { ...snapshot, materials: { book, adjudication: { seat: 3, roleId: 'fixture', hook: 'setup', sources: ['fixture'] } } satisfies AdjudicatorMaterials }
  })(referee.port.read.bind(referee.port))
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      if (options.tools?.some(tool => tool.name === 'botc_rule')) {
        return { name: 'botc_rule', args: { mode: 'normal', reason: '合成裁定', tools: [] } }
      }
      return { name: 'botc_choose', args: { candidateId: 'valid' } }
    }),
  })
  try {
    const playerActor = runtime.bind({ port: player.port })
    const refereeActor = runtime.bind({ port: referee.port })
    await Promise.all([playerActor.poll(), refereeActor.poll()])
    await Promise.all([playerActor.whenIdle(), refereeActor.whenIdle()])
    const playerText = JSON.stringify(requests.find(request => request.tools?.some(tool => tool.name === 'botc_choose'))?.messages)
    const refereeText = JSON.stringify(requests.find(request => request.tools?.some(tool => tool.name === 'botc_rule'))?.messages)
    for (const text of [playerText, refereeText]) {
      assert.match(text, /公开规则甲/)
      assert.match(text, /公开胜负乙/)
      assert.match(text, /公开角色卡上的圣人技能/)
      assert.match(text, /公开角色卡上的神谕者技能/)
      assert.match(text, /publicRules/)
      assert.match(text, /公开规则甲/)
      assert.match(text, /公开胜负乙/)
    }
    assert.match(playerText, /perceivedIdentity/)
    assert.match(playerText, /公开角色卡上的小恶魔技能/)
    assert.match(playerText, /openingKnowledge/)
    assert.match(playerText, /0ABC12:2:rule:2/)
    assert.match(playerText, /可能已变化/)
    assert.doesNotMatch(playerText, /GM_ONLY|合成测试规则/)
    assert.match(refereeText, /GM_ONLY/)
    assert.doesNotMatch(refereeText, /公开角色卡上的小恶魔技能.*"identity"|"identity":/)
  } finally {
    await runtime.close()
  }
})

test('发给模型的提示和刷新保留本席旧技能告知与原文引用，第三席无法读取', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, playerWindow(), '不得进入模型的魔典', '0ABC12')
  const other = fakeRoom(3, { ...playerWindow(), actor: 3 }, undefined, '0ABC12')
  const log: { audience: 'public' | number[]; data: RuleEffectEvent }[] = [
    { audience: [2], data: { type: 'rule.effect', kind: 'clockmaker', data: { distance: 2 } } },
    { audience: [2], data: { type: 'rule.effect', kind: 'dreamer', data: { player: 7, goodRole: 'sage', evilRole: 'witch' } } },
    { audience: [2], data: { type: 'rule.effect', kind: 'oracle', data: { evilDead: 1 } } },
  ]
  const noise = (count: number) => Array.from({ length: count }, (_, i) => ({
    audience: 'public' as const, data: { type: 'rule.effect' as const, kind: 'phase', data: { day: i, text: `规则噪声${i}` } },
  }))
  log.push(...noise(60))
  player.setProjection(projectEvents(log, 2))
  other.setProjection(projectEvents(log, 3))
  const requests: GenerateOptions[] = []
  class RecordingAdapter extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) {
      requests.push(options)
      return super.stream(options)
    }
  }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new RecordingAdapter(options => {
      // 每个新决策的首次模型输入都有 user 消息；先推进视图，刷新应读取新结果。
      if (options.messages.length === 2) {
        if (requests.length === 1) {
          log.push({ audience: [2], data: { type: 'rule.effect', kind: 'oracle', data: { evilDead: 3 } } }, ...noise(60))
          player.setProjection(projectEvents(log, 2))
          other.setProjection(projectEvents(log, 3))
        }
        return [
          { name: 'botc_view', args: {} },
          { name: 'botc_evidence', args: { ref: '0ABC12:2:rule:1' } },
        ]
      }
      // 同决策补问只写文字不提交会耗尽重试，这里补问时给出合法动作。
      return { name: 'botc_choose', args: { candidateId: 'valid' } }
    }),
  })
  function payload(text: string) {
    return JSON.parse(text.slice(text.indexOf('\n') + 1))
  }
  function texts(options: GenerateOptions, role: 'user' | 'tool') {
    return options.messages.filter(message => message.role === role)
      .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
  }
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    // 第一次决策：初次工具查询后模型结束未提交，同窗口补问后提交。
    assert.equal(requests.length, 4)
    const initial = payload(texts(requests[0]!, 'user')[0]!)
    assert.deepEqual(initial.skillResults.map(({ text }: { text: string }) => JSON.parse(text)), [
      { evilDead: 1 }, { player: 7, goodRole: 'sage', evilRole: 'witch' }, { distance: 2 },
    ])
    assert(initial.recent.every(({ cursor }: { cursor: number }) => cursor > 3))
    const renewed = texts(requests[1]!, 'tool')
    const refreshed = payload(renewed[0]!)
    assert.equal(refreshed.skillResults[0].ref, '0ABC12:2:rule:64')
    assert.deepEqual(JSON.parse(refreshed.skillResults[0].text), { evilDead: 3 })
    assert.deepEqual(refreshed.skillResults.slice(1), initial.skillResults)
    assert.deepEqual(JSON.parse(renewed[1]!), initial.skillResults[2], '引用返回原来那条告知')

    const thirdSeat = runtime.bind({ port: other.port })
    await thirdSeat.poll()
    await thirdSeat.whenIdle()
    assert.equal(requests.length, 8)
    assert.equal(payload(texts(requests[4]!, 'user')[0]!).skillResults, undefined)
    const otherTools = texts(requests[5]!, 'tool')
    assert.equal(payload(otherTools[0]!).skillResults, undefined)
    assert.equal(otherTools[1], '该引用在当前席位不可用。')
    assert.doesNotMatch(JSON.stringify(requests.slice(4).map(request => request.messages)), /distance|evilDead|goodRole|evilRole/)
    assert.doesNotMatch(JSON.stringify(requests.map(request => request.messages)), /不得进入模型的魔典|规则噪声0"/)
  } finally {
    await runtime.close()
  }
})

test('私密裁定窗口只向模型暴露 allowedOps 允许的操作，并带窗口约束说明', { timeout: 5000 }, async () => {
  const adjudication = {
    seat: 3, roleId: 'fixture', hook: 'day', rules: '合成测试规则', reminders: [], sources: ['fixture'],
    allowedOps: ['mark', 'message'] as const, constraints: ['不能附带失控状态'] as const,
  }
  const referee = fakeRoom('moderator', {
    id: 'restricted-window', expiresAt: Date.now() + 30_000, actor: 'moderator', candidates: [], adjudication,
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_rule', args: { mode: 'normal', reason: '按窗口权限处理', tools: [] } }
    }),
  })
  try {
    const actor = runtime.bind({ port: referee.port })
    await actor.poll()
    await actor.whenIdle()
    const tool = requests[0]?.tools?.find(item => item.name === 'botc_rule')
    const parameters = tool?.parameters as { properties?: { tools?: { items?: { oneOf?: { properties?: { op?: { const?: string } } }[] } } } }
    const ops = parameters?.properties?.tools?.items?.oneOf?.map(branch => branch.properties?.op?.const).sort()
    assert.deepEqual(ops, ['mark', 'message'])
    const prompt = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    assert.match(prompt, /"allowedOps":\["mark","message"\]/)
    assert.match(prompt, /不能附带失控状态/)
    assert.deepEqual(referee.commands.map(command => command.action), [{
      type: 'rule.adjudicate', windowId: 'restricted-window',
      ruling: { mode: 'normal', reason: '按窗口权限处理', tools: [], sources: ['fixture'] },
    }])
  } finally {
    await runtime.close()
  }
})

test('BOTC_MODERATOR_MODEL_REASONING 可独立于玩家思考档，未设置时沿用玩家档', () => {
  assert.equal(readModeratorReasoning(undefined, 'low'), 'low')
  assert.equal(readModeratorReasoning('off', 'low'), 'off')
  assert.equal(readModeratorReasoning('low', 'off'), 'low')
  assert.equal(readModeratorReasoning('high', 'off'), 'high')
  assert.throws(() => readModeratorReasoning('max', 'off'), /BOTC_MODEL_REASONING/)
})


test('逐席发言使用当前机会并允许主动 skip，真实 day 与提名进度进入模型输入', { timeout: 5000 }, async () => {
  const player = fakeRoom(2)
  player.setMaterials({ strategy: playerStrategy } as unknown as SeatMaterials)
  player.setDay({
    day: 1, stage: 'poll', speechTurn: { seat: 2, deadline: Date.now() + 30_000 },
    publicStartsAt: Date.now() - 60_000, discussionEndsAt: Date.now() + 120_000, nominationsEndsAt: Date.now() + 120_000, remainingNominators: [1, 2, 3], pendingExecution: null,
  })
  player.setConversation({
    id: 'speech-2', expiresAt: Date.now() + 30_000, actions: [{ type: 'chat.public' }, { type: 'speech.skip' }],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_chat', args: { choice: 'speech.skip' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1)
    const text = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    assert.match(text, /"day":1/)
    assert.match(text, /"stage":"poll"/)
    assert.match(text, /"remainingNominators":\[1,2,3\]/)
    assert.match(text, /"pendingExecution":null/)
    assert.match(text, /speech\.skip/)
    assert.deepEqual(player.social.map(({ action }) => action), [{ type: 'speech.skip' }])
    assert.deepEqual(requests[0]?.tools?.map(tool => tool.name), ['botc_chat'], '轮询窗口只保留提交工具')
    assert.doesNotMatch(text, /"scriptName":"合成剧本"|"publicRules"|"roleCards"/, '轮询输入不重复塞入完整规则书')
    assert.doesNotMatch(text, /"book":/, '轮询输入不再重复塞入规则书')
    assert.match(text, /只决定是否公布一条新的关键信息/)
    assert.match(text, /没有新信息就跳过/)
    assert.match(text, /只跳过本次公聊轮询发言，不影响后面的自由公聊/)

  } finally {
    await runtime.close()
  }
})

test('轮询输入保留本席有界技能结果与授权裁定消息，不被公开噪音挤掉', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, undefined, undefined, '0ABC12')
  player.setDay({
    day: 1, stage: 'poll', speechTurn: { seat: 2, deadline: Date.now() + 20_000 },
    publicStartsAt: Date.now() - 60_000, discussionEndsAt: Date.now() + 120_000,
    nominationsEndsAt: Date.now() + 120_000, remainingNominators: [1, 2], pendingExecution: null,
  })
  player.setConversation({ id: 'poll-2', expiresAt: Date.now() + 20_000, actions: [{ type: 'chat.public' }, { type: 'speech.skip' }] })
  player.setProjection({
    cursor: 35,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'clockmaker', data: { distance: 2 } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'adjudicated-message', data: { text: '授权主持给本席的线索' } } },
      ...Array.from({ length: 33 }, (_, index) => ({ cursor: index + 3,
        data: { type: 'rule.effect' as const, kind: 'phase', data: { phase: 'day', day: index + 1 } } })),
    ],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_chat', args: { choice: 'speech.skip' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const text = JSON.stringify(requests[0]!.messages)
    assert.match(text, /distance/)
    assert.match(text, /授权主持给本席的线索/)
    assert.doesNotMatch(text, /"book":|"publicRules":|"roleCards":/)
  } finally {
    await runtime.close()
  }
})

test('末席作答前模型看到剩余提名人，已有待处决单独字段不混入', { timeout: 5000 }, async () => {
  const player = fakeRoom(3, { ...playerWindow(), actor: 3 })
  player.setDay({
    day: 1, stage: 'nomination', publicStartsAt: 0, discussionEndsAt: Date.now(), nominationsEndsAt: Date.now() + 60_000,
    remainingNominators: [3], pendingExecution: 2,
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_choose', args: { candidateId: 'valid' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const text = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    assert.match(text, /"stage":"nomination"/)
    assert.match(text, /"remainingNominators":\[3\]/)
    assert.match(text, /"pendingExecution":2/)
    assert.match(text, /"nomination":\{"day":1,"stage":"nomination"/)
  } finally {
    await runtime.close()
  }
})

test('逐席发言机会优先于规则窗，提名阶段只按房间当前给出的规则窗提交', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, {
    id: 'open-nomination', actor: 2, expiresAt: Date.now() + 30_000,
    candidates: [{ id: '开始提名', label: '开始提名' }],
  })
  player.setDay({
    day: 1, stage: 'nomination', publicStartsAt: 0, discussionEndsAt: Date.now(), nominationsEndsAt: Date.now() + 90_000,
    remainingNominators: [2, 3], pendingExecution: null,
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      if (options.tools?.some(tool => tool.name === 'botc_choose')) {
        return { name: 'botc_choose', args: { candidateId: '开始提名' } }
      }
      return { name: 'botc_chat', args: { choice: 'chat.public', text: '发言' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests[0]?.tools?.some(tool => tool.name === 'botc_choose'), true)
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.choose', windowId: 'open-nomination', candidateId: '开始提名',
    }])
  } finally {
    await runtime.close()
  }
})

test('杂耍艺人窗口通过 botc_guess 一次提交猜测并透传 rule.guess', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, {
    id: 'juggler-2', actor: 2, expiresAt: Date.now() + 30_000, input: 'guess', visibility: 'public', maxGuesses: 5,
    guessSeats: ['2', '3'], guessRoles: ['3_61'],
    candidates: [
      { id: '提交猜测', label: '提交猜测' },
      { id: '2', label: '2 号位' },
      { id: '3', label: '3 号位' },
      { id: '3_61', label: '杂耍艺人' },
    ],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_guess', args: { guesses: [{ seat: 2, roleId: '3_61' }] } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(requests[0]?.tools?.map(tool => tool.name).sort(), ['botc_guess', 'botc_view'])
    assert.deepEqual(player.commands.map(command => command.action), [{
      type: 'rule.guess', windowId: 'juggler-2', guesses: [{ seat: 2, roleId: '3_61' }],
    }])
    assert.match(JSON.stringify(requests[0]?.messages), /3_61/)
  } finally {
    await runtime.close()
  }
})

test('杂耍艺人显式零组与明确跳过分开：空数组提交 rule.guess，跳过提交 rule.choose', { timeout: 5000 }, async () => {
  const window: RuleWindow = {
    id: 'juggler-2', actor: 2, expiresAt: Date.now() + 30_000, input: 'guess', visibility: 'public', maxGuesses: 5,
    guessSeats: ['2'], guessRoles: ['3_61'],
    candidates: [
      { id: '提交猜测', label: '提交猜测' }, { id: '跳过', label: '跳过' },
      { id: '2', label: '2 号位' }, { id: '3_61', label: '杂耍艺人' },
    ],
  }
  const zero = fakeRoom(2, { ...window, visibility: 'private', candidates: window.candidates.map(candidate =>
    candidate.id === '跳过' ? { ...candidate, label: '跳过（不公开猜测、不使用能力）' } : candidate) })
  const skip = fakeRoom(2, { ...window })
  const zeroRequests: GenerateOptions[] = []
  const skipRequests: GenerateOptions[] = []
  const zeroRuntime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    zeroRequests.push(options)
    return { name: 'botc_guess', args: { guesses: [] } }
  }) })
  const skipRuntime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    skipRequests.push(options)
    return [
      ...['2', '3_61', '提交猜测'].map(candidateId => ({ name: 'botc_choose', args: { candidateId } })),
      { name: 'botc_choose', args: { candidateId: '跳过' } },
    ]
  }) })
  try {
    const zeroActor = zeroRuntime.bind({ port: zero.port })
    await zeroActor.poll()
    await zeroActor.whenIdle()
    assert.deepEqual(zero.commands.map(command => command.action), [{
      type: 'rule.guess', windowId: 'juggler-2', guesses: [],
    }])
    const zeroText = JSON.stringify(zeroRequests[0]?.messages)
    assert.match(zeroText, /提交零组猜测，不等于跳过/)
    assert.match(zeroText, /私下猜测窗口/)
    assert.doesNotMatch(zeroText, /公开猜测|提交猜测/)

    const skipActor = skipRuntime.bind({ port: skip.port })
    await skipActor.poll()
    await skipActor.whenIdle()
    assert.deepEqual(skip.commands.map(command => command.action), [{
      type: 'rule.choose', windowId: 'juggler-2', candidateId: '跳过',
    }])
    assert.deepEqual(skipRequests[0]?.tools?.map(tool => tool.name).sort(),
      ['botc_choose', 'botc_guess', 'botc_view'])
    assert.match(JSON.stringify(skipRequests[0]?.messages), /不使用能力/)
  } finally {
    await zeroRuntime.close()
    await skipRuntime.close()
  }
})

test('投票输入把当前轮 A/B 陈述单列，不混入旧轮陈述，缺失时明确标记', { timeout: 5000 }, async () => {
  const player = fakeRoom(3, { id: 'confirm-3', actor: 3, expiresAt: Date.now() + 30_000,
    intent: 'ballot-confirm', ballotId: 'b-new', candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] })
  player.setProjection({
    cursor: 8,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'nomination', data: { actor: 1, target: 2, ballotId: 'b-old' } } },
      { cursor: 3, data: { type: 'rule.effect', kind: 'nomination-reason', data: { actor: 1, target: 2, text: '旧理由', ballotId: 'b-old' } } },
      { cursor: 4, data: { type: 'rule.effect', kind: 'nomination-response', data: { actor: 2, target: 1, text: '旧回应', ballotId: 'b-old' } } },
      { cursor: 5, data: { type: 'rule.effect', kind: 'ballot-result', data: { player: 2, votes: 1, ballotId: 'b-old' } } },
      { cursor: 6, data: { type: 'rule.effect', kind: 'nomination', data: { actor: 2, target: 3, ballotId: 'b-new' } } },
      { cursor: 7, data: { type: 'rule.effect', kind: 'nomination-reason', data: { actor: 2, target: 3, text: '新理由', ballotId: 'b-new' } } },
      { cursor: 8, data: { type: 'rule.effect', kind: 'nomination-response', data: { actor: 3, target: 2, text: '新回应', ballotId: 'b-new' } } },
    ],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '反对' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const input = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const payload = JSON.parse(input.slice(input.indexOf('\n{') + 1)) as { currentStatements: string[]; currentStatementsStatus: string }
    assert.equal(payload.currentStatementsStatus, 'matched-ballotId')
    assert.equal(payload.currentStatements.length, 2)
    assert.match(payload.currentStatements.join('\n'), /新理由/)
    assert.match(payload.currentStatements.join('\n'), /新回应/)
    assert.doesNotMatch(payload.currentStatements.join('\n'), /旧理由|旧回应/)
  } finally {
    await runtime.close()
  }
})

test('投票输入在当前轮陈述缺失时明确标记，不把空列表伪装成双方空白', { timeout: 5000 }, async () => {
  const player = fakeRoom(3, { id: 'confirm-3', actor: 3, expiresAt: Date.now() + 30_000,
    intent: 'ballot-confirm', ballotId: 'b-new', candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] })
  player.setProjection({
    cursor: 1,
    events: [{ cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } }],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '反对' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const input = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const payload = JSON.parse(input.slice(input.indexOf('\n{') + 1)) as { currentStatements: string[]; currentStatementsStatus: string }
    assert.equal(payload.currentStatementsStatus, 'missing')
    assert.match(payload.currentStatements.join('\n'), /missing:nomination-reason/)
    assert.match(payload.currentStatements.join('\n'), /missing:nomination-response/)
  } finally {
    await runtime.close()
  }
})

test('旧数据同一轮多条无 ballotId 陈述无法区分时不混入，明确标记未知当前陈述', { timeout: 5000 }, async () => {
  const player = fakeRoom(3, { id: 'confirm-3', actor: 3, expiresAt: Date.now() + 30_000,
    intent: 'ballot-confirm', ballotId: 'b-new', candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] })
  player.setProjection({
    cursor: 6,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'nomination-reason', data: { actor: 1, target: 2, text: '第一轮理由' } } },
      { cursor: 3, data: { type: 'rule.effect', kind: 'nomination-response', data: { actor: 2, target: 1, text: '第一轮回应' } } },
      { cursor: 4, data: { type: 'rule.effect', kind: 'nomination-reason', data: { actor: 2, target: 3, text: '第二轮理由' } } },
      { cursor: 5, data: { type: 'rule.effect', kind: 'nomination-response', data: { actor: 3, target: 2, text: '第二轮回应' } } },
      { cursor: 6, data: { type: 'rule.effect', kind: 'ballot-opened', data: { player: 3, ballotId: 'b-new' } } },
    ],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '反对' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const input = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const payload = JSON.parse(input.slice(input.indexOf('\n{') + 1)) as { currentStatements: string[]; currentStatementsStatus: string }
    assert.equal(payload.currentStatementsStatus, 'unknown')
    assert.equal(payload.currentStatements.length, 1)
    assert.match(payload.currentStatements[0]!, /无法确认本轮陈述/)
    assert.doesNotMatch(payload.currentStatements.join('\n'), /第一轮|第二轮/)
  } finally {
    await runtime.close()
  }
})

test('两次策略输入直接使用本席材料和 SeatMaterials.perceivedAlignment，不回扫真实身份事件', { timeout: 5000 }, async () => {
  const book = {
    format: 'table-book/1' as const, scriptName: '合成剧本', rulesVersion: 'fixture/1',
    publicRules: ['公开规则'], winConditions: ['公开胜负'],
    roleCards: [
      { id: 'demon', name: '恶魔甲', team: '恶魔', ability: '恶魔技能' },
      { id: 'townsfolk', name: '镇民甲', team: '镇民', ability: '首夜得到一条信息。' },
      { id: 'minion', name: '爪牙甲', team: '爪牙', ability: '爪牙技能' },
    ],
  }
  const player = fakeRoom(2, playerWindow())
  player.setMaterials({
    book, identity: { roleId: 'demon', name: '恶魔甲', ability: '恶魔技能' },
    strategy: playerStrategy,
    perceivedAlignment: 'evil',
    openingKnowledge: [{ ref: 'r:1', kind: 'evil-team', data: { minions: [3] }, note: '开局得知' }],
  })
  // 即使旧事件里写着善良，策略仍以服务端下发的本席材料感知阵营为准；不向 worker 暴露或扫描真实身份。
  player.setProjection({
    cursor: 1, events: [{ cursor: 1, data: { type: 'rule.effect', kind: 'identity',
      data: { player: 2, roleId: 'townsfolk', name: '镇民甲', alignment: 'good' } } }],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_choose', args: { candidateId: 'valid' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.match(JSON.stringify(requests[0]?.messages), /你处在恶魔一侧/)
    assert.match(JSON.stringify(requests[0]?.messages), /已知队友/)
    assert.doesNotMatch(JSON.stringify(requests[0]?.messages), /善良一侧/)
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.choose', windowId: 'player-window', candidateId: 'valid',
    }])
  } finally {
    await runtime.close()
  }
})

test('发言机会也携带材料策略；公开会话输入包含 day 与社交选项', { timeout: 5000 }, async () => {
  const book = {
    format: 'table-book/1' as const, scriptName: '合成剧本', rulesVersion: 'fixture/1',
    publicRules: ['公开规则'], winConditions: ['公开胜负'],
    roleCards: [
      { id: 'townsfolk', name: '镇民甲', team: '镇民', ability: '首夜得到一条信息。' },
    ],
  }
  const player = fakeRoom(2)
  player.setMaterials({
    book, identity: { roleId: 'townsfolk', name: '镇民甲', ability: '首夜得到一条信息。' },
    strategy: playerStrategy,
    perceivedAlignment: 'good',
  })
  player.setDay({
    day: 1, stage: 'free', publicStartsAt: Date.now() - 60_000, discussionEndsAt: Date.now() + 120_000, nominationsEndsAt: Date.now() + 120_000, remainingNominators: [1, 2], pendingExecution: null,
  })
  player.setConversation({
    id: 'free-1', expiresAt: Date.now() + 30_000, actions: [{ type: 'chat.public' }],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_chat', args: { choice: 'chat.public', text: '公开发言' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const text = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    assert.match(text, /善良一侧/)
    assert.match(text, /只在首夜提供信息/)
    assert.match(text, /"stage":"free"/)
    assert.match(text, /"discussionEndsAt":/)
    assert.deepEqual(player.social.map(({ action }) => action), [{ type: 'chat.public', text: '公开发言' }])
  } finally {
    await runtime.close()
  }
})


test('阶段准备可正向和撤回，跳过当前轮询与准备分开，合法私信只在下一合法窗口增量送达且不打断会话', { timeout: 8000 }, async () => {
  const now = Date.now()
  const requests: GenerateOptions[] = []
  let intent: 'ready' | 'withdraw' | 'skip' = 'ready'
  const messages: TableEvent[] = [{ kind: 'chat.private', from: 1, to: 2, at: 1, text: '先听听你的结论。' }]
  let conversation: AgentConversationOpportunity | undefined = {
    id: 'private-ready', expiresAt: now + 30_000,
    actions: [{ type: 'chat.private', seat: 1 }, { type: 'chat.ready', stage: 'private', ready: true }],
  }
  const sent: AgentConversationCommand[] = []
  const port: RoomAgentPort = {
    viewer: 2,
    async read() {
      return {
        rule: { viewer: 2, epoch: 1, cursor: 0, events: [], windows: [] },
        messages,
        day: {
          day: 1, stage: 'private', publicStartsAt: now + 60_000, discussionEndsAt: now + 120_000,
          nominationsEndsAt: now + 120_000, remainingNominators: [1, 2], pendingExecution: null,
        },
        ...(conversation ? { conversation } : {}),
      }
    },
    async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
    async submitConversation(command) { sent.push(command); return { ok: true, requestId: command.requestId, replayed: false } },
  }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      if (intent === 'ready') return { name: 'botc_chat', args: { choice: 'chat.ready:true' } }
      if (intent === 'withdraw') return { name: 'botc_chat', args: { choice: 'chat.ready:false' } }
      return { name: 'botc_chat', args: { choice: 'speech.skip' } }
    }),
  })
  try {
    const actor = runtime.bind({ port })
    const sessionId = actor.sessionId
    await actor.poll(); await actor.whenIdle()
    assert.equal(requests.length, 1)
    const first = userText(requests[0]!).split('\n')[0]!
    assert.match(first, /chat\.ready:true/)
    assert.match(first, /本席再次发言会自动撤回准备，收到来信不会撤回/)
    assert.match(first, /本席沉默或本轮没有发言都不等于准备好/)
    assert.equal(first.includes('chat.end'), false)
    assert.deepEqual(sent.map(command => command.action), [{ type: 'chat.ready', stage: 'private', ready: true }])

    // 合法私信已进入本席记录，但没有新机会时不额外唤醒模型；原 DSH 会话仍保持。
    messages.push({ kind: 'chat.private', from: 1, to: 2, at: 2, text: '我补充一条新事实：昨晚我用了技能。' })
    conversation = undefined
    await actor.poll(); await actor.whenIdle()
    assert.equal(requests.length, 1, '收到合法私信不强制逐条唤醒')
    assert.equal(actor.sessionId, sessionId)

    // 下一次合法窗口才看到新增私信；之前已送过的旧消息不重贴，可撤回原来的准备。
    intent = 'withdraw'
    conversation = {
      id: 'private-reply', expiresAt: now + 30_000,
      actions: [{ type: 'chat.private', seat: 1 }, { type: 'chat.ready', stage: 'private', ready: false }],
    }
    await actor.poll(); await actor.whenIdle()
    assert.equal(requests.length, 2)
    assert.equal(actor.sessionId, sessionId)
    const latestUser = userText(requests[1]!)
    assert.match(latestUser, /我补充一条新事实/)
    assert.equal(latestUser.includes('先听听你的结论。'), false, '旧消息不重复追加')
    assert.match(latestUser, /chat\.ready:false/)
    assert.deepEqual(sent.map(command => command.action), [
      { type: 'chat.ready', stage: 'private', ready: true },
      { type: 'chat.ready', stage: 'private', ready: false },
    ])

    // 公聊轮询跳过只结束本次机会，不提交准备动作。
    intent = 'skip'
    conversation = { id: 'poll-skip', expiresAt: now + 30_000, actions: [{ type: 'chat.public' }, { type: 'speech.skip' }] }
    await actor.poll(); await actor.whenIdle()
    assert.equal(requests.length, 3)
    assert.match(userText(requests[2]!), /跳过本次公聊轮询发言/)
    assert.match(userText(requests[2]!), /不影响后面的自由公聊/)
    assert.equal(userText(requests[2]!).includes('chat.ready'), false)
    assert.deepEqual(sent.at(-1)?.action, { type: 'speech.skip' })
    assert.equal(sent.length, 3)
  } finally {
    await runtime.close()
  }
})

test('对话机会提示优先回话再结束私聊、公聊不重复已在公屏问过的问题，不增加任何权限或强迫行动', { timeout: 5000 }, async () => {
  const book = {
    format: 'table-book/1' as const, scriptName: '合成剧本', rulesVersion: 'fixture/1',
    publicRules: ['公开规则'], winConditions: ['公开胜负'],
    roleCards: [{ id: 'townsfolk', name: '镇民甲', team: '镇民', ability: '首夜得到一条信息。' }],
  }
  const requests: GenerateOptions[] = []
  const room = fakeRoom(2)
  room.setMaterials({
    book, identity: { roleId: 'townsfolk', name: '镇民甲', ability: '首夜得到一条信息。' },
    perceivedAlignment: 'good',
  })
  room.setMessages([
    { kind: 'chat.private', from: 3, to: 2, at: 1, text: '你昨天的声称依据是什么？' },
  ])
  room.setDay({
    day: 1, stage: 'private', publicStartsAt: Date.now() + 60_000, discussionEndsAt: Date.now() + 120_000,
    nominationsEndsAt: Date.now() + 120_000, remainingNominators: [1, 2, 3], pendingExecution: null,
  })
  room.setConversation({
    id: 'private-2', expiresAt: Date.now() + 30_000,
    actions: [{ type: 'chat.private', seat: 3 }, { type: 'chat.private', seat: 1 }, { type: 'chat.ready', stage: 'private', ready: true }],
  })
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_chat', args: { choice: 'chat.ready:true' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: room.port })
    await actor.poll()
    await actor.whenIdle()
    const privateText = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    assert.match(privateText, /有人向你提了具体问题或正在等你回话时，先答复对方再决定是否准备进入下一阶段/)
    assert.match(privateText, /chat\.ready:true/)
    assert.match(privateText, /本席再次发言会自动撤回准备，收到来信不会撤回/)
    // 仍是模型自主选择：提示不改变工具集合，不代选，不阻止合法准备。
    assert.deepEqual(requests[0]?.tools?.map(tool => tool.name).sort(), ['botc_chat', 'botc_view'])
    assert.deepEqual(room.social.map(({ action }) => action), [{ type: 'chat.ready', stage: 'private', ready: true }])

    const free = fakeRoom(2)
    free.setMaterials({
      book, identity: { roleId: 'townsfolk', name: '镇民甲', ability: '首夜得到一条信息。' },
      perceivedAlignment: 'good',
    })
    free.setMessages([
      { kind: 'chat.public', from: 4, at: 1, text: '5号，你的范围是技能直接给的还是推出来的？' },
    ])
    free.setDay({
      day: 1, stage: 'free', publicStartsAt: Date.now() - 60_000, discussionEndsAt: Date.now() + 120_000,
      nominationsEndsAt: Date.now() + 120_000, remainingNominators: [1, 2], pendingExecution: null,
    })
    free.setConversation({ id: 'free-2', expiresAt: Date.now() + 30_000, actions: [{ type: 'chat.public' }, { type: 'chat.ready', stage: 'public', ready: true }] })
    const freeRequests: GenerateOptions[] = []
    const freeRuntime = await createDshRoomRuntime({
      model: 'fixture',
      adapter: new DshSyntheticAdapter(options => {
        freeRequests.push(options)
        return { name: 'botc_chat', args: { choice: 'chat.public', text: '我要补充一个别人没问的角度。' } }
      }),
    })
    try {
      const actor2 = freeRuntime.bind({ port: free.port })
      await actor2.poll()
      await actor2.whenIdle()
      const freeText = freeRequests[0]!.messages.flatMap(message => message.content)
        .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      assert.match(freeText, /同一问题已经有其他席位在公屏问过时，不要重复提问/)
      assert.match(freeText, /可以追问还没答清楚的部分/)
      assert.deepEqual(freeRequests[0]?.tools?.map(tool => tool.name).sort(), ['botc_chat', 'botc_view'])
      assert.deepEqual(free.social.map(({ action }) => action), [{ type: 'chat.public', text: '我要补充一个别人没问的角度。' }])
    } finally {
      await freeRuntime.close()
    }
  } finally {
    await runtime.close()
  }
})

test('同决策无结果只短补问，合法回执后立即推进且不再补问', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, playerWindow())
  const requests: GenerateOptions[] = []
  class RetryAdapter extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) {
      requests.push(options)
      return super.stream(options)
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new RetryAdapter(() => {
    // 第一次只写文字不调工具；收到同窗口补问后提交合法动作。
    if (requests.length === 1) return undefined
    return { name: 'botc_choose', args: { candidateId: 'valid' } }
  }) })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port: player.port, onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    // 第 1 次无工具；第 2 次补问提交工具；第 3 次只是工具结果回传，不再补问模型。
    assert.equal(requests.length, 3)
    assert.ok(requests[2]!.messages.some(message => message.role === 'tool'))
    assert.equal(player.commands.length, 1)
    assert.deepEqual(player.failed, [])
    assert.ok(traces.some(event => event.event === 'decision_retry' && event.attempt === 2))
    // 同一请求 ID 贯穿本次决策，合法提交后不再重复请求模型。
    assert.equal(new Set(traces.map(event => event.decisionId)).size, 1)
  } finally {
    await runtime.close()
  }
})

test('重试耗尽只报告本窗口未提交，不代选也不伪装成主动跳过', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, playerWindow())
  const requests: GenerateOptions[] = []
  class RecordingAdapter extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) {
      requests.push(options)
      return super.stream(options)
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new RecordingAdapter(() => undefined) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 3)
    assert.deepEqual(player.commands, [])
    assert.deepEqual(player.social, [])
    assert.deepEqual(player.failed, ['player-window'])
  } finally {
    await runtime.close()
  }
})

test('窗口过期后耗尽重试不再报告未提交', { timeout: 5000 }, async () => {
  let now = Date.now()
  const window: RuleWindow = { id: 'short-window', actor: 2, expiresAt: now + 60_000, candidates: [{ id: 'valid', label: '合法选项' }] }
  const player = fakeRoom(2, window)
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(() => undefined, ) })
  try {
    const actor = runtime.bind({ port: player.port, now: () => { const value = now; now += 40_000; return value } })
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(player.failed, [])
  } finally {
    await runtime.close()
  }
})

test('可重试拒绝仍在有效窗口补问一次，过期或换窗拒绝不再补问或报告未提交', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, playerWindow())
  const originalSubmit = player.port.submit
  let calls = 0
  player.port.submit = async command => {
    if (++calls === 1) {
      player.commands.push(command)
      return { ok: false, requestId: command.requestId, code: 'NOT_ALLOWED' }
    }
    return originalSubmit(command)
  }
  const requests: GenerateOptions[] = []
  class RecordingAdapter extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) {
      requests.push(options)
      return super.stream(options)
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new RecordingAdapter(() => (
    { name: 'botc_choose', args: { candidateId: 'valid' } }
  )) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(player.commands.length, 2)
    assert.ok(requests.some(request => JSON.stringify(request.messages).includes('服务端未接受')))
    assert.deepEqual(player.failed, [])
  } finally {
    await runtime.close()
  }
  // 明确过期拒绝：不改写或不提交，也不调用未提交入口。
  const expired = fakeRoom(2, playerWindow())
  expired.port.submit = async command => {
    expired.commands.push(command)
    return { ok: false, requestId: command.requestId, code: 'EXPIRED' }
  }
  const runtime2 = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(() => (
    { name: 'botc_choose', args: { candidateId: 'valid' } }
  )) })
  try {
    const actor = runtime2.bind({ port: expired.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(expired.commands.length, 1)
    assert.deepEqual(expired.failed, [])
  } finally {
    await runtime2.close()
  }
})

test('提交后回执丢失不补问也不报告未提交，权威窗口未覆盖', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, playerWindow())
  player.port.submit = async command => {
    player.commands.push(command)
    throw new Error('连接中断')
  }
  const requests: GenerateOptions[] = []
  class RecordingAdapter extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) {
      requests.push(options)
      return super.stream(options)
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new RecordingAdapter(() => (
    { name: 'botc_choose', args: { candidateId: 'valid' } }
  )) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(player.commands.length, 1)
    assert.deepEqual(player.failed, [])
    // 第一次模型请求发出工具；第二次仅是工具错误回传，不再补问。
    assert.equal(requests.length, 2)
    assert.equal(requests.some(request => JSON.stringify(request.messages).includes('上一次没有提交有效结果')), false)
  } finally {
    await runtime.close()
  }
})

test('120秒窗口内模型早报错仍有限重试并报告未提交，报告后窗口立即推进', { timeout: 5000 }, async () => {
  let clock = 10_000
  const waits: number[] = []
  const startedAt = clock
  const expiresAt = startedAt + 120_000
  const player = fakeRoom(2, { id: 'long-window', actor: 2, expiresAt, candidates: [{ id: 'valid', label: '合法选项' }] })
  let advanced = false
  const baseRead = player.port.read.bind(player.port)
  player.port.read = async signal => {
    const snapshot = await baseRead(signal)
    if (!snapshot || !advanced) return snapshot
    // 房间按未提交结算后原窗口立即消失。
    return { ...snapshot, rule: { ...snapshot.rule, windows: [] } }
  }
  player.port.failDecision = async command => {
    player.failed.push(command.windowId)
    advanced = true
    return { ok: true, requestId: command.requestId, replayed: false }
  }
  let requests = 0
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(() => {
      requests += 1
      throw new LlmError('合成连接失败', 'TRANSPORT')
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port, now: () => clock,
      retryWait: async ms => { waits.push(ms); clock += ms } })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests, 3, '有界重试 3 次，不会等满 120 秒')
    assert.deepEqual(player.commands, [], '未代选或代投')
    assert.deepEqual(player.failed, ['long-window'], '耗尽后只报告本窗口未提交')
    assert.equal(await player.port.read().then(snapshot => snapshot!.rule.windows.length), 0, '服务端处理后窗口立即消失')
    assert.deepEqual(waits, [1000, 2000])
    assert.equal(clock - startedAt, 3_000)
  } finally {
    await runtime.close()
  }
})

test('模型首次报错后同窗重试成功即提交，不再报告未提交', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, { id: 'long-window', actor: 2, expiresAt: 130_000, candidates: [{ id: 'valid', label: '合法选项' }] })
  let requests = 0
  let clock = 10_000
  const waits: number[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(() => {
      requests += 1
      if (requests === 1) throw new LlmError('合成连接失败', 'TRANSPORT')
      return { name: 'botc_choose', args: { candidateId: 'valid' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port, now: () => clock,
      retryWait: async ms => { waits.push(ms); clock += ms } })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(player.commands.length, 1)
    assert.deepEqual(player.failed, [])
    assert.equal(requests, 2)
    assert.deepEqual(waits, [1000])
  } finally {
    await runtime.close()
  }
})

test('艺术家私下问答窗口用 botc_speak 提交私有问题，提示不冒充公开陈述且不混入公开历史', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, {
    id: 'private-text-1', actor: 2, expiresAt: Date.now() + 30_000,
    input: 'speak', visibility: 'private', maxLength: 300,
    prompt: '私下询问说书人一个是否问题。',
    candidates: [{ id: '跳过', label: '跳过' }],
  } as unknown as RuleWindow)
  player.setProjection({
    cursor: 2,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'privateQuestion',
        data: '请私下提出一个是非问题，由主持确认问题是否有效。' } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'artistAnswer', data: '是' } },
    ],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_speak', args: { text: '恶魔是否在奇数号位？' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1)
    const request = requests[0]!
    assert.ok(request.tools?.some(tool => tool.name === 'botc_speak'))
    assert.ok(request.tools?.some(tool => tool.name === 'botc_choose'))
    const speakTool = request.tools?.find(tool => tool.name === 'botc_speak')
    assert.match(speakTool?.description ?? '', /私下技能文本/)
    const text = request.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    assert.match(text, /私下文本/)
    assert.match(text, /不是公开陈述/)
    assert.match(text, /不要用普通聊天代替/)
    assert.match(text, /privateQuestion/)
    assert.match(text, /请私下提出一个是非问题/)
    assert.match(text, /artistAnswer/)
    assert.match(text, /"input":"speak"/)
    assert.match(text, /"visibility":"private"/)
    assert.doesNotMatch(text, /publicVoteHistory|publicDialogue|currentStatements/)
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.speak', windowId: 'private-text-1', text: '恶魔是否在奇数号位？',
    }])
    assert.deepEqual(player.social, [])
  } finally {
    await runtime.close()
  }
})

test('提名陈述窗口暴露 botc_speak，跳过走 rule.choose 明确候选，不把陈述当公聊', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, { id: 'reason-1', actor: 2, expiresAt: Date.now() + 30_000, intent: 'nomination-reason', input: 'speak',
    ballotId: 'b-1', candidates: [{ id: '跳过陈述', label: '跳过陈述' }] })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_speak', args: { text: '他昨晚的站位前后矛盾。' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1)
    assert.ok(requests[0]?.tools?.some(tool => tool.name === 'botc_speak'))
    assert.ok(requests[0]?.tools?.some(tool => tool.name === 'botc_choose'))
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.speak', windowId: 'reason-1', text: '他昨晚的站位前后矛盾。',
    }])
    assert.deepEqual(player.social, [], '陈述不提交为公聊')
  } finally {
    await runtime.close()
  }
})

test('陈述窗口选明确跳过候选沿用 rule.choose，其他席并行互不影响', { timeout: 5000 }, async () => {
  const first = fakeRoom(2, { id: 'reason-2', actor: 2, expiresAt: Date.now() + 30_000, intent: 'nomination-reason', input: 'speak',
    ballotId: 'b-1', candidates: [{ id: '跳过陈述', label: '跳过陈述' }] })
  const second = fakeRoom(3, { id: 'ballot-3', actor: 3, expiresAt: Date.now() + 30_000, intent: 'ballot-intent',
    ballotId: 'b-1', candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] })
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options =>
    options.tools?.some(tool => tool.name === 'botc_speak')
      ? { name: 'botc_choose', args: { candidateId: '跳过陈述' } }
      : { name: 'botc_choose', args: { candidateId: '反对' } }) })
  try {
    const actorA = runtime.bind({ port: first.port })
    const actorB = runtime.bind({ port: second.port })
    await Promise.all([actorA.poll(), actorB.poll()])
    await Promise.all([actorA.whenIdle(), actorB.whenIdle()])
    assert.deepEqual(first.commands.map(({ action }) => action), [{
      type: 'rule.choose', windowId: 'reason-2', candidateId: '跳过陈述',
    }])
    assert.deepEqual(second.commands.map(({ action }) => action), [{
      type: 'rule.choose', windowId: 'ballot-3', candidateId: '反对',
    }])
  } finally {
    await runtime.close()
  }
})

test('投票窗口提示只投/不投，附带本席可见的公开投票与跳过记录，且不暴露隐藏理由', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, { id: 'ballot-2', actor: 2, expiresAt: Date.now() + 30_000, intent: 'ballot-intent',
    ballotId: 'b-7', candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '本次不投' }] })
  player.setMessages([
    { kind: 'chat.public', from: 1, at: 10, text: '我认为应当投票。' },
    { kind: 'nomination.skip', at: 11, day: 1, seat: 4 },
  ])
  player.setProjection({
    cursor: 3,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'nomination', data: { actor: 1, target: 2 } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'ballot-opened', data: { player: 2 } } },
      { cursor: 3, data: { type: 'rule.effect', kind: 'ballot-result', data: { player: 2, votes: 3 } } },
    ],
  })
  const requests: GenerateOptions[] = []
  const developer: import('../../../packages/contracts/src/developer.ts').DeveloperEvent[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '反对', reason: '本机开发者可见的简短说明' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port, onDeveloperEvent: event => developer.push(event) })
    await actor.poll()
    await actor.whenIdle()
    const text = JSON.stringify(requests[0]?.messages)
    assert.match(text, /提交本次提名的真实表决意向/)
    assert.match(text, /“反对”是主动反对本次提名，不消耗死票/)
    assert.match(text, /不是已经计票/)
    assert.match(text, /只需提交一次即可结束本窗口，不用再次确认或重复提交/)
    assert.match(text, /只以服务端当前输入与公开记录为准/)
    assert.match(text, /不要自行推算或宣称通过/)
    assert.match(text, /没有全局放弃投票/)
    assert.match(text, /publicVoteHistory/)
    assert.match(text, /nomination/)
    assert.match(text, /ballot-result/)
    assert.match(text, /nomination\.skip/)
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.choose', windowId: 'ballot-2', candidateId: '反对',
    }], '界面显示本次不投时仍提交真实候选 ID 反对，理由不随命令发服务器')
    // 只提交交付给服务器的动作字段，没有 reason。
    assert.equal('reason' in (player.commands[0]!.action as object), false)
    assert.ok(developer.some(event => event.event === 'decision_reason' &&
      event.content?.text === '本机开发者可见的简短说明'))
  } finally {
    await runtime.close()
  }
})

test('同席发言窗口优先于投票，投票不打断进行中的发言机会', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, { id: 'ballot-2', actor: 2, expiresAt: Date.now() + 30_000, intent: 'ballot-intent',
    ballotId: 'b-1', candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] })
  player.setConversation({
    id: 'speech-2', expiresAt: Date.now() + 30_000, actions: [{ type: 'chat.public' }, { type: 'speech.skip' }],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    if (options.tools?.some(tool => tool.name === 'botc_chat')) {
      return { name: 'botc_chat', args: { choice: 'chat.public', text: '我先说。' } }
    }
    return { name: 'botc_choose', args: { candidateId: '赞成' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1)
    assert.ok(requests[0]?.tools?.some(tool => tool.name === 'botc_chat'))
    assert.deepEqual(player.social.map(({ action }) => action), [{ type: 'chat.public', text: '我先说。' }])
    assert.deepEqual(player.commands, [], '发言先完成，投票独立后做')
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.choose', windowId: 'ballot-2', candidateId: '赞成',
    }])
  } finally {
    await runtime.close()
  }
})

test('实际提名理由/回应正文与公开早投结果进入下一席模型，而不只放事件名', { timeout: 5000 }, async () => {
  const player = fakeRoom(3, { id: 'ballot-3', actor: 3, expiresAt: Date.now() + 30_000, intent: 'ballot-confirm',
    ballotId: 'b-9', candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] })
  player.setProjection({
    cursor: 5,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'nomination-reason',
        data: { actor: 1, target: 2, text: '他发言里有破绽。' } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'nomination-response',
        data: { actor: 2, target: 1, text: '我昨晚确实在房间。' } } },
      { cursor: 3, data: { type: 'rule.effect', kind: 'ballot-intent',
        data: { actor: 2, ballotId: 'b-9', choice: '赞成' } } },
      { cursor: 4, data: { type: 'rule.effect', kind: 'ballot-confirm',
        data: { actor: 2, ballotId: 'b-9', choice: '赞成' } } },
      { cursor: 5, data: { type: 'rule.effect', kind: 'ballot-result',
        data: { player: 2, votes: 4 } } },
    ],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '赞成' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const inputText = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const payload = JSON.parse(inputText.slice(inputText.indexOf('\n{') + 1)) as {
      publicVoteHistory: string[]
    }
    assert.ok(payload.publicVoteHistory.some(item => item.includes('他发言里有破绽。')))
    assert.ok(payload.publicVoteHistory.some(item => item.includes('我昨晚确实在房间。')))
    assert.ok(payload.publicVoteHistory.some(item => item.startsWith('ballot-intent:')))
    assert.ok(payload.publicVoteHistory.some(item => item.startsWith('ballot-confirm:')))
    assert.ok(payload.publicVoteHistory.some(item => item.includes('"votes":4')))
    const parsed = JSON.parse(inputText.slice(inputText.indexOf('\n{') + 1)) as {
      nomination?: { latestBallot?: { votes?: number } }; currentStatements?: string[]
      ballot?: { phase?: string; ballotId?: string }
    }
    assert.equal(parsed.nomination?.latestBallot?.votes, 4)
    assert.ok(Array.isArray((parsed as { publicDialogue?: string[] }).publicDialogue))
    assert.ok(((parsed as { publicDialogue?: string[] }).publicDialogue ?? []).length <= 12)
    assert.equal('evidence' in parsed, false, '投票直接使用已筛选公开记录')
    assert.deepEqual(parsed.currentStatements?.map(item => item.split(':')[0]), ['nomination-reason', 'nomination-response'])
  } finally {
    await runtime.close()
  }
})

test('陈述窗未发送时通过刷新拿最新公开陈述与早投结果；文本输入窗也能用 botc_speak', { timeout: 5000 }, async () => {
  const player = fakeRoom(4, { id: 'response-4', actor: 4, expiresAt: Date.now() + 30_000,
    intent: 'nomination-response', input: 'speak', candidates: [{ id: '跳过', label: '跳过' }] })
  let refreshed = false
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    const text = JSON.stringify(options.messages)
    if (text.includes('最新公开陈述')) return { name: 'botc_speak', args: { text: '这是回应。' } }
    if (!options.tools?.some(tool => tool.name === 'botc_view')) {
      return { name: 'botc_speak', args: { text: '这是回应。' } }
    }
    if (!refreshed) {
      refreshed = true
      player.setProjection({ cursor: 3, events: [
        { cursor: 1, data: { type: 'rule.effect', kind: 'nomination-reason',
          data: { actor: 1, target: 4, text: '最新公开陈述' } } },
        { cursor: 2, data: { type: 'rule.effect', kind: 'ballot-intent',
          data: { actor: 2, ballotId: 'b-1', choice: '赞成' } } },
        { cursor: 3, data: { type: 'rule.effect', kind: 'ballot-result',
          data: { player: 4, votes: 1 } } },
      ] })
      return { name: 'botc_view', args: {} }
    }
    return { name: 'botc_speak', args: { text: '这是回应。' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.ok(refreshed)
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.speak', windowId: 'response-4', text: '这是回应。',
    }])
  } finally {
    await runtime.close()
  }
})

test('超过20条公聊时仍完整送达当日提名、十席公开跳过、当前ballotId的A/B陈述与早投确认', { timeout: 5000 }, async () => {
  const player = fakeRoom(3, { id: 'confirm-3', actor: 3, expiresAt: Date.now() + 30_000, intent: 'ballot-confirm',
    ballotId: 'b-42', candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] })
  const chats: TableEvent[] = Array.from({ length: 30 }, (_, index): TableEvent => ({
    kind: 'chat.public', from: 1 + (index % 10), at: 100 + index, text: `公聊 ${index}`,
  }))
  const skips: TableEvent[] = Array.from({ length: 10 }, (_, index): TableEvent => ({
    kind: 'nomination.skip', at: 10 + index, day: 1, seat: index + 1,
  }))
  player.setMessages([
    ...chats,
    ...skips,
    { kind: 'nomination.unsubmitted', at: 25, day: 1, seat: 10, phase: 'reason' },
  ])
  player.setProjection({
    cursor: 18,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'nomination', data: { actor: 1, target: 2 } } },
      { cursor: 3, data: { type: 'rule.effect', kind: 'nomination-reason',
        data: { actor: 1, target: 2, text: 'A的理由被很多公聊盖住也不能丢。' } } },
      { cursor: 4, data: { type: 'rule.effect', kind: 'nomination-response',
        data: { actor: 2, target: 1, text: 'B的回应也不能丢。' } } },
      { cursor: 5, data: { type: 'rule.effect', kind: 'ballot-opened', data: { player: 2, ballotId: 'b-42' } } },
      { cursor: 6, data: { type: 'rule.effect', kind: 'ballot-intent',
        data: { ballotId: 'b-42', seat: 2, target: 2, choice: '赞成' } } },
      { cursor: 7, data: { type: 'rule.effect', kind: 'ballot-confirm',
        data: { ballotId: 'b-42', seat: 2, target: 2, choice: '反对', status: 'chosen' } } },
      ...Array.from({ length: 8 }, (_, index) => ({
        cursor: 8 + index,
        data: { type: 'rule.effect' as const, kind: 'nomination-unrelated', data: { note: `噪声${index}` } },
      })),
      { cursor: 16, data: { type: 'rule.effect', kind: 'ballot-intent',
        data: { ballotId: 'b-OLD', seat: 4, target: 2, choice: '赞成' } } },
      { cursor: 17, data: { type: 'rule.effect', kind: 'ballot-result',
        data: { player: 2, votes: 0, ballotId: 'b-42' } } },
      { cursor: 18, data: { type: 'rule.effect', kind: 'ballot-intent',
        data: { ballotId: 'b-42', seat: 5, target: 2, choice: '反对' } } },
    ],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '反对' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const inputText = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const payload = JSON.parse(inputText.slice(inputText.indexOf('\n{') + 1)) as {
      publicVoteHistory: string[]; publicDialogue: string[]
    }
    const history = payload.publicVoteHistory
    assert(history.some(item => item.includes('A的理由被很多公聊盖住也不能丢。')))
    assert(history.some(item => item.includes('B的回应也不能丢。')))
    assert(history.some(item => item.startsWith('ballot-intent:') && item.includes('b-42')))
    assert(history.some(item => item.startsWith('ballot-confirm:') && item.includes('b-42')))
    assert(history.some(item => item.startsWith('ballot-opened:') && item.includes('b-42')))
    assert(history.some(item => item.startsWith('ballot-result:') && item.includes('b-42')))
    for (let seat = 1; seat <= 10; seat++) {
      assert(history.some(item => item.startsWith('nomination.skip:') && item.includes(`\"seat\":${seat}`)), `缺少第${seat}席公开跳过`)
    }
    assert(history.some(item => item.startsWith('nomination.unsubmitted:')))
    assert.equal(history.some(item => item.includes('b-OLD')), false, '不混入其他 ballotId 的早投')
    assert.equal(new Set(history).size, history.length, '记录不重复')
    assert(payload.publicDialogue.length <= 12, '公聊单独有界')
    assert(payload.publicDialogue.length > 0)
    assert.equal(new Set(payload.publicDialogue).size, payload.publicDialogue.length, '公聊不重复')
    assert(payload.publicDialogue.every(item => item.startsWith('chat.public')))
    assert(!history.some(item => item.startsWith('chat.public')), '公聊不挤占规则记录')
  } finally {
    await runtime.close()
  }
})

test('最后一席普通 nomination-turn 在30条公聊下仍看到当日全部公开跳过、已完成提名与对应投票结果', { timeout: 5000 }, async () => {
  const player = fakeRoom(10, { id: 'turn-10', actor: 10, expiresAt: Date.now() + 30_000,
    intent: 'nomination-turn', candidates: [{ id: '跳过提名', label: '跳过提名' }, { id: '2', label: '2 号位' }] })
  player.setDay({ day: 2, stage: 'nomination', publicStartsAt: 0, discussionEndsAt: Date.now(), nominationsEndsAt: Date.now() + 60_000,
    remainingNominators: [10], pendingExecution: 2 })
  const chats: TableEvent[] = Array.from({ length: 30 }, (_, index): TableEvent => ({
    kind: 'chat.public', from: 1 + (index % 10), at: 200 + index, text: `噪声公聊 ${index}`,
  }))
  const skips: TableEvent[] = Array.from({ length: 9 }, (_, index): TableEvent => ({
    kind: 'nomination.skip', at: 10 + index, day: 2, seat: index + 1,
  }))
  player.setMessages([...chats, ...skips])
  player.setProjection({
    cursor: 10,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 2 } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'nomination', data: { actor: 3, target: 2 } } },
      { cursor: 3, data: { type: 'rule.effect', kind: 'nomination-reason', data: { actor: 3, target: 2, text: '理由正文' } } },
      { cursor: 4, data: { type: 'rule.effect', kind: 'nomination-response', data: { actor: 2, target: 3, text: '回应正文' } } },
      { cursor: 5, data: { type: 'rule.effect', kind: 'ballot-opened', data: { player: 2, ballotId: 'b-day2-1' } } },
      { cursor: 6, data: { type: 'rule.effect', kind: 'ballot-intent', data: { ballotId: 'b-day2-1', seat: 4, target: 2, choice: '赞成' } } },
      { cursor: 7, data: { type: 'rule.effect', kind: 'ballot-confirm', data: { ballotId: 'b-day2-1', seat: 4, target: 2, choice: '赞成', status: 'chosen' } } },
      { cursor: 8, data: { type: 'rule.effect', kind: 'ballot-result',
        data: { player: 2, votes: 6, ballotId: 'b-day2-1', threshold: 5, qualifies: true, status: 'highest' } } },
      { cursor: 9, data: { type: 'rule.effect', kind: 'nomination-reason-skipped', data: { actor: 1, target: 2 } } },
      { cursor: 10, data: { type: 'rule.effect', kind: 'nomination-response-unsubmitted', data: { actor: 2, target: 1 } } },
    ],
  })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '跳过提名' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.ok(requests[0]?.tools?.some(tool => tool.name === 'botc_choose'))
    const inputText = requests[0]!.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const payload = JSON.parse(inputText.slice(inputText.indexOf('\n{') + 1)) as {
      publicVoteHistory: string[]; publicDialogue: string[]; intent: string
    }
    assert.equal(payload.intent, 'nomination-turn')
    const history = payload.publicVoteHistory
    for (let seat = 1; seat <= 9; seat++) {
      assert(history.some(item => item.startsWith('nomination.skip:') && item.includes(`"seat":${seat}`)), `缺少第${seat}席跳过`)
    }
    assert(history.some(item => item.startsWith('nomination:') && item.includes('"actor":3') && item.includes('"target":2')))
    assert(history.some(item => item.includes('理由正文')))
    assert(history.some(item => item.includes('回应正文')))
    assert(history.some(item => item.startsWith('nomination-reason-skipped:')))
    assert(history.some(item => item.startsWith('nomination-response-unsubmitted:')))
    assert(history.some(item => item.startsWith('ballot-opened:') && item.includes('b-day2-1')))
    assert(history.some(item => item.startsWith('ballot-intent:') && item.includes('b-day2-1')))
    assert(history.some(item => item.startsWith('ballot-confirm:') && item.includes('b-day2-1')))
    assert(history.some(item => item.startsWith('ballot-result:') && item.includes('"votes":6')))
    assert.equal(new Set(history).size, history.length)
    assert(payload.publicDialogue.length <= 12)
    assert.equal(history.some(item => item.startsWith('chat.public')), false)
  } finally {
    await runtime.close()
  }
})

test('同一席位连续两个合法窗口复用同一 session，增量只追加未出现新消息，不重贴固定书', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, playerWindow())
  const requests: GenerateOptions[] = []
  class Recorder extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) { requests.push(options); return super.stream(options) }
  }
  let call = 0
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new Recorder(() => {
    call += 1
    return { name: 'botc_choose', args: { candidateId: 'valid' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll(); await actor.whenIdle()
    const first = actor.sessionId as string
    player.setWindow({ ...playerWindow(), id: 'window-2' })
    player.setMessages([
      { kind: 'chat.public', at: 1, from: 1, text: '本席文本' },
      { kind: 'chat.public', at: 2, from: 3, text: '第二窗口新增消息' },
    ])
    await actor.poll(); await actor.whenIdle()
    assert.equal(actor.sessionId, first, '跨窗口同席复用会话')
    const users = requests.at(-1)!.messages.filter(message => message.role === 'user')
    const last = users.at(-1)!.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    assert.match(last, /第二窗口新增消息/)
    assert.equal(last.includes('"book":'), false)
    assert.equal(JSON.stringify(requests.at(-1)!.messages).includes('第二窗口新增消息'), true)
    assert.equal(call >= 2, true)
  } finally {
    await runtime.close()
  }
})


test('私聊多席并发且同席串行：每家会话各自保留单聊说明，不把私聊当群聊', { timeout: 5000 }, async () => {
  const book = {
    format: 'table-book/1' as const, scriptName: '并发私聊', rulesVersion: 'fixture/1',
    publicRules: ['公开规则'], winConditions: ['公开胜负'], roleCards: [
      { id: 'role-a', name: '甲角色', team: '镇民', ability: '甲技能' },
      { id: 'role-b', name: '乙角色', team: '镇民', ability: '乙技能' },
    ],
  }
  const seat = (viewer: number, other: number, roleId: string) => {
    const room = fakeRoom(viewer)
    room.setDay({
      day: 1, stage: 'private', publicStartsAt: Date.now() + 30_000,
      discussionEndsAt: Date.now() + 60_000, nominationsEndsAt: Date.now() + 60_000,
      remainingNominators: [1, 2], pendingExecution: null,
    })
    room.setConversation({
      id: `private-${viewer}`, expiresAt: Date.now() + 20_000,
      actions: [{ type: 'chat.private', seat: other }, { type: 'chat.ready', stage: 'private', ready: true }],
    })
    room.setMessages([
      { kind: 'chat.private', from: other, to: viewer, at: 1, text: `给${viewer}号的私聊` },
      { kind: 'chat.private', from: other, to: other + 5, at: 2, text: '别人的私聊' },
    ])
    room.setMaterials({
      book, identity: { roleId, name: roleId, ability: '测试' },
      openingKnowledge: [],
    })
    return room
  }
  const first = seat(1, 2, 'role-a')
  const second = seat(2, 1, 'role-b')
  const requests: GenerateOptions[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let arrived = 0
  let firstArrived!: () => void
  const bothArrived = new Promise<void>(resolve => { firstArrived = resolve })
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(async options => {
      requests.push(options)
      arrived += 1
      if (arrived === 2) firstArrived()
      await gate
      return { name: 'botc_chat', args: { choice: 'chat.ready:true' } }
    }),
  })
  try {
    const one = runtime.bind({ port: first.port })
    const two = runtime.bind({ port: second.port })
    await Promise.all([one.poll(), two.poll()])
    await bothArrived
    assert.equal(requests.length, 2, '两席私聊同时进入模型，不被全局串行阻塞')
    await one.poll()
    assert.equal(requests.length, 2, '同一席在途时不再并发写同一条主线')
    release()
    await Promise.all([one.whenIdle(), two.whenIdle()])
    for (const request of requests) {
      const text = JSON.stringify(request.messages)
      assert.match(text, /只有你和收件人可见/)
      assert.match(text, /不是群聊/)
      assert.match(text, /不要寒暄、复述自己的角色技能/)
    }
    const messageText = (request: GenerateOptions) => request.messages.flatMap(message => message.content)
      .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const oneText = messageText(requests.find(request => messageText(request).includes('private-1'))!)
    const twoText = messageText(requests.find(request => messageText(request).includes('private-2'))!)
    assert.match(oneText, /给1号的私聊/)
    assert.doesNotMatch(oneText, /别人的私聊/)
    assert.match(twoText, /给2号的私聊/)
    assert.doesNotMatch(twoText, /别人的私聊/)
    assert.deepEqual(first.social.map(command => command.action), [{ type: 'chat.ready', stage: 'private', ready: true }])
    assert.deepEqual(second.social.map(command => command.action), [{ type: 'chat.ready', stage: 'private', ready: true }])
  } finally {
    release()
    await runtime.close()
  }
})

test('阶段转换硬截止：旧私聊机会失效时立即取消挂起模型，不提交迟到动作，下一轮直接取得公聊新机会', { timeout: 8000 }, async () => {
  const player = fakeRoom(2)
  player.setDay({
    day: 1, stage: 'private', publicStartsAt: Date.now() + 30_000,
    discussionEndsAt: Date.now() + 60_000, nominationsEndsAt: Date.now() + 60_000,
    remainingNominators: [1, 2, 3], pendingExecution: null,
  })
  let conversationId = 'private-2'
  player.setConversation({ id: conversationId, expiresAt: Date.now() + 20_000,
    actions: [{ type: 'chat.private', seat: 1 }, { type: 'chat.ready', stage: 'private', ready: true }] })
  let started = () => {}
  const firstStarted = new Promise<void>(resolve => { started = resolve })
  let cancelled = false
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      if (requests.length === 1) {
        started()
        return new Promise(resolve => options.signal!.addEventListener('abort', () => {
          cancelled = true
          resolve({ name: 'botc_chat', args: { choice: 'chat.private:1', text: '迟到的私聊' } })
        }, { once: true }))
      }
      return { name: 'botc_chat', args: { choice: 'chat.public', text: '公聊结论' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await firstStarted
    // 到半点切公聊：旧私聊机会失效，新的公聊轮询机会出现
    player.setDay({
      day: 1, stage: 'poll', publicStartsAt: Date.now() - 1,
      discussionEndsAt: Date.now() + 30_000, nominationsEndsAt: Date.now() + 60_000,
      remainingNominators: [1, 2, 3], pendingExecution: null,
      speechTurn: { seat: 2, deadline: Date.now() + 20_000 },
    })
    conversationId = 'poll-2'
    player.setConversation({ id: conversationId, expiresAt: Date.now() + 20_000,
      actions: [{ type: 'chat.public' }, { type: 'speech.skip' }] })
    // 下一次 poll 发现旧机会已失效，立即 abort；否则模型会一直挂到旧 expiresAt
    await actor.poll()
    const cancelStart = Date.now()
    await actor.whenIdle()
    assert.equal(cancelled, true, '旧私聊模型被立即取消')
    assert(Date.now() - cancelStart < 1000, '取消不等待旧窗口剩余 20 秒')
    const noSocial = [...player.social]
    assert.deepEqual(noSocial, [], '迟到私聊不提交')
    // 同一席继续取新阶段公聊机会，不被旧请求阻塞
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 2, '新阶段立即产生新模型请求')
    assert.deepEqual(player.social.map(command => command.action), [{ type: 'chat.public', text: '公聊结论' }])
  } finally {
    await runtime.close()
  }
})

test('硬窗口截止由运行时定时器触发取消：挂起模型不超过窗口 expiresAt，且不向房间报主动动作', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, {
    id: 'short-window', actor: 2, expiresAt: Date.now() + 80,
    candidates: [{ id: 'valid', label: '合法选项' }],
  })
  let cancelled = false
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => new Promise(resolve => {
      options.signal?.addEventListener('abort', () => { cancelled = true; resolve(undefined) }, { once: true })
    })),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    const began = Date.now()
    await actor.poll()
    await actor.whenIdle()
    assert.equal(cancelled, true, '窗口到期触发取消')
    assert(Date.now() - began < 1500)
    assert.deepEqual(player.commands, [], '到期不提交任何动作')
  } finally {
    await runtime.close()
  }
})

test('白天主动技能窗口带 dayPhase 与阶段提示，并与私聊对话机会并存；主持裁定提示包含醉毒取有利邪恶与伪装可行性', { timeout: 6000 }, async () => {
  const player = fakeRoom(2, {
    id: 'artist-private', actor: 2, expiresAt: Date.now() + 30_000,
    input: 'speak', visibility: 'private', dayPhase: 'private',
    candidates: [{ id: '私下提问', label: '私下提问' }, { id: '暂不使用', label: '暂不使用' }],
    prompt: '私下询问说书人一个是非问题',
  })
  player.setDay({
    day: 1, stage: 'private', publicStartsAt: Date.now() + 30_000,
    discussionEndsAt: Date.now() + 60_000, nominationsEndsAt: Date.now() + 60_000,
    remainingNominators: [1, 2, 3], pendingExecution: null,
  })
  player.setConversation({ id: 'private-2', expiresAt: Date.now() + 20_000,
    actions: [{ type: 'chat.private', seat: 1 }, { type: 'chat.ready', stage: 'private', ready: true }] })
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_choose', args: { candidateId: '暂不使用' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll(); await actor.whenIdle()
    const text = JSON.stringify(requests[0]?.messages)
    assert.match(text, /白天主动技能窗口（仅在本日私聊阶段可用/)
    assert.match(text, /dayPhase/)
    // 房间快照里规则窗口与私聊对话机会并存，不因有主动技能丢掉对话机会
    const snapshot = await player.port.read()
    assert.equal(snapshot?.rule.windows[0]?.dayPhase, 'private')
    assert.equal(snapshot?.conversation?.actions.some(action => action.type === 'chat.private'), true)
    assert.equal(requests[0]?.tools?.some(tool => tool.name === 'botc_speak'), true)
  } finally {
    await runtime.close()
  }
  const moderator = fakeRoom('moderator', moderatorWindow())
  moderator.setMaterials({ book: strategyBook, adjudication: { seat: 3, roleId: '3_52', hook: 'beforeDeath', sources: ['fixture'] }, strategy: adjudicatorStrategy })
  const moderatorRequests: GenerateOptions[] = []
  const runtime2 = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      moderatorRequests.push(options)
      return { name: 'botc_rule', args: { mode: 'normal', reason: '无需操作', tools: [] } }
    }),
  })
  try {
    const actor = runtime2.bind({ port: moderator.port })
    await actor.poll(); await actor.whenIdle()
    const text = JSON.stringify(moderatorRequests[0]?.messages)
    assert.match(text, /醉酒、中毒或类似影响而允许给出错误信息时，优先选择不利于善良、有利于邪恶的结果/)
    assert.match(text, /不得覆盖规则强制的真、假或固定答案/)
    assert.match(text, /优先容易冒充且不会立刻露出特征的镇民/)
  } finally {
    await runtime2.close()
  }
})

test('同席取消必须等旧 DSH 真正空闲：旧轮次扣住 whenIdle 时新窗口不绑定权限不发输入，迟到旧动作不落入新窗口', { timeout: 8000 }, async () => {
  const player = fakeRoom(2, playerWindow())
  const requests: GenerateOptions[] = []
  let releaseOld = () => {}
  const oldSettled = new Promise<void>(resolve => { releaseOld = resolve })
  let oldStarted = () => {}
  const started = new Promise<void>(resolve => { oldStarted = resolve })
  let oldAborted = false
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(async options => {
      requests.push(options)
      if (requests.length === 1) {
        oldStarted()
        await new Promise<void>(resolve => options.signal?.addEventListener('abort', () => {
          oldAborted = true
          resolve()
        }, { once: true }))
        // 模拟旧 DSH 取消后仍未 truly idle：工具/收尾延迟，不能提前让新窗口绑定权限。
        await oldSettled
        return undefined
      }
      return { name: 'botc_choose', args: { candidateId: 'valid' } }
    }),
  })
  try {
    const actor = runtime.bind({ port: player.port, onTrace: () => {} })
    await actor.poll()
    await started
    // 切换到新窗口：旧决策失效，开始取消
    player.setWindow({ id: 'w2', actor: 2, expiresAt: Date.now() + 30_000, candidates: [{ id: 'valid', label: '合法选项' }] })
    const switchAt = Date.now()
    await actor.poll()
    // 旧 DSH 未 truly idle 前，新窗口不能发模型请求，也不能覆盖工具权限
    for (let index = 0; index < 5; index++) {
      await new Promise(resolve => setTimeout(resolve, 15))
      await actor.poll()
    }
    assert.equal(oldAborted, true, '旧模型收到取消')
    assert.equal(requests.length, 1, '旧 whenIdle 未结束前不得启动新模型请求')
    assert(Date.now() - switchAt >= 60)
    releaseOld()
    await actor.whenIdle()
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 2, '旧 DSH 真正空闲后才绑定新窗口并发输入')
    assert.deepEqual(player.commands.map(command => command.action),
      [{ type: 'rule.choose', windowId: 'w2', candidateId: 'valid' }], '仅新窗口动作提交，迟到旧动作不落入')
    assert.equal(requests[1]?.tools?.map(tool => tool.name).sort().join(','), 'botc_choose,botc_view')
  } finally {
    releaseOld()
    await runtime.close()
  }
})

test('明确协议错误的 400 不在同一窗口原样重试，只报告本窗口未提交', { timeout: 5000 }, async () => {
  const player = fakeRoom(2, playerWindow())
  let requests = 0
  class PermanentRequestErrorAdapter extends DshSyntheticAdapter {
    override async *stream() {
      requests += 1
      yield { type: 'usage' as const, usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 } }
      yield {
        type: 'finish' as const,
        reason: { kind: 'error' as const, failure: { code: 'INVALID_REQUEST', message: 'missing required field reasoning_content', status: 400 } },
      }
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new PermanentRequestErrorAdapter(() => undefined) })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port: player.port, onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests, 1, '400 不可重试，不能原样重发三次')
    assert.deepEqual(player.commands, [], '不陈选、不写 fallback 动作')
    assert.deepEqual(player.failed, ['player-window'], '只报告本窗口未提交，由房间超时推进')
    assert.ok(traces.some(event => event.event === 'model_finish' && event.code === 'INVALID_REQUEST'))
    assert.ok(traces.some(event => event.event === 'decision_unsubmitted' && event.reported === true))
  } finally {
    await runtime.close()
  }
})

test('私密裁定通用 400 退避一次仍失败才上报未提交，不提交虚假裁定', { timeout: 5000 }, async () => {
  const referee = fakeRoom('moderator', moderatorWindow(), 'GM_ONLY')
  let requests = 0
  let clock = 10_000
  const waits: number[] = []
  class PermanentAdjudicationErrorAdapter extends DshSyntheticAdapter {
    override async *stream() {
      requests += 1
      yield { type: 'usage' as const, usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 } }
      yield {
        type: 'finish' as const,
        reason: { kind: 'error' as const, failure: { code: 'INVALID_REQUEST', message: 'provider rejected the request body', status: 400 } },
      }
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new PermanentAdjudicationErrorAdapter(() => undefined) })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port: referee.port, now: () => clock,
      retryWait: async ms => { waits.push(ms); clock += ms }, onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests, 2, '通用 400 仅补一次')
    assert.deepEqual(waits, [1_000])
    assert.equal(traces.filter(event => event.event === 'decision_dispatch').length, 1)
    assert.ok(traces.some(event => event.event === 'model_retry_stopped' && event.reason === 'exhausted'))
    assert.deepEqual(referee.commands, [], '绝不提交猜测裁定或 rule.adjudicate')
    assert.deepEqual(referee.failed, ['private-window'], '只报告裁定窗口未提交')
    assert.ok(traces.some(event => event.event === 'decision_unsubmitted' && event.reported === true))
    assert.equal(traces.some(event => event.event === 'engine_submit' && event.action === 'rule.adjudicate'), false)
  } finally {
    await runtime.close()
  }
})

test('5FD052 类通用 400 在同一轮同一步恢复并只提交一次真实裁定', async () => {
  const referee = fakeRoom('moderator', { ...moderatorWindow(), expiresAt: 610_000 })
  const requests: GenerateOptions[] = []
  const waits: number[] = []
  let clock = 10_000
  class RecoveringAdapter extends DshSyntheticAdapter {
    override async *stream(options: GenerateOptions) {
      requests.push(options)
      if (requests.length === 1) {
        yield { type: 'finish' as const,
          reason: { kind: 'error' as const, failure: { code: 'INVALID_REQUEST', status: 400, message: 'request rejected' } } }
        return
      }
      if (requests.length === 2) yield* super.stream(options)
      else yield { type: 'finish' as const, reason: { kind: 'error' as const, failure: { code: 'TRANSPORT', message: '回执后的模型连接断开' } } }
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new RecoveringAdapter(() =>
    ({ name: 'botc_rule', args: { mode: 'normal', reason: '合成裁定', tools: [] } })) })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port: referee.port, now: () => clock, retryWait: async ms => { waits.push(ms); clock += ms },
      onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(waits, [1_000], '真正提交后不恢复失败的模型续步')
    assert.deepEqual(requests[0]?.messages, requests[1]?.messages, '不追加用户补问或工具回放')
    assert.equal(referee.commands.length, 1)
    assert.deepEqual(referee.failed, [])
    assert.equal(traces.filter(event => event.event === 'decision_dispatch').length, 1)
    assert.ok(traces.some(event => event.event === 'model_retry' && event.attempt === 2 && event.recovery === 'generic_400'))
  } finally { await runtime.close() }
})

test('裁定未提交回执丢失只核对同窗口和代次的权威中止记录', async () => {
  for (const sameEpoch of [true, false]) {
    const referee = fakeRoom('moderator', moderatorWindow())
    const requested: unknown[] = []
    referee.port.failDecision = async command => {
      requested.push(command)
      if (!sameEpoch) referee.replaceController()
      referee.setProjection({ cursor: 1, events: [{ cursor: 1,
        data: { type: 'rule.effect', kind: 'adjudication-blocked', data: { windowId: command.windowId, unsubmitted: true } } }] })
      throw new Error('连接中断')
    }
    const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(() => {
      throw new LlmError('合成配置错误', 'INVALID_CONFIG')
    }) })
    try {
      const traces: Record<string, unknown>[] = []
      const actor = runtime.bind({ port: referee.port, onTrace: event => traces.push(event) })
      await actor.poll()
      await actor.whenIdle()
      assert.equal(requested.length, 1)
      assert.deepEqual(referee.commands, [])
      const receipt = traces.find(event => event.event === 'decision_unsubmitted')
      assert.equal(receipt?.outcome, sameEpoch ? 'confirmed' : 'uncertain')
      assert.equal(receipt?.reconciled, sameEpoch ? true : undefined)
    } finally { await runtime.close() }
  }
})

test('裁定窗口未提交入口明确拒绝时记录 false 与拒绝码，不伪造已报告或裁定动作', { timeout: 5000 }, async () => {
  const referee = fakeRoom('moderator', moderatorWindow(), 'GM_ONLY')
  referee.port.failDecision = async command => ({ ok: false, code: 'NOT_ALLOWED', requestId: command.requestId })
  class PermanentAdjudicationErrorAdapter extends DshSyntheticAdapter {
    override async *stream() {
      yield { type: 'finish' as const, reason: { kind: 'error' as const, failure: { code: 'AUTH', message: 'rejected', status: 401 } } }
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new PermanentAdjudicationErrorAdapter(() => undefined) })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port: referee.port, onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(referee.commands, [])
    assert.ok(traces.some(event => event.event === 'decision_unsubmitted' &&
      event.reported === false && event.reason === 'NOT_ALLOWED'))
    assert.equal(traces.some(event => event.event === 'engine_submit'), false)
  } finally {
    await runtime.close()
  }
})

test('Worker 端到端：真实本地端口收到鉴权失败后只向房间 decision-failed 报未提交，绝不 POST 游戏动作', { timeout: 8000 }, async t => {
  const { createRoomAgentPort } = await import('../../../packages/agent-runtime/src/room-agent-port.ts')
  const posts: { url?: string | undefined; body: unknown }[] = []
  let failDecisionReceiptRequest = ''
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    if (request.method === 'POST') {
      const body = JSON.parse(raw) as { requestId?: string }
      posts.push({ url: request.url, body })
      if (request.url === '/internal/rooms/ABCDEF/player-agents/2/decision-failed') {
        failDecisionReceiptRequest = body.requestId ?? ''
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ ok: true, requestId: body.requestId, replayed: false }))
        return
      }
      response.writeHead(404, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ code: 'NOT_FOUND' }))
      return
    }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({
      roomId: 'ABCDEF', viewer: 2,
      rule: { viewer: 2, epoch: 1, cursor: 0, events: [], windows: [{
        id: 'e2e-window', actor: 2, expiresAt: Date.now() + 15000, candidates: [{ id: 'valid', label: '合法候选' }],
      }] },
      events: [],
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const port = createRoomAgentPort({ baseUrl: `http://127.0.0.1:${address.port}`, roomId: 'ABCDEF', viewer: 2, token: 'local-e2e' })
  class PermanentErrorAdapter extends DshSyntheticAdapter {
    override async *stream() {
      yield { type: 'finish' as const, reason: { kind: 'error' as const, failure: { code: 'AUTH', message: 'rejected', status: 401 } } }
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new PermanentErrorAdapter(() => undefined) })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port, onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
  } finally {
    await runtime.close()
  }
  assert.equal(posts.length, 1, '只上报一次未提交，不向 commands 提交任何动作')
  assert.equal(posts[0]!.url, '/internal/rooms/ABCDEF/player-agents/2/decision-failed')
  const body = posts[0]!.body as Record<string, unknown>
  assert.deepEqual(Object.keys(body).sort(), ['epoch', 'requestId', 'windowId'])
  assert.equal(body.windowId, 'e2e-window')
  assert.equal(body.epoch, 1)
  assert.equal(typeof failDecisionReceiptRequest, 'string')
  assert.equal('action' in body || 'ruling' in body, false, '未提交报告不能携带任何裁定或动作内容')
})


test('提交回执在连接中止后若权威规则事件已确认同一裁定，Worker 对齐为已受理而非中断', { timeout: 5000 }, async () => {
  const bookedWindow: RuleWindow = moderatorWindow()
  const referee = fakeRoom('moderator', bookedWindow, 'GM_ONLY')
  const requests: GenerateOptions[] = []
  referee.port.submit = async command => {
    referee.commands.push(command)
    // 模拟房间已受理裁定后连接被中止；权威事件随后可见。
    referee.setProjection({
      cursor: 1,
      events: [{ cursor: 1, data: { type: 'rule.effect', kind: 'adjudication-applied',
        data: { windowId: 'private-window', sourceSeat: 3, roleId: 'fixture', hook: 'setup', mode: 'normal' } } }],
    })
    throw new Error('请求连接中止')
  }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_rule', args: { mode: 'normal', reason: '合成裁定', tools: [] } }
    }),
  })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port: referee.port, onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(referee.commands.length, 1)
    assert.ok(traces.some(event => event.event === 'engine_receipt' && event.reconciled === true))
    assert.equal(traces.some(event => event.event === 'submission_error'), false)
    assert.equal(traces.some(event => event.event === 'decision_unsubmitted'), false)
  } finally {
    await runtime.close()
  }
})

test('提交回执在连接中止且权威事件没有确认时仍记失败/结果不确定，不猜已受理', { timeout: 5000 }, async () => {
  const referee = fakeRoom('moderator', moderatorWindow(), 'GM_ONLY')
  referee.port.submit = async command => {
    referee.commands.push(command)
    throw new Error('请求连接中止')
  }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(() => ({ name: 'botc_rule', args: { mode: 'normal', reason: '合成裁定', tools: [] } })),
  })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port: referee.port, onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(traces.some(event => event.event === 'submission_error'), true)
    assert.equal(traces.some(event => event.event === 'engine_receipt' && event.reconciled === true), false)
    assert.equal(traces.some(event => event.event === 'decision_unsubmitted'), false)
  } finally {
    await runtime.close()
  }
})


test('投票窗口原样透传权威 BallotContext 的采样进度与提前票，Worker 不补造或提前宣布结果', { timeout: 5000 }, async () => {
  const ballot = {
    ballotId: 'b-live', target: 2, voter: 3, order: [3, 4, 2], position: 0,
    votes: 1, threshold: 2, pendingSeats: [4, 2], pendingExecution: null,
    state: 'sampling', samplingStartsAt: 1000, currentSeat: 3, currentDeadline: 2000,
    skipped: [], intents: [{ seat: 3, choice: '赞成' }, { seat: 4, choice: '反对' }],
    samples: [{ seat: 3, choice: null, status: 'timeout' }],
  }
  const window = { id: 'ballot-live-3', actor: 3, expiresAt: Date.now() + 30_000, intent: 'ballot-intent',
    ballotId: 'b-live', ballot, candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] } as unknown as RuleWindow
  const player = fakeRoom(3, window)
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '反对' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const text = userText(requests[0]!)
    const payload = JSON.parse(text.slice(text.indexOf('\n{') + 1)) as {
      ballot?: Record<string, unknown>
    }
    assert.equal(payload.ballot?.state, 'sampling')
    assert.equal(payload.ballot?.currentSeat, 3)
    assert.equal(payload.ballot?.currentDeadline, 2000)
    assert.deepEqual(payload.ballot?.intents, [{ seat: 3, choice: '赞成' }, { seat: 4, choice: '反对' }])
    assert.deepEqual(payload.ballot?.samples, [{ seat: 3, choice: null, status: 'timeout' }])
    assert.match(text, /不是已经计票/)
    assert.match(text, /只以服务端当前输入与公开记录为准/)
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.choose', windowId: 'ballot-live-3', candidateId: '反对',
    }])
  } finally {
    await runtime.close()
  }
})


test('同一投票 windowId 选后仍保留并更新提前票时，本席只提交一次，不重复唤醒或覆盖', { timeout: 5000 }, async () => {
  const ballot = {
    ballotId: 'b-same', target: 2, voter: 3, order: [3, 4, 2], position: 0,
    votes: 0, threshold: 2, pendingSeats: [3, 4, 2], pendingExecution: null,
    state: 'statements' as const, samplingStartsAt: null, currentSeat: null, currentDeadline: null,
    skipped: [], intents: [], samples: [],
  }
  const window: RuleWindow = {
    id: 'ballot-same-3', actor: 3, expiresAt: Date.now() + 30_000, intent: 'ballot-intent',
    ballotId: 'b-same', ballot, candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }],
  }
  const player = fakeRoom(3, window)
  const requests: GenerateOptions[] = []
  let submits = 0
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '反对' } }
  }) })
  const originalSubmit = player.port.submit.bind(player.port)
  player.port.submit = async command => {
    submits += 1
    return originalSubmit(command)
  }
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1)
    assert.equal(submits, 1)
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.choose', windowId: 'ballot-same-3', candidateId: '反对',
    }])
    // 服务端推进提前票、采样席和样本后，同一 windowId 仍可能存在；Worker 不得再唤醒或覆盖。
    const advanced = {
      ...window,
      ballot: {
        ...ballot,
        state: 'sampling' as const,
        samplingStartsAt: Date.now() - 1000,
        currentSeat: 4,
        currentDeadline: Date.now() + 1000,
        votes: 0,
        pendingSeats: [3, 4, 2],
        intents: [{ seat: 4, choice: '赞成' as const }],
        samples: [{ seat: 3, choice: '反对' as const, status: 'chosen' as const }],
      },
    }
    player.setWindow(advanced)
    await actor.poll()
    await actor.whenIdle()
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1, '同一 windowId 不再唤醒模型')
    assert.equal(submits, 1, '不重复提交或覆盖本席已提交的意向')
  } finally {
    await runtime.close()
  }
})

test('投票窗口不给 Worker 缓存冒充事实：服务端未公开的 intents 不补造，当前状态仍直传', { timeout: 5000 }, async () => {
  const ballot = {
    ballotId: 'b-fact', target: 2, voter: 3, order: [3, 4, 2], position: 0,
    votes: 0, threshold: 2, pendingSeats: [3, 4, 2], pendingExecution: null,
    state: 'statements' as const, samplingStartsAt: null, currentSeat: null, currentDeadline: null,
    skipped: [4],
    // 服务端只投影已公开提前票；本席提交也不会由 Worker 自行写入此列表。
    intents: [{ seat: 3, choice: '反对' as const }],
    samples: [],
  }
  const window: RuleWindow = {
    id: 'ballot-fact-3', actor: 3, expiresAt: Date.now() + 30_000, intent: 'ballot-intent',
    ballotId: 'b-fact', ballot, candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }],
  }
  const player = fakeRoom(3, window)
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    return { name: 'botc_choose', args: { candidateId: '赞成' } }
  }) })
  try {
    const actor = runtime.bind({ port: player.port })
    await actor.poll()
    await actor.whenIdle()
    const text = userText(requests[0]!)
    const payload = JSON.parse(text.slice(text.indexOf('\n{') + 1)) as { ballot?: Record<string, unknown> }
    assert.deepEqual(payload.ballot?.intents, [{ seat: 3, choice: '反对' }], '输入只反映服务端已公开提前票，不提前写入本席新票')
    assert.deepEqual(payload.ballot?.skipped, [4])
    assert.equal(payload.ballot?.state, 'statements')
    assert.deepEqual(player.commands.map(({ action }) => action), [{
      type: 'rule.choose', windowId: 'ballot-fact-3', candidateId: '赞成',
    }])
  } finally {
    await runtime.close()
  }
})

test('实际 PiAi HTTP 边界：本机模拟网关一次通用 400 后仅重发同一步，秘密不进入重试诊断', async t => {
  let requests = 0
  const gateway = createServer(async (request, response) => {
    for await (const _ of request) { /* 不保留请求正文。 */ }
    requests++
    if (requests === 1) {
      response.writeHead(400, { 'Content-Type': 'application/json', 'x-request-id': 'synthetic-private-id' })
      response.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'request rejected TEST_PRIVATE_ERROR' } }))
      return
    }
    const choices = requests === 2
      ? [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'test-ruling', type: 'function', function: {
        name: 'botc_rule', arguments: '{"mode":"normal","reason":"合成裁定","tools":[]}',
      } }] }, finish_reason: 'tool_calls' }]
      : [{ index: 0, delta: { role: 'assistant', content: '已结束' }, finish_reason: 'stop' }]
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices }) + '\n\ndata: [DONE]\n\n')
  })
  gateway.listen(0, '127.0.0.1')
  t.after(() => { gateway.closeAllConnections(); gateway.close() })
  await once(gateway, 'listening')
  const address = gateway.address()
  assert(address && typeof address !== 'string')
  const previousKey = process.env.BOTC_MODEL_API_KEY
  process.env.BOTC_MODEL_API_KEY = 'local-synthetic-key'
  t.after(() => {
    if (previousKey === undefined) delete process.env.BOTC_MODEL_API_KEY
    else process.env.BOTC_MODEL_API_KEY = previousKey
  })
  let clock = 10_000
  const waits: number[] = []
  const referee = fakeRoom('moderator', { ...moderatorWindow(), expiresAt: 610_000 })
  const runtime = await createDshRoomRuntime({ model: 'fixture', reasoning: 'off', baseUrl: `http://127.0.0.1:${address.port}/v1` })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port: referee.port, now: () => clock,
      retryWait: async ms => { waits.push(ms); clock += ms }, onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(waits, [1_000])
    assert.equal(requests, 3, '两次原步骤请求加一次工具回执收尾，没有传输层额外重试')
    assert.equal(referee.commands.length, 1)
    assert.deepEqual(referee.failed, [])
    const recovery = traces.find(event => event.event === 'model_retry')
    assert.equal(recovery?.httpStatus, 400)
    assert.match(String(recovery?.providerRequestRef), /^[0-9a-f]{16}$/)
    assert.doesNotMatch(JSON.stringify(traces), /TEST_PRIVATE_ERROR|synthetic-private-id|local-synthetic-key/)
  } finally { await runtime.close() }
})

test('Harness 失败流即使已输出完整工具块也不执行；同一步恢复只接受成功流的动作', async () => {
  const player = fakeRoom(2, { ...playerWindow(), expiresAt: 40_000,
    candidates: [{ id: 'valid', label: '成功流' }, { id: 'discard', label: '失败流' }] })
  let clock = 10_000
  const requests: GenerateOptions[] = []
  class TruncatedToolStream extends DshSyntheticAdapter {
    override async *stream(options: GenerateOptions) {
      requests.push(options)
      for await (const chunk of super.stream(options)) {
        if (requests.length === 1 && chunk.type === 'finish') {
          yield { type: 'finish' as const, reason: { kind: 'error' as const,
            failure: { code: 'TRANSPORT', message: '合成工具输出后断线' } } }
        } else yield chunk
      }
    }
  }
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new TruncatedToolStream(() =>
    ({ name: 'botc_choose', args: { candidateId: requests.length === 1 ? 'discard' : 'valid' } })) })
  try {
    const traces: Record<string, unknown>[] = []
    const actor = runtime.bind({ port: player.port, now: () => clock,
      retryWait: async ms => { assert.equal(player.commands.length, 0); clock += ms }, onTrace: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(traces.find(event => event.event === 'model_finish' && event.reason === 'error')?.toolCalls, 1)
    assert.equal(traces.filter(event => event.event === 'tool_dispatched').length, 1)
    assert.deepEqual(requests[0]?.messages, requests[1]?.messages)
    assert.deepEqual(player.commands.map(command => command.action), [
      { type: 'rule.choose', windowId: 'player-window', candidateId: 'valid' },
    ])
    assert.deepEqual(player.failed, [])
  } finally { await runtime.close() }
})
