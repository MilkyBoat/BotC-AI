import { randomUUID } from 'node:crypto'
import type { Receipt, Rejection } from '../../contracts/src/index.ts'
import { isChatText } from '../../contracts/src/index.ts'
import { parseRuleCommand } from '../../contracts/src/rules.ts'
import type { RuleView, RuleWindow } from '../../contracts/src/rules.ts'
import { parseAgentConversationCommand, parseNoSubmissionCommand, parseTableCommand, turnDuration } from '../../contracts/src/table.ts'
import type {
  AgentConversationAction, AgentConversationOpportunity, DayStatus, PublicHostView,
  TableAction, TableEvent, TableMember, TableView,
} from '../../contracts/src/table.ts'
import type { RuleMatch } from '../../engine/src/rule-match.ts'
import type { TableBook } from '../../contracts/src/materials.ts'
import { adjudicatorMaterials, seatMaterials, withPublicSpeech } from '../../contracts/src/materials.ts'
import { projectEvents } from '../../visibility/src/events.ts'

type TableMatch = Pick<RuleMatch<never>, 'dispatch' | 'view' | 'publicView' | 'nextDeadline' | 'pendingWindow' | 'lastChoice' | 'setExpiryHold' | 'daySummary' | 'reanchorDay' | 'grimoireSnapshot' | 'stop'> & {
  /** 规则层确认该席位指定窗口没有提交；不产生主动选择或投票。 */
  failWindow?: (actor: number, windowId: string, now: number) => boolean
}

export interface TableProfile {
  title: string
  roleNames?: Readonly<Record<string, string>>
  /** 本桌绑定的公开规则与剧本角色卡，不含实际阵容。 */
  book?: TableBook
  seats: readonly number[]
  start(now: number): TableMatch | null
}

type StoredEvent = { audience: 'public' | readonly number[]; data: TableEvent; day?: number | null }
type PendingConversation = { phase: number; id: string; expiresAt: number; kind: 'speech' | 'free' }
type DayStage = 'speech' | 'free' | 'nomination'
type DayState = {
  day: number
  phase: number
  stage: DayStage
  seats: number[]
  speechIndex: number
  speechDeadline: number | null
  freeEndsAt: number
  nominationsEndsAt: number
  passed: Set<number>
  skipped: Set<number>
  acted: Set<number>
  pendingExecution: number | null
  opened: boolean
}

const conversationDuration = 45_000
/** 白天逐席公屏轮按当席控制器计：AI 20 秒，真人 120 秒；自由阶段保留 30 秒。 */
export const freeDiscussionDuration = 30_000
export { turnDuration }
/** 兼容旧导出名；实际按当席控制器取值。 */
export const speechTurnDuration = turnDuration
const openingCandidate = '开始提名'
const skipNominationCandidate = '跳过提名'
function hasIntent(window: RuleWindow | null | undefined, intent: NonNullable<RuleWindow['intent']>): boolean {
  return window?.intent === intent
}

/** 单个房间的状态只由同步服务端命令和计时器推进。 */
export class TableRoom {
  readonly host: number
  readonly id: string
  #profile: TableProfile
  #match: ReturnType<TableProfile['start']> = null
  #members = new Map<number, TableMember>()
  #events: StoredEvent[] = []
  #accepted = new Map<string, string>()
  #judgeAccepted = new Map<string, string>()
  #tickId = 0
  #externalAi: boolean
  #conversations = new Map<number, PendingConversation>()
  #publicSpeakerIndex = 0
  #stopped = false
  #finished = false
  #dayPhase: number | null = null
  #offersThisPhase = new Map<number, number>()
  #day: DayState | null = null
  #daySyncedFor: number | null = null

  constructor(id: string, name: string, profile: TableProfile, externalAi = false) {
    if (profile.seats.length === 0 || new Set(profile.seats).size !== profile.seats.length ||
        !profile.seats.every(seat => Number.isSafeInteger(seat) && seat > 0)) {
      throw new Error('房间配置必须提供互不重复的正整数席位')
    }
    this.id = id
    this.host = profile.seats[0]!
    this.#profile = profile
    this.#externalAi = externalAi
    this.join(name)
  }

  get playing(): boolean { return this.#match !== null }
  get deadline(): number | null {
    if (this.#stopped || this.#finished) return null
    const dayDeadline = this.#dayDeadline()
    const ruleDeadline = this.#match?.nextDeadline ?? null
    if (dayDeadline === null) return ruleDeadline
    // 发言/自由阶段不把引擎开日隐藏的“开始提名”窗口当作外部截止。
    if (this.#day && this.#day.stage !== 'nomination' && hasIntent(this.#match?.pendingWindow, 'open-nominations')) return dayDeadline
    return ruleDeadline === null ? dayDeadline : Math.min(dayDeadline, ruleDeadline)
  }
  get phase(): TableView['phase'] { return this.#stopped || this.#finished ? 'ended' : this.playing ? 'playing' : 'lobby' }

  forceEnd(now: number): boolean {
    if (this.#stopped || this.#finished) return true
    if (!this.#match?.stop(now)) return false
    this.#stopped = true
    this.#conversations.clear()
    return true
  }

  /** 本机试局入口：整桌席位都交给外部 AI，由服务端直接开局。 */
  startAllAi(now: number): boolean {
    if (this.playing) return false
    const match = this.#profile.start(now)
    if (!match) return false
    for (const seat of this.#profile.seats) {
      const member = this.#members.get(seat)
      if (member) { member.controller = 'ai'; member.ready = true }
      else this.#members.set(seat, { seat, name: `AI ${seat}`, controller: 'ai', ready: true })
    }
    this.#match = match
    this.#installExpiryHold()
    this.#syncDay(now)
    return true
  }

  #isAllAi(): boolean {
    return this.#members.size === this.#profile.seats.length &&
      [...this.#members.values()].every(member => member.controller === 'ai')
  }

  #controllerOf(seat: number): TableMember['controller'] {
    return this.#members.get(seat)?.controller ?? 'human'
  }

  #checkFinished(now: number): void {
    if (this.#finished || !this.#match) return
    const ended = this.#match.publicView(now).events.some(({ data }) =>
      data.type === 'rule.effect' && (data.kind === 'game-over' || data.kind === 'game-stopped'))
    if (!ended) return
    this.#finished = true
    this.#conversations.clear()
  }

  get aiSeats(): number[] {
    return [...this.#members.values()].filter(member => member.controller === 'ai').map(member => member.seat)
  }

  isAiSeat(seat: number): boolean {
    return this.#members.get(seat)?.controller === 'ai'
  }

  join(name: string): number | null {
    if (this.playing) return null
    const seat = this.#profile.seats.find(id => !this.#members.has(id))
    if (seat === undefined) return null
    this.#members.set(seat, { seat, name, controller: 'human', ready: false })
    return seat
  }

  tick(now: number): boolean {
    if (this.#stopped || this.#finished || !this.#match) return false
    let changed = false
    const pending = this.#match.pendingWindow
    const ruleDeadline = this.#match.nextDeadline
    const hiddenOpening = hasIntent(pending, 'open-nominations') && this.#day &&
      this.#day.stage !== 'nomination'
    if (!hiddenOpening && ruleDeadline !== null && now >= ruleDeadline) {
      const nominationTurn = this.#day?.stage === 'nomination' && this.#isNominationTurn(pending)
      const ok = this.#match.dispatch('system', {
        requestId: `table-clock-${++this.#tickId}`, epoch: 0, action: { type: 'tick' },
      }, now).ok
      if (ok) {
        changed = true
        if (nominationTurn && pending) this.#recordNominationChoice(pending, null, now)
      }
    }
    if (!this.#day) this.#syncDay(now)
    if (this.#catchUpDay(now)) changed = true
    if (changed) {
      this.#checkFinished(now)
      this.#syncDay(now)
      this.#refreshDay(now)
    }
    return changed
  }

  /** 每天白天：逐席公屏轮 → 独立自由公聊/直达私聊 → 提名倒计时。只在真实白天带时间字段时启用。 */
  #dayInfo(now: number): { phase: number; day: number; discussionEndsAt: number; nominationsEndsAt: number } | null {
    const events = this.#match?.publicView(now).events ?? []
    const latest = events.findLast(({ data }) => data.type === 'rule.effect' &&
      ['phase', 'day-start', 'night-start', 'game-over', 'game-stopped'].includes(data.kind))
    if (!latest || latest.data.type !== 'rule.effect' || latest.data.kind !== 'phase') return null
    const data = latest.data.data
    if (typeof data !== 'object' || data === null || Array.isArray(data) || !('phase' in data) || data.phase !== 'day') return null
    const { day, discussionEndsAt, nominationsEndAt, nominationsEndsAt: plural } = data as Record<string, unknown>
    const nominationDeadline = typeof nominationsEndAt === 'number' ? nominationsEndAt : plural
    if (typeof day !== 'number' || typeof discussionEndsAt !== 'number' || typeof nominationDeadline !== 'number') return null
    return { phase: latest.cursor, day, discussionEndsAt, nominationsEndsAt: nominationDeadline }
  }

  #dayDeadline(): number | null {
    if (!this.#day) return null
    if (this.#day.stage === 'speech') return this.#day.speechDeadline
    if (this.#day.stage === 'free') return this.#day.freeEndsAt
    return null
  }

  #publicAlive(): number[] {
    const summary = this.#match?.daySummary()
    if (summary?.publicAlive) return summary.publicAlive.filter(seat => this.#profile.seats.includes(seat))
    return [...this.#profile.seats]
  }

  #syncDay(now: number): void {
    const info = this.#dayInfo(now)
    if (!info) { this.#day = null; this.#daySyncedFor = null; return }
    if (this.#day?.phase === info.phase) return
    this.#daySyncedFor = now
    const seats = this.#publicAlive()
    const first = seats[0]
    const speechDeadline = first === undefined ? now : now + turnDuration(this.#controllerOf(first))
    this.#day = {
      day: info.day, phase: info.phase, stage: 'speech', seats, speechIndex: 0,
      speechDeadline, freeEndsAt: info.nominationsEndsAt, nominationsEndsAt: info.nominationsEndsAt,
      passed: new Set(), skipped: new Set(), acted: new Set(), pendingExecution: null, opened: false,
    }
    this.#conversations.clear()
    this.#offersThisPhase.clear()
    this.#publicSpeakerIndex = 0
    if (first !== undefined) this.#pushDayEvent({ kind: 'speech.turn', at: now, day: info.day, seat: first, deadline: speechDeadline }, info.day)
    this.#refreshDay(now)
  }

  #refreshDay(now: number): void {
    const day = this.#day
    if (!day) return
    const summary = this.#match?.daySummary()
    if (summary) {
      const alive = summary.publicAlive.filter(seat => this.#profile.seats.includes(seat))
      if (alive.length) day.seats = alive
      // 只用引擎当天权威 nominators；不扫跨日历史或前日提名事件。
      day.acted = new Set(summary.nominators)
      day.pendingExecution = summary.pendingExecution
    }
  }

  #isNominationTurn(window: RuleWindow | null | undefined): boolean {
    return Boolean(window && window.actor !== 'moderator' && !window.adjudication &&
      hasIntent(window, 'nomination-turn'))
  }

  #pushDayEvent(data: Extract<TableEvent, { kind: 'speech.turn' | 'speech.done' | 'speech.skip' | 'speech.timeout' | 'speech.unsubmitted' | 'chat.pass' | 'day.free' | 'day.nomination' | 'nomination.skip' | 'nomination.timeout' | 'nomination.unsubmitted' }>, day: number) {
    this.#events.push({ audience: 'public', data, day })
  }

  #advanceAfterSpeech(now: number, event: { kind: 'speech.done' | 'speech.skip' | 'speech.timeout' | 'speech.unsubmitted'; seat: number }) {
    const day = this.#day!
    this.#pushDayEvent({ ...event, at: now, day: day.day }, day.day)
    this.#conversations.clear()
    day.speechIndex += 1
    const next = day.seats[day.speechIndex]
    if (next !== undefined) {
      day.speechDeadline = now + turnDuration(this.#controllerOf(next))
      this.#pushDayEvent({ kind: 'speech.turn', at: now, day: day.day, seat: next, deadline: day.speechDeadline }, day.day)
      return
    }
    this.#enterFree(now)
  }

  #finishSpeech(seat: number, now: number, kind: 'speech.done' | 'speech.skip') {
    this.#advanceAfterSpeech(now, { kind, seat })
  }

  #timeoutSpeech(seat: number, now: number) {
    this.#advanceAfterSpeech(now, { kind: 'speech.timeout', seat })
  }

  #unsubmittedSpeech(seat: number, now: number) {
    this.#advanceAfterSpeech(now, { kind: 'speech.unsubmitted', seat })
  }

  #enterFree(now: number) {
    const day = this.#day!
    day.stage = 'free'
    day.speechDeadline = null
    day.passed = new Set()
    // 最后一席说完/超时才起算完整自由讨论；早先的引擎日内截止不截断这段。
    day.freeEndsAt = now + freeDiscussionDuration
    this.#conversations.clear()
    this.#offersThisPhase.clear()
    this.#publicSpeakerIndex = 0
    this.#pushDayEvent({ kind: 'day.free', at: now, day: day.day, deadline: day.freeEndsAt }, day.day)
  }

  #advanceDayClock(now: number): boolean {
    const day = this.#day
    if (!day) return false
    if (day.stage === 'speech') {
      const seat = day.seats[day.speechIndex]
      if (seat === undefined || day.speechDeadline === null || now < day.speechDeadline) return false
      this.#timeoutSpeech(seat, now)
      return true
    }
    if (day.stage === 'free' && now >= day.freeEndsAt) {
      this.#openNominations(now)
      return true
    }
    return false
  }

  /** 房间是提名阶段唯一闸门：自由讨论结束才替首位打开引擎的“开始提名”窗口。 */
  #openNominations(now: number) {
    const day = this.#day!
    if (day.stage === 'nomination') return
    // 真正打开引擎提名倒计时，并清掉旧的开日窗口截止（先于阶段切换，确保暂缓窗口被同步）。
    const reanchored = this.#match?.reanchorDay(now) ?? null
    if (reanchored !== null) day.nominationsEndsAt = reanchored
    day.stage = 'nomination'
    day.opened = true
    this.#conversations.clear()
    this.#pushDayEvent({ kind: 'day.nomination', at: now, day: day.day, deadline: day.nominationsEndsAt }, day.day)
    const pending = this.#match?.pendingWindow
    if (pending && hasIntent(pending, 'open-nominations')) {
      const actor = pending.actor
      if (typeof actor === 'number') {
        const epoch = this.#match!.view(actor, now).epoch
        this.#match!.dispatch(actor, {
          requestId: `table-open-nominations-${day.day}`, epoch,
          action: { type: 'rule.choose', windowId: pending.id, candidateId: openingCandidate },
        }, now)
      }
    }
    this.#refreshDay(now)
  }

  #recordNominationChoice(
    window: RuleWindow, candidateId: string | null, now: number, reason: 'timeout' | 'unsubmitted' = 'timeout',
  ) {
    const day = this.#day
    if (!day || day.stage !== 'nomination') return
    const actor = window.actor
    if (typeof actor !== 'number') return
    if (candidateId === skipNominationCandidate) {
      day.skipped.add(actor)
      this.#pushDayEvent({ kind: 'nomination.skip', at: now, day: day.day, seat: actor }, day.day)
    } else if (candidateId === null) {
      day.skipped.add(actor)
      this.#pushDayEvent(reason === 'unsubmitted'
        ? { kind: 'nomination.unsubmitted', phase: 'nomination', at: now, day: day.day, seat: actor }
        : { kind: 'nomination.timeout', at: now, day: day.day, seat: actor }, day.day)
    }
    this.#refreshDay(now)
  }

  #installExpiryHold() {
    this.#match?.setExpiryHold(window => {
      const stage = this.#day?.stage ?? null
      if (stage === null) return false
      return this.#isDeferredRuleWindow(window, stage)
    })
  }

  /** 追赶到当前时间的全部白天节点；用于命令入口，避免玩家跨过多个截止仍落回旧阶段。 */
  #catchUpDay(now: number): boolean {
    let changed = false
    let guard = 0
    while (this.#day && this.#advanceDayClock(now) && ++guard < 200) changed = true
    return changed
  }

  #isDeferredRuleWindow(window: RuleWindow, stage: DayStage | null): boolean {
    if (stage === null) return false
    if (hasIntent(window, 'open-nominations')) return true
    if (stage === 'nomination') return false
    return hasIntent(window, 'nomination-turn') ||
      hasIntent(window, 'nomination-reason') || hasIntent(window, 'nomination-response') ||
      hasIntent(window, 'ballot-intent') || hasIntent(window, 'ballot-confirm')
  }

  command(seat: number, input: unknown, now: number): Receipt {
    const command = parseTableCommand(input)
    if (!command) return { ok: false, code: 'INVALID_COMMAND', requestId: '' }
    const { epoch, requestId, action } = command
    const reject = (code: Rejection): Receipt => ({ ok: false, requestId, code })
    const member = this.#members.get(seat)
    if (!member) return reject('INVALID_ACTOR')
    const currentEpoch = this.#match?.view(seat, now).epoch ?? 0
    if (epoch !== currentEpoch) return reject('STALE_CONTROL')
    const key = `${seat}:${epoch}:${requestId}`
    const payload = JSON.stringify(action)
    const previous = this.#accepted.get(key)
    if (previous !== undefined) {
      return previous === payload ? { ok: true, requestId, replayed: true } : reject('REQUEST_CONFLICT')
    }
    if (this.#stopped || this.#finished) return reject('WRONG_PHASE')
    this.#syncDay(now)
    if (this.#catchUpDay(now)) return reject('EXPIRED')
    if (action.type === 'rule.choose' || action.type === 'rule.speak') {
      if (!this.#match) return reject('WRONG_PHASE')
      const active = this.#match.view(seat, now).windows.find(window => window.id === action.windowId)
      if (this.#day && this.#isDeferredRuleWindow(active ?? { id: '', actor: seat, expiresAt: 0, candidates: [] }, this.#day.stage)) {
        return reject('WRONG_PHASE')
      }
      const nominationWindow = this.#day?.stage === 'nomination' && active &&
        hasIntent(active, 'nomination-turn') ? active : undefined
      const receipt = this.#match.dispatch(seat, { ...command, action }, now)
      if (!receipt.ok) return receipt
      if (nominationWindow) {
        const outcome = this.#match.lastChoice(nominationWindow.id)
        if (outcome) this.#recordNominationChoice(nominationWindow, outcome.candidateId, now)
      }
      this.#checkFinished(now)
      this.#syncDay(now)
      this.#refreshDay(now)
    } else {
      const rejection = this.#apply(member, action, now)
      if (rejection) return reject(rejection)
    }
    this.#accepted.set(key, payload)
    return { ok: true, requestId, replayed: false }
  }

  aiCommand(seat: number, input: unknown, now: number): Receipt {
    const command = parseRuleCommand(input)
    if (!command) return { ok: false, code: 'INVALID_COMMAND', requestId: '' }
    if (!this.isAiSeat(seat)) return { ok: false, code: 'INVALID_ACTOR', requestId: command.requestId }
    if (command.action.type !== 'rule.choose' && command.action.type !== 'rule.speak') {
      return { ok: false, code: 'NOT_ALLOWED', requestId: command.requestId }
    }
    return this.command(seat, command, now)
  }

  aiView(seat: number, now: number): TableView {
    const view = this.view(seat, now)
    this.#ensureDayConversation(now)
    const opportunity = this.#conversation(seat, now)
    return opportunity ? { ...view, agentConversation: opportunity } : view
  }

  aiConversationCommand(seat: number, input: unknown, now: number): Receipt {
    const command = parseAgentConversationCommand(input)
    if (!command) return { ok: false, code: 'INVALID_COMMAND', requestId: '' }
    const { requestId, epoch, opportunityId, action } = command
    const reject = (code: Rejection): Receipt => ({ ok: false, requestId, code })
    if (action.type === 'chat.reply') return reject('NOT_ALLOWED')
    const member = this.#members.get(seat)
    if (!this.#externalAi || member?.controller !== 'ai') return reject('INVALID_ACTOR')
    if (!this.#match || this.#stopped || this.#finished) return reject('WRONG_PHASE')
    if (epoch !== this.#match.view(seat, now).epoch) return reject('STALE_CONTROL')
    const key = `${seat}:${epoch}:${requestId}`
    const payload = JSON.stringify({ opportunityId, action })
    const previous = this.#accepted.get(key)
    if (previous !== undefined) {
      return previous === payload ? { ok: true, requestId, replayed: true } : reject('REQUEST_CONFLICT')
    }
    this.#syncDay(now)
    if (this.#catchUpDay(now)) return reject('EXPIRED')
    const pending = this.#conversations.get(seat)
    if (pending?.id === opportunityId && now >= pending.expiresAt) return reject('EXPIRED')
    const current = this.#conversation(seat, now)
    if (current?.id !== opportunityId || !current.actions.some(candidate => candidate.type === action.type &&
        (!('seat' in candidate) || ('seat' in action && action.seat === candidate.seat)))) {
      return reject('NOT_ALLOWED')
    }
    const rejection = this.#apply(member, action, now)
    if (rejection) return reject(rejection)
    this.#conversations.delete(seat)
    this.#accepted.set(key, payload)
    return { ok: true, requestId, replayed: false }
  }

  /** 玩家 Worker 专用：本席窗口无提交，由房间或规则层按“未提交”处理，绝不代选或代投。 */
  decisionFailed(seat: number, input: unknown, now: number): Receipt {
    const command = parseNoSubmissionCommand(input)
    if (!command) return { ok: false, code: 'INVALID_COMMAND', requestId: '' }
    const { requestId, epoch, windowId } = command
    const reject = (code: Rejection): Receipt => ({ ok: false, requestId, code })
    const member = this.#members.get(seat)
    if (!this.#externalAi || member?.controller !== 'ai') return reject('INVALID_ACTOR')
    if (!this.#match) return reject('WRONG_PHASE')
    if (epoch !== this.#match.view(seat, now).epoch) return reject('STALE_CONTROL')
    const key = `${seat}:${epoch}:${requestId}`
    const payload = JSON.stringify({ kind: 'decision-failed', windowId })
    const previous = this.#accepted.get(key)
    // 已接受请求的重放先于对局状态检查，自然终局/强制结束后仍可幂等确认。
    if (previous !== undefined) {
      return previous === payload ? { ok: true, requestId, replayed: true } : reject('REQUEST_CONFLICT')
    }
    if (this.#stopped || this.#finished) return reject('WRONG_PHASE')
    this.#syncDay(now)
    if (this.#catchUpDay(now)) return reject('EXPIRED')
    const pending = this.#conversations.get(seat)
    if (pending?.id === windowId) {
      if (now >= pending.expiresAt) return reject('EXPIRED')
      if (pending.kind === 'speech') {
        const day = this.#day
        if (!day || day.stage !== 'speech' || day.seats[day.speechIndex] !== seat) return reject('NOT_ALLOWED')
        this.#conversations.delete(seat)
        this.#unsubmittedSpeech(seat, now)
      } else {
        this.#conversations.delete(seat)
        // 自由阶段没有提交不算主动放弃私聊；只结束本次机会并让下一 AI 继续。
        if (this.#day?.stage === 'free') this.#offerNextAiConversation(now)
      }
      this.#accepted.set(key, payload)
      return { ok: true, requestId, replayed: false }
    }
    const active = this.#match.view(seat, now).windows.find(window => window.id === windowId)
    if (!active) return reject('NOT_ALLOWED')
    if (this.#day && this.#isDeferredRuleWindow(active, this.#day.stage)) return reject('WRONG_PHASE')
    if (!this.#match.failWindow) return reject('NOT_ALLOWED')
    const nominationTurn = this.#day?.stage === 'nomination' && this.#isNominationTurn(active)
    if (!this.#match.failWindow(seat, windowId, now)) return reject('NOT_ALLOWED')
    if (nominationTurn) {
      this.#recordNominationChoice(active, null, now, 'unsubmitted')
    } else if (active.intent === 'nomination-reason' || active.intent === 'nomination-response') {
      const day = this.#day
      if (day) {
        this.#pushDayEvent({
          kind: 'nomination.unsubmitted', phase: active.intent === 'nomination-reason' ? 'reason' : 'response',
          at: now, day: day.day, seat,
        }, day.day)
      }
    }
    this.#checkFinished(now)
    this.#syncDay(now)
    this.#refreshDay(now)
    this.#conversations.delete(seat)
    this.#accepted.set(key, payload)
    return { ok: true, requestId, replayed: false }
  }

  publicHostView(now: number): PublicHostView {
    this.#checkFinished(now)
    this.#syncDay(now)
    if (this.#day) this.#refreshDay(now)
    const day = this.#dayStatus()
    return {
      roomId: this.id,
      title: this.#profile.title,
      phase: this.phase,
      members: [...this.#members.values()].map(member => ({ ...member })),
      rule: this.#match?.publicView(now) ?? { cursor: 0, events: [] },
      ...(day ? { day } : {}),
      messages: this.#events.flatMap(({ audience, data }) =>
        audience === 'public' && data.kind === 'chat.public' ? [{ ...data }] : []),
      hostSpeech: this.#events.flatMap(({ audience, data }) =>
        audience === 'public' && data.kind === 'host.speech' ? [{ ...data }] : []),
    }
  }

  /** 只给房间内置的公开主持使用：不接收席位、受众或魔典材料，只追加一条公开事件。 */
  publishHostSpeech(text: string, now: number): boolean {
    if (!this.playing || this.#stopped || this.#finished) return false
    if (!isChatText(text)) return false
    this.#events.push({ audience: 'public', data: { kind: 'host.speech', at: now, text: text.trim() }, day: this.#publicDay(now) })
    return true
  }

  #dayStatus(): DayStatus | undefined {
    const day = this.#day
    if (!day || this.#stopped || this.#finished) return undefined
    const remaining = day.seats.filter(seat => !day.skipped.has(seat) && !day.acted.has(seat))
    const turnSeat = day.stage === 'speech' ? day.seats[day.speechIndex] : undefined
    return {
      day: day.day,
      stage: day.stage,
      ...(turnSeat !== undefined ? { speechTurn: { seat: turnSeat, deadline: day.speechDeadline ?? 0 } } : {}),
      ...(day.stage === 'free' ? { freeEndsAt: day.freeEndsAt, freePassed: [...day.passed].sort((a, b) => a - b) } : {}),
      nominationsEndsAt: day.nominationsEndsAt,
      remainingNominators: day.stage === 'nomination' ? remaining : day.seats,
      pendingExecution: day.pendingExecution,
    }
  }

  adjudicatorView(now: number) {
    this.#checkFinished(now)
    const view = this.#match?.view('moderator', now) ?? null
    if (view && !view.windows.some(window => window.adjudication)) delete view.grimoire
    if (view && this.#profile.book) {
      const publicSpeech = this.#events.flatMap(({ audience, data, day }) =>
        audience === 'public' && data.kind === 'chat.public'
          ? [{ from: data.from, text: data.text, at: data.at, day: day ?? null }] : [])
      view.materials = withPublicSpeech(
        adjudicatorMaterials(this.#profile.book, view), publicSpeech, this.#publicDay(now))
    }
    return view
  }

  #publicDay(now: number): number | null {
    const events = this.#match?.publicView(now).events ?? []
    let day: number | null = null
    for (const { data } of events) {
      if (data.type !== 'rule.effect' || (data.kind !== 'phase' && data.kind !== 'day-start')) continue
      if (typeof data.data === 'object' && data.data !== null && !Array.isArray(data.data) &&
          'day' in data.data && typeof data.data.day === 'number') day = data.data.day
    }
    return day
  }

  developerGrimoire() {
    return this.#match?.grimoireSnapshot() ?? null
  }

  adjudicatorCommand(input: unknown, now: number): Receipt {
    const command = parseRuleCommand(input)
    if (!command) return { ok: false, code: 'INVALID_COMMAND', requestId: '' }
    const { requestId, action } = command
    if (action.type !== 'rule.adjudicate' && action.type !== 'rule.choose') {
      return { ok: false, code: 'NOT_ALLOWED', requestId }
    }
    if (!this.#match) return { ok: false, code: 'WRONG_PHASE', requestId }
    const key = `${command.epoch}:${requestId}`
    const payload = JSON.stringify(command.action)
    const previous = this.#judgeAccepted.get(key)
    if (previous !== undefined) {
      return previous === payload ? { ok: true, requestId, replayed: true } : { ok: false, code: 'REQUEST_CONFLICT', requestId }
    }
    if (this.#stopped || this.#finished) return { ok: false, code: 'WRONG_PHASE', requestId }
    const receipt = this.#match.dispatch('moderator', command, now)
    if (receipt.ok) {
      this.#judgeAccepted.set(key, payload)
      this.#checkFinished(now)
      this.#syncDay(now)
      this.#refreshDay(now)
    }
    return receipt
  }

  #apply(member: TableMember, action: Exclude<TableAction, { type: 'rule.choose' }>, now: number): Rejection | null {
    if (action.type === 'room.ready') {
      if (this.playing) return 'WRONG_PHASE'
      member.ready = action.ready
      return null
    }
    const seat = member.seat
    if (action.type === 'room.start') {
      if (this.playing) return 'WRONG_PHASE'
      if (seat !== this.host) return 'NOT_ALLOWED'
      if ([...this.#members.values()].some(player => !player.ready)) return 'NOT_READY'
      const match = this.#profile.start(now)
      if (!match) return 'NOT_ALLOWED'
      for (const id of this.#profile.seats) {
        if (!this.#members.has(id)) this.#members.set(id, { seat: id, name: `AI ${id}`, controller: 'ai', ready: true })
      }
      this.#match = match
      this.#installExpiryHold()
      this.#syncDay(now)
      return null
    }
    if (!this.playing) return 'WRONG_PHASE'
    if (action.type === 'speech.skip') {
      if (!this.#day || this.#day.stage !== 'speech' || this.#day.seats[this.#day.speechIndex] !== seat) return 'NOT_ALLOWED'
      this.#finishSpeech(seat, now, 'speech.skip')
      return null
    }
    if (action.type === 'chat.pass') {
      const day = this.#day
      if (!day || day.stage !== 'free') return 'WRONG_PHASE'
      if (day.passed.has(seat)) return 'NOT_ALLOWED'
      day.passed.add(seat)
      this.#pushDayEvent({ kind: 'chat.pass', at: now, day: day.day, seat }, day.day)
      this.#conversations.delete(seat)
      if (day.seats.every(id => day.passed.has(id))) {
        this.#openNominations(now)
      } else if (this.#isAllAi()) {
        this.#offerNextAiConversation(now)
      }
      return null
    }
    if (action.type === 'chat.public') {
      if (this.#day) {
        if (this.#day.stage === 'speech') {
          if (this.#day.seats[this.#day.speechIndex] !== seat) return 'NOT_ALLOWED'
          this.#events.push({ audience: 'public', data: { kind: action.type, from: seat, at: now, text: action.text }, day: this.#day.day })
          this.#finishSpeech(seat, now, 'speech.done')
          return null
        }
        if (this.#day.stage !== 'free') return 'WRONG_PHASE'
      }
      this.#events.push({ audience: 'public', data: { kind: action.type, from: seat, at: now, text: action.text }, day: this.#publicDay(now) })
      if (this.#externalAi) {
        if (member.controller === 'human') {
          this.#conversations.clear()
          this.#offerNextAiConversation(now, true)
        } else if (this.#isAllAi()) {
          this.#offerNextAiConversation(now)
        }
      }
      return null
    }
    if (action.type === 'chat.private') {
      const day = this.#day
      if (day) {
        if (day.stage !== 'free') return 'WRONG_PHASE'
      } else if (this.#conversationPhase(now) === null) {
        return 'WRONG_PHASE'
      }
      const peer = action.seat
      if (peer === seat || !this.#members.has(peer)) return 'NOT_ALLOWED'
      if (day && (day.passed.has(seat) || day.passed.has(peer))) return 'NOT_ALLOWED'
      this.#events.push({ audience: [seat, peer], data: { kind: action.type, from: seat, to: peer, at: now, text: action.text }, day: day?.day ?? null })
      if (this.#externalAi && this.isAiSeat(peer) && member.controller === 'human') {
        this.#offerAiConversation(peer, now, false)
      } else if (this.#externalAi && member.controller === 'ai' && !this.#conversations.has(seat)) {
        // AI 发起私聊只在它自己的机会被消耗后继续轮转，不额外占别的 AI 机会。
        this.#offerNextAiConversation(now)
      }
      return null
    }
    return 'WRONG_PHASE'
  }

  #conversationPhase(now: number): number | null {
    this.#syncDay(now)
    if (this.#day) return this.#day.stage === 'free' || this.#day.stage === 'speech' ? this.#day.phase : null
    const latest = this.#match?.publicView(now).events.findLast(({ data }) =>
      data.type === 'rule.effect' && ['phase', 'day-start', 'night-start', 'game-over', 'game-stopped'].includes(data.kind))
    if (!latest || latest.data.type !== 'rule.effect') return null
    const { kind, data } = latest.data
    if (kind === 'day-start') return latest.cursor
    if (kind !== 'phase' || !data || typeof data !== 'object' || !('phase' in data)) return null
    const phase = data.phase
    return phase === 'day' || phase === 'opening' || phase === 'discussion' ? latest.cursor : null
  }

  #resetPhase(phase: number) {
    if (this.#dayPhase === phase) return
    this.#dayPhase = phase
    this.#offersThisPhase.clear()
    this.#publicSpeakerIndex = 0
  }

  /** 白天：逐席 AI 只拿当值发言机会；自由阶段按公平轮转，配对私聊不会吃掉其他 AI 机会。 */
  #ensureDayConversation(now: number) {
    if (!this.#externalAi) return
    this.#syncDay(now)
    const phase = this.#conversationPhase(now)
    if (phase === null) return
    this.#resetPhase(phase)
    this.#dropExpired(now, phase)
    if (this.#day?.stage === 'speech') {
      const turn = this.#day.seats[this.#day.speechIndex]
      if (turn === undefined || !this.isAiSeat(turn)) return
      if (this.#conversation(turn, now, phase)) return
      this.#offerTurn(turn, phase, 'speech', now)
      return
    }
    if (!this.#isAllAi()) return
    if (this.aiSeats.some(seat => this.#conversation(seat, now, phase))) return
    this.#offerNextAiConversation(now)
  }

  #dropExpired(now: number, phase: number) {
    for (const [seat, pending] of [...this.#conversations]) {
      const speechMoved = pending.kind === 'speech' && this.#day &&
        (this.#day.stage !== 'speech' || this.#day.seats[this.#day.speechIndex] !== seat)
      if (pending.phase !== phase || now >= pending.expiresAt || speechMoved) this.#conversations.delete(seat)
    }
  }

  #availablePrivatePeers(seat: number): number[] {
    const day = this.#day
    return this.#profile.seats.filter(peer => {
      if (peer === seat || !this.#members.has(peer)) return false
      if (day?.stage === 'free' && (day.passed.has(seat) || day.passed.has(peer))) return false
      return true
    })
  }

  /** 每位 AI 在每个自由阶段的配额；至少 3 次，并随 AI 数量增加，保证轮转公平且阶段有限。 */
  #freeOfferLimit(): number {
    return Math.max(3, this.aiSeats.length)
  }

  #conversationActions(seat: number, pending: PendingConversation): AgentConversationAction[] {
    if (pending.kind === 'speech') return [{ type: 'chat.public' }, { type: 'speech.skip' }]
    const actions: AgentConversationAction[] = [{ type: 'chat.public' }]
    if (this.#day?.stage === 'free') actions.push({ type: 'chat.pass' })
    for (const peer of this.#availablePrivatePeers(seat)) actions.push({ type: 'chat.private', seat: peer })
    return actions
  }

  #offerNextAiConversation(now: number, force = false) {
    if (!this.#externalAi || (!this.#isAllAi() && !force)) return
    const phase = this.#conversationPhase(now)
    if (phase === null) return
    if (this.#day && this.#day.stage !== 'free') return
    this.#resetPhase(phase)
    const allAi = this.#isAllAi()
    if (allAi && this.aiSeats.some(seat => this.#conversation(seat, now, phase))) return
    const day = this.#day
    const seats = day ? day.seats : this.aiSeats
    if (!seats.length) return
    let chosen: { seat: number; index: number } | undefined
    for (let offset = 0; offset < seats.length; offset++) {
      const index = (this.#publicSpeakerIndex + offset) % seats.length
      const seat = seats[index]!
      if (!this.isAiSeat(seat) || (day?.stage === 'free' && day.passed.has(seat))) continue
      if (this.#conversation(seat, now, phase)) continue
      const count = this.#offersThisPhase.get(seat) ?? 0
      if (count >= this.#freeOfferLimit()) continue
      if (!chosen || count < (this.#offersThisPhase.get(chosen.seat) ?? 0)) chosen = { seat, index }
    }
    if (!chosen) return
    this.#publicSpeakerIndex = (chosen.index + 1) % seats.length
    this.#offerTurn(chosen.seat, phase, 'free', now)
  }

  #offerAiConversation(seat: number, now: number, countOffer: boolean) {
    if (!this.#externalAi || !this.isAiSeat(seat)) return
    const phase = this.#conversationPhase(now)
    if (phase === null) return
    if (this.#day && this.#day.stage !== 'free') return
    if (this.#day?.passed.has(seat)) return
    this.#resetPhase(phase)
    if (this.#conversation(seat, now, phase)) return
    const count = this.#offersThisPhase.get(seat) ?? 0
    if (countOffer && count >= this.#freeOfferLimit()) return
    if (countOffer) this.#offersThisPhase.set(seat, count + 1)
    this.#offerConversation(seat, phase, 'free', now)
  }

  #offerTurn(seat: number, phase: number, kind: PendingConversation['kind'], now: number) {
    if (kind === 'free') {
      this.#resetPhase(phase)
      const count = this.#offersThisPhase.get(seat) ?? 0
      if (count >= this.#freeOfferLimit()) return
      this.#offersThisPhase.set(seat, count + 1)
    }
    this.#offerConversation(seat, phase, kind, now)
  }

  #offerConversation(seat: number, phase: number, kind: PendingConversation['kind'], now: number) {
    let expiresAt = now + conversationDuration
    if (this.#day?.stage === 'speech') expiresAt = Math.min(expiresAt, this.#day.speechDeadline ?? expiresAt)
    if (this.#day?.stage === 'free') expiresAt = Math.min(expiresAt, this.#day.freeEndsAt)
    this.#conversations.set(seat, { phase, id: randomUUID(), expiresAt, kind })
  }

  #conversation(seat: number, now: number, phase = this.#conversationPhase(now)): AgentConversationOpportunity | undefined {
    const pending = this.#conversations.get(seat)
    if (!this.#externalAi || !pending || pending.phase !== phase || now >= pending.expiresAt) return
    if (pending.kind === 'speech' && (!this.#day || this.#day.stage !== 'speech' || this.#day.seats[this.#day.speechIndex] !== seat)) return
    if (this.#day?.stage === 'free' && pending.kind === 'free' && this.#day.passed.has(seat)) return
    const actions = this.#conversationActions(seat, pending)
    return actions.length ? { id: pending.id, expiresAt: pending.expiresAt, actions } : undefined
  }

  #visibleRule(seat: number, now: number, rule: RuleView | null): RuleView | null {
    if (!rule) return null
    const stage = this.#day?.stage ?? null
    if (stage === null) return rule
    const windows = rule.windows.filter(window => !(window.actor === seat && this.#isDeferredRuleWindow(window, stage)))
    return windows.length === rule.windows.length ? rule : { ...rule, windows }
  }

  view(seat: number, now: number): TableView {
    if (!this.#members.has(seat)) throw new Error('该席位不属于此房间')
    this.#checkFinished(now)
    this.#syncDay(now)
    if (this.#day) this.#refreshDay(now)
    const rule = this.#visibleRule(seat, now, this.#match?.view(seat, now) ?? null)
    const day = this.#dayStatus()
    return {
      roomId: this.id, title: this.#profile.title, seatLimit: this.#profile.seats.length,
      phase: this.phase, viewer: seat, host: this.host, epoch: rule?.epoch ?? 0,
      ...(this.#profile.roleNames ? { roleNames: this.#profile.roleNames } : {}),
      members: this.#profile.seats.flatMap(id => {
        const member = this.#members.get(id)
        return member ? [{ ...member }] : []
      }),
      rule, ...(day ? { day } : {}),
      events: projectEvents(this.#events, seat).events.map(event => event.data),
      ...(rule && this.#profile.book ? { materials: seatMaterials(this.#profile.book, rule, seat, this.id) } : {}),
    }
  }
}
