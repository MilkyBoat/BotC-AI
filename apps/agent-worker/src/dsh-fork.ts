import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, buildForkSeed } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ModelUsageMeter, ModelUsageSink } from './dsh-model-usage.ts'

/** 异步分叉只产出建议文本；不能获得任何游戏写工具。 */
export const adviceTool = 'botc_branch_advice'
const toolOutput = {
  schema: { type: 'string' } as const,
  render: (_: unknown, result: string) => [{ type: 'text' as const, text: result }],
}
/** 后台分支独立短上限；从创建子会话覆盖到推理结束，超时立即释放槽位。 */
export const defaultBranchTimeoutMs = 20_000

export interface ForkResult {
  branchId: string
  task: string
  status: 'completed' | 'failed' | 'cancelled' | 'stale'
  advice: string
  /** 分支启动时的私密主持控权代次；跨代结果不进入当前主线。 */
  epoch: number
}

export interface BranchStartResult {
  accepted: boolean
  branchId: string
  reason?: string
  done: Promise<ForkResult>
}

export interface DshBranchHost {
  /** 同步校验切点、取消和空槽；立即返回启动结果，不阻塞主线。 */
  start(task: string, signal?: AbortSignal): BranchStartResult
  whenIdle(): Promise<void>
  stop(): Promise<void>
  /** 只读取当前代次、已到期且不早于主线位置的建议，不消费。 */
  peekPendingForWindow(epoch: number, mainlineSeq: number): ForkResult[]
  /** DSH 已把建议写入主线 user/message 后再确认消费。 */
  ackPending(branchIds: readonly string[]): void
  /** 控权代次切换时取消旧分支并丢弃旧结果。 */
  invalidateEpoch(): void
}

/** 私密主持后台分叉接口的别名。 */
export type DshModeratorBranchController = DshBranchHost

/**
 * 私密主持主线的后台分叉入口。分支基于主会话当前已闭合的提交前缀，
 * 只装只读建议工具；结果单条写入 outbox，由主线在下一个合法窗口追加，不唤醒已完成窗口。
 */
export function createDshBranchHost(options: {
  ctx: Context
  agent: Agent
  deniedTools: readonly string[]
  epoch: () => number
  maxBranches?: number
  branchTimeoutMs?: number
  now?: () => number
  metering?: { meter: ModelUsageMeter; emit: ModelUsageSink }
}): DshBranchHost {
  const { ctx, agent } = options
  const maxBranches = options.maxBranches ?? 2
  const timeoutMs = options.branchTimeoutMs ?? defaultBranchTimeoutMs
  const running = new Map<string, AbortController>()
  const tasks = new Set<Promise<ForkResult>>()
  const finished: ForkResult[] = []
  let stopped = false

  function lastBalancedCut(events: readonly SessionEvent[]): number | undefined {
    // 只选已经闭合的 turn/end 前缀，不把在途 tool_call 或排队命令带进子会话。
    let openTurn = false
    let latest: number | undefined
    for (const event of events) {
      if (event.type === 'turn/start') openTurn = true
      else if (event.type === 'turn/end' && openTurn) {
        openTurn = false
        latest = event.seq
      }
    }
    return latest
  }

  function rejected(branchId: string, task: string, epoch: number, status: 'failed' | 'cancelled', reason: string): BranchStartResult {
    return {
      accepted: false,
      branchId,
      reason,
      done: Promise.resolve({ branchId, task, status, advice: '', epoch }),
    }
  }

  async function run(
    branchId: string,
    controller: AbortController,
    task: string,
    epoch: number,
    events: readonly SessionEvent[],
    cut: number,
  ): Promise<ForkResult> {
    let adviceText = ''
    try {
      const source = agent.session
      const childId = SessionId(randomUUID())
      const seed = buildForkSeed(events, cut as never)
      const handle: AgentHandle = await ctx.agents.create({
        sessionId: childId,
        signal: controller.signal,
        seed,
        inheritedEventCount: SessionLogOffset(cut + 1),
        parentSource: { sessionId: source.id, endSeq: SessionLogOffset(cut + 1) },
        meta: { parentSession: source.id, isSeeded: true },
        agentOptions: {
          ...(agent.options.provider === undefined ? {} : { provider: agent.options.provider }),
          ...(agent.options.model === undefined ? {} : { model: agent.options.model }),
          ...(agent.options.reasoningEffort === undefined ? {} : { reasoningEffort: agent.options.reasoningEffort }),
        },
        setup: (scope, child) => {
          // 分支与主线同权限域，但只允许只读建议工具，没有游戏写工具。
          scope.tools.restrict({ deny: options.deniedTools })
          scope.tools.register(defineTool({
            name: adviceTool,
            description: '提交本分支的最终建议文本给主线；不执行任何游戏动作。',
            parameters: { advice: { type: 'string', required: true, description: '给主线的建议结论' } },
            output: toolOutput,
            execute: async ({ advice }) => {
              adviceText = advice
              return '建议已记录，请结束本回合。'
            },
          }))
          child.inbox.clear()
        },
      })
      const cancel = () => { handle.agent.cancel({ kind: 'hook', reason: `BotC 分支 ${branchId} 已结束` }) }
      controller.signal.addEventListener('abort', cancel, { once: true })
      if (controller.signal.aborted) cancel()
      try {
        if (controller.signal.aborted) return { branchId, task, status: 'cancelled', advice: adviceText, epoch }
        const input = createUserMessage({
          content: [{ type: 'text', text: `[后台分支任务]\n${task}\n只输出建议，不执行游戏动作；调用 ${adviceTool} 提交最终建议。` }],
          source: { kind: 'user' },
        })
        const act = async () => {
          handle.agent.followup(input)
          await handle.agent.whenIdle()
        }
        const { metering } = options
        if (metering) await metering.meter.follow(childId, { actor: 'moderator', source: 'branch', scene: 'branch', emit: metering.emit }, act)
        else await act()
        const status = controller.signal.aborted ? 'cancelled' : adviceText ? 'completed' : 'failed'
        return { branchId, task, status, advice: adviceText, epoch }
      } finally {
        controller.signal.removeEventListener('abort', cancel)
        await handle.dispose().catch(() => {})
      }
    } catch {
      return {
        branchId, task,
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        advice: adviceText, epoch,
      }
    }
  }

  const host: DshBranchHost = {
    start(task, signal) {
      const branchId = randomUUID()
      const epoch = options.epoch()
      if (stopped || signal?.aborted) {
        return rejected(branchId, task, epoch, 'cancelled', '后台分支已取消。')
      }
      if (running.size >= maxBranches) {
        return rejected(branchId, task, epoch, 'failed', '后台分支已达上限，请稍后或先完成已有分支。')
      }
      const events = agent.session.readonlyView().snapshotEvents()
      const cut = lastBalancedCut(events)
      if (cut === undefined) {
        return rejected(branchId, task, epoch, 'failed', '当前主线还没有已闭合的提交回合，不能启动后台分支。')
      }
      const controller = new AbortController()
      const abortOuter = () => {
        controller.abort()
        running.delete(branchId)
      }
      signal?.addEventListener('abort', abortOuter, { once: true })
      running.set(branchId, controller)
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        running.delete(branchId)
        controller.abort(new Error('BotC 后台分支超时'))
      }, timeoutMs)
      const taskPromise = run(branchId, controller, task, epoch, events, cut).then(result => {
        if (!timedOut && !stopped && options.epoch() === epoch && result.status === 'completed') {
          finished.push(result)
        }
        return result
      }).catch((): ForkResult => ({
        branchId, task, status: controller.signal.aborted ? 'cancelled' : 'failed', advice: '', epoch,
      })).finally(() => {
        clearTimeout(timer)
        running.delete(branchId)
        signal?.removeEventListener('abort', abortOuter)
      })
      tasks.add(taskPromise)
      taskPromise.then(() => { tasks.delete(taskPromise) }, () => { tasks.delete(taskPromise) })
      return { accepted: true, branchId, done: taskPromise }
    },
    async whenIdle() {
      await Promise.all([...tasks])
    },
    async stop() {
      stopped = true
      for (const controller of running.values()) controller.abort()
      running.clear()
      await Promise.all([...tasks].map(item => item.catch(() => undefined)))
    },
    peekPendingForWindow(epoch, mainlineSeq) {
      return finished.filter(item => item.epoch === epoch && item.status === 'completed').slice()
    },
    ackPending(branchIds) {
      const ids = new Set(branchIds)
      for (let index = finished.length - 1; index >= 0; index -= 1) {
        if (ids.has(finished[index]!.branchId)) finished.splice(index, 1)
      }
    },
    invalidateEpoch() {
      for (const controller of running.values()) controller.abort()
      running.clear()
      finished.length = 0
    },
  }
  return host
}
