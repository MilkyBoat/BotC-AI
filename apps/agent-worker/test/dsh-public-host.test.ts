import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { PublicHostView } from '../../../packages/contracts/src/table.ts'
import type { ModelUsageRecord } from '../../../packages/contracts/src/developer.ts'
import {
  createDshPublicHostRuntime, createPublicHostPort, publicHostPrompt, publicHostStageFingerprint, publicHostView, type PublicHostPort,
} from '../src/dsh-public-host.ts'
import { DshSyntheticAdapter } from '../src/dsh-stub.ts'

function view(overrides: Partial<PublicHostView> = {}): PublicHostView {
  return {
    roomId: '0ABC12', title: '公开桌', phase: 'playing',
    members: [{ seat: 1, name: '甲', controller: 'human', ready: true }],
    rule: { cursor: 2, events: [] },
    day: { day: 1, stage: 'free', publicStartsAt: 500, discussionEndsAt: 1000, nominationsEndsAt: 1000, remainingNominators: [1], pendingExecution: null },
    messages: [{ kind: 'chat.public', from: 1, at: 10, text: '公开讨论' }],
    hostSpeech: [],
    ...overrides,
  }
}

function fakePort(input: PublicHostView): PublicHostPort & { spoken: string[]; reads: number } {
  const spoken: string[] = []
  let reads = 0
  return {
    roomId: input.roomId,
    spoken,
    get reads() { return reads },
    async read() { reads += 1; return input },
    async speak(text) { spoken.push(text); return { ok: true, requestId: 'req', replayed: false } },
  }
}

test('公开视图只保留公开字段并过滤私密材料，公开 prompt 不含魔典和私聊', () => {
  const raw = {
    ...view(),
    grimoire: { role: 'HIDDEN_ROLE' },
    materials: { identity: { roleId: 'HIDDEN' } },
    privateChat: [{ text: 'HIDDEN_PRIVATE' }],
    rule: { cursor: 2, events: [{ cursor: 1, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day' } } }] },
  }
  const clean = publicHostView(raw, '0ABC12')
  assert(clean)
  assert.equal('grimoire' in clean, false)
  assert.equal('materials' in clean, false)
  assert.equal('privateChat' in clean, false)
  assert.deepEqual(clean.messages, [{ kind: 'chat.public', from: 1, at: 10, text: '公开讨论' }])
  assert.equal(publicHostView(clean, '0ABC99'), null)
  const prompt = publicHostPrompt(clean)
  assert.match(prompt, /公开讨论/)
  assert.match(prompt, /公开 AI 主持人/)
  assert.doesNotMatch(prompt, /HIDDEN_/)
  const withStrategy = publicHostView({ ...clean, strategy: { rulesVersion: 'fixture/1', instructions: ['公开主持策略甲'] } })
  assert.equal(withStrategy?.strategy?.instructions[0], '公开主持策略甲')
  assert.match(publicHostPrompt(withStrategy!), /公开主持策略甲/)
  const sanitized = publicHostView({ ...clean, strategy: { rulesVersion: 'fixture/1', instructions: ['公开主持策略甲'], privateAdjudicator: 'HIDDEN_PRIVATE' } })
  assert.equal(JSON.stringify(sanitized).includes('HIDDEN_PRIVATE'), false)
})

test('公开主持独立工具只可发公开主持发言，能自主说或不调用工具保持沉默', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
  const metered: ModelUsageRecord[] = []
  const port = fakePort(view())
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      if (requests.length === 1) return { name: 'botc_host_say', args: { text: '大家可以开始交流。' } }
      return undefined
    }),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0, onModelUsage: record => metered.push(record) })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0]?.tools?.map(tool => tool.name), ['botc_host_say'])
    assert.deepEqual(port.spoken, ['大家可以开始交流。'])
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1, '公开状态未变化时不重复请求模型')

    const nextView = view({ messages: [{ kind: 'chat.public', from: 1, at: 10, text: '公开讨论' }, { kind: 'chat.public', from: 1, at: 20, text: '新的公开讨论' }] })
    port.read = async () => nextView
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 2, '出现新公开变化后允许再次判断')
    assert.equal(port.spoken.length, 1, '不调用工具即保持沉默')
    const starts = metered.filter(record => record.phase === 'started')
    // 替身的 decide 只处理用户输入；模型计量也会记录工具结果回传的请求。
    assert.ok(starts.length >= requests.length)
    assert.deepEqual(new Set(metered.filter(record => record.phase === 'ended').map(record => record.requestId)),
      new Set(starts.map(record => record.requestId)))
    assert.ok(metered.every(record => record.actor === 'publicHost' && record.source === 'decision' && record.scene === 'public-host'))
    assert.ok(metered.some(record => record.phase === 'ended' && record.textOutputs?.includes('public-host-speech')))
    assert.doesNotMatch(JSON.stringify(metered), /新的公开讨论|大家可以开始交流/)
  } finally {
    await runtime.close()
  }
})

test('公开主持端口只访问公开接口，发送 host.speak 并校验响应', async t => {
  const requests: { method?: string | undefined; url?: string | undefined; auth?: string | undefined; body?: string | undefined }[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push({ method: request.method, url: request.url, auth: request.headers.authorization, body: Buffer.concat(chunks).toString() })
    response.setHeader('Content-Type', 'application/json')
    if (request.url?.endsWith('/view')) {
      response.end(JSON.stringify({ ...view(), grimoire: { hidden: true } }))
      return
    }
    response.end(JSON.stringify({ ok: true, requestId: 'request', replayed: false }))
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const port = server.address() as { port: number }
  const hostPort = createPublicHostPort({
    baseUrl: `http://127.0.0.1:${port.port}`, roomId: '0ABC12', readToken: 'public-read', writeToken: 'public-write',
  })
  const current = await hostPort.read()
  assert(current)
  assert.equal('grimoire' in current, false)
  const stage = {
    day: 1, stage: 'free' as const, publicStartsAt: 500, discussionEndsAt: 1000, nominationsEndsAt: 1000, remainingNominators: [1], pendingExecution: null,
  }
  // 与服务端 table-api 的 publicHostStageFingerprint 键序完全一致；键序不同会让真实发言被 STALE_STAGE 拒绝。
  const stageFingerprint = JSON.stringify({
    day: 1, stage: 'free', speechSeat: null, speechDeadline: null, publicStartsAt: 500, discussionEndsAt: 1000,
    remainingNominators: [1], pendingExecution: null,
  })
  const receipt = await hostPort.speak('请大家轮流发言。', stageFingerprint)
  assert.equal(receipt.ok, true)
  assert.equal(requests[0]?.url, '/internal/rooms/0ABC12/public-host/view')
  assert.equal(requests[0]?.auth, 'Bearer public-read')
  assert.equal(requests[1]?.url, '/internal/rooms/0ABC12/public-host/commands')
  assert.equal(requests[1]?.method, 'POST')
  assert.equal(requests[1]?.auth, 'Bearer public-write')
  assert.deepEqual(JSON.parse(requests[1]!.body!), {
    requestId: JSON.parse(requests[1]!.body!).requestId,
    stage: stageFingerprint,
    action: { type: 'host.speak', text: '请大家轮流发言。' },
  })
  assert.equal(publicHostStageFingerprint({ phase: 'playing', day: stage }), stageFingerprint)
  assert.equal(publicHostStageFingerprint({ phase: 'playing', day: { ...stage, stage: 'poll' } }) !== stageFingerprint, true)
  assert.equal(publicHostStageFingerprint({ phase: 'playing' }), null)
})

test('公开阶段指纹的线上格式固定：Worker 与房间共用同一份实现，重排字段会让真实发言被拒', () => {
  const day = {
    day: 1, stage: 'poll' as const, publicStartsAt: 1798654145524, discussionEndsAt: 1798654445524,
    nominationsEndsAt: 1798655045524, speechTurn: { seat: 1, deadline: 1798654265525 },
    remainingNominators: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], pendingExecution: null,
  }
  assert.equal(publicHostStageFingerprint({ phase: 'playing', day }),
    '{"day":1,"stage":"poll","speechSeat":1,"speechDeadline":1798654265525,"publicStartsAt":1798654145524,' +
    '"discussionEndsAt":1798654445524,"remainingNominators":[1,2,3,4,5,6,7,8,9,10],"pendingExecution":null}')
  // 这是协议格式的金丝雀：两端共用 packages/contracts/src/public-host-stage.ts，改字段或串顺序会在这里立刻失败。
  const keys = Object.keys(JSON.parse(publicHostStageFingerprint({ phase: 'playing', day })!) as Record<string, unknown>)
  assert.deepEqual(keys, ['day', 'stage', 'speechSeat', 'speechDeadline', 'publicStartsAt', 'discussionEndsAt', 'remainingNominators', 'pendingExecution'])
})

test('夜间或没有白天进度不唤醒公开主持模型，终局后停止轮询', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
  let reads = 0
  const nightView: PublicHostView = {
    roomId: '0ABC12', title: '公开桌', phase: 'playing',
    members: [{ seat: 1, name: '甲', controller: 'human', ready: true }],
    rule: { cursor: 3, events: [] }, messages: [], hostSpeech: [],
  }
  const endedView: PublicHostView = { ...nightView, phase: 'ended' }
  const port: PublicHostPort = {
    roomId: '0ABC12',
    async read() {
      reads += 1
      return reads === 1 ? nightView : endedView
    },
    async speak() { assert.fail('不应发言') },
  }
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => { requests.push(options); return undefined }),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0 })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 0, '没有白天进度时不请求模型')
    await actor.poll()
    await actor.whenIdle()
    assert.equal(actor.finished, true)
    assert.equal(requests.length, 0)
    await actor.poll()
    await actor.whenIdle()
    assert.equal(reads, 2, '终局后不再轮询公开视图')
  } finally {
    await runtime.close()
  }
})

test('慢公开主持模型不阻塞房间推进，阶段切到提名后旧播报被拒绝且不补发', { timeout: 5000 }, async () => {
  const initial = view()
  let current: PublicHostView = initial
  let reads = 0
  const attempts: { text: string; stage: string; accepted: boolean }[] = []
  const results: string[] = []
  const port: PublicHostPort = {
    roomId: initial.roomId,
    async read() { reads += 1; return current },
    async speak(text, stage) {
      const accepted = publicHostStageFingerprint(current) === stage
      attempts.push({ text, stage, accepted })
      return accepted
        ? { ok: true, requestId: 'req', replayed: false }
        : { ok: false, requestId: 'req', code: 'STALE_STAGE' }
    },
  }
  let releaseModel = () => {}
  const modelGate = new Promise<void>(resolve => { releaseModel = resolve })
  let signalStarted = () => {}
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  const requests: GenerateOptions[] = []
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(async options => {
      requests.push(options)
      signalStarted()
      await modelGate
      return { name: 'botc_host_say', args: { text: '请继续讨论。' } }
    }),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0, onResult: result => results.push(result) })
    await actor.poll()
    await started
    const pollStarted = Date.now()
    await actor.poll()
    assert.equal(reads, 2, '模型在途时仍可读取最新公开状态')
    assert(Date.now() - pollStarted < 500)

    // 房间在模型挂起期间继续推进到提名；公开主持没有权力阻塞或回退阶段。
    current = view({
      rule: { cursor: 3, events: [] },
      day: { ...initial.day!, stage: 'nomination' },
    })
    await actor.poll()
    assert.equal(reads, 3, '提名推进不依赖公开主持模型完成')

    releaseModel()
    await actor.whenIdle()
    assert.equal(requests.length, 1)
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0]?.accepted, false, '旧阶段播报在房间已被拒绝')
    assert.match(attempts[0]?.stage ?? '', /"stage":"free"/)
    assert.deepEqual(results, ['rejected'])
    assert.deepEqual(current.hostSpeech, [], '过期播报不能补发到新阶段')
  } finally {
    releaseModel()
    await runtime.close()
  }
})

test('同一局公开主持复用一条会话，公开历史按增量去重且旧前缀保持不变', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
  let current = view()
  const port: PublicHostPort = {
    roomId: current.roomId,
    async read() { return current },
    async speak() { return { ok: true, requestId: 'req', replayed: false } },
  }
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      if (requests.length === 1) return { name: 'botc_host_say', args: { text: '先讨论。' } }
      return undefined
    }),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0 })
    await actor.poll()
    await actor.whenIdle()
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1, '没有新公开变化不唤醒模型')

    current = view({
      rule: { cursor: 3, events: [{ cursor: 3, data: { type: 'rule.effect', kind: 'phase', data: { phase: 'nomination' } } }] },
      messages: [
        { kind: 'chat.public', from: 1, at: 10, text: '公开讨论' },
        { kind: 'chat.public', from: 1, at: 20, text: '新增公开讨论' },
      ],
    })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 2)
    const first = requests[0]!
    const second = requests[1]!
    assert.equal(first.sessionId, second.sessionId, '同一公开主持整局只使用一条会话')
    assert.equal(first.sessionId, actor.sessionId)
    assert.ok(second.messages.length > first.messages.length)
    assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages, '旧消息前缀原样保留')
    const firstInput = JSON.stringify(first.messages)
    const secondInput = JSON.stringify(second.messages)
    assert.match(firstInput, /公开讨论/)
    assert.doesNotMatch(secondInput.slice(JSON.stringify(first.messages).length), /"text":"公开讨论"/)
    const lastUser = second.messages.findLast(message => message.role === 'user')
    const lastText = lastUser?.content.find(block => block.type === 'text')?.text ?? ''
    const delta = JSON.parse(lastText) as { publicEvents: { cursor: number }[]; current: { ruleCursor: number } }
    assert.equal(delta.publicEvents[0]?.cursor, 3)
    assert.equal(delta.current.ruleCursor, 3)
    assert.doesNotMatch(secondInput, /HIDDEN_|grimoire|privateChat/)
    assert.equal(second.tools?.some(tool => tool.name === 'botc_host_say'), true)
    assert.equal(second.tools?.length, 1)
    await runtime.close()
  } finally {
    await runtime.close()
  }
})

test('公开主持一轮超时只取消当前轮，不销毁主线会话，下一公开变化继续使用原会话', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
  let current = view()
  const results: string[] = []
  const port: PublicHostPort = {
    roomId: current.roomId,
    async read() { return current },
    async speak() { return { ok: true, requestId: 'req', replayed: false } },
  }
  class TimedAdapter extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) {
      requests.push(options)
      if (requests.length === 1) {
        return (async function* () {
          await new Promise<void>(resolve => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
        })()
      }
      return super.stream(options)
    }
  }
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new TimedAdapter(() => ({ name: 'botc_host_say', args: { text: '继续讨论。' } })),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0, turnTimeoutMs: 25, onResult: result => results.push(result) })
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(results, ['failed'], '当前一轮超时结束且没有发布')
    assert.equal(requests.length, 1)

    current = view({ messages: [{ kind: 'chat.public', from: 1, at: 10, text: '公开讨论' }, { kind: 'chat.public', from: 1, at: 30, text: '超时后的新进展' }] })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length >= 2, true)
    assert.equal(new Set(requests.map(request => request.sessionId)).size, 1, '超时取消不重开会话')
    assert.equal(requests[0]?.sessionId, actor.sessionId)
    assert.match(JSON.stringify(requests[0]?.messages), /公开讨论/)
    const secondText = JSON.stringify(requests.at(-1)?.messages)
    assert.doesNotMatch(secondText, /超时后的新进展.*超时后的新进展/)
    assert.match(secondText, /超时后的新进展/)
    assert.deepEqual(results, ['failed', 'spoken'])
    await runtime.close()
  } finally {
    await runtime.close()
  }
})


test('公开主持模型只能看到公开投影，私密字段和混合会话材料不会进入上下文', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
  const secretView = {
    ...view(),
    grimoire: { role: 'HIDDEN_ROLE' },
    materials: { identity: { roleId: 'HIDDEN' } },
    privateChat: [{ from: 1, to: 2, text: 'HIDDEN_PRIVATE' }],
    messages: [{ kind: 'chat.public', from: 1, at: 10, text: '公开讨论' }],
  } as unknown as PublicHostView
  const port: PublicHostPort = {
    roomId: secretView.roomId,
    async read() { return secretView },
    async speak() { return { ok: true, requestId: 'req', replayed: false } },
  }
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return undefined
    }),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0 })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1)
    const text = JSON.stringify(requests[0]?.messages)
    assert.match(text, /公开讨论/)
    assert.doesNotMatch(text, /HIDDEN_|grimoire|materials|privateChat/)
    await runtime.close()
  } finally {
    await runtime.close()
  }
})


test('两条时间与内容相同的公开消息各保留一条，不按位置内容合并', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
  let current = view({
    messages: [
      { kind: 'chat.public', from: 1, at: 10, text: '重复内容' },
      { kind: 'chat.public', from: 1, at: 10, text: '重复内容' },
    ],
  })
  const port: PublicHostPort = {
    roomId: current.roomId,
    async read() { return current },
    async speak() { return { ok: true, requestId: 'req', replayed: false } },
  }
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => { requests.push(options); return undefined }),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0 })
    await actor.poll()
    await actor.whenIdle()
    const firstText = requests[0]?.messages.findLast(message => message.role === 'user')?.content.find(block => block.type === 'text')?.text ?? ''
    const firstDelta = JSON.parse(firstText) as { publicMessages: unknown[] }
    assert.equal(firstDelta.publicMessages.length, 2)

    current = view({
      messages: [
        { kind: 'chat.public', from: 1, at: 10, text: '重复内容' },
        { kind: 'chat.public', from: 1, at: 10, text: '重复内容' },
        { kind: 'chat.public', from: 1, at: 20, text: '第三条' },
      ],
    })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 2)
    const secondText = requests[1]?.messages.findLast(message => message.role === 'user')?.content.find(block => block.type === 'text')?.text ?? ''
    const secondDelta = JSON.parse(secondText) as { publicMessages: { text: string }[] }
    assert.deepEqual(secondDelta.publicMessages.map(message => message.text), ['第三条'])
    await runtime.close()
  } finally {
    await runtime.close()
  }
})

test('房间终局时中止在途公开主持轮次并及时释放会话', { timeout: 5000 }, async () => {
  let current = view()
  let cancelled = false
  let started = () => {}
  const requestStarted = new Promise<void>(resolve => { started = resolve })
  const port: PublicHostPort = {
    roomId: current.roomId,
    async read() { return current },
    async speak() { assert.fail('终局后不应公开发言') },
  }
  class HangingAdapter extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) {
      started()
      return (async function* () {
        await new Promise<void>(resolve => options.signal?.addEventListener('abort', () => {
          cancelled = true
          resolve()
        }, { once: true }))
      })()
    }
  }
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new HangingAdapter(() => undefined),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0, turnTimeoutMs: 5000 })
    await actor.poll()
    await requestStarted
    current = view({ phase: 'ended' })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(actor.finished, true)
    assert.equal(cancelled, true)
    assert.equal(cancelled && actor.finished, true)
    await runtime.close()
  } finally {
    await runtime.close()
  }
})


test('DSH prepareCall 超时且输入未 commit 时保留增量，下一窗口原样补入同一会话', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
  let current = view()
  const results: string[] = []
  class PrepareTimeoutAdapter extends DshSyntheticAdapter {
    calls = 0
    override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
      this.calls += 1
      if (this.calls === 1) {
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
        throw new Error('prepareCall aborted before user/message commit')
      }
      return super.prepareCall(provider, model, signal)
    }
    override stream(options: GenerateOptions) {
      requests.push(options)
      return super.stream(options)
    }
  }
  const adapter = new PrepareTimeoutAdapter(() => undefined)
  const port: PublicHostPort = {
    roomId: current.roomId,
    async read() { return current },
    async speak() { return { ok: true, requestId: 'req', replayed: false } },
  }
  const runtime = await createDshPublicHostRuntime({ model: 'fixture', adapter })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0, turnTimeoutMs: 25, onResult: result => results.push(result) })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(adapter.calls, 1, '首次 prepareCall 超时')
    assert.equal(requests.length, 0, '输入未 commit，没有模型请求')
    assert.deepEqual(results, ['failed'])

    current = view({
      messages: [
        { kind: 'chat.public', from: 1, at: 10, text: '公开讨论' },
        { kind: 'chat.public', from: 1, at: 30, text: '超时后的新进展' },
      ],
    })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.sessionId, actor.sessionId)
    const input = requests[0]?.messages.findLast(message => message.role === 'user')?.content.find(block => block.type === 'text')?.text ?? ''
    const delta = JSON.parse(input) as { publicMessages: { text: string }[] }
    assert.deepEqual(delta.publicMessages.map(message => message.text), ['公开讨论', '超时后的新进展'])
    assert.deepEqual(results, ['failed', 'silent'])
    await runtime.close()
  } finally {
    await runtime.close()
  }
})

test('输入已写入 user/message 后才超时时不重复追加，下一窗口只带新变化', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
  let current = view({
    messages: [
      { kind: 'chat.public', from: 1, at: 10, text: '已提交的公开讨论' },
    ],
  })
  class HangingStreamAdapter extends DshSyntheticAdapter {
    override stream(options: GenerateOptions) {
      requests.push(options)
      if (requests.length === 1) {
        return (async function* () {
          await new Promise<void>(resolve => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
        })()
      }
      return super.stream(options)
    }
  }
  const port: PublicHostPort = {
    roomId: current.roomId,
    async read() { return current },
    async speak() { return { ok: true, requestId: 'req', replayed: false } },
  }
  const runtime = await createDshPublicHostRuntime({
    model: 'fixture',
    adapter: new HangingStreamAdapter(() => undefined),
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0, turnTimeoutMs: 25 })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 1)

    current = view({
      messages: [
        { kind: 'chat.public', from: 1, at: 10, text: '已提交的公开讨论' },
        { kind: 'chat.public', from: 1, at: 40, text: '下一窗口的新变化' },
      ],
    })
    await actor.poll()
    await actor.whenIdle()
    assert.equal(requests.length, 2)
    const secondInput = requests[1]?.messages.findLast(message => message.role === 'user')?.content.find(block => block.type === 'text')?.text ?? ''
    const delta = JSON.parse(secondInput) as { publicMessages: { text: string }[] }
    assert.deepEqual(delta.publicMessages.map(message => message.text), ['下一窗口的新变化'])
    await runtime.close()
  } finally {
    await runtime.close()
  }
})


test('公开主持默认 high，实际请求发送 reasoning_effort high；显式 off 可关闭', { timeout: 8000 }, async t => {
  const requests: { thinking: unknown; effort: string | undefined }[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { thinking?: unknown; reasoning_effort?: string }
    requests.push({ thinking: body.thinking, effort: body.reasoning_effort })
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({
      id: 'host-mock', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'mock' }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const previousKey = process.env.BOTC_MODEL_API_KEY
  process.env.BOTC_MODEL_API_KEY = 'local-host-test'
  t.after(() => {
    if (previousKey === undefined) delete process.env.BOTC_MODEL_API_KEY
    else process.env.BOTC_MODEL_API_KEY = previousKey
  })
  const port = fakePort(view())
  const runtime = await createDshPublicHostRuntime({
    model: 'deepseek-v4.1-flash-1214', baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
  })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0 })
    await actor.poll()
    await actor.whenIdle()
  } finally {
    await runtime.close()
  }
  assert.ok(requests.length >= 1)
  for (const request of requests) {
    assert.deepEqual(request.thinking, { type: 'enabled' })
    assert.equal(request.effort, 'high')
  }

  const offRequests: { thinking: unknown; effort: string | undefined }[] = []
  const offServer = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { thinking?: unknown; reasoning_effort?: string }
    offRequests.push({ thinking: body.thinking, effort: body.reasoning_effort })
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end('data: ' + JSON.stringify({
      id: 'host-off-mock', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'mock' }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n')
  })
  offServer.listen(0, '127.0.0.1')
  t.after(() => { offServer.closeAllConnections(); offServer.close() })
  await once(offServer, 'listening')
  const offAddress = offServer.address()
  assert(offAddress && typeof offAddress !== 'string')
  const offRuntime = await createDshPublicHostRuntime({
    model: 'deepseek-v4.1-flash-1214', baseUrl: 'http://127.0.0.1:' + offAddress.port + '/v1', reasoning: 'off',
  })
  try {
    const actor = offRuntime.bind({ port: fakePort(view()), cooldownMs: 0 })
    await actor.poll()
    await actor.whenIdle()
  } finally {
    await offRuntime.close()
  }
  assert.ok(offRequests.length >= 1)
  for (const request of offRequests) {
    assert.deepEqual(request.thinking, { type: 'disabled' })
    assert.equal(request.effort, undefined)
  }
})

test('公开主持遇明确协议错误 只失败本轮并记录，不谎报主动沉默，也不伪造补发', { timeout: 5000 }, async () => {
  const port = fakePort(view())
  const traces: import('../../../packages/contracts/src/developer.ts').DeveloperEvent[] = []
  class RejectAdapter extends DshSyntheticAdapter {
    override async *stream() {
      yield { type: 'usage' as const, usage: { inputTokens: 5, outputTokens: 0, totalTokens: 5 } }
      yield { type: 'finish' as const, reason: { kind: 'error' as const, failure: { code: 'INVALID_REQUEST', message: 'unsupported parameter', status: 400 } } }
    }
  }
  const runtime = await createDshPublicHostRuntime({ model: 'fixture', adapter: new RejectAdapter(() => undefined) })
  try {
    const actor = runtime.bind({ port, cooldownMs: 0, retryWait: async () => assert.fail('永久错误不应退避'), onDeveloperEvent: event => traces.push(event) })
    await actor.poll()
    await actor.whenIdle()
    assert.deepEqual(port.spoken, [])
    const result = traces.find(event => event.event === 'public_host_result')
    assert.equal(result?.details.result, 'failed')
    assert.equal(result?.details.attemptedSubmission, false)
  } finally {
    await runtime.close()
  }
})
