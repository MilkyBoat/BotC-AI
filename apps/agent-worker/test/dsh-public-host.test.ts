import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { PublicHostView } from '../../../packages/contracts/src/table.ts'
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
  assert.match(prompt, /可以.*保持沉默/)
  assert.doesNotMatch(prompt, /HIDDEN_/)
})

test('公开主持独立工具只可发公开主持发言，能自主说或不调用工具保持沉默', { timeout: 5000 }, async () => {
  const requests: GenerateOptions[] = []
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
    const actor = runtime.bind({ port, cooldownMs: 0 })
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
  const stageFingerprint = JSON.stringify({
    day: 1, stage: 'free', publicStartsAt: 500, discussionEndsAt: 1000, speechSeat: null, speechDeadline: null,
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
    const readsBefore = reads
    const pollStarted = Date.now()
    await actor.poll()
    assert.equal(reads, readsBefore, '模型在途时公开主持轮询立即返回，不等待模型')
    assert(Date.now() - pollStarted < 500)

    // 房间在模型挂起期间继续推进到提名；公开主持没有权力阻塞或回退阶段。
    current = view({
      rule: { cursor: 3, events: [] },
      day: { ...initial.day!, stage: 'nomination' },
    })
    await actor.poll()
    assert.equal(reads, readsBefore, '提名推进不依赖公开主持模型完成')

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
