import type { DeveloperActor, DeveloperEvent, DeveloperRoomView, DeveloperRuleEventEnvelope } from '../../../../packages/contracts/src/developer.ts'
import type { RuleAudience, RuleViewer } from '../../../../packages/contracts/src/rules.ts'
import {
  acceptedProposals, decisionContexts, parseTableMessage, ruleEventText, ruleItem,
} from './timeline.ts'
import type { Proposal } from './timeline.ts'

type Obj = Record<string, unknown>
export type RoleNames = Readonly<Record<string, string>>

const isObj = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined

const seatNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

const listOf = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : []

const atMs = (event: DeveloperEvent): number => {
  const value = Date.parse(event.at)
  return Number.isFinite(value) ? value : 0
}

const atIso = (value: string): number => {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

const canonical = (value: unknown): string => JSON.stringify(value) ?? 'null'

export const seatLabel = (seat: number) => `${seat} 号`
export const actorLabel = (actor: DeveloperActor) =>
  actor === 'moderator' ? '私密裁定（AI 说书人）' : actor === 'publicHost' ? '公开主持（AI 说书人）' : typeof actor === 'number' ? `${seatLabel(actor)} AI 玩家` : String(actor)

const intentText: Record<string, string> = {
  'open-nominations': '开启提名', 'nomination-turn': '提名选择（提名或跳过）', 'nomination-reason': '提名陈述',
  'nomination-response': '被提名者回应', 'ballot-intent': '公开提前票（不计票）', 'ballot-confirm': '采样锁定',
}
const stageText: Record<string, string> = { private: '私聊', poll: '公聊轮询', free: '自由公聊', nomination: '提名' }
const hookText: Record<string, string> = {
  setup: '开局', firstNight: '首夜', night: '夜晚', dawn: '黎明', day: '白天', nomination: '提名',
  afterVote: '投票后', dayEnd: '日终', beforeDeath: '死亡前', afterDeath: '死亡后', death: '死亡',
  checkWin: '胜负检查', intervention: '干预',
}
const rejectCodeText: Record<string, string> = {
  NOT_ALLOWED: '当前窗口不允许', INVALID_COMMAND: '命令无效', WRONG_PHASE: '阶段不符', EXPIRED: '已过期',
  STALE_CONTROL: '控制权已变更', REQUEST_CONFLICT: '请求冲突', INVALID_ACTOR: '身份不符',
  NOT_READY: '尚未就绪', ALREADY_DONE: '已经完成',
}
const validationText: Record<string, string> = {
  invalid_rule_command: '规则命令无效', candidate_or_source_inactive: '窗口、候选或来源已失效',
  window_inactive: '窗口已失效', invalid_conversation_command: '对话选项无效',
  conversation_choice_inactive: '对话选项已失效',
}

export const timeText = (ms: number | undefined) => ms === undefined || !Number.isFinite(ms) || ms <= 0
  ? '时间未记录'
  : new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

// ---------------------------------------------------------------------------
// 名称与解析

/** 角色中文名：优先房间下发的角色名表，其次从各会话获准读到的公开剧本角色卡补全。 */
export function roleNamesOf(view: DeveloperRoomView): RoleNames {
  const names: Record<string, string> = { ...(view.roleNames ?? {}) }
  for (const agent of view.agents) {
    for (const event of agent.events) {
      const payload = payloadOf(event)?.payload
      const book = isObj(payload?.book) ? payload.book : undefined
      for (const card of listOf(book?.roleCards)) {
        if (!isObj(card) || typeof card.id !== 'string' || typeof card.name !== 'string' || !card.name) continue
        if (!(card.id in names)) names[card.id] = card.name
      }
      const identity = isObj(payload?.perceivedIdentity) ? payload.perceivedIdentity : undefined
      if (identity && typeof identity.roleId === 'string' && typeof identity.name === 'string') {
        if (!(identity.roleId in names)) names[identity.roleId] = identity.name
      }
      const own = isObj(payload?.identity) ? payload.identity : undefined
      if (own && typeof own.roleId === 'string' && typeof own.name === 'string') {
        if (!(own.roleId in names)) names[own.roleId] = own.name
      }
    }
  }
  return names
}

export const roleText = (names: RoleNames, value: unknown): string => {
  if (typeof value !== 'string' || !value) return '角色名未记录'
  return names[value] ?? `角色名未记录（编号 ${value}）`
}

function viewWithNames(names: RoleNames): DeveloperRoomView {
  return { roomId: '', title: '', phase: 'playing', capturedAt: 0, worker: 'running', agents: [], grimoire: null, roleNames: names }
}

export interface ParsedPayload { payload: Obj; prefix: string }

export function parsePayloadText(text: string): ParsedPayload | undefined {
  const start = text.indexOf('{')
  if (start < 0) return undefined
  try {
    const value: unknown = JSON.parse(text.slice(start))
    return isObj(value) ? { payload: value, prefix: text.slice(0, start).trim() } : undefined
  } catch {
    return undefined
  }
}

export function payloadOf(event: DeveloperEvent): ParsedPayload | undefined {
  if (event.event !== 'session_input' || event.content?.kind !== 'input') return undefined
  return parsePayloadText(event.content.text)
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

function parseRuleText(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text
  const parsed = parseJson(trimmed)
  return parsed === undefined ? text : parsed
}

export interface ToolArgs { raw?: string; value?: unknown; parsed: boolean; truncated: boolean }

export function toolArgs(event: DeveloperEvent): ToolArgs {
  if (event.content?.kind !== 'arguments') return { parsed: false, truncated: false }
  const raw = event.content.text
  if (event.content.truncated) return { raw, parsed: false, truncated: true }
  const value = parseJson(raw)
  return value === undefined ? { raw, parsed: false, truncated: false } : { raw, value, parsed: true, truncated: false }
}

// ---------------------------------------------------------------------------
// 房间权威记录：roomEvents（已确认的公私聊，含真人与 AI）与 ruleEvents（引擎已结算规则）
// 直接读共享契约类型，按服务端稳定游标排序；缺时间不补。

export interface AuthorityChat {
  cursor: number
  kind: 'chat.public' | 'chat.private'
  from: number
  to?: number
  text: string
  at?: number
}

export interface AuthorityRule {
  cursor: number
  kind: string
  payload: unknown
  at?: number
  audience: DeveloperRuleEventEnvelope['audience']
}

export interface DeveloperAuthority {
  present: boolean
  /** 已确认的公私聊（含真人与 AI），按房间游标排序。 */
  roomEvents: readonly AuthorityChat[]
  /** 引擎已结算的规则效果，按引擎游标排序。 */
  ruleEvents: readonly AuthorityRule[]
}

export type RoomGameState = 'lobby' | 'playing' | 'ended' | 'unknown'

/**
 * 开发者页的对局状态只看真实结束记录：引擎的 game-over 或强制结束的 game-stopped。
 * 仅因暂时没有待办窗口、等待数秒或某次接口未下发规则记录时，不得标成「对局已结束」。
 */
export function roomGameState(view: DeveloperRoomView): RoomGameState {
  const events = view.ruleEvents
  if (events !== undefined) {
    if (events.some(item => item.data.type === 'rule.effect' &&
      (item.data.kind === 'game-over' || item.data.kind === 'game-stopped'))) return 'ended'
    if (view.phase === 'lobby' && events.length === 0 && (view.roomEvents?.length ?? 0) === 0) return 'lobby'
    return 'playing'
  }
  if (view.phase === 'lobby') return 'lobby'
  if (view.agents.length === 0 && view.roomEvents === undefined) return 'unknown'
  return view.phase === 'ended' ? 'unknown' : 'playing'
}

const byCursor = <T extends { cursor: number }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => a.cursor - b.cursor)

/** 读共享契约已落盘的权威字段；字段未下发时 present 为 false，退回会话投影。 */
export function authorityOf(view: DeveloperRoomView): DeveloperAuthority {
  const present = Array.isArray(view.roomEvents) || Array.isArray(view.ruleEvents)
  const roomEvents: AuthorityChat[] = []
  for (const item of view.roomEvents ?? []) {
    if (item.kind === 'chat.public') {
      roomEvents.push({ cursor: item.cursor, kind: item.kind, from: item.from, text: item.text, at: item.at })
    } else if (item.kind === 'chat.private') {
      roomEvents.push({ cursor: item.cursor, kind: item.kind, from: item.from, to: item.to, text: item.text, at: item.at })
    }
  }
  const ruleEvents: AuthorityRule[] = []
  for (const item of view.ruleEvents ?? []) {
    if (item.data.type !== 'rule.effect') continue
    ruleEvents.push({
      cursor: item.cursor, kind: item.data.kind, payload: item.data.data,
      ...(item.at === undefined ? {} : { at: item.at }), audience: item.audience,
    })
  }
  return { present, roomEvents: byCursor(roomEvents), ruleEvents: byCursor(ruleEvents) }
}

// ---------------------------------------------------------------------------
// 规则记录：按视角读取的原始事件，再合并成一份无重复的对局记录

export interface RuleObservation {
  kind: string
  data: unknown
  observedAt: number
  via: '会话输入' | '规则快照' | '证据引用'
}

export interface ActorRuleStream {
  actor: RuleViewer
  observations: RuleObservation[]
}

export interface RuleFact {
  id: string
  kind: string
  data: unknown
  /** 权威规则记录的发生时间；缺失或来自会话投影时，退为最早读到的本机时间。 */
  at?: number
  /** 时间是否来自房间权威规则记录（true）还是会话投影的读取时间（false）。 */
  timeAuthoritative: boolean
  /** 兼容旧字段：优先等于 at，否则是最早被会话读到的时间。 */
  firstSeenAt: number
  /** 在哪些会话的规则记录中出现过（不代表全部受众）。 */
  observers: RuleViewer[]
  via: Set<RuleObservation['via']>
  /** 仅出现在单一会话中的私密记录所属会话（公开或多人可见为 undefined）。 */
  privateTo?: RuleViewer
  /** 来自房间权威规则记录。 */
  authoritative?: boolean
  /** 权威记录里的受众（public 或席位列表）；缺省不推断。 */
  audience?: RuleAudience
}

function ruleEventsOfPayload(payload: Obj): { key: string; kind: string; data: unknown }[] {
  const found: { key: string; kind: string; data: unknown }[] = []
  const push = (raw: unknown) => {
    if (!isObj(raw) || !isObj(raw.data) || raw.data.type !== 'rule.effect') return
    const kind = textOf(raw.data.kind)
    if (!kind) return
    const cursor = typeof raw.cursor === 'number' && Number.isSafeInteger(raw.cursor) ? `cursor:${raw.cursor}` : undefined
    found.push({ key: cursor ?? `fact:${kind}:${canonical(raw.data.data)}`, kind, data: raw.data.data })
  }
  for (const raw of listOf(payload.events)) push(raw)
  for (const raw of listOf(payload.recent)) push(raw)
  return found
}

function evidenceItemsOfPayload(payload: Obj): Obj[] {
  const items: Obj[] = []
  for (const raw of listOf(payload.evidence)) if (isObj(raw)) items.push(raw)
  for (const raw of listOf(payload.skillResults)) if (isObj(raw)) items.push(raw)
  return items
}

/** 读取每个会话实际拿到的规则记录（只来自该会话自己的输入和工具结果）。 */
export function actorRuleStreams(view: DeveloperRoomView, cut: number | null): ActorRuleStream[] {
  const streams: ActorRuleStream[] = []
  for (const agent of view.agents) {
    if (agent.actor === 'publicHost') continue
    const byKey = new Map<string, RuleObservation>()
    const events = [...agent.events].sort((a, b) => atMs(a) - atMs(b))
    for (const event of events) {
      const time = atMs(event)
      if (cut !== null && time > cut) continue
      const payload = payloadOf(event)?.payload
      if (payload) {
        for (const { key, kind, data } of ruleEventsOfPayload(payload)) {
          if (!byKey.has(key)) byKey.set(key, { kind, data, observedAt: time, via: '会话输入' })
        }
        for (const item of evidenceItemsOfPayload(payload)) {
          if (!isObj(item.source) || item.source.kind !== 'rule') continue
          const kind = textOf(item.source.event)
          const raw = textOf(item.text)
          if (!kind || raw === undefined) continue
          const ref = textOf(item.ref)
          const cursorMatch = ref ? /:rule:(\d+)$/.exec(ref) : null
          const key = cursorMatch ? `cursor:${cursorMatch[1]}` : ref ? `ref:${ref}` : `ev:${kind}:${canonical(parseRuleText(raw))}`
          if (byKey.has(key)) continue
          byKey.set(key, { kind, data: parseRuleText(raw), observedAt: time, via: '证据引用' })
        }
      }
      if (event.event === 'tool_result' && event.details.tool === 'botc_view' && !event.details.toolError &&
          event.content?.kind === 'result') {
        const result = parseJson(event.content.text)
        if (isObj(result)) {
          for (const item of evidenceItemsOfPayload(result)) {
            if (!isObj(item.source) || item.source.kind !== 'rule') continue
            const kind = textOf(item.source.event)
            const raw = textOf(item.text)
            const ref = textOf(item.ref)
            if (!kind || raw === undefined || !ref) continue
            const cursorMatch = /:rule:(\d+)$/.exec(ref)
            const key = cursorMatch ? `cursor:${cursorMatch[1]}` : `ref:${ref}`
            if (byKey.has(key)) continue
            byKey.set(key, { kind, data: parseRuleText(raw), observedAt: time, via: '规则快照' })
          }
        }
      }
    }
    const observations = [...byKey.entries()]
      .sort(([a], [b]) => {
        const ai = /^cursor:(\d+)$/.exec(a)
        const bi = /^cursor:(\d+)$/.exec(b)
        if (ai && bi) return Number(ai[1]) - Number(bi[1])
        if (ai) return -1
        if (bi) return 1
        return 0
      })
      .map(([, value]) => value)
    streams.push({ actor: agent.actor, observations })
  }
  return streams
}

const sameFact = (fact: { kind: string; data: unknown }, other: { kind: string; data: unknown }) =>
  fact.kind === other.kind && canonical(fact.data) === canonical(other.data)

/**
 * 权威规则记录：时间取记录的 at，不用抓取时间；再按各会话投影顺序对齐一次，
 * 仅用于标出哪些会话确实读到了这条记录（不是权威受众，不推断谁被推送）。
 */
function authoritativeFacts(
  view: DeveloperRoomView,
  authority: DeveloperAuthority,
  streams: ActorRuleStream[],
  cut: number | null,
): RuleFact[] {
  const ordered = authority.ruleEvents
  const facts: RuleFact[] = []
  for (const event of ordered) {
    const at = event.at
    if (cut !== null && at !== undefined && at > cut) continue
    const fact: RuleFact = {
      id: `authority:${event.cursor}`,
      kind: event.kind, data: event.payload,
      ...(at === undefined ? {} : { at }),
      timeAuthoritative: at !== undefined,
      firstSeenAt: at ?? Number.POSITIVE_INFINITY,
      observers: [], via: new Set(), authoritative: true,
      audience: event.audience,
    }
    facts.push(fact)
  }
  // 用会话投影标出读到它的会话；按出现顺序匹配以区分同内容的多次记录。
  for (const stream of streams) {
    let pointer = 0
    for (const observation of stream.observations) {
      for (let index = pointer; index < facts.length; index++) {
        const fact = facts[index]!
        if (!sameFact(fact, observation)) continue
        if (fact.observers.includes(stream.actor)) continue
        fact.observers.push(stream.actor)
        fact.via.add(observation.via)
        fact.firstSeenAt = Math.min(fact.firstSeenAt, observation.observedAt)
        pointer = index + 1
        break
      }
    }
  }
  for (const fact of facts) {
    if (!Number.isFinite(fact.firstSeenAt)) fact.firstSeenAt = fact.at ?? 0
  }
  void view
  return facts
}

/**
 * 合并各会话读到的规则记录。同一公开事件在每个席位的投影里游标不同，这里按顺序对齐去重；
 * 只在某个席位出现的记录单独保留，不当作公开事实。规则事件本身没有发生时间，只用最早读到它的记录时间。
 */
export function collectRuleFacts(view: DeveloperRoomView, cut: number | null): RuleFact[] {
  const streams = actorRuleStreams(view, cut).filter(stream => stream.observations.length > 0)
  const authority = authorityOf(view)
  if (authority.present) {
    return authoritativeFacts(view, authority, streams, cut)
  }
  if (!streams.length) return []
  const base = [...streams].sort((a, b) =>
    b.observations.length - a.observations.length ||
    Number(b.actor === 'moderator') - Number(a.actor === 'moderator'))[0]!
  const facts: RuleFact[] = base.observations.map((observation, index) => ({
    id: `base:${index}`, kind: observation.kind, data: observation.data, firstSeenAt: observation.observedAt,
    timeAuthoritative: false, observers: [base.actor], via: new Set([observation.via]),
  }))
  const extrasBefore: { fact: RuleFact; before: number }[] = []
  const extrasAfter = new Map<number, RuleFact[]>()
  const extraSeen = new Map<string, RuleFact>()

  for (const stream of streams) {
    if (stream === base) continue
    let pointer = -1
    for (const observation of stream.observations) {
      let matched = -1
      for (let index = pointer + 1; index < facts.length; index++) {
        if (sameFact(facts[index]!, observation)) { matched = index; break }
      }
      if (matched >= 0) {
        pointer = matched
        const fact = facts[matched]!
        if (!fact.observers.includes(stream.actor)) fact.observers.push(stream.actor)
        fact.via.add(observation.via)
        fact.firstSeenAt = Math.min(fact.firstSeenAt, observation.observedAt)
        continue
      }
      const slot = `extra:${pointer}|${observation.kind}|${canonical(observation.data)}`
      const existing = extraSeen.get(slot)
      if (existing) {
        if (!existing.observers.includes(stream.actor)) existing.observers.push(stream.actor)
        existing.via.add(observation.via)
        existing.firstSeenAt = Math.min(existing.firstSeenAt, observation.observedAt)
        continue
      }
      const fact: RuleFact = {
        id: `extra:${stream.actor}:${pointer}:${observation.kind}:${canonical(observation.data).slice(0, 40)}`,
        kind: observation.kind, data: observation.data, firstSeenAt: observation.observedAt,
        timeAuthoritative: false, observers: [stream.actor], via: new Set([observation.via]),
      }
      if (pointer < 0) extrasBefore.push({ fact, before: -1 })
      else {
        const list = extrasAfter.get(pointer) ?? []
        // 同一锚点后重复出现的同类真实记录（例如同一玩家多次死亡）按出现次数保留。
        if (!list.some(item => sameFact(item, fact) && item.observers.includes(stream.actor))) list.push(fact)
        extrasAfter.set(pointer, list)
      }
      extraSeen.set(slot, fact)
    }
  }
  const ordered: RuleFact[] = [...extrasBefore.map(item => item.fact)]
  // 基流之前、来自不同会话的私密记录没有可靠先后，保持在各自会话内的顺序。
  ordered.sort((a, b) => a.firstSeenAt - b.firstSeenAt)
  facts.forEach((fact, index) => {
    ordered.push(fact)
    for (const extra of extrasAfter.get(index) ?? []) ordered.push(extra)
  })
  return ordered
}

// ---------------------------------------------------------------------------
// 效果文字

export const isFlowKind = (kind: string) =>
  kind === 'nomination' || kind.startsWith('nomination-') || kind.startsWith('ballot') ||
  kind === 'execution' || kind === 'player-executed' || kind === 'nomination-turn'

const publicToplineKinds = new Set(['phase', 'game-over', 'day-start', 'night-start', 'game-stopped', 'nomination-turn'])

export function isPublicEvent(kind: string, observers: readonly RuleViewer[]): boolean {
  void kind
  return observers.length > 1
}

export function describeRuleEffect(kind: string, data: unknown, names: RoleNames): string {
  const base = ruleEventText(kind, data, viewWithNames(names))
  if (!isObj(data)) return base
  const seat = (value: unknown) => { const n = seatNumber(value); return n === undefined ? '未知席位' : seatLabel(n) }
  switch (kind) {
    case 'dreamer': return `目标 ${seat(data.player)}；被告知两个可能身份：${roleText(names, data.goodRole)} 或 ${roleText(names, data.evilRole)}`
    case 'clockmaker': return `与恶魔的距离：${String(data.distance ?? '未记录')}`
    case 'fortuneTellerInfo': {
      const pair = listOf(data.players).map(seatNumber).filter((n): n is number => n !== undefined).map(seatLabel).join(' 与 ')
      return `查验 ${pair || '未记录'}：回答 ${String(data.answer ?? '未记录')}`
    }
    case 'seamstress': {
      const pair = listOf(data.targets).map(seatNumber).filter((n): n is number => n !== undefined).map(seatLabel).join(' 与 ')
      return `查看 ${pair || '未记录'}：阵营相同 ${data.sameAlignment === true ? '是' : data.sameAlignment === false ? '否' : '未记录'}`
    }
    case 'undertakerInfo': return `得知 ${roleText(names, data.role)}`
    case 'ravenkeeperInfo': return `目标 ${seat(data.player)} 的角色：${roleText(names, data.role)}`
    case 'savant': return `可能为真的一条：${listOf(data.statements).map(item => String(item)).join(' ／ ')}`
    case 'sagePlayers': return `可能的玩家：${listOf(data).map(seatNumber).filter((n): n is number => n !== undefined).map(seatLabel).join('、') || '未记录'}`
    case 'artistAnswer': return `回答：${typeof data === 'string' ? data : JSON.stringify(data)}`
    case 'jugglerCount': return `猜中次数：${typeof data === 'number' ? String(data) : JSON.stringify(data)}`
    case 'oracle': return `已死亡邪恶玩家数：${String(data.evilDead ?? '未记录')}`
    case 'flowergirl': return `今天恶魔是否投票：${data.demonVoted === true ? '是' : data.demonVoted === false ? '否' : '未记录'}`
    case 'townCrier': return `今天爪牙是否提名：${data.minionNominated === true ? '是' : data.minionNominated === false ? '否' : '未记录'}`
    case 'mathematician': return `能力异常数：${String(data.count ?? '未记录')}`
    case 'information': return `数值：${String(data.count ?? '未记录')}`
    case 'roleInformation': return `${seat(data.player)} 的角色：${roleText(names, data.role)}`
    case 'twin-identity': return `双子：${seat(data.player)}（${roleText(names, data.roleId)}）`
    case 'roleChanged': return `角色变化：${roleText(names, data.role)}；阵营：${data.alignment === 'evil' ? '邪恶' : data.alignment === 'good' ? '善良' : String(data.alignment ?? '未记录')}`
    case 'ability-granted': return `获得能力：${roleText(names, data.roleId)}`
    default: return base
  }
}

export function describeRuleOp(op: unknown, names: RoleNames): string {
  if (!isObj(op)) return '无法解析的规则操作'
  const base = { at: 0, source: '说书人裁定' as const, timeKind: 'receipt' as const }
  const item = ruleItem(op, base, viewWithNames(names))
  if (!item) return `规则操作（${String(op.op ?? '未记录')}）`
  return `${item.title}${item.text ? `：${item.text}` : ''}${item.detail ? `（${item.detail}）` : ''}`
}

// ---------------------------------------------------------------------------
// 会话消息

export interface ChatMessage {
  key: string
  kind: 'chat.public' | 'chat.private'
  from: number
  to?: number
  text: string
  /** 消息自带的发生时间；缺失时不填，不拿读取时间冒充。 */
  at?: number
  observedAt: number
  /** 该消息是否也在某次已受理的提交中找到。 */
  submitted: boolean
  /** 该消息是否在至少一个会话收到的资料中出现。 */
  received: boolean
}

export interface ChatGroup {
  key: string
  kind: 'public' | 'private'
  title: string
  seats?: readonly [number, number]
  messages: ChatMessage[]
  /** 哪些会话读到过这组消息（用于提示记录不完整）。 */
  observers: RuleViewer[]
  /** 来自房间权威的已确认事件（含真人与 AI），而非从会话投影反推。 */
  authoritative?: boolean
}

/**
 * 房间权威会话：每条已确认消息只来自 roomEvents 一次，含真人与 AI 发言。
 * 同一时刻两条相同正文若来自不同 cursor，视为两次真实发送并分别保留。
 */
function authoritativeChatGroups(authority: DeveloperAuthority, cut: number | null): ChatGroup[] {
  const groups = new Map<string, ChatGroup>()
  const ensure = (kind: 'public' | 'private', a: number, b?: number): ChatGroup => {
    const key = kind === 'public' ? 'public' : `private:${Math.min(a, b!)}-${Math.max(a, b!)}`
    let group = groups.get(key)
    if (!group) {
      const [x, y] = [Math.min(a, b ?? a), Math.max(a, b ?? a)]
      group = kind === 'public'
        ? { key, kind, title: '公聊', messages: [], observers: [], authoritative: true }
        : { key, kind, title: `${seatLabel(x)} ↔ ${seatLabel(y)}`, seats: [x, y] as const, messages: [], observers: [], authoritative: true }
      groups.set(key, group)
    }
    return group
  }
  const publicGroup = ensure('public', 0)
  for (const event of authority.roomEvents) {
    if (event.kind !== 'chat.public' && event.kind !== 'chat.private') continue
    if (cut !== null && event.at !== undefined && event.at > cut) continue
    const group = event.kind === 'chat.public' ? publicGroup : ensure('private', event.from, event.to)
    group.messages.push({
      key: `authority:${event.cursor}`, kind: event.kind, from: event.from,
      ...(event.to === undefined ? {} : { to: event.to }), text: event.text,
      ...(event.at === undefined ? {} : { at: event.at }), observedAt: event.at ?? 0,
      submitted: true, received: false,
    })
  }
  return [...groups.values()]
    .filter(group => group.kind === 'public' || group.messages.length > 0)
    .sort((a, b) => Number(b.kind === 'public') - Number(a.kind === 'public') || a.title.localeCompare(b.title, 'zh-CN'))
}

function chatTarget(choice: string | undefined): { kind: 'chat.public' | 'chat.private'; to?: number } | undefined {
  if (choice === 'chat.public') return { kind: 'chat.public' }
  const match = choice ? /^chat\.private:([1-9]\d*)$/.exec(choice) : null
  return match ? { kind: 'chat.private', to: Number(match[1]!) } : undefined
}

/**
 * 公聊合为一组，私聊按两席无序对聚合（A→B 与 B→A 同组）。
 * 同一条消息即使出现在回执、发送方与接收方记录里也只列一次；两次真实发送的相同正文分别保留。
 */
export function chatGroups(view: DeveloperRoomView, cut: number | null): ChatGroup[] {
  const authority = authorityOf(view)
  if (authority.present) {
    return authoritativeChatGroups(authority, cut)
  }
  interface Send { at: number; decisionId: string }
  interface Recv { at?: number; observedAt: number; observer: RuleViewer }
  const signature = (kind: string, from: number, to: number | undefined, text: string) =>
    `${kind}\u0001${from}\u0001${to ?? ''}\u0001${text}`
  const sends = new Map<string, Send[]>()
  const recvs = new Map<string, Recv[]>()

  for (const context of decisionContexts(view)) {
    const actor = seatNumber(context.actor)
    if (actor === undefined) continue
    for (const proposal of acceptedProposals(context)) {
      if (proposal.tool !== 'botc_chat' || !proposal.args) continue
      const text = textOf(proposal.args.text)
      const target = chatTarget(textOf(proposal.args.choice))
      if (text === undefined || !target) continue
      const at = atMs(proposal.receipt)
      if (cut !== null && at > cut) continue
      const key = signature(target.kind, actor, target.to, text)
      sends.set(key, [...(sends.get(key) ?? []), { at, decisionId: proposal.receipt.decisionId }])
    }
  }
  for (const agent of view.agents) {
    if (agent.actor === 'publicHost') continue
    const observer = agent.actor
    for (const event of [...agent.events].sort((a, b) => atMs(a) - atMs(b))) {
      const time = atMs(event)
      if (cut !== null && time > cut) continue
      const payload = payloadOf(event)?.payload
      if (!payload) continue
      const add = (kind: 'chat.public' | 'chat.private', from: number, to: number | undefined, text: string, at: number | undefined) => {
        const key = signature(kind, from, to, text)
        recvs.set(key, [...(recvs.get(key) ?? []), { ...(at === undefined ? {} : { at }), observedAt: time, observer }])
      }
      for (const raw of listOf(payload.messages)) {
        if (!isObj(raw)) continue
        if (raw.kind === 'chat.pass') continue
        const fact = parseTableMessage(raw)
        if (!fact || fact.kind === 'chat.pass' || fact.kind === 'chat.private' && fact.to === undefined) continue
        const explicit = fact.explicitAt && typeof fact.at === 'number' && fact.at > 0
        add(fact.kind, fact.from, fact.to, fact.text ?? '', explicit ? fact.at : undefined)
      }
      for (const raw of listOf(payload.evidence)) {
        if (!isObj(raw) || !isObj(raw.source) || raw.source.kind !== 'player') continue
        const from = seatNumber(raw.source.seat)
        const text = textOf(raw.text)
        if (from === undefined || text === undefined) continue
        if (raw.audience === 'public') add('chat.public', from, undefined, text, undefined)
        else if (Array.isArray(raw.audience)) {
          const seats = raw.audience.map(seatNumber).filter((n): n is number => n !== undefined)
          if (seats.length === 2 && seats.includes(from)) add('chat.private', from, seats.find(n => n !== from)!, text, undefined)
        }
      }
    }
  }

  const groups = new Map<string, ChatGroup>()
  const ensure = (kind: 'public' | 'private', a: number, b?: number): ChatGroup => {
    const key = kind === 'public' ? 'public' : `private:${Math.min(a, b!)}-${Math.max(a, b!)}`
    let group = groups.get(key)
    if (!group) {
      const [x, y] = [Math.min(a, b ?? a), Math.max(a, b ?? a)]
      group = kind === 'public'
        ? { key, kind, title: '公聊', messages: [], observers: [] }
        : { key, kind, title: `${seatLabel(x)} ↔ ${seatLabel(y)}`, seats: [x, y] as const, messages: [], observers: [] }
      groups.set(key, group)
    }
    return group
  }
  const publicGroup = ensure('public', 0)

  for (const key of new Set([...sends.keys(), ...recvs.keys()])) {
    const [kindRaw, fromRaw, toRaw, ...textParts] = key.split('\u0001')
    const kind = kindRaw as ChatMessage['kind']
    const from = Number(fromRaw)
    const to = toRaw ? Number(toRaw) : undefined
    const text = textParts.join('\u0001')
    const sendList = [...(sends.get(key) ?? [])].sort((a, b) => a.at - b.at)
    const copies = recvs.get(key) ?? []
    const group = kind === 'chat.public' ? publicGroup : ensure('private', from, to!)
    for (const copy of copies) {
      if (!group.observers.includes(copy.observer)) group.observers.push(copy.observer)
      if (kind === 'chat.public' && !publicGroup.observers.includes(copy.observer)) publicGroup.observers.push(copy.observer)
    }

    // 同一接收副本按消息自带时间分组：多个席位在同一时刻看到的是同一条消息。
    const recvByAt = new Map<number, Recv[]>()
    const recvUnknown: Recv[] = []
    for (const copy of copies) {
      if (copy.at === undefined) { recvUnknown.push(copy); continue }
      recvByAt.set(copy.at, [...(recvByAt.get(copy.at) ?? []), copy])
    }
    const explicitAt = [...recvByAt.keys()].sort((a, b) => a - b)
    const takeRecv = (at: number): Recv[] => recvByAt.get(at) ?? []
    const push = (fields: { at?: number; observedAt: number; submitted: boolean; received: boolean }) => {
      group.messages.push({
        key: `${key}#${group.messages.length}`, kind, from, ...(to === undefined ? {} : { to }), text,
        ...(fields.at === undefined ? {} : { at: fields.at }),
        observedAt: fields.observedAt, submitted: fields.submitted, received: fields.received,
      })
    }

    const usedSends = new Set<number>()
    const usedExplicit = new Set<number>()
    // 1) 已受理发送：每条回执就是一次真实发送。把时间最接近的接收副本并到这次发送上。
    for (const [sendIndex, send] of sendList.entries()) {
      let matchedAt: number | undefined
      for (const at of explicitAt) {
        if (usedExplicit.has(at)) continue
        if (Math.abs(at - send.at) <= 5000) { matchedAt = at; break }
      }
      const receivedCopies = matchedAt === undefined ? [] : takeRecv(matchedAt)
      if (matchedAt !== undefined) usedExplicit.add(matchedAt)
      usedSends.add(sendIndex)
      push({
        ...(matchedAt !== undefined ? { at: matchedAt } : {}),
        observedAt: receivedCopies.length ? Math.min(send.at, ...receivedCopies.map(copy => copy.observedAt)) : send.at,
        submitted: true, received: receivedCopies.length > 0,
      })
    }
    // 2) 只有接收记录（例如真人发后进入 AI 的输入，已受理提交不在开发者记录里）：每个自带时间一条，其余按未知时间合并。
    for (const at of explicitAt) {
      if (usedExplicit.has(at)) continue
      const copiesAt = takeRecv(at)
      push({ at, observedAt: Math.min(...copiesAt.map(copy => copy.observedAt)), submitted: false, received: true })
    }
    if (recvUnknown.length > 0) {
      const unmatchedSends = sendList.filter((_, index) => !usedSends.has(index))
      if (sendList.length === 0) {
        // 没有任何已受理发送：同一条无时间消息可能被多个席位重复读到，只能按内容保留一条，并注明时间缺失。
        const first = recvUnknown.reduce((a, b) => a.observedAt <= b.observedAt ? a : b)
        push({ observedAt: first.observedAt, submitted: false, received: true })
      } else if (unmatchedSends.length > 0) {
        // 时间戳与回执相距较远而无法确认归属；接收副本可能只是同一批消息的回放，不额外新增。
      }
    }
  }

  for (const group of groups.values()) {
    group.messages.sort((a, b) => (a.at ?? a.observedAt) - (b.at ?? b.observedAt) || a.observedAt - b.observedAt)
    if (cut !== null) group.messages = group.messages.filter(message => (message.at ?? message.observedAt) <= cut)
  }
  return [...groups.values()]
    .filter(group => group.kind === 'public' || group.messages.length > 0)
    .sort((a, b) => Number(b.kind === 'public') - Number(a.kind === 'public') || a.title.localeCompare(b.title, 'zh-CN'))
}

// ---------------------------------------------------------------------------
// AI 会话：每次行动收到什么、请求了什么、是否受理、实际结果

const behaviourToolText: Record<string, string> = {
  botc_chat: '对话提交', botc_choose: '选择提交', botc_speak: '文本提交', botc_guess: '猜测提交',
  botc_rule: '规则裁定', botc_view: '刷新当前资料', botc_evidence: '查阅证据', botc_role_wiki: '查阅本地 Wiki',
  botc_branch: '启动后台分支', botc_host_say: '公开发言提交',
}

const actionToolOf = (action: string | undefined): string | undefined => {
  if (!action) return undefined
  if (action.startsWith('chat.')) return 'botc_chat'
  if (action === 'rule.choose') return 'botc_choose'
  if (action === 'rule.speak') return 'botc_speak'
  if (action === 'rule.guess') return 'botc_guess'
  if (action === 'rule.adjudicate') return 'botc_rule'
  if (action === 'host.speak') return 'botc_host_say'
  return undefined
}

export type AttemptStatus = 'accepted' | 'replayed' | 'rejected' | 'blocked' | 'tool_error' | 'no_receipt' | 'unknown'

export interface SessionAttempt {
  key: string
  tool: string
  toolLabel: string
  at: number
  argsRaw?: string
  args?: Obj
  argsTruncated: boolean
  action: string
  dispatched: boolean
  status: AttemptStatus
  statusText: string
  detail?: string
  toolResultText?: string
  receiptAt?: number
  question?: string
  candidates?: string
}

export interface ReceivedSection {
  title: string
  lines: string[]
}

export interface SessionInput {
  at: number
  attempt: number
  prefix: string
  payload: Obj
  sections: ReceivedSection[]
  truncated: boolean
  raw: string
}

export interface ModelOutput {
  at: number
  event: string
  text: string
}

export interface SessionDecision {
  id: string
  actor: DeveloperActor
  windowId: string
  title: string
  startedAt?: number
  endedAt?: number
  inputs: SessionInput[]
  attempts: SessionAttempt[]
  outputs: ModelOutput[]
  notes: string[]
  outcome: string
  outcomeTone: 'ok' | 'bad' | 'wait' | 'info'
  /** 本次行动的全部原始事件，供就近折叠核对。 */
  events: DeveloperEvent[]
}

function candidateLabels(payload: Obj | undefined): { question?: string; candidates?: string } {
  if (!payload) return {}
  const scope = isObj(payload.current) ? payload.current : payload
  const question = textOf(scope.question) ?? textOf(scope.prompt)
  const list = Array.isArray(scope.candidates) ? scope.candidates : Array.isArray(payload.candidates) ? payload.candidates : []
  const candidates = list.flatMap(item =>
    isObj(item) && typeof item.label === 'string' ? [`${item.label}（${String(item.id)}）`]
      : typeof item === 'string' ? [item] : []).join('、')
  return { ...(question ? { question } : {}), ...(candidates ? { candidates } : {}) }
}

function summarizeChatChoice(choice: string | undefined, text: string | undefined): string {
  if (choice === 'chat.public') return `公开发言「${text ?? ''}」`
  if (choice === 'chat.pass') return '放弃本阶段私聊（旧行为）'
  if (choice === 'chat.ready:true') return '标记可以进入下一阶段（可撤回，不关闭会话）'
  if (choice === 'chat.ready:false') return '撤回进入下一阶段的准备'
  if (choice === 'chat.end') return '结束本席本阶段主动发言'
  if (choice === 'speech.skip') return '跳过本次发言'
  const match = choice ? /^chat\.private:(\d+)$/.exec(choice) : null
  if (match) return `私聊 ${seatLabel(Number(match[1]))}「${text ?? ''}」`
  return text ? `${String(choice ?? '选项未记录')}「${text}」` : String(choice ?? '选项未记录')
}

function effectTitle(kind: string): string {
  const labels: Record<string, string> = {
    'opening-information': '开局技能信息', information: '技能信息', roleInformation: '角色信息',
    fortuneTellerInfo: '占卜师信息', undertakerInfo: '送葬者信息', ravenkeeperInfo: '守鸦人信息',
    'godfather-information': '教父信息', seamstress: '裁缝信息', dreamer: '筑梦师信息',
    'evil-team': '邪恶阵营信息', 'evil-bluffs': '恶魔伪装角色', identity: '身份告知',
    'adjudicated-message': '说书人告知', sagePlayers: '贤者信息', 'twin-identity': '双子身份信息',
    roleChanged: '角色变化', 'player-died': '玩家死亡', 'player-executed': '玩家被处决',
    'player-revived': '玩家复活', 'game-over': '对局结束', nomination: '玩家提名',
    'ballot-opened': '开始投票', 'ballot-sampling': '逐席计票', 'ballot-result': '投票结果', 'nomination-turn': '提名回合',
    execution: '处决执行', 'nomination-reason': '提名陈述', 'nomination-response': '被提名者回应',
    'nomination-reason-skipped': '提名人跳过陈述', 'nomination-response-skipped': '被提名人跳过回应',
    'nomination-reason-unsubmitted': '提名人未提交陈述', 'nomination-response-unsubmitted': '被提名人未提交回应',
    'ballot-intent': '公开提前票', 'ballot-confirm': '采样锁定', 'ballot-confirmed': '采样锁定',
    'ability-question': '技能询问', 'ability-answer': '技能回答', 'ability-choice': '技能选择',
    privateQuestion: '私下询问', publicClaim: '公开发言', publicGuess: '公开猜测', publicChoice: '公开选择',
    verdictDeclared: '公开宣布', clockmaker: '钟表匠信息', flowergirl: '卖花女信息',
    townCrier: '报童信息', oracle: '神谕信息', mathematician: '数学家信息', artistAnswer: '艺术家回答',
    jugglerCount: '杂耍者次数', savant: '博学者信息', madness: '疯狂状态', phase: '阶段变化',
  }
  return labels[kind] ?? '规则信息'
}

export function actionText(tool: string, args: Obj | undefined, payload: Obj | undefined, names: RoleNames): string {
  if (!args) return '参数不可确认（缺失、截断或无法解析）'
  if (tool === 'botc_host_say') return `公开发言「${textOf(args.text) ?? ''}」`
  const main = payload && isObj(payload.current) ? payload.current : payload
  const candidateList = Array.isArray(main?.candidates) ? main.candidates
    : payload && Array.isArray(payload.candidates) ? payload.candidates : []
  const labelOf = (id: string) => {
    const found = candidateList.find(item => isObj(item) && item.id === id)
    return found && typeof found.label === 'string' ? found.label : id
  }
  switch (tool) {
    case 'botc_chat': return summarizeChatChoice(textOf(args.choice), textOf(args.text))
    case 'botc_choose': {
      const id = textOf(args.candidateId)
      return id === undefined ? '候选未记录' : `选择「${labelOf(id)}」`
    }
    case 'botc_speak': {
      const visibility = textOf(main?.visibility)
      return `${visibility === 'private' ? '私下提交文本' : '提交公开文本'}「${textOf(args.text) ?? ''}」`
    }
    case 'botc_guess': {
      if (!Array.isArray(args.guesses)) return '猜测未记录'
      if (args.guesses.length === 0) return '提交零组猜测'
      return `提交 ${args.guesses.length} 组猜测：${args.guesses.map(item =>
        isObj(item) ? `${seatLabel(Number(item.seat))}＝${roleText(names, item.roleId)}` : '无法解析').join('、')}`
    }
    case 'botc_rule': {
      const mode = textOf(args.mode)
      const reason = textOf(args.reason)
      const tools = Array.isArray(args.tools) ? args.tools : []
      const ops = tools.length ? tools.map(op => describeRuleOp(op, names)).join('；') : '未改动任何状态（空操作）'
      return `${mode === 'exception' ? '例外裁定' : '常规裁定'}${reason ? `，理由：${reason}` : ''}。操作：${ops}`
    }
    case 'botc_view': return '刷新当前窗口与授权资料'
    case 'botc_evidence': return `按引用查阅资料：${String(args.ref ?? '引用未记录').slice(0, 80)}`
    case 'botc_role_wiki': return `查阅本地 Wiki：${roleText(names, args.roleId)}${typeof args.page === 'number' ? ` 第 ${args.page} 页` : ''}`
    case 'botc_branch': return `启动后台分支：${String(args.task ?? '').slice(0, 100)}`
    default: return `调用工具 ${tool}`
  }
}

const ballotStates: Record<string, string> = {
  highest: '唯一最高，待处决', tied: '并列最高，本轮不处决', lower: '低于当前最高，本轮不处决',
  'below-threshold': '未达票数门槛',
}

function readRuleRecord(raw: string, names: RoleNames): string {
  const sep = raw.indexOf(':')
  if (sep < 0) return raw
  const kind = raw.slice(0, sep)
  const rest = raw.slice(sep + 1)
  if (rest.startsWith('missing:')) return `【资料缺失】${rest.slice('missing:'.length)}`
  return `${effectTitle(kind)}：${describeRuleEffect(kind, parseRuleText(rest), names)}`
}

function summarizeReceived(payload: Obj, names: RoleNames): ReceivedSection[] {
  const sections: ReceivedSection[] = []
  const scope = payload.current && isObj(payload.current) ? payload.current : payload
  const opportunity: string[] = []
  if (Array.isArray(payload.publicEvents) && Array.isArray(payload.publicMessages) && Array.isArray(payload.hostSpeech)) {
    const current = isObj(payload.current) ? payload.current : {}
    const day = isObj(current.day) ? current.day : undefined
    if (typeof current.phase === 'string') opportunity.push(`当前阶段：${current.phase === 'playing' ? '对局中' : current.phase === 'lobby' ? '等待开局' : current.phase === 'ended' ? '已结束' : current.phase}`)
    if (day) opportunity.push(`第 ${String(day.day ?? '?')} 天${textOf(day.stage) ? ` · ${stageText[textOf(day.stage)!] ?? String(day.stage)}` : ''}`)
    if (typeof current.ruleCursor === 'number') opportunity.push(`公开规则游标：${current.ruleCursor}`)
    opportunity.push('公开主持只能看到公开投影，不能看到魔典、私聊、身份或其他会话资料')
    sections.push({ title: '公开主持当前机会（仅公开材料）', lines: opportunity })
    const publicLines: string[] = []
    for (const raw of listOf(payload.publicMessages)) {
      if (!isObj(raw) || typeof raw.text !== 'string') continue
      publicLines.push(`公聊｜${seatLabel(Number(raw.from))}：${raw.text}`)
    }
    for (const raw of listOf(payload.hostSpeech)) {
      if (!isObj(raw) || typeof raw.text !== 'string') continue
      publicLines.push(`公开主持已发｜${raw.text}`)
    }
    for (const raw of listOf(payload.publicEvents)) {
      if (!isObj(raw) || !isObj(raw.data) || raw.data.type !== 'rule.effect') continue
      const kind = textOf(raw.data.kind)
      if (kind) publicLines.push(`公开规则记录｜${effectTitle(kind)}：${describeRuleEffect(kind, raw.data.data, names)}`)
    }
    if (publicLines.length) sections.push({ title: '模型当时收到的公开资料', lines: publicLines })
    return sections
  }
  const intent = textOf(scope.intent)
  if (payload.kind === 'conversation' || scope.kind === 'conversation') {
    const stage = textOf(payload.stage) ?? textOf(scope.stage)
    opportunity.push(`对话机会${stage ? `（${stage === 'private' ? '白天私聊' : stage === 'poll' ? '公聊轮询' : stage === 'free' ? '自由公聊' : stage}）` : ''}`)
  } else {
    opportunity.push(`规则窗口${intent ? `：${intentText[intent] ?? intent}` : ''}`)
    const question = textOf(scope.question) ?? textOf(scope.prompt)
    if (question) opportunity.push(`窗口问题：${question}`)
    const candidates = Array.isArray(scope.candidates) ? scope.candidates
      : Array.isArray(payload.candidates) ? payload.candidates : []
    const choices = candidates.flatMap(item => isObj(item) && typeof item.label === 'string' ? [item.label] : typeof item === 'string' ? [item] : [])
    if (choices.length) opportunity.push(`窗口候选：${choices.join(' ／ ')}`)
    const visibility = textOf(scope.visibility) ?? textOf(payload.visibility)
    if (visibility) opportunity.push(`可见范围：${visibility === 'private' ? '私下' : '公开'}`)
    if (typeof scope.maxGuesses === 'number') opportunity.push(`最多可提交 ${scope.maxGuesses} 组猜测`)
  }
  if (payload.kind === 'conversation' || Array.isArray(payload.choices)) {
    const choices = Array.isArray(payload.choices) ? payload.choices : []
    if (choices.length) opportunity.push(`合法选项：${choices.map(choice => summarizeChatChoice(String(choice), undefined)).join(' ／ ')}`)
  }
  if (opportunity.length) sections.push({ title: '当前机会', lines: opportunity })

  const identity: string[] = []
  const perceived = scope.perceivedIdentity && isObj(scope.perceivedIdentity) ? scope.perceivedIdentity
    : payload.perceivedIdentity && isObj(payload.perceivedIdentity) ? payload.perceivedIdentity : undefined
  if (perceived) identity.push(`本席理解的身份：${roleText(names, perceived.roleId)}`)
  const alignment = textOf(payload.perceivedAlignment)
  if (alignment === 'good' || alignment === 'evil') identity.push(`本席阵营认知：${alignment === 'good' ? '善良' : '邪恶'}`)
  for (const entry of listOf(payload.openingKnowledge)) {
    if (!isObj(entry)) continue
    if (entry.kind === 'evil-team' && isObj(entry.data)) {
      const teamData = entry.data
      const seats = (key: string) => listOf(teamData[key]).map(seatNumber).filter((n): n is number => n !== undefined).map(seatLabel).join('、') || '无'
      identity.push(`开局得知邪恶队友：恶魔 ${seats('demons')}；爪牙 ${seats('minions')}`)
    } else if (entry.kind === 'evil-bluffs' && Array.isArray(entry.data)) {
      identity.push(`开局得知可诈称角色：${entry.data.map(id => roleText(names, id)).join('、') || '无'}`)
    }
  }
  if (identity.length) sections.push({ title: '本席身份与开局信息', lines: identity })

  const room: string[] = []
  const seen = new Set<string>()
  const push = (line: string) => {
    if (seen.has(line)) return
    seen.add(line)
    room.push(line)
  }
  for (const raw of listOf(payload.messages)) {
    if (!isObj(raw) || typeof raw.text !== 'string') continue
    if (raw.kind === 'chat.public') push(`公聊｜${seatLabel(Number(raw.from))}：${raw.text}`)
    else if (raw.kind === 'chat.private') push(`私聊｜${seatLabel(Number(raw.from))} → ${seatLabel(Number(raw.to))}：${raw.text}`)
  }
  for (const raw of listOf(payload.publicDialogue)) {
    if (typeof raw === 'string') push(`公聊（再次列出）｜${raw.replace(/^chat\.public\s*/, '')}`)
  }
  for (const raw of listOf(payload.events)) {
    if (!isObj(raw) || !isObj(raw.data) || raw.data.type !== 'rule.effect') continue
    const kind = textOf(raw.data.kind)
    if (kind) push(`新规则记录｜${effectTitle(kind)}：${describeRuleEffect(kind, raw.data.data, names)}`)
  }
  for (const raw of listOf(payload.recent)) {
    if (!isObj(raw) || !isObj(raw.data) || raw.data.type !== 'rule.effect') continue
    const kind = textOf(raw.data.kind)
    if (kind) push(`近期规则记录｜${effectTitle(kind)}：${describeRuleEffect(kind, raw.data.data, names)}`)
  }
  for (const raw of listOf(payload.publicHistory)) {
    if (!isObj(raw) || !isObj(raw.source)) continue
    const text = textOf(raw.text)
    if (text) push(`公开证据｜${seatLabel(Number(raw.source.seat))} 的公聊：${text}`)
  }
  for (const raw of listOf(payload.publicVoteHistory)) {
    if (typeof raw === 'string') push(`公开提名与投票｜${readRuleRecord(raw, names)}`)
  }
  for (const raw of listOf(payload.currentStatements)) {
    if (typeof raw === 'string') push(`本轮陈述｜${readRuleRecord(raw, names)}`)
  }
  for (const raw of [...listOf(payload.evidence), ...listOf(payload.skillResults)]) {
    if (!isObj(raw) || !isObj(raw.source)) continue
    if (raw.source.kind === 'rule') {
      const kind = textOf(raw.source.event)
      const text = textOf(raw.text)
      if (kind && text !== undefined) push(`本席可查阅的规则记录｜${effectTitle(kind)}：${describeRuleEffect(kind, parseRuleText(text), names)}`)
    }
  }
  if (isObj(payload.nomination)) {
    const remaining = listOf(payload.nomination.remainingNominators).map(seatNumber).filter((n): n is number => n !== undefined).map(seatLabel).join('、') || '无'
    const pending = seatNumber(payload.nomination.pendingExecution)
    push(`提名进度｜尚可提名：${remaining}；待处决：${pending === undefined ? '无' : seatLabel(pending)}`)
    if (isObj(payload.nomination.latestBallot)) {
      const ballot = payload.nomination.latestBallot
      push(`最近一次计票｜票数 ${String(ballot.votes ?? '未记录')}，门槛 ${String(ballot.threshold ?? '未记录')}，${ballotStates[textOf(ballot.status) ?? ''] ?? '状态未记录'}`)
    }
  }
  if (room.length) sections.push({ title: '模型当时收到的对话与规则资料', lines: room })

  const note: string[] = []
  const day = payload.day && isObj(payload.day) ? payload.day : scope.day && isObj(scope.day) ? scope.day : undefined
  if (day) note.push(`阶段：第 ${String(day.day ?? '?')} 天${textOf(day.stage) ? ` · ${stageText[textOf(day.stage)!] ?? String(day.stage)}` : ''}`)
  if (typeof payload.expiresAt === 'number') note.push(`窗口截止（本机时间）：${timeText(payload.expiresAt)}`)
  if (typeof payload.windowId === 'string') note.push(`窗口：${payload.windowId}`)
  if (payload.grimoire && isObj(payload.grimoire)) note.push('本次资料附有说书人经授权看到的魔典快照')
  if (note.length) sections.push({ title: '机会信息', lines: note })
  return sections
}

function actionTitle(payload: Obj | undefined, intent: string | undefined, hook: string | undefined, roleId?: string): string {
  if (intent && intentText[intent]) return intentText[intent]!
  if (hook) return `${hookText[hook] ?? hook}${payload?.grimoire || payload?.adjudication ? ' · 规则裁定窗口' : ' · 规则窗口'}`
  const scope = payload && isObj(payload.current) ? payload.current : payload
  const stage = textOf(payload?.stage) ?? textOf(scope?.stage)
  if (payload && Array.isArray(payload.publicEvents) && Array.isArray(payload.publicMessages)) return '公开主持判断'
  if (payload?.kind === 'conversation' || stage) {
    return stage === 'private' ? '白天私聊'
      : stage === 'poll' ? '公聊轮询发言'
        : stage === 'free' ? '自由公聊' : '对话'
  }
  const question = textOf(scope?.question) ?? textOf(scope?.prompt)
  if (question) return question
  return roleId ? `规则行动 · ${roleId}` : '规则行动'
}

/** 把一个会话的全部事件整理成逐次行动；只使用该会话自己的记录。 */
export function sessionDecisions(view: DeveloperRoomView, actor: DeveloperActor, names: RoleNames, cut: number | null): SessionDecision[] {
  const agent = view.agents.find(item => item.actor === actor)
  if (!agent) return []
  const groups = new Map<string, DeveloperEvent[]>()
  for (const event of agent.events) {
    const key = event.decisionId || `${event.windowId}:${event.at}`
    groups.set(key, [...(groups.get(key) ?? []), event])
  }
  const decisions: SessionDecision[] = []
  for (const [id, rawEvents] of groups) {
    const events = [...rawEvents].sort((a, b) => atMs(a) - atMs(b)).filter(event => cut === null || atMs(event) <= cut)
    if (events.length === 0) continue
    const payloads = events.map(payloadOf).filter((item): item is ParsedPayload => item !== undefined)
    const payload = payloads[0]?.payload
    const scope = payload && isObj(payload.current) ? payload.current : payload
    const hint = events.flatMap(event => [textOf(event.details.intent), textOf(event.details.hook)]).find(Boolean)
    const hook = events.map(event => textOf(event.details.hook)).find(Boolean) ??
      (payload?.adjudication && isObj(payload.adjudication) ? textOf(payload.adjudication.hook) : undefined)
    const roleHint = payload?.adjudication && isObj(payload.adjudication) ? textOf(payload.adjudication.roleId) : undefined
    const intent = textOf(scope?.intent) ?? events.map(event => textOf(event.details.intent)).find(Boolean) ?? hint
    const title = actionTitle(payload, intent, hook, roleHint)

    const inputs: SessionInput[] = []
    const outputs: ModelOutput[] = []
    const notes: string[] = []
    for (const event of events) {
      if ((event.event === 'model_text' || event.event === 'decision_reason') && event.content?.text) {
        outputs.push({ at: atMs(event), event: event.event, text: event.content.text })
      }
      if (event.event !== 'session_input' || event.content?.kind !== 'input') continue
      const parsed = parsePayloadText(event.content.text)
      if (!parsed) { notes.push(`${timeText(atMs(event))} 的会话输入无法解析，原文见原始日志。`); continue }
      inputs.push({
        at: atMs(event), attempt: inputs.length + 1, prefix: parsed.prefix, payload: parsed.payload,
        sections: summarizeReceived(parsed.payload, names), truncated: event.content.truncated, raw: event.content.text,
      })
    }

    const calls: Call[] = []
    const byModel = new Map<string, Call[]>()
    const payloadAt = (at: number) => ([...inputs].reverse().find(input => input.at <= at) ?? inputs.at(-1))?.payload
    for (const event of events) {
      const time = atMs(event)
      if (event.event === 'model_tool') {
        const tool = textOf(event.details.tool) ?? 'unknown'
        const args = toolArgs(event)
        const atPayload = payloadAt(time)
        const labels = candidateLabels(atPayload)
        const call: Call = {
          key: `call:${calls.length}`, tool, at: time, args,
          action: actionText(tool, args.parsed && isObj(args.value) ? args.value : undefined, atPayload, names),
          ...labels, index: calls.length, dispatchedIndex: undefined, submitSeen: false,
        }
        calls.push(call)
        const key = modelKey(event)
        byModel.set(key, [...(byModel.get(key) ?? []), call])
      } else if (event.event === 'tool_dispatched') {
        const call = (byModel.get(modelKey(event)) ?? []).find(item => !item.dispatched)
        if (call) {
          call.dispatched = event
          call.dispatchedIndex = typeof event.details.toolIndex === 'number' ? event.details.toolIndex : undefined
        }
      } else if (event.event === 'tool_result') {
        const list = byModel.get(modelKey(event)) ?? []
        const toolIndex = typeof event.details.toolIndex === 'number' ? event.details.toolIndex : undefined
        const call = list.find(item => !item.result && item.dispatched && (toolIndex === undefined || item.dispatchedIndex === toolIndex))
          ?? list.find(item => !item.result)
        if (call) call.result = event
      } else if (event.event === 'command_validation') {
        const call = [...calls].reverse().find(item => item.submitSeen && !item.receipt && !item.validation)
        if (call) call.validation = event
      } else if (event.event === 'engine_submit') {
        const tool = actionToolOf(textOf(event.details.action))
        const call = [...calls].reverse().find(item => item.dispatched && !item.submitSeen && (tool === undefined || item.tool === tool))
          ?? [...calls].reverse().find(item => !item.submitSeen && (tool === undefined || item.tool === tool))
        if (call) call.submitSeen = true
      } else if (event.event === 'engine_receipt') {
        // 回执只跟随最近一次真实提交。先服从“提交 → 回执”的因果顺序。
        const call = [...calls].reverse().find(item => item.submitSeen && !item.receipt)
        if (call) call.receipt = event
      }
    }

    const attempts = calls.map(call => finalizeAttempt(call))
    let end: DeveloperEvent | undefined
    let error: DeveloperEvent | undefined
    for (const event of events) {
      if (event.event === 'decision_ended') end = event
      if (event.event === 'decision_error' || event.event === 'agent_error' || event.event === 'submission_error') error = event
    }
    const unsubmitted = [...events].reverse().find(event => event.event === 'decision_unsubmitted')
    const hostResult = [...events].reverse().find(event => event.event === 'public_host_result')
    const hostOutcome = textOf(hostResult?.details.result)
    const accepted = attempts.filter(item => item.status === 'accepted' || item.status === 'replayed')
    const failed = attempts.filter(item => item.status === 'rejected' || item.status === 'blocked' || item.status === 'tool_error' || item.status === 'no_receipt')
    let outcome = '尚无结束记录，行动可能仍在进行'
    let outcomeTone: SessionDecision['outcomeTone'] = 'wait'
    if (accepted.length > 0) {
      outcome = failed.length > 0 ? '有动作被受理；期间另有请求未获受理' : '动作已被服务端受理'
      outcomeTone = 'ok'
    } else if (failed.length > 0) {
      outcome = failed.some(item => item.status === 'no_receipt') ? '已发出提交，但未收到受理回执' : '请求未被受理'
      outcomeTone = 'bad'
    } else if (error) {
      outcome = error.event === 'submission_error' ? '提交出现故障，结果不确定' : '会话中止或故障，未见受理结果'
      outcomeTone = 'bad'
    } else if (unsubmitted?.details.reported === true) {
      outcome = '模型未提交，已报告本窗口未完成'
      outcomeTone = 'bad'
    } else if (end) {
      outcome = end.details.attemptedSubmission === false ? '模型未提交任何动作' : '未见受理回执'
      outcomeTone = 'bad'
    }
    if (actor === 'publicHost' && hostOutcome) {
      const labels: Record<string, string> = {
        silent: '主持主动选择沉默（没有调用发言工具）',
        timeout: '本轮超时取消，没有播报',
        cancelled: '阶段变化，本轮公开主持调用被取消',
        failed: '模型侧失败，没有播报',
        rejected: '公开发言被服务端拒绝',
        spoken: '公开发言已受理并写入公开记录',
      }
      outcome = labels[hostOutcome] ?? hostOutcome
      outcomeTone = hostOutcome === 'spoken' ? 'ok' : hostOutcome === 'silent' ? 'info' : 'bad'
      notes.push(hostOutcome === 'silent' ? '主动沉默是合法决定；这里的「沉默」只表示这一轮没有发言，不等于模型没有工作或没有收到资料。'
        : hostOutcome === 'spoken' ? '只有收到服务端受理且写入公开记录，才记为已播报。'
          : '这一轮没有播报；不能写成主持选择了沉默，也没有 Worker 补发。')
    } else {
      if (unsubmitted) {
        const reported = unsubmitted.details.reported === true
        const reason = textOf(unsubmitted.details.reason)
        notes.push(reported ? '模型没有提交，已向房间报告本窗口未完成；这不是主动跳过。'
          : `模型没有提交；未报告成功${reason ? `（${reason}）` : ''}。`)
      }
      if (end?.details.aborted === true) notes.push('本次行动被中止（窗口结束、控制权变化或停止运行）。')
      if (end?.event === 'decision_error') notes.push('会话异常结束，详情见原始日志。')
    }
    if (inputs.length > 1) notes.push(`同一行动共发出 ${inputs.length} 次模型输入（重试）；每次资料分别列出。`)
    if (attempts.length === 0 && inputs.length > 0 && actor !== 'publicHost') notes.push('这几轮模型没有请求调用任何工具。')
    if (payload === undefined && events.every(event => event.event !== 'session_input')) {
      notes.push('这次行动没有记录到模型收到的输入资料。')
    }
    decisions.push({
      id, actor, windowId: textOf(events[0]?.windowId) ?? '', title,
      ...(events[0] ? { startedAt: atMs(events[0]) } : {}),
      ...(end ? { endedAt: atMs(end) } : {}),
      inputs, attempts, outputs, notes, outcome, outcomeTone, events,
    })
  }
  decisions.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  return decisions
}

interface Call {
  key: string
  tool: string
  at: number
  args: ToolArgs
  action: string
  question?: string
  candidates?: string
  index: number
  dispatched?: DeveloperEvent
  dispatchedIndex: number | undefined
  result?: DeveloperEvent
  submitSeen: boolean
  receipt?: DeveloperEvent
  validation?: DeveloperEvent
}

function modelKey(event: DeveloperEvent): string {
  const { modelRequest, turn, step, tool } = event.details
  return canonical([modelRequest ?? null, turn ?? null, step ?? null, tool ?? null])
}

function finalizeAttempt(call: Call): SessionAttempt {
  const base: SessionAttempt = {
    key: call.key, tool: call.tool, toolLabel: behaviourToolText[call.tool] ?? call.tool, at: call.at,
    ...(call.args.raw === undefined ? {} : { argsRaw: call.args.raw }),
    ...(call.args.parsed && isObj(call.args.value) ? { args: call.args.value } : {}),
    argsTruncated: call.args.truncated, action: call.action, dispatched: Boolean(call.dispatched),
    status: 'unknown', statusText: '结果未记录',
    ...(call.question ? { question: call.question } : {}),
    ...(call.candidates ? { candidates: call.candidates } : {}),
  }
  const result = call.result
  const toolError = result?.details.toolError === true
  const resultCode = textOf(result?.details.code)
  if (result?.content?.kind === 'result' && result.content.text) base.toolResultText = result.content.text
  if (call.receipt) {
    const ok = call.receipt.details.ok === true
    const replayed = call.receipt.details.replayed === true
    const issue = textOf(call.receipt.details.issue)
    const code = textOf(call.receipt.details.code)
    base.receiptAt = atMs(call.receipt)
    if (ok) {
      base.status = replayed ? 'replayed' : 'accepted'
      base.statusText = replayed ? '服务端已受理（重复提交确认）' : '服务端已受理'
      if (toolError) base.detail = `服务端已受理，但工具返回报错${resultCode ? `（${resultCode}）` : ''}`
    } else {
      base.status = 'rejected'
      base.statusText = `服务端未受理${issue ? `：${issue}` : code ? `：${code}` : ''}`
      if (issue) base.detail = `拒绝原因：${issue}`
      else if (code) base.detail = `${rejectCodeText[code] ?? code}${rejectCodeText[code] ? `（${code}）` : ''}`
    }
    return base
  }
  if (call.validation) {
    const reason = textOf(call.validation.details.reason)
    base.status = 'blocked'
    base.statusText = '提交前校验未通过，没有发到服务端'
    base.detail = reason ? validationText[reason] ?? `校验原因：${reason}` : '校验未通过'
    return base
  }
  if (toolError) {
    base.status = 'tool_error'
    base.statusText = `工具报错或被框架拒绝${resultCode ? `：${resultCode}` : ''}`
    base.detail = resultCode === 'INVALID_ARGS' ? '参数不符合工具结构，请求没有发出。'
      : resultCode ? `错误代码：${resultCode}` : '工具返回错误。'
    return base
  }
  if (call.submitSeen) {
    base.status = 'no_receipt'
    base.statusText = '已提交到引擎，但没有收到受理回执'
    base.detail = '结果不确定，不能当作已生效。'
    return base
  }
  if (call.dispatched) {
    if (call.tool === 'botc_view' || call.tool === 'botc_evidence' || call.tool === 'botc_role_wiki' || call.tool === 'botc_branch') {
      base.status = result ? 'accepted' : 'unknown'
      base.statusText = result ? '资料查询已返回（原文见原始日志）' : '未记录返回'
      base.detail = '资料查询不改变对局，也不代表已提交游戏动作。'
      return base
    }
    base.status = 'unknown'
    base.statusText = '调用了工具，但没有提交或受理记录'
    return base
  }
  base.status = 'unknown'
  base.statusText = '模型请求了调用，但没有实际执行记录'
  return base
}
