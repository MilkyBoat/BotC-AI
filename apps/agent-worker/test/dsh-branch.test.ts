import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { RoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import type { ModelUsageRecord } from '../../../packages/contracts/src/developer.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'
import { compactionConfig, mountDshCompaction, mountDshCompactionForRoute, dshContextWindow } from '../src/dsh-common.ts'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import { DshSyntheticAdapter } from '../src/dsh-stub.ts'

function moderatorPort(state: { windowId: string; epoch: number }) {
  return {
    viewer: 'moderator' as const,
    async read() {
      return {
        rule: {
          viewer: 'moderator' as const, epoch: state.epoch, cursor: 0, events: [],
          windows: [{ id: state.windowId, actor: 'moderator' as const, expiresAt: Date.now() + 30_000, candidates: [], adjudication: { seat: 3, roleId: 'f', hook: 'setup', rules: '规则', reminders: [], sources: ['f'] } }],
        },
        messages: [],
      }
    },
    async submit(command: { requestId: string }) { return { ok: true as const, requestId: command.requestId, replayed: false } },
  } satisfies RoomAgentPort
}

test('私密主持真实 DSH 分叉：子会话从已闭合前缀启动、只有只读建议工具，结果不唤醒主线而在下个窗口追加建议', { timeout: 10000 }, async () => {
  const state = { windowId: 'w1', epoch: 1 }
  const requests: GenerateOptions[] = []
  const metered: ModelUsageRecord[] = []
  let branchCalls = 0
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    if (options.tools?.some(tool => tool.name === 'botc_branch_advice')) return { name: 'botc_branch_advice', args: { advice: '建议检查3号' } }
    if (state.windowId === 'w2' && branchCalls++ === 0) return { name: 'botc_branch', args: { task: '分析3号是否可疑' } }
    return { name: 'botc_rule', args: { mode: 'normal', reason: '无需操作', tools: [] } }
  }) })
  try {
    const actor = runtime.bind({ port: moderatorPort(state), onModelUsage: record => metered.push(record) })
    await actor.poll(); await actor.whenIdle()
    state.windowId = 'w2'
    await actor.poll(); await actor.whenIdle()
    // 等后台子模型自然完成；不等待主线。
    for (let i = 0; i < 100 && !requests.some(options => options.tools?.some(tool => tool.name === 'botc_branch_advice')); i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const childRequest = requests.find(options => options.tools?.some(tool => tool.name === 'botc_branch_advice'))
    assert.ok(childRequest, '后台分支实际启动并请求模型')
    assert.deepEqual(childRequest.tools?.map(tool => tool.name), ['botc_branch_advice'], '分支只有只读建议工具，没有游戏写工具')
    await new Promise(resolve => setTimeout(resolve, 100))
    // 分支完成不唤醒主线；下个合法窗口才带建议追加。
    state.windowId = 'w3'
    await actor.poll(); await actor.whenIdle()
    const last = requests.at(-1)!
    assert.match(JSON.stringify(last.messages), /后台分支结果只是建议/)
    assert.match(JSON.stringify(last.messages), /建议检查3号/)
    // 结果不会在后续窗口重复追加。
    state.windowId = 'w4'
    await actor.poll(); await actor.whenIdle()
    const finalRequest = requests.at(-1)!
    const w4Input = JSON.stringify(finalRequest.messages.filter(m => m.role === 'user').at(-1)!.content)
    assert.equal(w4Input.includes('建议检查3号'), false, '建议不会在后续窗口重复追加')
    assert.equal((JSON.stringify(finalRequest.messages).match(/建议检查3号/g) ?? []).length, 1, '仅在会话历史保留一次')
    assert.ok(metered.some(record => record.phase === 'ended' && record.actor === 'moderator' && record.source === 'branch'))
    assert.ok(metered.some(record => record.phase === 'ended' && record.actor === 'moderator' && record.source === 'decision'))
    assert.doesNotMatch(JSON.stringify(metered), /建议检查3号|分析3号/)
  } finally {
    await runtime.close()
  }
})

test('私密主持换控权代次后，旧分叉建议不进入新代次窗口', { timeout: 10000 }, async () => {
  const state = { windowId: 'w1', epoch: 1 }
  const requests: GenerateOptions[] = []
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(options => {
    requests.push(options)
    if (options.tools?.some(tool => tool.name === 'botc_branch_advice')) return { name: 'botc_branch_advice', args: { advice: '旧代建议' } }
    if (state.windowId === 'w2' && state.epoch === 1) return { name: 'botc_branch', args: { task: '旧代分析' } }
    return { name: 'botc_rule', args: { mode: 'normal', reason: '无需操作', tools: [] } }
  }) })
  try {
    const actor = runtime.bind({ port: moderatorPort(state) })
    await actor.poll(); await actor.whenIdle()
    state.windowId = 'w2'
    await actor.poll(); await actor.whenIdle()
    for (let i = 0; i < 100 && !requests.some(options => options.tools?.some(tool => tool.name === 'botc_branch_advice')); i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const beforeCount = requests.length
    state.epoch = 2
    state.windowId = 'w3'
    await actor.poll(); await actor.whenIdle()
    const epoch2New = requests.slice(beforeCount)
    const w3User = epoch2New.at(-1)?.messages.filter(m => m.role === 'user').at(-1)
    assert.equal(JSON.stringify(w3User?.content ?? '').includes('旧代建议'), false, '旧代分支结果不得回流')
  } finally {
    await runtime.close()
  }
})


test('压缩策略按 200k 窗口和 128k 输出预留可解：阈值高于保留预算，不再静默失效', () => {
  const config = compactionConfig(128_000)
  assert.equal(config.maxTokens, 9_000)
  assert.equal(config.headroomTokens, 9_000)
  const messageBudget = dshContextWindow - 128_000
  const threshold = Math.min(dshContextWindow * config.thresholdRatio!, messageBudget - config.headroomTokens!)
  const retained = Math.floor(messageBudget * config.retainRatio!)
  assert.equal(threshold, 63_000)
  assert.equal(retained, 11_520)
  assert.ok(retained < threshold, '保留预算必须小于压缩阈值，否则官方配置会在运行时拒绝压缩')
  assert.throws(() => compactionConfig(384_000), /超过上下文窗口/)
})

test('压缩预留从 SDK 路由 defaultMaxTokens 解析，与实际计费 budget 一致', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore); await ctx.plugin(SessionData); await ctx.plugin(SessionProjection)
    class RouteBudgetAdapter extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return {
          provider, id: model, name: model, context: { contextWindow: dshContextWindow }, defaultMaxTokens: 128_000,
          reasoning: { efforts: [{ id: ReasoningEffortId('high'), name: 'high' }], defaultEffort: ReasoningEffortId('high') },
        }
      }
      override async *stream() {
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      }
    }
    ctx.llm.registerAdapter(['botc-model'], new RouteBudgetAdapter())
    await mountDshCompactionForRoute(ctx, 'botc-model', 'fixture')
    const engine = ctx.get('compaction') as { config?: { headroomTokens?: number; maxTokens?: number; retainRatio?: number } } | undefined
    assert.equal(engine?.config?.headroomTokens, 9_000, 'SDK route defaultMaxTokens 128k 对应摘要余量 9k')
    assert.equal(engine?.config?.maxTokens, 9_000)
    assert.equal(engine?.config?.retainRatio, 0.16)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('官方 compaction 最小链挂载后提供 compaction 与 tokenMeter，上下文窗口配置为 200000', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime); await ctx.plugin(SessionStore); await ctx.plugin(SessionData); await ctx.plugin(SessionProjection)
    await mountDshCompaction(ctx)
    assert.equal(Boolean(ctx.get('compaction')), true)
    assert.equal(Boolean(ctx.get('tokenMeter')), true)
    assert.equal(dshContextWindow, 200_000)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('后台分支入口在额度已满、无已闭合回合、已取消时明确拒绝而不是谎报已启动', { timeout: 12000 }, async () => {
  const state = { windowId: 'w1', epoch: 1 }
  const requests: GenerateOptions[] = []
  let branchStarts = 0
  let releaseChild: (() => void) | undefined
  const childGate = new Promise<void>(resolve => { releaseChild = resolve })
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(async options => {
    requests.push(options)
    if (options.tools?.some(tool => tool.name === 'botc_branch_advice')) {
      await childGate
      return { name: 'botc_branch_advice', args: { advice: '很晚的建议' } }
    }
    if (state.windowId === 'w1') return undefined
    if (state.windowId === 'w2') return { name: 'botc_branch', args: { task: '占槽分支一' } }
    if (state.windowId === 'w3') return { name: 'botc_branch', args: { task: '占槽分支二' } }
    if (state.windowId === 'w4') return { name: 'botc_branch', args: { task: '超额分支' } }
    if (state.windowId === 'fresh') return { name: 'botc_branch', args: { task: '无切点分支' } }
    return { name: 'botc_rule', args: { mode: 'normal', reason: '无需操作', tools: [] } }
  }) })
  try {
    const actor = runtime.bind({ port: moderatorPort(state) })
    state.windowId = 'fresh'
    await actor.poll(); await actor.whenIdle()
    assert.match(JSON.stringify(requests.at(-1)!.messages), /未启动后台分支：当前主线还没有已闭合的提交回合/)
    state.windowId = 'w2'
    await actor.poll(); await actor.whenIdle()
    state.windowId = 'w3'
    await actor.poll(); await actor.whenIdle()
    branchStarts = requests.filter(options => options.tools?.some(tool => tool.name === 'botc_branch_advice')).length
    assert.ok(branchStarts >= 1, '前两个分支已受理并开始')
    state.windowId = 'w4'
    await actor.poll(); await actor.whenIdle()
    assert.match(JSON.stringify(requests.at(-1)!.messages), /未启动后台分支：后台分支已达上限/)
    releaseChild?.()
  } finally {
    await runtime.close()
  }
})

test('后台分支超时自动取消并释放槽位，迟到结果不回流主线', { timeout: 12000 }, async () => {
  const state = { windowId: 'w1', epoch: 1 }
  const requests: GenerateOptions[] = []
  let branchCalls = 0
  const runtime = await createDshRoomRuntime({
    model: 'fixture', branchTimeoutMs: 30,
    adapter: new DshSyntheticAdapter(async options => {
      requests.push(options)
      if (options.tools?.some(tool => tool.name === 'botc_branch_advice')) {
        await new Promise(resolve => setTimeout(resolve, 200))
        return { name: 'botc_branch_advice', args: { advice: '超时建议' } }
      }
      if (state.windowId === 'w2' && branchCalls++ === 0) return { name: 'botc_branch', args: { task: '会被超时的分支' } }
      return { name: 'botc_rule', args: { mode: 'normal', reason: '无需操作', tools: [] } }
    }),
  })
  try {
    const actor = runtime.bind({ port: moderatorPort(state) })
    await actor.poll(); await actor.whenIdle()
    state.windowId = 'w2'
    await actor.poll(); await actor.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 280))
    state.windowId = 'w3'
    await actor.poll(); await actor.whenIdle()
    const w3 = JSON.stringify(requests.at(-1)!.messages.filter(m => m.role === 'user').at(-1)!.content)
    assert.equal(w3.includes('超时建议'), false, '超时分支结果不能回流')
  } finally {
    await runtime.close()
  }
})


test('直接调用分支入口时，已取消信号同步返回未受理', async () => {
  const { createDshBranchHost } = await import('../src/dsh-fork.ts')
  const runtime = await createDshRoomRuntime({ model: 'fixture', adapter: new DshSyntheticAdapter(() => undefined) })
  try {
    const actor = runtime.bind({ port: moderatorPort({ windowId: 'w1', epoch: 1 }) })
    // 没有活跃私密窗口时，真实入口返回明确“未启动”，而不是声称已启动。
    assert.match(actor.startBranch('无窗口分支'), /未启动后台分支/)
  } finally {
    await runtime.close()
  }
  // 不启动 DSH runtime 也可验证 host 层的取消与空槽语义。
  const ctx = { } as never
  const agent = {
    session: { readonlyView: () => ({ snapshotEvents: () => [] }) },
  } as never
  const host = createDshBranchHost({
    ctx, agent, deniedTools: [], epoch: () => 1,
    maxBranches: 1, branchTimeoutMs: 1000,
  })
  const cancelled = new AbortController()
  cancelled.abort()
  const cancelledResult = host.start('已取消分支', cancelled.signal)
  assert.equal(cancelledResult.accepted, false)
  assert.match(cancelledResult.reason ?? '', /取消/)
  const noCut = host.start('无切点分支')
  assert.equal(noCut.accepted, false)
  assert.match(noCut.reason ?? '', /已闭合/)
  await host.stop()
})
