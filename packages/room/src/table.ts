import { randomUUID } from 'node:crypto'
import type { Receipt, Rejection } from '../../contracts/src/index.ts'
import { isChatText } from '../../contracts/src/index.ts'
import { parseRuleCommand, ruleWindowInput } from '../../contracts/src/rules.ts'
import type { RuleView, RuleWindow } from '../../contracts/src/rules.ts'
import { parseAgentConversationCommand, parseNoSubmissionCommand, parseTableCommand, turnDuration } from '../../contracts/src/table.ts'
import type {
  AgentConversationAction, AgentConversationOpportunity, DayStatus, PublicHostView,
  ConfigureTableCommand, RoomSetup, RoomSetupView, TableAccess, TableAction, TableEvent, TableMember, TableSessionActor, TableSpectator, TableView,
} from '../../contracts/src/table.ts'
import type { RuleMatch } from '../../engine/src/rule-match.ts'
import type { AdjudicatorStrategy, PlayerStrategy, PublicHostStrategy, TableBook } from '../../contracts/src/materials.ts'
import { adjudicatorMaterials, seatMaterials, withPublicSpeech } from '../../contracts/src/materials.ts'
import { projectEvents } from '../../visibility/src/events.ts'

type TableMatch = Pick<RuleMatch<never>, 'dispatch' | 'view' | 'publicView' | 'nextDeadline' | 'pendingWindow' | 'lastChoice' | 'setExpiryHold' | 'daySummary' | 'reanchorDay' | 'grimoireSnapshot' | 'stop'> & {
  /** 全部规则事件的只读审计条目；只供本机开发者原样转发。 */
  auditLog?: () => import('../../contracts/src/rules.ts').RuleEventAudit[]
  /** 进入白天阶段时通知规则层开启或结算对应阶段的白天主动技能。 */
  beginDayPhase?: (phase: 'private' | 'public' | 'nomination', now: number) => boolean
  /** 规则层确认该席位指定窗口没有提交；不产生主动选择或投票。 */
  failWindow?: (actor: number | 'moderator', windowId: string, now: number) => boolean
}

export interface TableProfile {
  title: string
  roleNames?: Readonly<Record<string, string>>
  /** 本桌绑定的公开规则与剧本角色卡，不含实际阵容。 */
  book?: TableBook
  /** 由服务端从绑定策略资产选择后传入；玩家策略按本席感知角色选择，其余按职责定向。 */
  playerStrategy?: (perceivedRoleId?: string) => PlayerStrategy
  adjudicatorStrategy?: AdjudicatorStrategy
  publicHostStrategy?: PublicHostStrategy
  seats: readonly number[]
  start(now: number, controllers?: Readonly<Record<number, 'human' | 'ai'>>): TableMatch | null
}

type StoredEvent = { audience: 'public' | readonly number[]; data: TableEvent; day?: number | null }
type PendingConversation = { phase: number; id: string; expiresAt: number; kind: 'speech' | 'free' | 'private' | 'poll' | 'public'; humanReply?: true }
type DayStage = 'private' | 'poll' | 'free' | 'nomination'
type DayState = {
  day: number
  phase: number
  stage: DayStage
  seats: number[]
  speechIndex: number
  speechDeadline: number | null
  publicStartsAt: number
  discussionEndsAt: number
  nominationsEndsAt: number
  privateReady: Set<number>
  publicReady: Set<number>
  publicReply: { pending: boolean; nextSeatIndex: number; offered: number }
  skipped: Set<number>
  acted: Set<number>
  pendingExecution: number | null
  opened: boolean
  /** 引擎当天摘要：实际处决后白天操作不再开放。 */
  dayOpen: boolean
  executedPlayer: number | null
}

const conversationDuration = 45_000
/** 开日讨论共用总额按存活人数计算（30 秒/人），中点转公聊；此常量仅兼容旧导出。 */
export const freeDiscussionDuration = 30_000
export { turnDuration }
/** 兼容旧导出名；实际按当席控制器取值。 */
export const speechTurnDuration = turnDuration
const openingCandidate = '开始提名'
const skipNominationCandidate = '跳过提名'
function hasIntent(window: RuleWindow | null | undefined, intent: NonNullable<RuleWindow['intent']>): boolean {
  return window?.intent === intent
}

export interface RoomConfiguration {
  profile: TableProfile
  setup: RoomSetupView
  hostSeated: boolean
  humanSeats: readonly number[]
  aiSeats: readonly number[]
}

export interface TableRoomOptions {
  /** 房主昵称；默认使用建房时昵称。 */
  hostName?: string
  /** 房主是否占用 1 号游玩席位；默认 true，保持既有房间行为。 */
  hostSeated?: boolean
  /** 可入席的真人席位；省略时按旧行为选择第一个空席。 */
  humanSeats?: readonly number[]
  /** 由 AI 接管的席位；开局时补齐。 */
  aiSeats?: readonly number[]
  /** 本桌剧本开桌摘要，仅用于视图，不参与规则判断。 */
  setup?: RoomSetupView
}

/** 单个房间的状态只由同步服务端命令和计时器推进。 */
export class TableRoom {
  host: number
  readonly id: string
  readonly hostName: string
  hostSeated: boolean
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
  #hostSeat: number | null
  #humanSeats: Set<number> | null
  #configuredAiSeats: Set<number> | null
  #spectators = new Map<string, TableSpectator>()
  #setup: RoomSetupView | undefined
  #configureAccepted = new Map<string, string>()
  #configureQueue: Promise<void> = Promise.resolve()

  constructor(id: string, name: string, profile: TableProfile, externalAi = false, options: TableRoomOptions = {}) {
    if (profile.seats.length === 0 || new Set(profile.seats).size !== profile.seats.length ||
        !profile.seats.every(seat => Number.isSafeInteger(seat) && seat > 0)) {
      throw new Error('房间配置必须提供互不重复的正整数席位')
    }
    const hostSeated = options.hostSeated ?? true
    const hostSeat = hostSeated ? profile.seats[0]! : null
    this.id = id
    this.hostName = options.hostName?.trim() || name
    this.hostSeated = hostSeated
    this.host = hostSeat ?? 0
    this.#hostSeat = hostSeat
    this.#humanSeats = options.humanSeats ? new Set(options.humanSeats) : null
    this.#configuredAiSeats = options.aiSeats ? new Set(options.aiSeats) : null
    this.#setup = options.setup
    this.#profile = profile
    this.#externalAi = externalAi
    if (hostSeated) this.join(this.hostName)
    if (this.#humanSeats && hostSeated) {
      const host = this.#members.get(this.#hostSeat!)
      if (host) host.ready = true
    }
    for (const id of this.#configuredAiSeats ?? []) {
      if (!this.#profile.seats.includes(id)) throw new Error('AI 席位不属于此房间')
      if (!this.#members.has(id)) this.#members.set(id, { seat: id, name: `AI ${id}`, controller: 'ai', ready: true })
    }
  }

  get setup(): RoomSetupView | undefined { return this.#setup }

  /** 本房间当前权威 profile 的剧本名与角色名表（改配置后随之更新），只读转发给本机开发者视图。 */
  get title(): string { return this.#profile.title }
  get roleNames(): Readonly<Record<string, string>> | undefined { return this.#profile.roleNames }

  /**
   * 房主开局前改配置：权限、阶段、其他真人入席限制、控制代次与请求去重都由房间决定。
   * server 只做认证和参数解析，并通过 resolver 把目录配置解析成新的规则 profile。
   */
  async configure(
    actor: TableSessionActor,
    command: ConfigureTableCommand,
    resolve: (setup: RoomSetup) => Promise<RoomConfiguration | null>,
    now: number,
  ): Promise<Receipt> {
    const task = this.#configureQueue.then(() => this.#configureNow(actor, command, resolve, now))
    this.#configureQueue = task.then(() => undefined, () => undefined)
    return task
  }

  async #configureNow(
    actor: TableSessionActor,
    command: ConfigureTableCommand,
    resolve: (setup: RoomSetup) => Promise<RoomConfiguration | null>,
    now: number,
  ): Promise<Receipt> {
    const { requestId, epoch, action } = command
    const reject = (code: Rejection): Receipt => ({ ok: false, requestId, code })
    const isHost = actor.kind === 'host' || (actor.kind === 'seat' && this.#hostSeat !== null && actor.seat === this.#hostSeat)
    if (!isHost) return reject(actor.kind === 'spectator' || !this.#members.has(actor.seat) ? 'INVALID_ACTOR' : 'NOT_ALLOWED')
    if (actor.kind === 'host' && this.#hostSeat !== null) return reject('NOT_ALLOWED')
    if (actor.kind === 'seat' && (this.#hostSeat === null || actor.seat !== this.#hostSeat)) return reject('NOT_ALLOWED')
    const currentEpoch = actor.kind === 'seat' ? (this.#match?.view(actor.seat, now).epoch ?? 0) : 0
    if (epoch !== currentEpoch) return reject('STALE_CONTROL')
    const actorKey = actor.kind === 'seat' ? `seat:${actor.seat}` : actor.kind
    const key = `${actorKey}:${epoch}:${requestId}`
    const payload = JSON.stringify(action)
    const previous = this.#configureAccepted.get(key)
    if (previous !== undefined) {
      return previous === payload ? { ok: true, requestId, replayed: true } : reject('REQUEST_CONFLICT')
    }
    if (this.playing || this.phase !== 'lobby') return reject('WRONG_PHASE')
    if ([...this.#members.values()].some(member => member.controller === 'human' && member.seat !== this.#hostSeat)) {
      return reject('WRONG_PHASE')
    }
    let selection: RoomConfiguration | null
    try { selection = await resolve(action.setup) }
    catch { selection = null }
    if (!selection) return reject('NOT_ALLOWED')
    if (!this.reconfigure(selection.profile, selection.setup, {
      hostSeated: selection.hostSeated, humanSeats: selection.humanSeats, aiSeats: selection.aiSeats,
    })) return reject('WRONG_PHASE')
    this.#configureAccepted.set(key, payload)
    return { ok: true, requestId, replayed: false }
  }

  /** 开局前更新房间配置：只替换设置、席位与规则 profile，不改变已完成的对局。 */
  reconfigure(profile: TableProfile, setup: RoomSetupView, options: Omit<TableRoomOptions, 'setup' | 'hostName'> = {}): boolean {
    if (this.playing || this.phase !== 'lobby') return false
    // 配置变更会重建席位；只允许在房主一人（或不入席）时调整，避免把已入席玩家的会话改绑到 AI 或新席位。
    if ([...this.#members.values()].some(member => member.controller === 'human' && member.seat !== this.#hostSeat)) return false
    const hostSeated = options.hostSeated ?? this.hostSeated
    const aiSeats = new Set(options.aiSeats ?? [])
    const seats = new Set(profile.seats)
    if ([...aiSeats].some(seat => !seats.has(seat))) return false
    const previous = new Map(this.#members)
    this.#profile = profile
    this.#setup = setup
    this.#configuredAiSeats = aiSeats
    this.#humanSeats = new Set(profile.seats.filter(seat => !aiSeats.has(seat)))
    this.#members.clear()
    this.#events = []
    this.#accepted.clear()
    const hostSeat = hostSeated ? profile.seats[0]! : null
    this.#hostSeat = hostSeat
    this.host = hostSeat ?? 0
    this.hostSeated = hostSeated
    for (const seat of profile.seats) {
      if (aiSeats.has(seat)) {
        this.#members.set(seat, { seat, name: `AI ${seat}`, controller: 'ai', ready: true })
        continue
      }
      if (hostSeated && seat === hostSeat) {
        this.#members.set(seat, { seat, name: this.hostName, controller: 'human', ready: true })
        continue
      }
      const existing = previous.get(seat)
      if (existing?.controller === 'human') {
        this.#members.set(seat, { seat, name: existing.name, controller: 'human', ready: false })
      }
    }
    return true
  }


  /** 当前席位是否可提交规则窗、私聊和阶段动作；未入席房主和旁观者在服务端入口已被隔离。 */
  isMember(seat: number): boolean { return this.#members.has(seat) }

  /** 当前席位是否需要准备（配置席位已满时由房主统一开局）。 */
  #readyRequired(): TableMember[] {
    if (this.#humanSeats) return [...this.#humanSeats].flatMap(seat => {
      const member = this.#members.get(seat)
      return member ? [member] : []
    })
    return [...this.#members.values()]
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
    const controllers = Object.fromEntries(this.#profile.seats.map(seat => [seat, 'ai' as const]))
    const match = this.#profile.start(now, controllers)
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
    const seat = this.#profile.seats.find(id => !this.#members.has(id) && (!this.#humanSeats || this.#humanSeats.has(id)))
    if (seat === undefined) return null
    this.#members.set(seat, { seat, name, controller: 'human', ready: false })
    return seat
  }

  /** 旁观者不占游玩席位，可随时加入；只拿公开投影。 */
  joinSpectator(name: string): string | null {
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 24) return null
    const id = randomUUID()
    this.#spectators.set(id, { id, name: trimmed, host: false })
    return id
  }

  spectatorView(id: string, now: number): TableView {
    const spectator = this.#spectators.get(id)
    if (!spectator) throw new Error('旁观者不属于此房间')
    return this.#publicTableView(now, {
      role: 'spectator', seat: null, name: spectator.name, isHost: false,
      canConfigure: false, canStart: false, canReady: false, canChatPublic: false, canChatPrivate: false, canAct: false,
    })
  }

  /** 未入席房主：保留开局与管理入口，对局内容只读公开投影。 */
  hostView(now: number): TableView {
    return this.#publicTableView(now, {
      role: 'host', seat: null, name: this.hostName, isHost: true,
      canConfigure: !this.playing && this.phase === 'lobby', canStart: !this.playing && this.phase === 'lobby',
      canReady: false, canChatPublic: false, canChatPrivate: false, canAct: false,
    })
  }

  #publicTableView(now: number, access: TableAccess): TableView {
    this.#checkFinished(now)
    this.#syncDay(now)
    if (this.#day) this.#refreshDay(now)
    const publicView = this.#match?.publicView(now) ?? { cursor: 0, events: [] }
    const rule: RuleView = { viewer: 0, epoch: 0, cursor: publicView.cursor, events: publicView.events, windows: [] }
    const day = this.#dayStatus()
    const setup = this.#setup
    return {
      roomId: this.id, title: this.#profile.title, seatLimit: this.#profile.seats.length,
      phase: this.phase, viewer: 0, host: this.#hostSeat, hostName: this.hostName,
      epoch: 0, members: this.#membersView(), spectators: this.#spectatorsView(),
      access, ...(setup ? { setup } : {}),
      ...(this.#profile.book ? { materials: { book: this.#profile.book } } : {}),
      publicRule: { cursor: publicView.cursor, events: publicView.events },
      rule, ...(day ? { day } : {}),
      events: projectEvents(this.#events, 0).events.map(event => event.data),
    }
  }


  #membersView(): TableMember[] {
    return this.#profile.seats.flatMap(id => {
      const member = this.#members.get(id)
      return member ? [{ ...member }] : []
    })
  }

  #spectatorsView(): TableSpectator[] {
    return [
      ...(this.#hostSeat === null ? [{ id: 'host', name: this.hostName, host: true }] : []),
      ...[...this.#spectators.values()].map(item => ({ ...item })),
    ]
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
  #dayInfo(now: number): { phase: number; day: number; publicStartsAt: number; discussionEndsAt: number; nominationsEndsAt: number } | null {
    const events = this.#match?.publicView(now).events ?? []
    const latest = events.findLast(({ data }) => data.type === 'rule.effect' &&
      ['phase', 'day-start', 'night-start', 'game-over', 'game-stopped'].includes(data.kind))
    if (!latest || latest.data.type !== 'rule.effect' || latest.data.kind !== 'phase') return null
    const data = latest.data.data
    if (typeof data !== 'object' || data === null || Array.isArray(data) || !('phase' in data) || data.phase !== 'day') return null
    const { day, discussionEndsAt, publicStartsAt, dayStartAt, nominationsEndAt, nominationsEndsAt: plural } = data as Record<string, unknown>
    const nominationDeadline = typeof nominationsEndAt === 'number' ? nominationsEndAt : plural
    if (typeof day !== 'number' || typeof discussionEndsAt !== 'number' || typeof nominationDeadline !== 'number') return null
    const midnight = typeof publicStartsAt === 'number' ? publicStartsAt
      : typeof dayStartAt === 'number' ? Math.floor((dayStartAt + nominationDeadline) / 2) : discussionEndsAt
    // discussionEndsAt 在公开阶段字段中是开日讨论总截止（旧数据可能还是中点），nominationDeadline 是开日总时长。
    return { phase: latest.cursor, day, publicStartsAt: midnight, discussionEndsAt: nominationDeadline, nominationsEndsAt: nominationDeadline }
  }

  #dayDeadline(): number | null {
    if (!this.#day) return null
    if (this.#day.stage === 'private') return this.#day.publicStartsAt
    if (this.#day.stage === 'poll' && this.#day.speechDeadline !== null) {
      return Math.min(this.#day.speechDeadline, this.#day.discussionEndsAt)
    }
    if (this.#day.stage === 'poll' || this.#day.stage === 'free') return this.#day.discussionEndsAt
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
    this.#day = {
      day: info.day, phase: info.phase, stage: 'private', seats, speechIndex: 0,
      speechDeadline: null, publicStartsAt: info.publicStartsAt, discussionEndsAt: info.discussionEndsAt,
      nominationsEndsAt: info.nominationsEndsAt, privateReady: new Set(), publicReady: new Set(),
      publicReply: { pending: false, nextSeatIndex: 0, offered: 0 },
      skipped: new Set(), acted: new Set(), pendingExecution: null, opened: false, dayOpen: true, executedPlayer: null,
    }
    this.#conversations.clear()
    this.#offersThisPhase.clear()
    this.#publicSpeakerIndex = 0
    this.#pushDayEvent({ kind: 'day.private', at: now, day: info.day, deadline: info.discussionEndsAt, publicStartsAt: info.publicStartsAt }, info.day)
    this.#match?.beginDayPhase?.('private', now)
    this.#refreshDay(now)
  }

  #refreshDay(now: number): void {
    const day = this.#day
    if (!day) return
    const summary = this.#match?.daySummary()
    if (summary) {
      const alive = summary.publicAlive.filter(seat => this.#profile.seats.includes(seat))
      if (alive.length) day.seats = alive
      const aliveSet = new Set(day.seats)
      day.privateReady = new Set([...day.privateReady].filter(seat => aliveSet.has(seat)))
      day.publicReady = new Set([...day.publicReady].filter(seat => aliveSet.has(seat)))
      // 只用引擎当天权威 nominators；不扫跨日历史或前日提名事件。
      day.acted = new Set(summary.nominators)
      day.pendingExecution = summary.pendingExecution
      // 实际处决由引擎结算；房间只转发，不在本地判断规则。
      day.dayOpen = summary.dayOpen !== false
      day.executedPlayer = summary.executedPlayer ?? null
    }
  }

  #isNominationTurn(window: RuleWindow | null | undefined): boolean {
    return Boolean(window && window.actor !== 'moderator' && !window.adjudication &&
      hasIntent(window, 'nomination-turn') && ruleWindowInput(window) !== 'guess')
  }

  #pushDayEvent(data: Extract<TableEvent, { kind: 'speech.turn' | 'speech.done' | 'speech.skip' | 'speech.timeout' | 'speech.unsubmitted' | 'day.private' | 'day.poll' | 'day.free' | 'day.nomination' | 'nomination.skip' | 'nomination.timeout' | 'nomination.unsubmitted' }>, day: number) {
    this.#events.push({ audience: 'public', data, day })
  }

  #advanceAfterSpeech(now: number, event: { kind: 'speech.done' | 'speech.skip' | 'speech.timeout' | 'speech.unsubmitted'; seat: number }) {
    const day = this.#day!
    this.#pushDayEvent({ ...event, at: now, day: day.day }, day.day)
    day.speechIndex += 1
    const next = day.seats[day.speechIndex]
    if (next !== undefined) {
      day.speechDeadline = Math.min(now + turnDuration(this.#controllerOf(next)), day.discussionEndsAt)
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

  #enterPublic(now: number) {
    const day = this.#day!
    if (day.stage !== 'private') return
    day.stage = 'poll'
    day.speechIndex = 0
    day.privateReady = new Set()
    day.publicReady = new Set()
    day.speechDeadline = null
    this.#conversations.clear()
    this.#offersThisPhase.clear()
    this.#publicSpeakerIndex = 0
    this.#pushDayEvent({ kind: 'day.poll', at: now, day: day.day, deadline: day.discussionEndsAt }, day.day)
    this.#match?.beginDayPhase?.('public', now)
    const first = day.seats[0]
    if (first === undefined) { this.#enterFree(now); return }
    day.speechDeadline = Math.min(now + turnDuration(this.#controllerOf(first)), day.discussionEndsAt)
    this.#pushDayEvent({ kind: 'speech.turn', at: now, day: day.day, seat: first, deadline: day.speechDeadline }, day.day)
  }

  #enterFree(now: number) {
    const day = this.#day!
    if (day.stage === 'free') return
    day.stage = 'free'
    day.speechDeadline = null
    day.privateReady = new Set()
    day.publicReady = new Set()
    this.#conversations.clear()
    this.#offersThisPhase.clear()
    this.#publicSpeakerIndex = 0
    this.#pushDayEvent({ kind: 'day.free', at: now, day: day.day, deadline: day.discussionEndsAt }, day.day)
  }

  #advanceDayClock(now: number): boolean {
    const day = this.#day
    if (!day) return false
    if (day.stage === 'private') {
      if (now >= day.discussionEndsAt) return this.#openNominations(now)
      if (now >= day.publicStartsAt) { this.#enterPublic(now); return true }
      return false
    }
    if (day.stage === 'poll') {
      if (now >= day.discussionEndsAt) return this.#openNominations(now)
      const seat = day.seats[day.speechIndex]
      if (seat !== undefined && day.speechDeadline !== null && now >= day.speechDeadline) {
        this.#timeoutSpeech(seat, now)
        return true
      }
      return false
    }
    if (day.stage === 'free' && now >= day.discussionEndsAt) return this.#openNominations(now)
    return false
  }

  /** 讨论结束进入提名：此时才按原规则给提名流程独立计时，不沿用讨论总截止。 */
  #openNominations(now: number): boolean {
    const day = this.#day!
    if (day.stage === 'nomination') return true
    this.#checkFinished(now)
    if (this.#stopped || this.#finished) return false
    // 引擎权威摘要已关日（如实际处决或裁定阻塞）时，房间不得自行再开提名。
    const summary = this.#match?.daySummary()
    if (summary?.dayOpen === false) {
      day.dayOpen = false
      day.pendingExecution = summary.pendingExecution ?? null
      day.executedPlayer = summary.executedPlayer ?? null
      return false
    }
    // 当前仍有任意私密裁定窗口（即使不是最早截止项）时，开启提名只能等规则层收束。
    if (this.#match?.view('moderator', now).windows.some(window => window.adjudication)) return false
    const reanchored = this.#match?.reanchorDay(now) ?? null
    if (reanchored !== null) day.nominationsEndsAt = reanchored
    day.stage = 'nomination'
    day.opened = true
    day.speechDeadline = null
    this.#conversations.clear()
    this.#offersThisPhase.clear()
    this.#match?.beginDayPhase?.('nomination', now)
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
    return true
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

  /** 白天主动技能只在对应阶段可见与可提交：私聊阶段仅 private，公聊两阶段仅 public，提名阶段均隐藏。 */
  #isDayPhaseWindowHidden(window: RuleWindow, stage: DayStage | null): boolean {
    if (!window.dayPhase) return false
    if (!stage) return true
    if (window.dayPhase === 'private') return stage !== 'private'
    return stage !== 'poll' && stage !== 'free'
  }

  /** 房间统一命令入口：按会话职责、房主身份和成员状态决定能否执行；服务端只负责认证和转发。 */
  dispatch(actor: TableSessionActor, input: unknown, now: number): Receipt {
    const command = parseTableCommand(input)
    if (!command) return { ok: false, code: 'INVALID_COMMAND', requestId: '' }
    if (command.action.type === 'room.configure') {
      return { ok: false, code: 'NOT_ALLOWED', requestId: command.requestId }
    }
    if (actor.kind === 'spectator') {
      return { ok: false, code: 'NOT_ALLOWED', requestId: command.requestId }
    }
    if (actor.kind === 'host') return this.hostCommand(command, now)
    return this.command(actor.seat, command, now)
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
    if (action.type === 'room.configure') return reject('NOT_ALLOWED')
    if (this.#stopped || this.#finished) return reject('WRONG_PHASE')
    this.#syncDay(now)
    if (this.#catchUpDay(now)) return reject('EXPIRED')
    if (action.type === 'rule.choose' || action.type === 'rule.speak' || action.type === 'rule.guess') {
      if (!this.#match) return reject('WRONG_PHASE')
      const active = this.#match.view(seat, now).windows.find(window => window.id === action.windowId)
      if (this.#day && this.#isDeferredRuleWindow(active ?? { id: '', actor: seat, expiresAt: 0, candidates: [] }, this.#day.stage)) {
        return reject('WRONG_PHASE')
      }
      if (this.#day && active && this.#isDayPhaseWindowHidden(active, this.#day.stage)) return reject('WRONG_PHASE')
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
    if (command.action.type !== 'rule.choose' && command.action.type !== 'rule.speak' && command.action.type !== 'rule.guess') {
      return { ok: false, code: 'NOT_ALLOWED', requestId: command.requestId }
    }
    return this.command(seat, command, now)
  }

  aiView(seat: number, now: number): TableView {
    this.#ensureDayConversation(now)
    const view = this.view(seat, now)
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
    if (current?.id !== opportunityId || !current.actions.some(candidate =>
      candidate.type === action.type &&
      (!('seat' in candidate) || ('seat' in action && action.seat === candidate.seat)) &&
      (!('stage' in candidate) || ('stage' in action && action.stage === candidate.stage)) &&
      (!('ready' in candidate) || ('ready' in action && action.ready === candidate.ready)))) {
      return reject('NOT_ALLOWED')
    }
    const priorId = this.#conversations.get(seat)?.id
    const rejection = this.#apply(member, action, now)
    if (rejection) return reject(rejection)
    if (this.#conversations.get(seat)?.id === priorId) this.#conversations.delete(seat)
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
      if (pending.kind === 'speech' || pending.kind === 'poll') {
        const day = this.#day
        if (!day || day.stage !== 'poll' || day.seats[day.speechIndex] !== seat) return reject('NOT_ALLOWED')
        this.#conversations.delete(seat)
        this.#unsubmittedSpeech(seat, now)
      } else {
        this.#conversations.delete(seat)
        // 没有提交不算主动结束；只结束本次机会并允许本席后续重新获得机会。
        if (this.#day) this.#ensureStageConversation(now)
        else this.#offerNextAiConversation(now)
      }
      this.#accepted.set(key, payload)
      return { ok: true, requestId, replayed: false }
    }
    const active = this.#match.view(seat, now).windows.find(window => window.id === windowId)
    if (!active) return reject('NOT_ALLOWED')
    if (this.#day && this.#isDeferredRuleWindow(active, this.#day.stage)) return reject('WRONG_PHASE')
    if (this.#day && this.#isDayPhaseWindowHidden(active, this.#day.stage)) return reject('WRONG_PHASE')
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
      ...(this.#profile.publicHostStrategy ? { strategy: this.#profile.publicHostStrategy } : {}),
    }
  }

  /** 只给房间内置的公开主持使用：不接收席位、受众或魔典材料，只追加一条公开事件。 */
  publishHostSpeech(text: string, now: number): boolean {
    if (!this.playing || this.#stopped || this.#finished) return false
    if (!isChatText(text)) return false
    this.#events.push({ audience: 'public', data: { kind: 'host.speech', at: now, text: text.trim() }, day: this.#publicDay(now) })
    return true
  }

  #dayStatus(viewer?: number): DayStatus | undefined {
    const day = this.#day
    if (!day || this.#stopped || this.#finished) return undefined
    const remaining = day.seats.filter(seat => !day.skipped.has(seat) && !day.acted.has(seat))
    const turnSeat = day.stage === 'poll' ? day.seats[day.speechIndex] : undefined
    const ready = day.stage === 'private' ? day.privateReady : day.stage === 'free' ? day.publicReady : null
    return {
      day: day.day,
      stage: day.stage,
      publicStartsAt: day.publicStartsAt,
      discussionEndsAt: day.discussionEndsAt,
      ...(turnSeat !== undefined ? { speechTurn: { seat: turnSeat, deadline: day.speechDeadline ?? 0 } } : {}),
      ...(ready ? {
        readyCount: day.seats.filter(seat => ready.has(seat)).length,
        readyTotal: day.seats.length,
        ...(viewer !== undefined && day.seats.includes(viewer) ? { selfReady: ready.has(viewer) } : {}),
      } : {}),
      nominationsEndsAt: day.nominationsEndsAt,
      remainingNominators: day.dayOpen || day.stage !== 'nomination' ? (day.stage === 'nomination' ? remaining : day.seats) : [],
      pendingExecution: day.pendingExecution,
      dayOpen: day.dayOpen,
      executedPlayer: day.executedPlayer,
    }
  }

  adjudicatorView(now: number) {
    this.#checkFinished(now)
    this.#syncDay(now)
    const raw = this.#match?.view('moderator', now) ?? null
    const stage = this.#day?.stage ?? null
    const view = raw ? (() => {
      const windows = raw.windows.filter(window => !this.#isDayPhaseWindowHidden(window, stage))
      return windows.length === raw.windows.length ? raw : { ...raw, windows }
    })() : null
    if (view && !view.windows.some(window => window.adjudication)) delete view.grimoire
    if (view && this.#profile.book) {
      const publicSpeech = this.#events.flatMap(({ audience, data, day }) =>
        audience === 'public' && data.kind === 'chat.public'
          ? [{ from: data.from, text: data.text, at: data.at, day: day ?? null }] : [])
      const materials = withPublicSpeech(
        adjudicatorMaterials(this.#profile.book, view), publicSpeech, this.#publicDay(now))
      if (this.#profile.adjudicatorStrategy) materials.strategy = this.#profile.adjudicatorStrategy
      view.materials = materials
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

  /** 本机开发者只读的房间成员快照，用于导出和观察时显示昵称；不改变房间状态。 */
  developerMembers(): TableMember[] {
    return this.#membersView()
  }

  /** 房间已确认的全部事件（含公私聊）只读审计：稳定游标、原受众与原始事件，只供本机开发者原样转发。 */
  developerEvents(): import('../../contracts/src/developer.ts').DeveloperRoomEventEnvelope[] {
    return this.#events.map((event, index) => ({
      cursor: index + 1,
      audience: event.audience === 'public' ? 'public' : [...event.audience],
      ...structuredClone(event.data),
    }))
  }

  /** 引擎已结算的全部规则事件只读审计：游标与受众取自引擎，缺时间不补。 */
  developerRuleEvents(): import('../../contracts/src/developer.ts').DeveloperRuleEventEnvelope[] {
    return (this.#match?.auditLog?.() ?? []).map(item => ({
      cursor: item.cursor,
      audience: item.audience,
      data: item.data,
      ...(item.at === undefined ? {} : { at: item.at }),
    }))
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
    // 主持提交与玩家一样追到当前时间：阶段已推进到公聊/提名时，旧阶段未裁定窗口不得再提交。
    this.#syncDay(now)
    if (this.#catchUpDay(now)) return { ok: false, code: 'EXPIRED', requestId }
    const active = this.#match.view('moderator', now).windows.find(window => window.id === action.windowId)
    if (this.#day && active && this.#isDayPhaseWindowHidden(active, this.#day.stage)) {
      return { ok: false, code: 'WRONG_PHASE', requestId }
    }
    const receipt = this.#match.dispatch('moderator', command, now)
    if (receipt.ok) {
      this.#judgeAccepted.set(key, payload)
      this.#checkFinished(now)
      this.#syncDay(now)
      this.#refreshDay(now)
    }
    return receipt
  }

  /** 主持 Worker 专用：当前裁定窗口未提交，由规则层按未提交超时路径收束，绝不代选或伪造裁定。 */
  adjudicatorDecisionFailed(input: unknown, now: number): Receipt {
    const command = parseNoSubmissionCommand(input)
    if (!command) return { ok: false, code: 'INVALID_COMMAND', requestId: '' }
    const { requestId, epoch, windowId } = command
    const reject = (code: Rejection): Receipt => ({ ok: false, requestId, code })
    if (!this.#match) return reject('WRONG_PHASE')
    if (epoch !== this.#match.view('moderator', now).epoch) return reject('STALE_CONTROL')
    const key = `${epoch}:${requestId}`
    const payload = JSON.stringify({ kind: 'decision-failed', windowId })
    const previous = this.#judgeAccepted.get(key)
    if (previous !== undefined) {
      return previous === payload ? { ok: true, requestId, replayed: true } : reject('REQUEST_CONFLICT')
    }
    if (this.#stopped || this.#finished) return reject('WRONG_PHASE')
    this.#syncDay(now)
    if (this.#catchUpDay(now)) return reject('EXPIRED')
    const active = this.#match.view('moderator', now).windows.find(window => window.id === windowId)
    if (!active?.adjudication) return reject('NOT_ALLOWED')
    if (this.#day && this.#isDayPhaseWindowHidden(active, this.#day.stage)) return reject('WRONG_PHASE')
    if (!this.#match.failWindow) return reject('NOT_ALLOWED')
    if (!this.#match.failWindow('moderator', windowId, now)) return reject('NOT_ALLOWED')
    this.#judgeAccepted.set(key, payload)
    this.#checkFinished(now)
    this.#syncDay(now)
    this.#refreshDay(now)
    return { ok: true, requestId, replayed: false }
  }

  #startMatch(now: number): Rejection | null {
    if (this.playing) return 'WRONG_PHASE'
    if (this.#humanSeats) {
      if ([...this.#humanSeats].some(seat => !this.#members.has(seat))) return 'NOT_READY'
    }
    if (this.#readyRequired().some(player => player.controller === 'human' && !player.ready)) return 'NOT_READY'
    const aiSeats = this.#configuredAiSeats ?? new Set(this.#profile.seats.filter(id => !this.#members.has(id)))
    const controllers = Object.fromEntries(this.#profile.seats.map(id => [
      id, aiSeats.has(id) ? 'ai' as const : (this.#members.get(id)?.controller ?? 'human'),
    ]))
    const match = this.#profile.start(now, controllers)
    if (!match) return 'NOT_ALLOWED'
    for (const id of aiSeats) {
      if (!this.#profile.seats.includes(id)) return 'NOT_ALLOWED'
      const existing = this.#members.get(id)
      if (existing) { existing.controller = 'ai'; existing.ready = true }
      else this.#members.set(id, { seat: id, name: `AI ${id}`, controller: 'ai', ready: true })
    }
    this.#match = match
    this.#installExpiryHold()
    this.#syncDay(now)
    return null
  }

  /** 未入席房主的房间命令入口：只允许管理动作，不能代任何席位发言或行动。 */
  hostCommand(input: unknown, now: number): Receipt {
    const command = parseTableCommand(input)
    if (!command) return { ok: false, code: 'INVALID_COMMAND', requestId: '' }
    const { epoch, requestId, action } = command
    const reject = (code: Rejection): Receipt => ({ ok: false, requestId, code })
    if (this.#hostSeat !== null) return reject('NOT_ALLOWED')
    if (this.#stopped || this.#finished) return reject('WRONG_PHASE')
    if (epoch !== 0) return reject('STALE_CONTROL')
    const key = `host:${epoch}:${requestId}`
    const payload = JSON.stringify(action)
    const previous = this.#accepted.get(key)
    if (previous !== undefined) return previous === payload ? { ok: true, requestId, replayed: true } : reject('REQUEST_CONFLICT')
    if (action.type !== 'room.start') return reject('NOT_ALLOWED')
    const rejection = this.#startMatch(now)
    if (rejection) return reject(rejection)
    this.#accepted.set(key, payload)
    return { ok: true, requestId, replayed: false }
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
      if (seat !== this.#hostSeat) return 'NOT_ALLOWED'
      return this.#startMatch(now)
    }
    if (!this.playing) return 'WRONG_PHASE'
    if (action.type === 'speech.skip') {
      if (!this.#day || this.#day.stage !== 'poll' || this.#day.seats[this.#day.speechIndex] !== seat) return 'NOT_ALLOWED'
      this.#finishSpeech(seat, now, 'speech.skip')
      return null
    }
    if (action.type === 'chat.ready') {
      const day = this.#day
      if (!day || (day.stage !== 'private' && day.stage !== 'free')) return 'WRONG_PHASE'
      const actualStage = day.stage === 'private' ? 'private' : 'public'
      if (action.stage !== actualStage) return 'WRONG_PHASE'
      if (!day.seats.includes(seat)) return 'NOT_ALLOWED'
      const ready = day.stage === 'private' ? day.privateReady : day.publicReady
      if (action.ready) ready.add(seat)
      else ready.delete(seat)
      if (action.ready && day.seats.every(id => ready.has(id))) {
        if (day.stage === 'private') this.#enterPublic(now)
        else this.#openNominations(now)
      }
      return null
    }
    if (action.type === 'chat.public') {
      const day = this.#day
      if (!day) {
        this.#events.push({ audience: 'public', data: { kind: action.type, from: seat, at: now, text: action.text }, day: this.#publicDay(now) })
        if (this.#externalAi) {
          if (member.controller === 'human') { this.#conversations.clear(); this.#offerNextAiConversation(now, true) }
          else if (this.#isAllAi()) this.#offerNextAiConversation(now)
        }
        return null
      }
      if (day.stage === 'private' || day.stage === 'nomination') return 'WRONG_PHASE'
      if (day.stage === 'poll') {
        if (day.seats[day.speechIndex] !== seat) return 'NOT_ALLOWED'
        this.#events.push({ audience: 'public', data: { kind: action.type, from: seat, at: now, text: action.text }, day: day.day })
        this.#finishSpeech(seat, now, 'speech.done')
        return null
      }
      this.#events.push({ audience: 'public', data: { kind: action.type, from: seat, at: now, text: action.text }, day: day.day })
      day.publicReady.delete(seat)
      if (this.#externalAi && member.controller === 'human') {
        day.publicReply.pending = true
        this.#offerHumanPublicReply(day, now)
      } else if (this.#externalAi && this.isAiSeat(seat)) this.#offerNextForSeat(seat, now)
      return null
    }
    if (action.type === 'chat.private') {
      const day = this.#day
      if (day) {
        if (day.stage !== 'private') return 'WRONG_PHASE'
      } else if (this.#conversationPhase(now) === null) {
        return 'WRONG_PHASE'
      }
      const peer = action.seat
      if (peer === seat || !this.#members.has(peer)) return 'NOT_ALLOWED'
      this.#events.push({ audience: [seat, peer], data: { kind: action.type, from: seat, to: peer, at: now, text: action.text }, day: day?.day ?? null })
      if (day) {
        day.privateReady.delete(seat)
        if (this.#externalAi && this.isAiSeat(peer)) this.#offerAiConversation(peer, now, true)
        if (this.#externalAi && this.isAiSeat(seat)) this.#offerForSeat(seat, now, 'private')
      } else if (this.#externalAi && this.isAiSeat(peer) && member.controller === 'human') {
        this.#offerAiConversation(peer, now, false)
      } else if (this.#externalAi && member.controller === 'ai' && !this.#conversations.has(seat)) {
        this.#offerNextAiConversation(now)
      }
      return null
    }
    return 'WRONG_PHASE'
  }

  #conversationPhase(now: number): number | null {
    this.#syncDay(now)
    if (this.#day) return null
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

  #ensureDayConversation(now: number) {
    if (!this.#externalAi) return
    this.#syncDay(now)
    if (this.#day) { this.#ensureStageConversation(now); return }
    const phase = this.#conversationPhase(now)
    if (phase === null) return
    this.#resetPhase(phase)
    this.#dropExpired(now, phase)
    if (!this.#isAllAi()) return
    if (this.aiSeats.some(seat => this.#conversation(seat, now, phase))) return
    this.#offerNextAiConversation(now)
  }

  #ensureStageConversation(now: number) {
    const day = this.#day
    if (!day || day.stage === 'nomination') return
    this.#dropExpired(now, day.phase)
    if (day.stage === 'private') {
      if (now >= day.publicStartsAt) return
      for (const seat of day.seats) {
        if (this.isAiSeat(seat) && !day.privateReady.has(seat)) this.#offerForSeat(seat, now, 'private')
      }
      return
    }
    if (day.stage === 'poll') {
      if (now >= day.discussionEndsAt) return
      const turn = day.seats[day.speechIndex]
      if (turn === undefined || !this.isAiSeat(turn)) return
      if (!this.#conversation(turn, now, day.phase)) this.#offerConversation(turn, day.phase, 'poll', now)
      return
    }
    if (day.stage === 'free') {
      if (now >= day.discussionEndsAt) return
      this.#offerHumanPublicReply(day, now)
      for (const seat of day.seats) {
        if (this.isAiSeat(seat) && !day.publicReady.has(seat)) this.#offerForSeat(seat, now, 'public')
      }
      return
    }
  }

  /** 真人新消息只合并为一个待补机会；同时最多一席补答，阶段配额独立于原自由发言。 */
  #offerHumanPublicReply(day: DayState, now: number) {
    const reply = day.publicReply
    if (!reply.pending || !day.dayOpen || now >= day.discussionEndsAt || reply.offered >= day.seats.length) return
    if ([...this.#conversations.values()].some(window => window.humanReply && window.phase === day.phase && now < window.expiresAt)) return
    const seats = this.#profile.seats
    const limit = this.#stageOfferLimit()
    let eligible = false
    for (let offset = 0; offset < seats.length; offset++) {
      const index = (reply.nextSeatIndex + offset) % seats.length
      const seat = seats[index]!
      if (!day.seats.includes(seat) || !this.isAiSeat(seat) ||
          (!day.publicReady.has(seat) && (this.#offersThisPhase.get(seat) ?? 0) < limit)) continue
      eligible = true
      if (this.#conversation(seat, now, day.phase)) continue
      reply.pending = false
      reply.offered++
      reply.nextSeatIndex = (index + 1) % seats.length
      this.#offerConversation(seat, day.phase, 'public', now, true)
      return
    }
    // 普通机会仍可读到新消息；不能把旧消息留成稍后无限补发的触发器。
    if (!eligible) reply.pending = false
  }

  #dropExpired(now: number, phase: number) {
    for (const [seat, pending] of [...this.#conversations]) {
      const speechMoved = pending.kind === 'poll' && this.#day && (
        this.#day.stage !== 'poll' || this.#day.seats[this.#day.speechIndex] !== seat)
      if (pending.phase !== phase || now >= pending.expiresAt || speechMoved) this.#conversations.delete(seat)
    }
  }

  #availablePrivatePeers(seat: number): number[] {
    return this.profileSeats.filter(peer => peer !== seat && this.#members.has(peer))
  }

  get profileSeats(): readonly number[] { return this.#profile.seats }

  /** 每席每阶段的有界发放上限；阶段结束或全员主动结束时不补机会、不加时。 */
  #stageOfferLimit(): number {
    const day = this.#day
    const alive = day ? day.seats.length : this.aiSeats.length
    return Math.max(4, alive * 2)
  }

  #conversationActions(seat: number, pending: PendingConversation): AgentConversationAction[] {
    const day = this.#day
    if (pending.kind === 'private') {
      const actions: AgentConversationAction[] = []
      for (const peer of this.#availablePrivatePeers(seat)) actions.push({ type: 'chat.private', seat: peer })
      if (day) actions.push({ type: 'chat.ready', stage: 'private', ready: !day.privateReady.has(seat) })
      return actions
    }
    if (pending.kind === 'poll') return [{ type: 'chat.public' }, { type: 'speech.skip' }]
    if (pending.kind === 'public') {
      const actions: AgentConversationAction[] = [{ type: 'chat.public' }]
      // 补答中的已准备席可再次确认准备，作为本次不回答；不必为了保持沉默而超时。
      if (day) actions.push({ type: 'chat.ready', stage: 'public', ready: pending.humanReply === true || !day.publicReady.has(seat) })
      return actions
    }
    if (pending.kind === 'speech') return [{ type: 'chat.public' }, { type: 'speech.skip' }]
    const actions: AgentConversationAction[] = [{ type: 'chat.public' }]
    for (const peer of this.profileSeats) {
      if (peer !== seat && this.#members.has(peer)) actions.push({ type: 'chat.private', seat: peer })
    }
    return actions
  }

  #offerForSeat(seat: number, now: number, kind: 'private' | 'public', allowReady = false) {
    const day = this.#day
    if (!day || !this.isAiSeat(seat)) return
    if (kind === 'private' && (day.stage !== 'private' || now >= day.publicStartsAt)) return
    if (kind === 'public' && (day.stage !== 'free' || now >= day.discussionEndsAt)) return
    if (!allowReady && ((kind === 'private' && day.privateReady.has(seat)) || (kind === 'public' && day.publicReady.has(seat)))) return
    if (this.#conversation(seat, now, day.phase)) return
    const count = this.#offersThisPhase.get(seat) ?? 0
    if (count >= this.#stageOfferLimit()) return
    this.#offersThisPhase.set(seat, count + 1)
    this.#offerConversation(seat, day.phase, kind, now)
  }

  #offerNextForSeat(seat: number, now: number) {
    const day = this.#day
    if (!day || !this.isAiSeat(seat)) return
    if (day.stage === 'private') this.#offerForSeat(seat, now, 'private')
    else if (day.stage === 'free') this.#offerForSeat(seat, now, 'public')
    else if (day.stage === 'poll') this.#ensureStageConversation(now)
  }

  #offerNextAiConversation(now: number, force = false) {
    if (!this.#externalAi || (!this.#isAllAi() && !force)) return
    const day = this.#day
    if (day) { this.#ensureStageConversation(now); return }
    const phase = this.#conversationPhase(now)
    if (phase === null) return
    this.#resetPhase(phase)
    if (this.aiSeats.some(seat => this.#conversation(seat, now, phase))) return
    const seats = this.aiSeats
    if (!seats.length) return
    let chosen: { seat: number; index: number } | undefined
    for (let offset = 0; offset < seats.length; offset++) {
      const index = (this.#publicSpeakerIndex + offset) % seats.length
      const seat = seats[index]!
      if (!this.isAiSeat(seat) || this.#conversation(seat, now, phase)) continue
      const count = this.#offersThisPhase.get(seat) ?? 0
      if (count >= this.#stageOfferLimit()) continue
      if (!chosen || count < (this.#offersThisPhase.get(chosen.seat) ?? 0)) chosen = { seat, index }
    }
    if (!chosen) return
    this.#publicSpeakerIndex = (chosen.index + 1) % seats.length
    const count = this.#offersThisPhase.get(chosen.seat) ?? 0
    this.#offersThisPhase.set(chosen.seat, count + 1)
    this.#offerConversation(chosen.seat, phase, 'free', now)
  }

  #offerAiConversation(seat: number, now: number, countOffer: boolean) {
    if (!this.#externalAi || !this.isAiSeat(seat)) return
    const day = this.#day
    if (day) {
      if (day.stage === 'private') this.#offerForSeat(seat, now, 'private', countOffer)
      else if (day.stage === 'free') this.#offerForSeat(seat, now, 'public', countOffer)
      else this.#offerNextForSeat(seat, now)
      return
    }
    const phase = this.#conversationPhase(now)
    if (phase === null) return
    this.#resetPhase(phase)
    if (this.#conversation(seat, now, phase)) return
    const count = this.#offersThisPhase.get(seat) ?? 0
    if (countOffer && count >= this.#stageOfferLimit()) return
    if (countOffer) this.#offersThisPhase.set(seat, count + 1)
    this.#offerConversation(seat, phase, 'free', now)
  }

  #offerConversation(seat: number, phase: number, kind: PendingConversation['kind'], now: number, humanReply?: true) {
    let expiresAt = now + conversationDuration
    const day = this.#day
    if (day) {
      if (kind === 'private') expiresAt = Math.min(expiresAt, day.publicStartsAt)
      else if (kind === 'poll') expiresAt = Math.min(expiresAt, day.speechDeadline ?? day.discussionEndsAt, day.discussionEndsAt)
      else expiresAt = Math.min(expiresAt, day.discussionEndsAt)
    }
    this.#conversations.set(seat, { phase, id: randomUUID(), expiresAt, kind, ...(humanReply ? { humanReply } : {}) })
  }

  #conversation(seat: number, now: number, phase = this.#conversationPhase(now) ?? this.#day?.phase ?? -1): AgentConversationOpportunity | undefined {
    const pending = this.#conversations.get(seat)
    if (!this.#externalAi || !pending || pending.phase !== phase || now >= pending.expiresAt) return
    const day = this.#day
    if (day) {
      if (pending.kind === 'poll' && (day.stage !== 'poll' || day.seats[day.speechIndex] !== seat)) return
      if (pending.kind === 'private' && (day.stage !== 'private' || now >= day.publicStartsAt)) return
      if (pending.kind === 'public' && (day.stage !== 'free' || now >= day.discussionEndsAt)) return
      if (day.stage === 'nomination') return
    } else if (pending.kind === 'speech' && (!this.#day || this.#day.stage !== 'poll' || this.#day.seats[this.#day.speechIndex] !== seat)) return
    const actions = this.#conversationActions(seat, pending)
    return actions.length ? { id: pending.id, expiresAt: pending.expiresAt, actions } : undefined
  }

  #visibleRule(seat: number, now: number, rule: RuleView | null): RuleView | null {
    if (!rule) return null
    const stage = this.#day?.stage ?? null
    const windows = rule.windows.filter(window => {
      if (this.#isDayPhaseWindowHidden(window, stage)) return false
      if (stage !== null && window.actor === seat && this.#isDeferredRuleWindow(window, stage)) return false
      return true
    })
    return windows.length === rule.windows.length ? rule : { ...rule, windows }
  }

  #accessFor(member: TableMember, playing: boolean): TableAccess {
    const isHost = member.seat === this.#hostSeat
    const dayStage = this.#day?.stage ?? null
    const publicChat = this.phase === 'playing' && (dayStage === null || dayStage === 'poll' || dayStage === 'free')
    const privateChat = this.phase === 'playing' && (dayStage === null || dayStage === 'private')
    return {
      role: isHost ? 'host' : 'player', seat: member.seat, name: member.name, isHost,
      canConfigure: !playing && isHost && this.phase === 'lobby',
      canStart: !playing && isHost && this.phase === 'lobby',
      canReady: !playing && this.phase === 'lobby',
      canChatPublic: publicChat,
      canChatPrivate: privateChat,
      canAct: this.phase === 'playing',
    }
  }

  view(seat: number, now: number): TableView {
    const member = this.#members.get(seat)
    if (!member) throw new Error('该席位不属于此房间')
    this.#checkFinished(now)
    this.#syncDay(now)
    if (this.#day) this.#refreshDay(now)
    const rule = this.#visibleRule(seat, now, this.#match?.view(seat, now) ?? null)
    const publicView = this.#match?.publicView(now) ?? { cursor: 0, events: [] }
    const day = this.#dayStatus(seat)
    const setup = this.#setup
    return {
      roomId: this.id, title: this.#profile.title, seatLimit: this.#profile.seats.length,
      phase: this.phase, viewer: seat, host: this.#hostSeat, hostName: this.hostName,
      epoch: rule?.epoch ?? 0,
      members: this.#membersView(),
      spectators: this.#spectatorsView(),
      access: this.#accessFor(member, this.playing),
      ...(setup ? { setup } : {}),
      ...(this.#profile.roleNames ? { roleNames: this.#profile.roleNames } : {}),
      publicRule: { cursor: publicView.cursor, events: publicView.events },
      rule, ...(day ? { day } : {}),
      events: projectEvents(this.#events, seat).events.map(event => event.data),
      ...(rule && this.#profile.book ? (() => {
        const materials = seatMaterials(this.#profile.book, rule, seat, this.id)
        const strategy = this.#profile.playerStrategy?.(materials.identity?.roleId)
        return { materials: strategy ? { ...materials, strategy } : materials }
      })() : {}),
    }
  }
}
