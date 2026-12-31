import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { ReasoningEffortId, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { isChatText } from '../../../packages/contracts/src/index.ts'
import type { PublicHostView, TableEvent, TableMember } from '../../../packages/contracts/src/table.ts'
import { publicHostStageFingerprint } from '../../../packages/contracts/src/public-host-stage.ts'
import type { RuleEvent } from '../../../packages/contracts/src/rules.ts'
import type { DeveloperContent, DeveloperEvent } from '../../../packages/contracts/src/developer.ts'
import { dshContextWindow, mountDshCompactionForRoute } from './dsh-common.ts'
import { readDshOutputBudget, readDshReasoning } from './dsh-model-budget.ts'
import type { DshReasoning } from './dsh-model-budget.ts'
import { createModelUsageMeter } from './dsh-model-usage.ts'
import { publicHostFollowUpGuidance, publicHostLanguageGuidance } from './speech-style.ts'
import type { ModelUsageMeter, ModelUsageSink } from './dsh-model-usage.ts'
import { developerContent, modelFailureMetadata, observeDshDecision } from './dsh-trace.ts'
import { modelRetryState, recoverModelStep } from './dsh-retry.ts'
import type { RetryWait } from './dsh-retry.ts'

/** 与房间校验共用同一份实现；保留此处导出供既有调用方和测试使用。 */
export { publicHostStageFingerprint }

const hostTool = 'botc_host_say'
const keyEnv = 'BOTC_MODEL_API_KEY'
const provider = 'botc-model'

export interface PublicHostSpeechReceipt {
  ok: boolean
  requestId?: string
  replayed?: boolean
  code?: string
}

export interface PublicHostPort {
  readonly roomId?: string
  read(signal?: AbortSignal): Promise<PublicHostView | null>
  speak(text: string, stage: string, signal?: AbortSignal): Promise<PublicHostSpeechReceipt>
}

interface PublicHostPortOptions {
  baseUrl: string
  roomId: string
  readToken: string
  writeToken: string
}

class PublicHostRequestError extends Error {
  status: number

  constructor(status: number) {
    super(`公开主持接口请求失败，HTTP ${status}`)
    this.status = status
  }
}

function localRoomUrl(baseUrl: string): URL {
  const url = new URL(baseUrl)
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('BOTC_ROOM_URL 需为本机房间服务地址')
  }
  return url
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(5000)
  return signal ? AbortSignal.any([timeout, signal]) : timeout
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanMembers(value: unknown): TableMember[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((member): TableMember[] => {
    if (!isRecord(member) || typeof member.seat !== 'number' || typeof member.name !== 'string' ||
        (member.controller !== 'human' && member.controller !== 'ai') || typeof member.ready !== 'boolean') return []
    return [{ seat: member.seat, name: member.name, controller: member.controller, ready: member.ready }]
  })
}

function cleanPublicMessages(value: unknown): Extract<TableEvent, { kind: 'chat.public' }>[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((message): Extract<TableEvent, { kind: 'chat.public' }>[] => {
    if (!isRecord(message) || message.kind !== 'chat.public' || typeof message.from !== 'number' ||
        typeof message.at !== 'number' || typeof message.text !== 'string') return []
    return [{ kind: 'chat.public', from: message.from, at: message.at, text: message.text }]
  })
}

function cleanHostSpeech(value: unknown): Extract<TableEvent, { kind: 'host.speech' }>[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((speech): Extract<TableEvent, { kind: 'host.speech' }>[] => {
    if (!isRecord(speech) || speech.kind !== 'host.speech' || typeof speech.at !== 'number' ||
        typeof speech.text !== 'string') return []
    return [{ kind: 'host.speech', at: speech.at, text: speech.text }]
  })
}

function cleanDay(value: unknown): PublicHostView['day'] {
  if (!isRecord(value) || typeof value.day !== 'number' || typeof value.nominationsEndsAt !== 'number' ||
      (value.stage !== 'private' && value.stage !== 'poll' && value.stage !== 'free' && value.stage !== 'nomination') ||
      !Array.isArray(value.remainingNominators) || value.remainingNominators.some(seat => typeof seat !== 'number') ||
      (value.pendingExecution !== null && typeof value.pendingExecution !== 'number')) return undefined
  const publicStartsAt = typeof value.publicStartsAt === 'number' ? value.publicStartsAt : 0
  const discussionEndsAt = typeof value.discussionEndsAt === 'number' ? value.discussionEndsAt : 0
  const speechTurn = isRecord(value.speechTurn) && typeof value.speechTurn.seat === 'number' &&
    typeof value.speechTurn.deadline === 'number'
    ? { seat: value.speechTurn.seat, deadline: value.speechTurn.deadline } : undefined
  return {
    day: value.day, stage: value.stage, publicStartsAt, discussionEndsAt, nominationsEndsAt: value.nominationsEndsAt,
    remainingNominators: value.remainingNominators as number[],
    pendingExecution: value.pendingExecution,
    ...(speechTurn ? { speechTurn } : {}),
  }
}

function cleanRuleEvents(value: unknown): { cursor: number; data: RuleEvent }[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((event): { cursor: number; data: RuleEvent }[] => {
    if (!isRecord(event) || typeof event.cursor !== 'number' || !('data' in event)) return []
    return [{ cursor: event.cursor, data: event.data as RuleEvent }]
  })
}

/** 只保留公开投影字段；即使服务端多返回了字段，也不让它们进入模型上下文。 */
export function publicHostView(value: unknown, roomId?: string): PublicHostView | null {
  if (!isRecord(value) || typeof value.roomId !== 'string' || typeof value.title !== 'string' ||
      (value.phase !== 'lobby' && value.phase !== 'playing' && value.phase !== 'ended') ||
      (roomId !== undefined && value.roomId !== roomId) || !isRecord(value.rule) ||
      typeof value.rule.cursor !== 'number' || !Array.isArray(value.rule.events)) return null
  const day = cleanDay(value.day)
  const strategy = isRecord(value.strategy) && typeof value.strategy.rulesVersion === 'string' &&
    Array.isArray(value.strategy.instructions) && value.strategy.instructions.length > 0 &&
    value.strategy.instructions.every(item => typeof item === 'string' && item.trim())
    ? { rulesVersion: value.strategy.rulesVersion, instructions: [...value.strategy.instructions as string[]] }
    : undefined
  return {
    roomId: value.roomId,
    title: value.title,
    phase: value.phase,
    members: cleanMembers(value.members),
    rule: { cursor: value.rule.cursor, events: cleanRuleEvents(value.rule.events) },
    ...(day ? { day } : {}),
    messages: cleanPublicMessages(value.messages),
    hostSpeech: cleanHostSpeech(value.hostSpeech),
    ...(strategy ? { strategy } : {}),
  }
}

export function createPublicHostPort({ baseUrl, roomId, readToken, writeToken }: PublicHostPortOptions): PublicHostPort {
  const base = localRoomUrl(baseUrl)
  if (!/^[0-9A-F]{6}$/.test(roomId)) throw new Error('房间号需为六位大写十六进制字符')
  if (!readToken.trim()) throw new Error('缺少本机公开主持读令牌')
  if (!writeToken.trim()) throw new Error('缺少本机公开主持写令牌')
  const path = new URL(`/internal/rooms/${roomId}/public-host/`, base)
  const readAuthorization = `Bearer ${readToken}`
  const writeAuthorization = `Bearer ${writeToken}`

  return {
    roomId,
    async read(signal) {
      const response = await fetch(new URL('view', path), {
        headers: { Authorization: readAuthorization }, redirect: 'error', signal: requestSignal(signal),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new PublicHostRequestError(response.status)
      }
      const view = publicHostView(await response.json(), roomId)
      if (!view) throw new Error('房间返回了未经绑定的公开视图')
      return view
    },
    async speak(text, stage, signal) {
      const message = text.trim()
      if (!isChatText(message)) throw new Error('公开发言需要 1 至 300 字')
      const requestId = randomUUID()
      const command = { requestId, stage, action: { type: 'host.speak' as const, text: message } }
      const response = await fetch(new URL('commands', path), {
        method: 'POST', redirect: 'error', signal: requestSignal(signal),
        headers: { Authorization: writeAuthorization, 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new PublicHostRequestError(response.status)
      }
      const receipt = await response.json() as PublicHostSpeechReceipt
      if (!receipt || typeof receipt.ok !== 'boolean') throw new Error('房间没有返回有效的公开发言回执')
      return receipt
    },
  }
}

export function loadPublicHostPort(env: NodeJS.ProcessEnv, roomId: string): PublicHostPort {
  const writeToken = env.BOTC_PUBLIC_HOST_WRITE_TOKEN?.trim()
  if (!writeToken) throw new Error('缺少 BOTC_PUBLIC_HOST_WRITE_TOKEN')
  const readToken = env.BOTC_PUBLIC_HOST_TOKEN?.trim() || writeToken
  return createPublicHostPort({
    baseUrl: env.BOTC_ROOM_URL ?? 'http://127.0.0.1:3000', roomId, readToken, writeToken,
  })
}

const publicHostFallback = '你是本桌的公开 AI 主持人，只依据公开投影判断是否需要简短公开发言推动节奏；看不到私密材料，不要替玩家决定行动、改变规则或权限，不需要说话时不调用工具保持沉默。'

function publicHostInstruction(view?: PublicHostView): string {
  const strategy = view?.strategy
  const instructions = strategy?.instructions.length ? strategy.instructions : [publicHostFallback]
  return [...instructions, publicHostLanguageGuidance, publicHostFollowUpGuidance].join('\n')
}

function memberSnapshot(member: TableMember) {
  return { seat: member.seat, name: member.name, controller: member.controller, ready: member.ready }
}

function publicEventSnapshot(event: { cursor: number; data: RuleEvent }) {
  return { cursor: event.cursor, data: event.data }
}

function publicMessageSnapshot(message: Extract<TableEvent, { kind: 'chat.public' }>) {
  return { from: message.from, at: message.at, text: message.text }
}

function hostSpeechSnapshot(speech: Extract<TableEvent, { kind: 'host.speech' }>) {
  return { at: speech.at, text: speech.text }
}

/** 当前公开进度始终放在增量消息末尾；只包含公开字段。 */
export function publicHostProgress(view: Pick<PublicHostView, 'phase' | 'day' | 'members' | 'rule'>) {
  return {
    phase: view.phase,
    day: view.day ?? null,
    ruleCursor: view.rule.cursor,
    members: view.members.map(memberSnapshot),
  }
}

export function publicHostSnapshot(view: PublicHostView) {
  return {
    roomId: view.roomId,
    title: view.title,
    publicEvents: view.rule.events.map(publicEventSnapshot),
    publicMessages: view.messages.map(publicMessageSnapshot),
    hostSpeech: (view.hostSpeech ?? []).map(hostSpeechSnapshot),
    current: publicHostProgress(view),
  }
}

export function publicHostPrompt(view: PublicHostView): string {
  return `${publicHostInstruction(view)}\n${JSON.stringify(publicHostSnapshot(view))}`
}

type ModelBinding = { model: string; reasoning?: DshReasoning } & ({ adapter: LlmAdapter } | { baseUrl: string; maxTokens?: number })
type PublicHostResult = 'spoken' | 'silent' | 'rejected' | 'failed'

interface PublicHostActorOptions {
  port: PublicHostPort
  model?: string
  reasoning?: DshReasoning
  now?: () => number
  cooldownMs?: number
  turnTimeoutMs?: number
  retryWait?: RetryWait
  onResult?: (result: PublicHostResult) => void
  onModelUsage?: ModelUsageSink
  /** 仅本机开发者观察通道：只记录公开主持的实际输入、工具与结果，不进入玩家视图。 */
  onDeveloperEvent?: (event: DeveloperEvent) => void
}

interface HostTurn {
  stage: string
  deadline: number
  controller: AbortController
  spoke: boolean
  result: PublicHostResult
}

interface HostDecision {
  controller: AbortController
  modelRetry: ReturnType<typeof modelRetryState>
  done?: Promise<void>
  modelError?: boolean
  modelErrorCode?: string | undefined
}

interface HostDelta {
  initial: boolean
  events: { cursor: number; data: RuleEvent }[]
  messages: Extract<TableEvent, { kind: 'chat.public' }>[]
  hostSpeech: Extract<TableEvent, { kind: 'host.speech' }>[]
  progressKey: string
}

const toolOutput = {
  schema: { type: 'string' } as const,
  render: (_: unknown, result: string) => [{ type: 'text' as const, text: result }],
}

/** 公开主持整局共用一条主线会话：只拿公开投影，只有一个公开发言工具，可沉默。 */
export class DshPublicHostActor {
  #ctx: Context
  #options: PublicHostActorOptions
  #model: string
  #reasoning: DshReasoning
  #sessionId = randomUUID() as CreateAgentOptions['sessionId']
  #handle: AgentHandle | undefined
  #handlePromise: Promise<AgentHandle> | undefined
  #active: HostDecision | undefined
  #turn: HostTurn | undefined
  #lastAttemptAt = Number.NEGATIVE_INFINITY
  #stopped = false
  #finished = false
  #hasBaseline = false
  #lastProgressKey: string | undefined
  #seenEventCount = 0
  #seenMessageCount = 0
  #seenSpeechCount = 0
  #latest: PublicHostView | undefined
  #strategyKey: string | undefined
  #usageMeter: ModelUsageMeter
  #traceDecisionId: string | undefined

  constructor(ctx: Context, options: PublicHostActorOptions & { model: string; reasoning?: DshReasoning }, usageMeter: ModelUsageMeter) {
    this.#ctx = ctx
    this.#options = options
    this.#model = options.model
    this.#reasoning = options.reasoning ?? 'high'
    this.#usageMeter = usageMeter
  }

  get finished(): boolean { return this.#finished }
  get sessionId(): string { return this.#sessionId }

  #pendingDelta(view: PublicHostView): HostDelta | undefined {
    // 按投影中的位置取新后缀；同一时间、同一内容的两条独立消息也各算一条。
    const events = view.rule.events.slice(this.#seenEventCount)
    const messages = view.messages.slice(this.#seenMessageCount)
    const hostSpeech = (view.hostSpeech ?? []).slice(this.#seenSpeechCount)
    const progressKey = JSON.stringify(publicHostProgress(view))
    if (!this.#hasBaseline) return { initial: true, events, messages, hostSpeech, progressKey }
    const progressChanged = progressKey !== this.#lastProgressKey
    // 自己刚发的公开主持发言只随下一次有意义的变化带入，不单独唤醒，避免自循环。
    if (events.length === 0 && messages.length === 0 && !progressChanged) return undefined
    return { initial: false, events, messages, hostSpeech, progressKey }
  }

  #consume(delta: HostDelta): void {
    this.#seenEventCount += delta.events.length
    this.#seenMessageCount += delta.messages.length
    this.#seenSpeechCount += delta.hostSpeech.length
    this.#hasBaseline = true
    this.#lastProgressKey = delta.progressKey
  }

  #inputFor(view: PublicHostView, delta: HostDelta, strategy?: string): string {
    return JSON.stringify({
      ...(delta.initial ? { roomId: view.roomId, title: view.title } : {}),
      ...(strategy ? { strategy } : {}),
      publicEvents: delta.events.map(publicEventSnapshot),
      publicMessages: delta.messages.map(publicMessageSnapshot),
      hostSpeech: delta.hostSpeech.map(hostSpeechSnapshot),
      current: publicHostProgress(view),
    })
  }

  #trace(event: string, decisionId: string, details: Record<string, unknown> = {}, content?: DeveloperContent): void {
    if (!this.#options.onDeveloperEvent) return
    try {
      this.#options.onDeveloperEvent({
        actor: 'publicHost', at: new Date().toISOString(), event, decisionId, windowId: 'public-host', details,
        ...(content ? { content } : {}),
      })
    } catch {
      // 观察通道不可用时不能影响公开主持。
    }
  }

  #traceCurrent(event: string, details: Record<string, unknown> = {}, content?: DeveloperContent): void {
    if (this.#traceDecisionId) this.#trace(event, this.#traceDecisionId, details, content)
  }

  #ensureHandle(view: PublicHostView): Promise<AgentHandle> {
    if (this.#handle) return Promise.resolve(this.#handle)
    if (!this.#handlePromise) {
      const strategy = publicHostInstruction(view)
      this.#strategyKey = view.strategy ? `${view.strategy.rulesVersion}|${strategy}` : undefined
      this.#handlePromise = this.#ctx.agents.create({
        sessionId: this.#sessionId,
        agentOptions: {
          provider, model: this.#model,
          ...(this.#reasoning === 'off' ? {} : { reasoningEffort: ReasoningEffortId(this.#reasoning) }),
        },
        setup: (scope, agent) => {
          if (this.#options.onDeveloperEvent) {
            observeDshDecision(scope, agent, (event, details, content) => this.#traceCurrent(event, details ?? {}, content), true)
          }
          scope.on('agent/request-error', async ({ agent: target, turn, step, failure, signal }, next) => {
            if (target !== agent) return next()
            const active = this.#active
            const current = this.#turn
            if (!active || !current || current.spoke) return
            const outcome = await recoverModelStep({ state: active.modelRetry, turn, step, failure,
              signal: AbortSignal.any([signal, active.controller.signal]), deadline: current.deadline,
              now: this.#options.now ?? Date.now,
              ...(this.#options.retryWait === undefined ? {} : { retryWait: this.#options.retryWait }),
              isCurrent: () => this.#turn === current && !current.spoke &&
                this.#latest !== undefined && publicHostStageFingerprint(this.#latest) === current.stage,
              emit: (event, details) => this.#traceCurrent(event, details ?? {}), next })
            if (!outcome) {
              active.modelError = true
              active.modelErrorCode = modelFailureMetadata(failure).code
            }
            return outcome
          }, { prepend: true })
          scope.on('agent/error', ({ agent: target }) => {
            if (target === agent && this.#active && !this.#turn?.spoke) this.#active.modelError = true
          })
          scope.systemPrompt.section({
            name: 'botc:public-host',
            order: 100,
            interpolate: false,
            text: strategy,
          })
          scope.tools.register(defineTool({
            name: hostTool,
            description: '可选地发布一条公开主持发言；不调用则本轮保持沉默',
            parameters: { text: { type: 'string', required: true, description: '1 至 300 字的公开发言' } },
            output: toolOutput,
            execute: async ({ text }) => this.#say(text),
          }))
        },
      }).then(handle => {
        this.#handle = handle
        return handle
      }).catch(error => {
        this.#handlePromise = undefined
        throw error
      })
    }
    return this.#handlePromise
  }

  async #say(text: string): Promise<string> {
    const turn = this.#turn
    if (!turn) return '当前没有公开主持机会。'
    if (turn.spoke) return '本轮已经提交过公开发言，不再重复。'
    if (turn.controller.signal.aborted) return '本轮公开主持机会已结束。'
    turn.spoke = true
    this.#traceCurrent('engine_submit', { action: 'host.speak' })
    try {
      const receipt = await this.#options.port.speak(text, turn.stage, turn.controller.signal)
      this.#traceCurrent('engine_receipt', receipt.ok
        ? { ok: true, replayed: receipt.replayed === true }
        : { ok: false, ...(receipt.code ? { code: receipt.code } : {}) })
      if (!receipt.ok) {
        turn.result = 'rejected'
        return '公开发言未被房间接受。'
      }
      turn.result = 'spoken'
      return '公开发言已发布。'
    } catch {
      this.#traceCurrent('submission_error', { dispatched: true, aborted: turn.controller.signal.aborted })
      turn.result = 'failed'
      return '公开发言没有完成。'
    }
  }

  async #disposeHandle(): Promise<void> {
    const handle = this.#handle
    this.#handle = undefined
    this.#handlePromise = undefined
    if (handle) await handle.dispose()
  }

  async poll(signal?: AbortSignal): Promise<void> {
    if (this.#stopped || this.#finished) return
    const raw = await this.#options.port.read(signal)
    if (this.#stopped || signal?.aborted || !raw) return
    const view = publicHostView(raw, this.#options.port.roomId)
    if (!view) return
    this.#latest = view
    if (view.phase === 'ended') {
      this.#finished = true
      this.#active?.controller.abort()
      await this.whenIdle()
      await this.#disposeHandle()
      return
    }
    // 读取最新状态不被在途主持轮次阻塞；同一时刻仍只保留一个在途轮次。
    if (this.#active) return
    // 没有白天进度时不唤醒模型；夜间或尚未进入白天无需公开主持干预。
    if (view.phase !== 'playing' || !view.day) return
    const delta = this.#pendingDelta(view)
    if (!delta) return
    const now = (this.#options.now ?? Date.now)()
    if (now - this.#lastAttemptAt < (this.#options.cooldownMs ?? 20_000)) return
    this.#lastAttemptAt = now
    const controller = new AbortController()
    const abortOuter = () => controller.abort()
    signal?.addEventListener('abort', abortOuter, { once: true })
    const decision: HostDecision = { controller, modelRetry: modelRetryState() }
    this.#active = decision
    decision.done = this.#run(view, delta, decision).catch(() => {
      if (!controller.signal.aborted) this.#options.onResult?.('failed')
    }).finally(() => {
      signal?.removeEventListener('abort', abortOuter)
      if (this.#active === decision) this.#active = undefined
    })
  }

  async #run(view: PublicHostView, delta: HostDelta, decision: HostDecision): Promise<void> {
    const { controller } = decision
    const stage = publicHostStageFingerprint(view)
    if (!stage) return
    const traceDecisionId = randomUUID()
    this.#traceDecisionId = traceDecisionId
    this.#trace('decision_started', traceDecisionId, { kind: 'public-host', stage })
    let timedOut = false
    // 阶段指纹变化即取消当前轮次，不等 turnTimeoutMs，也不让旧播报阻塞新阶段进入下一轮。
    const fingerprintTimer = setInterval(() => {
      const latest = this.#latest
      if (latest && publicHostStageFingerprint(latest) !== stage) controller.abort()
    }, 200)
    fingerprintTimer.unref()
    const timeoutMs = this.#options.turnTimeoutMs ?? 15_000
    const timeout = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    const turn: HostTurn = { stage, controller, deadline: (this.#options.now ?? Date.now)() + timeoutMs, spoke: false, result: 'silent' }
    let failed = false
    try {
      const handle = await this.#ensureHandle(view)
      if (controller.signal.aborted) return
      const cancel = () => {
        handle.agent.cancel({ kind: 'hook', reason: 'BotC 公开主持机会结束' })
      }
      controller.signal.addEventListener('abort', cancel, { once: true })
      try {
        this.#turn = turn
        const strategy = publicHostInstruction(view)
        const strategyKey = view.strategy ? `${view.strategy.rulesVersion}|${strategy}` : undefined
        const strategyDelta = strategyKey !== undefined && strategyKey !== this.#strategyKey
        const inputText = this.#inputFor(view, delta, strategyDelta ? strategy : undefined)
        const input = createUserMessage({
          content: [{ type: 'text', text: inputText }], source: { kind: 'user' },
        })
        let committed = false
        let tracedInput = false
        const stopCommitWatch = handle.agent.ctx.on('session/event', (session, event) => {
          if (session.id === handle.agent.session.id && event.type === 'user/message' &&
              event.data.id === input.id) {
            committed = true
            if (!tracedInput) {
              tracedInput = true
              this.#trace('session_input', traceDecisionId, { sessionId: handle.agent.session.id, model: this.#model },
                developerContent('input', inputText))
            }
          }
        })
        try {
          const { onModelUsage } = this.#options
          await this.#usageMeter.follow(handle.agent.session.id,
            onModelUsage && { actor: 'publicHost', source: 'decision', scene: 'public-host', emit: onModelUsage }, async () => {
              handle.agent.followup(input)
              await handle.agent.whenIdle()
            })
        } finally {
          stopCommitWatch()
        }
        // 只有 DSH 已把这条输入真正写入 user/message 才推进公开投影游标。
        // prepareCall 超时或被取消时 whenIdle 也会返回，但未提交的增量必须留到下一窗口。
        if (committed) {
          if (strategyDelta) this.#strategyKey = strategyKey
          this.#consume(delta)
        }
      } finally {
        controller.signal.removeEventListener('abort', cancel)
        if (this.#turn === turn) this.#turn = undefined
      }
    } catch {
      failed = true
    } finally {
      clearInterval(fingerprintTimer)
      clearTimeout(timeout)
      const result = failed || decision.modelError || (controller.signal.aborted && turn.result === 'silent') ? 'failed' : turn.result
      const traceResult = turn.result === 'spoken' ? 'spoken'
        : turn.result === 'rejected' ? 'rejected'
          : controller.signal.aborted ? (timedOut ? 'timeout' : 'cancelled')
            : decision.modelError ? 'failed' : failed ? 'failed' : 'silent'
      this.#trace('public_host_result', traceDecisionId, {
        result: traceResult, ...(timedOut ? { timeout: true } : {}),
        ...(decision.modelErrorCode ? { modelErrorCode: decision.modelErrorCode } : {}),
        aborted: controller.signal.aborted, attemptedSubmission: turn.spoke,
      })
      this.#trace('decision_ended', traceDecisionId, {
        aborted: controller.signal.aborted, attemptedSubmission: turn.spoke, result: traceResult,
      })
      if (this.#traceDecisionId === traceDecisionId) this.#traceDecisionId = undefined
      this.#options.onResult?.(result)
    }
  }

  async whenIdle(): Promise<void> { await this.#active?.done }

  async stop(): Promise<void> {
    this.#stopped = true
    this.#active?.controller.abort()
    await this.whenIdle()
    await this.#disposeHandle()
  }
}

/** 只装公开主持所需的内存会话与工具，不注册玩家、裁定、证据或对话工具。 */
export async function createDshPublicHostRuntime(model: ModelBinding) {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionData)
    await ctx.plugin(SessionProjection)
    if ('adapter' in model) ctx.llm.registerAdapter([provider], model.adapter)
    else {
      const deepSeekV4 = /^deepseek-v4(?:[.-]|$)/i.test(model.model) ||
        /(^|\.)deepseek\.com$/i.test(new URL(model.baseUrl).hostname)
      const reasoning = model.reasoning ?? 'high'
      const reasoningEfforts = deepSeekV4
        ? { off: 'none', low: 'low', medium: 'high', high: 'high' }
        : reasoning !== 'off' ? { off: 'none', low: 'low', medium: 'medium', high: 'high' } : undefined
      await ctx.plugin(PiAi, {
        providers: {
          [provider]: {
            api: 'openai-completions', apiKeyEnv: keyEnv, baseURL: model.baseUrl,
            // BotC 在 SDK 的同一步恢复入口统一计算预算，不叠加通用路由重试。
            retryPolicy: { mode: 'normal', maxRetries: 0 },
            ...(deepSeekV4 ? { compat: { thinkingFormat: 'deepseek' } } : {}),
            models: [{
              id: model.model, contextWindow: dshContextWindow,
              maxTokens: readDshOutputBudget(model.maxTokens?.toString()),
              ...(reasoningEfforts ? { reasoningEfforts } : {}),
            }],
          },
        },
      })
    }
    // 压缩预留必须与 SDK 实际路由输出上限一致；先注册适配器，再按路由解析默认 output cap。
    await mountDshCompactionForRoute(ctx, provider, model.model)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await ctx.plugin(NativeToolRegistry, { allow: [hostTool] })
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, {})
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
  const usageMeter = createModelUsageMeter(ctx)
  const actors = new Set<DshPublicHostActor>()
  return {
    bind(options: Omit<PublicHostActorOptions, 'model'>) {
      const actor = new DshPublicHostActor(ctx, { ...options, model: model.model, reasoning: model.reasoning ?? 'high' }, usageMeter)
      actors.add(actor)
      return actor
    },
    async close() {
      await Promise.all([...actors].map(actor => actor.stop()))
      await ctx.fiber.dispose()
    },
  }
}
