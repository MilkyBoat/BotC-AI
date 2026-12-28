import { randomUUID } from 'node:crypto'
import type { Receipt, Rejection } from '../../contracts/src/index.ts'
import { isChatText } from '../../contracts/src/index.ts'
import { parseRuleCommand } from '../../contracts/src/rules.ts'
import type { RuleView, RuleViewer, RuleWindow } from '../../contracts/src/rules.ts'
import { parseAgentConversationCommand, parseTableCommand } from '../../contracts/src/table.ts'
import type {
  AgentConversationAction, AgentConversationOpportunity, DayStatus, PublicHostView,
  TableAction, TableEvent, TableMember, TableView,
} from '../../contracts/src/table.ts'
import type { RuleMatch } from '../../engine/src/rule-match.ts'
import type { TableBook } from '../../contracts/src/materials.ts'
import { adjudicatorMaterials, seatMaterials, withPublicSpeech } from '../../contracts/src/materials.ts'
import { projectEvents } from '../../visibility/src/events.ts'

export interface TableProfile {
  title: string
  roleNames?: Readonly<Record<string, string>>
  /** 本桌绑定的公开规则与剧本角色卡，不含实际阵容。 */
  book?: TableBook
  seats: readonly number[]
  start(now: number): Pick<RuleMatch<never>, 'dispatch' | 'view' | 'publicView' | 'nextDeadline' | 'pendingWindow' | 'lastChoice' | 'setExpiryHold' | 'daySummary' | 'reanchorDay' | 'grimoireSnapshot' | 'stop'> | null
}

type ChatState = { invitedBy: number; expiresAt: number } | { active: true }
type ChatAction = Extract<TableAction, { seat: number }>
type StoredEvent = { audience: 'public' | readonly number[]; data: TableEvent; day?: number | null }
type PendingConversation = { phase: number; opportunity: AgentConversationOpportunity }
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
  skipped: Set<number>
  acted: Set<number>
  pendingExecution: number | null
  opened: boolean
}

const conversationDuration = 45_000
/** 逐席公屏轮每席 12 秒；自由讨论阶段额外保留 30 秒。 */
export const speechTurnDuration = 12_000
export const freeDiscussionDuration = 30_000
const openingCandidate = '开始提名'
const skipNominationCandidate = '跳过提名'

function peerKey(seat: number, peer: number): string {
  return seat < peer ? `${seat}:${peer}` : `${peer}:${seat}`
}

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
  #chats = new Map<string, ChatState>()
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
  #dayOffers = 0
  #dayLimit = 8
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
    let pending = this.#match.pendingWindow
    let ruleDeadline = this.#match.nextDeadline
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

  /** 每天白天：逐席公屏轮 → 独立自由公聊/私聊 → 提名倒计时。只在真实白天带时间字段时启用。 */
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

  #publicAlive(now: number): number[] {
    const summary = this.#match?.daySummary()
    if (summary?.publicAlive) return summary.publicAlive.filter(seat => this.#profile.seats.includes(seat))
    return [...this.#profile.seats]
  }

  #syncDay(now: number): void {
    const info = this.#dayInfo(now)
    if (!info) { this.#day = null; this.#daySyncedFor = null; return }
    if (this.#day?.phase === info.phase) return
    this.#daySyncedFor = now
    const seats = this.#publicAlive(now)
    const first = seats[0]
    const speechDeadline = first === undefined ? now : now + speechTurnDuration
    this.#day = {
      day: info.day, phase: info.phase, stage: 'speech', seats, speechIndex: 0,
      speechDeadline, freeEndsAt: info.nominationsEndsAt, nominationsEndsAt: info.nominationsEndsAt,
      skipped: new Set(), acted: new Set(), pendingExecution: null, opened: false,
    }
    this.#conversations.clear()
    this.#dayOffers = 0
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

  #pushDayEvent(data: Extract<TableEvent, { kind: 'speech.turn' | 'speech.done' | 'speech.skip' | 'speech.timeout' | 'day.free' | 'day.nomination' | 'nomination.skip' | 'nomination.timeout' }>, day: number) {
    this.#events.push({ audience: 'public', data, day })
  }

  #finishSpeech(seat: number, now: number, kind: 'speech.done' | 'speech.skip') {
    const day = this.#day!
    this.#pushDayEvent({ kind, at: now, day: day.day, seat }, day.day)
    this.#dayOffers = 0
    this.#conversations.clear()
    day.speechIndex += 1
    const next = day.seats[day.speechIndex]
    if (next !== undefined) {
      day.speechDeadline = now + speechTurnDuration
      this.#pushDayEvent({ kind: 'speech.turn', at: now, day: day.day, seat: next, deadline: day.speechDeadline }, day.day)
      return
    }
    this.#enterFree(now)
  }

  #enterFree(now: number) {
    const day = this.#day!
    day.stage = 'free'
    day.speechDeadline = null
    // 最后一席说完/超时才起算完整自由讨论；早先的引擎日内截止不截断这段。
    day.freeEndsAt = now + freeDiscussionDuration
    this.#dayOffers = 0
    this.#conversations.clear()
    this.#pushDayEvent({ kind: 'day.free', at: now, day: day.day, deadline: day.freeEndsAt }, day.day)
  }

  #advanceDayClock(now: number): boolean {
    const day = this.#day
    if (!day) return false
    if (day.stage === 'speech') {
      const seat = day.seats[day.speechIndex]
      if (seat === undefined || day.speechDeadline === null || now < day.speechDeadline) return false
      this.#pushDayEvent({ kind: 'speech.timeout', at: now, day: day.day, seat }, day.day)
      this.#dayOffers = 0
      this.#conversations.clear()
      day.speechIndex += 1
      const next = day.seats[day.speechIndex]
      if (next !== undefined) {
        day.speechDeadline = now + speechTurnDuration
        this.#pushDayEvent({ kind: 'speech.turn', at: now, day: day.day, seat: next, deadline: day.speechDeadline }, day.day)
      } else {
        this.#enterFree(now)
      }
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

  #recordNominationChoice(window: RuleWindow, candidateId: string | null, now: number) {
    const day = this.#day
    if (!day || day.stage !== 'nomination') return
    const actor = window.actor
    if (typeof actor !== 'number') return
    if (candidateId === skipNominationCandidate) {
      day.skipped.add(actor)
      this.#pushDayEvent({ kind: 'nomination.skip', at: now, day: day.day, seat: actor }, day.day)
    } else if (candidateId === null) {
      day.skipped.add(actor)
      this.#pushDayEvent({ kind: 'nomination.timeout', at: now, day: day.day, seat: actor }, day.day)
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
    while (this.#day && this.#advanceDayClock(now) && ++guard < 100) changed = true
    return changed
  }

  #isDeferredRuleWindow(window: RuleWindow, stage: DayStage | null): boolean {
    if (stage === null) return false
    return hasIntent(window, 'open-nominations') ||
      (stage !== 'nomination' && hasIntent(window, 'nomination-turn'))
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
    if (action.type === 'rule.choose') {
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
    if (command.action.type !== 'rule.choose') return { ok: false, code: 'NOT_ALLOWED', requestId: command.requestId }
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
    const pending = this.#conversations.get(seat)?.opportunity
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
      ...(day.stage === 'free' ? { freeEndsAt: day.freeEndsAt } : {}),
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
      if (member.controller === 'human') this.#offerPublicConversation(seat, now)
      else this.#offerNextAiConversation(now)
      return null
    }
    if (this.#day && this.#day.stage !== 'free') return 'WRONG_PHASE'
    const withAi = this.#externalAi && this.isAiSeat(action.seat)
    const phase = withAi ? this.#conversationPhase(now) : null
    if (withAi && phase === null && action.type !== 'chat.leave') return 'WRONG_PHASE'
    const rejection = this.#privateCommand(seat, action, now)
    if (rejection || phase === null) return rejection
    if (action.type === 'chat.invite') {
      this.#offerTurn(action.seat, phase, [{ type: 'chat.reply', seat }], now)
    } else if (action.type === 'chat.private' || (action.type === 'chat.reply' && action.accept)) {
      this.#offerTurn(action.seat, phase, [{ type: 'chat.private', seat }], now)
    } else if (action.type === 'chat.reply' && !action.accept) {
      this.#offerNextAiConversation(now)
    }
    return null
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
    this.#dayOffers = 0
  }

  /** 白天阶段：逐席只给当值 AI 发言/跳过；自由阶段沿用有限轮转；提名阶段不派对话机会。 */
  #ensureDayConversation(now: number) {
    if (!this.#externalAi) return
    this.#syncDay(now)
    const phase = this.#conversationPhase(now)
    if (phase === null) return
    this.#resetPhase(phase)
    this.#pruneInvites(now)
    this.#dropExpired(now)
    if (this.#day?.stage === 'speech') {
      const turn = this.#day.seats[this.#day.speechIndex]
      if (turn === undefined || !this.isAiSeat(turn)) return
      if (this.#conversation(turn, now, phase)) return
      const expiresAt = Math.min(now + conversationDuration, this.#day.speechDeadline ?? now + conversationDuration)
      this.#conversations.set(turn, {
        phase,
        opportunity: { id: randomUUID(), expiresAt, actions: [{ type: 'chat.public' }, { type: 'speech.skip' }] },
      })
      return
    }
    if (!this.#isAllAi()) return
    if (this.#dayOffers >= this.#dayLimit) return
    if (this.aiSeats.some(seat => this.#conversation(seat, now, phase))) return
    this.#offerNextAiConversation(now)
  }

  #dropExpired(now: number) {
    const phase = this.#conversationPhase(now)
    for (const [seat, pending] of [...this.#conversations]) {
      if (pending.phase !== phase || now >= pending.opportunity.expiresAt) this.#conversations.delete(seat)
    }
  }

  #pruneInvites(now: number) {
    if (!this.#isAllAi()) return
    for (const [pair, state] of [...this.#chats]) {
      if (!('invitedBy' in state) || now < state.expiresAt) continue
      this.#chats.delete(pair)
      const [a, b] = pair.split(':').map(Number) as [number, number]
      this.#events.push({ audience: [a, b], data: { kind: 'chat.leave', from: state.invitedBy, to: state.invitedBy === a ? b : a, at: now } })
    }
  }

  #offerNextAiConversation(now: number) {
    if (!this.#externalAi || !this.#isAllAi()) return
    const phase = this.#conversationPhase(now)
    if (phase === null) return
    if (this.#day?.stage !== 'free' && this.#day !== null) return
    this.#resetPhase(phase)
    this.#pruneInvites(now)
    if (this.#dayOffers >= this.#dayLimit) return
    const seats = this.aiSeats
    if (seats.length < 2) return
    for (let offset = 0; offset < seats.length; offset++) {
      const index = (this.#publicSpeakerIndex + offset) % seats.length
      const seat = seats[index]!
      if (this.#conversation(seat, now, phase)) continue
      this.#publicSpeakerIndex = (index + 1) % seats.length
      const actions: AgentConversationAction[] = [{ type: 'chat.public' }]
      for (const peer of seats) if (peer !== seat && !this.#chats.has(peerKey(seat, peer))) {
        actions.push({ type: 'chat.invite', seat: peer })
      }
      this.#offerTurn(seat, phase, actions, now)
      return
    }
  }

  #offerTurn(seat: number, phase: number, actions: AgentConversationAction[], now: number) {
    if (this.#isAllAi() && this.#day?.stage !== 'speech') {
      this.#resetPhase(phase)
      if (this.#dayOffers >= this.#dayLimit) return
      this.#dayOffers += 1
    }
    this.#offerConversation(seat, phase, actions, now)
  }

  #offerConversation(seat: number, phase: number, actions: AgentConversationAction[], now: number) {
    const deadline = this.#day?.stage === 'speech' ? Math.min(now + conversationDuration, this.#day.speechDeadline ?? Infinity) : now + conversationDuration
    this.#conversations.set(seat, { phase, opportunity: { id: randomUUID(), expiresAt: deadline, actions } })
  }

  #conversation(seat: number, now: number, phase = this.#conversationPhase(now)): AgentConversationOpportunity | undefined {
    const pending = this.#conversations.get(seat)
    if (!this.#externalAi || !pending || pending.phase !== phase || now >= pending.opportunity.expiresAt) return
    const actions = pending.opportunity.actions.filter(action => {
      if (action.type === 'chat.public') return true
      if (action.type === 'speech.skip') {
        return this.#day?.stage === 'speech' && this.#day.seats[this.#day.speechIndex] === seat
      }
      if (!('seat' in action)) return false
      const state = this.#chats.get(peerKey(seat, action.seat))
      if (action.type === 'chat.invite') return !state
      if (action.type === 'chat.reply') return state && 'invitedBy' in state && state.invitedBy === action.seat
      return state && 'active' in state
    })
    if (actions.length) return { ...pending.opportunity, actions }
  }

  #offerPublicConversation(human: number, now: number) {
    if (!this.#externalAi) return
    const phase = this.#conversationPhase(now)
    if (phase === null) return
    if (this.#day && this.#day.stage !== 'free') return
    const seats = this.aiSeats
    for (let offset = 0; offset < seats.length; offset++) {
      const index = (this.#publicSpeakerIndex + offset) % seats.length
      const seat = seats[index]!
      if (this.#conversation(seat, now, phase)?.actions.some(action => action.type !== 'chat.public' && action.type !== 'chat.invite' && action.type !== 'speech.skip')) {
        continue
      }
      this.#publicSpeakerIndex = (index + 1) % seats.length
      const actions: AgentConversationAction[] = [{ type: 'chat.public' }]
      if (!this.#chats.has(peerKey(human, seat))) actions.push({ type: 'chat.invite', seat: human })
      this.#offerConversation(seat, phase, actions, now)
      return
    }
  }

  #privateCommand(seat: number, action: ChatAction, now: number): Rejection | null {
    const peer = action.seat
    if (peer === seat || !this.#members.has(peer)) return 'NOT_ALLOWED'
    const pair = peerKey(seat, peer)
    const state = this.#chats.get(pair)
    const event = { from: seat, to: peer, at: now }
    const audience = [seat, peer]
    switch (action.type) {
      case 'chat.invite':
        if (state) return 'NOT_ALLOWED'
        this.#chats.set(pair, { invitedBy: seat, expiresAt: now + conversationDuration })
        this.#events.push({ audience, data: { ...event, kind: action.type } })
        break
      case 'chat.reply':
        if (!state || !('invitedBy' in state) || state.invitedBy !== peer) return 'NOT_ALLOWED'
        if (action.accept) this.#chats.set(pair, { active: true })
        else this.#chats.delete(pair)
        this.#events.push({ audience, data: { ...event, kind: action.type, accept: action.accept } })
        break
      case 'chat.leave':
        if (!state || !('active' in state)) return 'NOT_ALLOWED'
        this.#chats.delete(pair)
        this.#events.push({ audience, data: { ...event, kind: action.type } })
        break
      case 'chat.private':
        if (!state || !('active' in state)) return 'NOT_ALLOWED'
        this.#events.push({ audience, data: { ...event, kind: action.type, text: action.text } })
        break
    }
    return null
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
    const privateChat: TableView['privateChat'] = { incomingInvites: [], outgoingInvites: [], connectedPeers: [] }
    for (const peer of this.#profile.seats) {
      const chat = this.#chats.get(peerKey(seat, peer))
      if (!chat) continue
      if ('active' in chat) privateChat.connectedPeers.push(peer)
      else if (chat.invitedBy === seat) privateChat.outgoingInvites.push(peer)
      else privateChat.incomingInvites.push(peer)
    }
    const aiChatAvailable = this.#externalAi && this.#conversationPhase(now) !== null &&
      (!this.#day || this.#day.stage === 'free' || this.#day.stage === 'speech')
    const day = this.#dayStatus()
    return {
      roomId: this.id, title: this.#profile.title, seatLimit: this.#profile.seats.length,
      phase: this.phase, viewer: seat, host: this.host, epoch: rule?.epoch ?? 0,
      ...(this.#profile.roleNames ? { roleNames: this.#profile.roleNames } : {}),
      members: this.#profile.seats.flatMap(id => {
        const member = this.#members.get(id)
        if (!member) return []
        return [{ ...member, ...(member.controller === 'ai' && aiChatAvailable ? { privateChatAvailable: true } : {}) }]
      }),
      rule, ...(day ? { day } : {}),
      events: projectEvents(this.#events, seat).events.map(event => event.data), privateChat,
      ...(rule && this.#profile.book ? { materials: seatMaterials(this.#profile.book, rule, seat, this.id) } : {}),
    }
  }
}
