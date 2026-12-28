import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { RuleCommand, RuleEffectEvent, RuleView, RuleViewer, RuleWindow } from '../../../packages/contracts/src/rules.ts'
import type { AgentConversationCommand, AgentConversationOpportunity, DayStatus, TableEvent } from '../../../packages/contracts/src/table.ts'
import type { AdjudicatorMaterials, SeatMaterials } from '../../../packages/contracts/src/materials.ts'
import { projectEvents } from '../../../packages/visibility/src/events.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'
import { DshSyntheticAdapter } from '../src/dsh-stub.ts'
import type { RoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'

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
  }
  return {
    port, commands, social,
    setWindow: (next: RuleWindow) => { window = next },
    setConversation: (next: AgentConversationOpportunity) => { conversation = next },
    setProjection: (next: typeof projection) => { projection = next },
    setMessages: (next: TableEvent[]) => { messages = next },
    setMaterials: (next: SeatMaterials | AdjudicatorMaterials) => { materials = next },
    setDay: (next: DayStatus) => { day = next },
    replaceController: () => { epoch += 1 },
  }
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
    assert.doesNotMatch(JSON.stringify(requests[0]?.messages), /早期合法承诺/)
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
    adapter: new RecordingAdapter(() => {
      // 在首个请求之后推进视图：刷新应读取新结果，而不是重放初次提示。
      if (requests.length === 1) {
        log.push({ audience: [2], data: { type: 'rule.effect', kind: 'oracle', data: { evilDead: 3 } } }, ...noise(60))
        player.setProjection(projectEvents(log, 2))
        other.setProjection(projectEvents(log, 3))
      }
      return [
        { name: 'botc_view', args: {} },
        { name: 'botc_evidence', args: { ref: '0ABC12:2:rule:1' } },
      ]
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
    assert.equal(requests.length, 2)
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
    assert.equal(requests.length, 4)
    assert.equal(payload(texts(requests[2]!, 'user')[0]!).skillResults, undefined)
    const otherTools = texts(requests[3]!, 'tool')
    assert.equal(payload(otherTools[0]!).skillResults, undefined)
    assert.equal(otherTools[1], '该引用在当前席位不可用。')
    assert.doesNotMatch(JSON.stringify(requests.slice(2).map(request => request.messages)), /distance|evilDead|goodRole|evilRole/)
    assert.doesNotMatch(JSON.stringify(requests.map(request => request.messages)), /不得进入模型的魔典|规则噪声0"/)
  } finally {
    await runtime.close()
  }
})


test('逐席发言使用当前机会并允许主动 skip，真实 day 与提名进度进入模型输入', { timeout: 5000 }, async () => {
  const player = fakeRoom(2)
  player.setDay({
    day: 1, stage: 'speech', speechTurn: { seat: 2, deadline: Date.now() + 30_000 },
    nominationsEndsAt: Date.now() + 120_000, remainingNominators: [1, 2, 3], pendingExecution: null,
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
    assert.match(text, /"stage":"speech"/)
    assert.match(text, /"remainingNominators":\[1,2,3\]/)
    assert.match(text, /"pendingExecution":null/)
    assert.match(text, /speech\.skip/)
    assert.deepEqual(player.social.map(({ action }) => action), [{ type: 'speech.skip' }])
  } finally {
    await runtime.close()
  }
})

test('末席作答前模型看到剩余提名人，已有待处决单独字段不混入', { timeout: 5000 }, async () => {
  const player = fakeRoom(3, { ...playerWindow(), actor: 3 })
  player.setDay({
    day: 1, stage: 'nomination', nominationsEndsAt: Date.now() + 60_000,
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
    day: 1, stage: 'nomination', nominationsEndsAt: Date.now() + 90_000,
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
    perceivedAlignment: 'good',
  })
  player.setDay({
    day: 1, stage: 'free', freeEndsAt: Date.now() + 30_000,
    nominationsEndsAt: Date.now() + 120_000, remainingNominators: [1, 2], pendingExecution: null,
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
    assert.match(text, /"freeEndsAt":/)
    assert.deepEqual(player.social.map(({ action }) => action), [{ type: 'chat.public', text: '公开发言' }])
  } finally {
    await runtime.close()
  }
})
