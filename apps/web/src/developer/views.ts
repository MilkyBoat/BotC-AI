import type { Json, RuleViewer } from '../../../../packages/contracts/src/rules.ts'
import type { collectRuleFacts as CollectRuleFacts } from './model.ts'
import type { DeveloperRoomView } from '../../../../packages/contracts/src/developer.ts'
import { collectRuleFacts, describeRuleEffect as describeEffect, roleNamesOf, seatLabel, timeText } from './model.ts'

type Obj = Record<string, unknown>

const isObj = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const seatNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined
const listOf = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : []
/** 事实的发生时间：权威记录用 at；无权威时间或旧投影退回最早读到的时间，都没有则为 undefined。 */
const factTime = (fact: { at?: number; firstSeenAt: number; timeAuthoritative?: boolean }): number | undefined =>
  fact.at ?? (fact.timeAuthoritative ? undefined : (fact.firstSeenAt > 0 ? fact.firstSeenAt : undefined))

export const isSeatViewer = (actor: RuleViewer | 'publicHost'): actor is number => typeof actor === 'number'

// ---------------------------------------------------------------------------
// 提名、计票与处决

export interface StatementRecord {
  factKind: string
  status: 'spoken' | 'skipped' | 'unsubmitted'
  text?: string
  seat?: number
  observedAt: number
}

export interface ConfirmRecord {
  seat: number
  target?: number
  choice: string | null
  status?: string
  observedAt: number
}

export interface BallotResultRecord {
  votes?: number
  rawVotes?: number
  threshold?: number
  qualifies?: boolean
  status?: string
  yesSeats?: number[]
  rawYesSeats?: number[]
  topTarget?: number
  tied?: boolean
  observedAt: number
}

export interface NominationView {
  key: string
  ballotId: string | undefined
  actor: number | undefined
  target: number | undefined
  observedAt: number
  reason?: StatementRecord
  response?: StatementRecord
  intents: { seat: number; choice: string; observedAt: number }[]
  confirms: ConfirmRecord[]
  sampling?: { phase: string; currentSeat?: number | null; currentDeadline?: number | null; observedAt: number }
  opened?: { voters?: number[]; observedAt: number }
  result?: BallotResultRecord
  timeAuthoritative?: boolean
}

export interface ExecutionView {
  key: string
  player?: number
  kind: 'player-executed' | 'execution'
  observedAt: number
  timeAuthoritative?: boolean
  death?: { observedAt: number; cause?: string }
  observers: RuleViewer[]
}

export function buildNominations(view: DeveloperRoomView, facts: ReturnType<typeof import('./model.ts').collectRuleFacts>): NominationView[] {
  const entries: NominationView[] = []
  const byBallot = new Map<string, NominationView>()
  let current: NominationView | undefined
  let serial = 0
  const pick = (ballotId: string | undefined, actor?: number, target?: number): NominationView => {
    if (ballotId) {
      const found = byBallot.get(ballotId)
      if (found) return found
    }
    if (current && !current.ballotId && current.actor === actor && current.target === target) return current
    if (current && ballotId && !current.ballotId) return current
    const entry: NominationView = { key: `nomination:${serial++}`, ballotId, actor, target, observedAt: 0, intents: [], confirms: [] }
    entries.push(entry)
    if (ballotId) byBallot.set(ballotId, entry)
    current = entry
    return entry
  }
  for (const fact of facts) {
    const data = fact.data
    if (!isObj(data)) {
      if (fact.kind === 'nomination') continue
      continue
    }
    const ballotId = textOf(data.ballotId)
    switch (fact.kind) {
      case 'nomination': {
        const actor = seatNumber(data.actor)
        const target = seatNumber(data.target)
        const entry = pick(undefined, actor, target)
        entry.actor = actor; entry.target = target
        const when = factTime(fact)
        if (when !== undefined) entry.observedAt = when
        break
      }
      case 'nomination-reason':
      case 'nomination-response': {
        const actor = seatNumber(data.actor)
        const target = seatNumber(data.target)
        const entry = pick(ballotId, actor, target)
        if (ballotId && !entry.ballotId) { entry.ballotId = ballotId; byBallot.set(ballotId, entry) }
        const when = factTime(fact) ?? 0
        const record: StatementRecord = { factKind: fact.kind, status: 'spoken', ...(textOf(data.text) ? { text: textOf(data.text)! } : {}), ...(actor === undefined ? {} : { seat: actor }), observedAt: when }
        if (fact.kind === 'nomination-reason') entry.reason = record
        else entry.response = record
        if (when > 0 && (entry.observedAt === 0 || when < entry.observedAt)) entry.observedAt = when
        break
      }
      case 'nomination-reason-skipped':
      case 'nomination-response-skipped': {
        const actor = seatNumber(data.actor)
        const target = seatNumber(data.target)
        const entry = pick(ballotId, actor, target)
        const status = 'skipped'
        const record: StatementRecord = { factKind: fact.kind, status, ...(actor === undefined ? {} : { seat: actor }), observedAt: factTime(fact) ?? 0 }
        if (fact.kind === 'nomination-reason-skipped') entry.reason = record
        else entry.response = record
        break
      }
      case 'nomination-reason-unsubmitted':
      case 'nomination-response-unsubmitted': {
        const actor = seatNumber(data.actor)
        const target = seatNumber(data.target)
        const entry = pick(ballotId, actor, target)
        const record: StatementRecord = { factKind: fact.kind, status: 'unsubmitted', ...(actor === undefined ? {} : { seat: actor }), observedAt: factTime(fact) ?? 0 }
        if (fact.kind === 'nomination-reason-unsubmitted') entry.reason = record
        else entry.response = record
        break
      }
      case 'ballot-opened': {
        const target = seatNumber(data.player)
        const entry = pick(ballotId, undefined, target)
        if (ballotId && !entry.ballotId) { entry.ballotId = ballotId; byBallot.set(ballotId, entry) }
        if (entry.target === undefined && target !== undefined) entry.target = target
        entry.opened = { ...(Array.isArray(data.voters) ? { voters: data.voters.map(seatNumber).filter((n): n is number => n !== undefined) } : {}), observedAt: factTime(fact) ?? 0 }
        break
      }
      case 'ballot-intent': {
        const seat = seatNumber(data.seat) ?? seatNumber(data.actor)
        const choice = textOf(data.choice)
        if (seat === undefined || choice === undefined) break
        const entry = pick(ballotId, undefined, seatNumber(data.target))
        // 提前票可改票：开发者页只保留该席最新公开提前票，避免同一席重复铺开。
        const prior = entry.intents.filter(item => item.seat !== seat)
        prior.push({ seat, choice, observedAt: factTime(fact) ?? 0 })
        entry.intents.splice(0, entry.intents.length, ...prior)
        break
      }
      case 'ballot-sampling': {
        const target = seatNumber(data.player)
        const entry = pick(ballotId, undefined, target)
        if (ballotId && !entry.ballotId) { entry.ballotId = ballotId; byBallot.set(ballotId, entry) }
        if (target !== undefined) entry.target = target
        const phase = textOf(data.phase)
        if (phase) entry.sampling = {
          ...(entry.sampling ?? {}), phase, observedAt: factTime(fact) ?? 0,
          ...(typeof data.currentSeat === 'number' || data.currentSeat === null ? { currentSeat: data.currentSeat as number | null } : {}),
          ...(typeof data.currentDeadline === 'number' || data.currentDeadline === null ? { currentDeadline: data.currentDeadline as number | null } : {}),
        }
        break
      }
      case 'ballot-confirm':
      case 'ballot-confirmed': {
        const seat = seatNumber(data.seat) ?? seatNumber(data.actor)
        if (seat === undefined) break
        const entry = pick(ballotId, undefined, seatNumber(data.target))
        if (ballotId && !entry.ballotId) { entry.ballotId = ballotId; byBallot.set(ballotId, entry) }
        const choice = data.choice === null || data.choice === undefined ? null : String(data.choice)
        entry.confirms.push({ seat, ...(seatNumber(data.target) === undefined ? {} : { target: seatNumber(data.target)! }), choice, ...(textOf(data.status) ? { status: textOf(data.status)! } : {}), observedAt: factTime(fact) ?? 0 })
        break
      }
      case 'ballot-result': {
        const entry = pick(ballotId, undefined, seatNumber(data.player))
        if (ballotId && !entry.ballotId) { entry.ballotId = ballotId; byBallot.set(ballotId, entry) }
        entry.result = {
          ...(typeof data.votes === 'number' ? { votes: data.votes } : {}),
          ...(typeof data.rawVotes === 'number' ? { rawVotes: data.rawVotes } : {}),
          ...(typeof data.threshold === 'number' ? { threshold: data.threshold } : {}),
          ...(typeof data.qualifies === 'boolean' ? { qualifies: data.qualifies } : {}),
          ...(textOf(data.status) ? { status: textOf(data.status)! } : {}),
          ...(Array.isArray(data.yesSeats)
            ? { yesSeats: data.yesSeats.map(seatNumber).filter((n): n is number => n !== undefined) }
            : Array.isArray(data.yesVotes) ? { yesSeats: data.yesVotes.map(seatNumber).filter((n): n is number => n !== undefined) } : {}),
          ...(Array.isArray(data.rawYesSeats) ? { rawYesSeats: data.rawYesSeats.map(seatNumber).filter((n): n is number => n !== undefined) } : {}),
          ...(seatNumber(data.topTarget) === undefined ? {} : { topTarget: seatNumber(data.topTarget)! }),
          ...(typeof data.tied === 'boolean' ? { tied: data.tied } : {}),
          observedAt: factTime(fact) ?? 0,
        }
        break
      }
      default: break
    }
    if (fact.timeAuthoritative) {
      for (const item of [...new Set([...byBallot.values(), ...entries])]) {
        if (item === current || (item.ballotId !== undefined && item.ballotId === textOf(data.ballotId))) item.timeAuthoritative = true
      }
    }
  }
  return entries
}

export function buildExecutions(facts: ReturnType<typeof import('./model.ts').collectRuleFacts>): ExecutionView[] {
  const executions: ExecutionView[] = []
  facts.forEach((fact, index) => {
    if (fact.kind !== 'player-executed' && fact.kind !== 'execution') return
    const player = isObj(fact.data) ? seatNumber(fact.data.player) : undefined
    // 只认可在处决事实之后（游标/顺序更晚）且原因为 execution 的死亡记录。
    const laterDeath = facts.find((death, deathIndex) => {
      if (deathIndex <= index || death.kind !== 'player-died' || !isObj(death.data)) return false
      if (seatNumber(death.data.player) !== player) return false
      return textOf(death.data.cause) === 'execution'
    })
    executions.push({
      key: `execution:${fact.id}`, ...(player === undefined ? {} : { player }), kind: fact.kind, observedAt: factTime(fact) ?? 0,
      ...(fact.timeAuthoritative ? { timeAuthoritative: true } : {}),
      ...(laterDeath && isObj(laterDeath.data) ? { death: { observedAt: factTime(laterDeath) ?? 0, ...(textOf(laterDeath.data.cause) ? { cause: textOf(laterDeath.data.cause)! } : {}) } } : {}),
      observers: fact.observers,
    })
  })
  return executions
}

export function yesSeatsOf(nomination: NominationView): number[] {
  if (nomination.result?.yesSeats) return nomination.result.yesSeats
  return [...new Set(nomination.confirms.filter(item => item.choice === '赞成' && (item.status === 'chosen' || item.status === 'confirmed' || item.status === undefined)).map(item => item.seat))]
}

const resultStatusText: Record<string, string> = {
  highest: '唯一最高，进入待处决', tied: '并列最高，不进入处决', lower: '低于当前最高，不进入处决',
  'below-threshold': '未达票数门槛',
}

export function resultStatusLabel(status: string | undefined): string {
  if (!status) return '状态未记录'
  return resultStatusText[status] ?? status
}

// ---------------------------------------------------------------------------
// 说书人操作与技能结果

export interface StorytellerItem {
  key: string
  kind: 'private-message' | 'public-message' | 'question' | 'answer' | 'public-action' | 'result'
  /** 来自房间已确认的公开主持播报，不是从规则事件推断。 */
  roomConfirmed?: boolean
  title: string
  text: string
  observedAt: number
  observers: RuleViewer[]
  /** 是否只有私密裁定（说书人）自己读到。 */
  moderatorOnly: boolean
  /** 可确认送达的玩家席位（依据会话记录中可见的观察者）。 */
  reachedSeats: number[]
  audienceNote: string
  raw: unknown
  timeAuthoritative?: boolean
  authoritative?: boolean
}

function seatObservers(observers: readonly (RuleViewer | 'publicHost')[]): number[] {
  return observers.filter(isSeatViewer)
}

export function buildStorytellerItems(view: DeveloperRoomView, facts: ReturnType<typeof import('./model.ts').collectRuleFacts>, names: ReturnType<typeof roleNamesOf>): StorytellerItem[] {
  const items: StorytellerItem[] = []
  const hostSpeech = (view.roomEvents ?? []).filter(event => event.kind === 'host.speech')
  for (const speech of hostSpeech) {
    items.push({
      key: `room-host:${speech.cursor}`, kind: 'public-message', roomConfirmed: true,
      title: '公开主持播报（房间已确认）', text: speech.text, observedAt: speech.at,
      observers: [], moderatorOnly: false, reachedSeats: [],
      audienceNote: '房间已确认写入公开事件，受众为全桌。这里只证明已写入公开记录；AI 是否在本席会话读到，仍以各会话记录为准。',
      raw: speech, timeAuthoritative: true, authoritative: true,
    })
  }
  for (const fact of facts) {
    const data = fact.data
    const seats = seatObservers(fact.observers)
    const hasModerator = fact.observers.includes('moderator')
    const reachedSeats = seats
    const allSeats = view.agents.map(agent => agent.actor).filter(isSeatViewer)
    const everyone = allSeats.length > 0 && allSeats.every(seat => seats.includes(seat))
    const audienceNote = seats.length === 0
      ? (hasModerator ? '只出现在私密裁定记录中，未见玩家会话读到' : '未见任何玩家会话读到')
      : everyone
        ? '全桌所有 AI 玩家会话都读到了这条记录，属于公开告知。'
        : `${seats.map(seatLabel).join('、')} 的会话读到了这条记录，其他玩家会话没有读到，属于只给这些席位的私密告知。`
    switch (fact.kind) {
      case 'adjudicated-message': {
        const text = typeof data === 'string' ? data : isObj(data) ? textOf(data.text) : undefined
        if (!text) break
        const isPublic = seats.length >= 2 && everyone
        items.push({
          key: `st:${fact.id}`, kind: isPublic ? 'public-message' : 'private-message',
          title: isPublic ? '发给全桌的规则告知' : seats.length === 1 ? `给 ${seatLabel(seats[0]!)} 的私密告知`
            : seats.length > 1 ? `给 ${seats.map(seatLabel).join('、')} 的告知` : '规则告知（送达未确认）',
          text, observedAt: factTime(fact) ?? 0, observers: fact.observers, moderatorOnly: false, reachedSeats, audienceNote, raw: data,
          ...(fact.timeAuthoritative ? { timeAuthoritative: true } : {}),
          ...(fact.authoritative ? { authoritative: true } : {}),
        })
        break
      }
      case 'ability-question': {
        const text = isObj(data) ? textOf(data.text) : textOf(data)
        if (!text) break
        items.push({
          key: `st:${fact.id}`, kind: 'question', title: '技能提问（需要玩家回答）', text, observedAt: factTime(fact) ?? 0,
          observers: fact.observers, moderatorOnly: false, reachedSeats, audienceNote, raw: data,
        })
        break
      }
      case 'ability-answer': {
        const answer = isObj(data) ? data.answer : data
        items.push({
          key: `st:${fact.id}`, kind: 'answer', title: '玩家对技能提问的回答', text: typeof answer === 'string' ? answer : JSON.stringify(answer),
          observedAt: factTime(fact) ?? 0, observers: fact.observers, moderatorOnly: false, reachedSeats, audienceNote, raw: data,
        })
        break
      }
      case 'publicChoice':
      case 'publicGuess':
      case 'verdictDeclared': {
        items.push({
          key: `st:${fact.id}`, kind: 'public-action', title: `公开行动：${fact.kind === 'publicChoice' ? '公开选择' : fact.kind === 'publicGuess' ? '公开猜测' : '公开宣布'}`,
          text: describeWith(roleNamesOf(view), fact.kind, data), observedAt: factTime(fact) ?? 0, observers: fact.observers,
          moderatorOnly: false, reachedSeats, audienceNote, raw: data,
        })
        break
      }
      case 'identity': {
        if (!isObj(data)) break
        const seat = seatNumber(data.player)
        if (seat === undefined) break
        const roleId = textOf(data.roleId)
        const roleName = roleId ? names[roleId] ?? `角色名未记录（编号 ${roleId}）` : '角色名未记录'
        items.push({
          key: `st:${fact.id}`, kind: 'result', title: `身份告知：${seatLabel(seat)}`,
          text: `告知角色：${roleName}${textOf(data.alignment) === 'good' ? '（善良）' : textOf(data.alignment) === 'evil' ? '（邪恶）' : ''}`,
          observedAt: factTime(fact) ?? 0, observers: fact.observers, moderatorOnly: false, reachedSeats, audienceNote, raw: data,
        })
        break
      }
      default: break
    }
  }
  return items
}

function describeWith(names: ReturnType<typeof roleNamesOf>, kind: string, data: unknown): string {
  // 延迟导入以避免循环依赖问题。
  return describeEffect(kind, data, names)
}



export interface RuleEffectItem {
  key: string
  kind: string
  title: string
  text: string
  observedAt: number
  observers: RuleViewer[]
  reachedSeats: number[]
  hasModerator: boolean
  note: string
  raw: unknown
  privateTo?: number
  timeAuthoritative?: boolean
}

const nonEffectKinds = new Set([
  'phase', 'day-start', 'night-start', 'game-stopped', 'nomination-turn',
])

export function buildRuleEffects(view: DeveloperRoomView, facts: ReturnType<typeof collectRuleFacts>, names: ReturnType<typeof roleNamesOf>): RuleEffectItem[] {
  const items: RuleEffectItem[] = []
  for (const fact of facts) {
    if (nonEffectKinds.has(fact.kind) || fact.kind.startsWith('nomination') || fact.kind.startsWith('ballot')) continue
    if (fact.kind === 'player-executed' || fact.kind === 'execution') continue
    if (fact.kind === 'adjudicated-message' || fact.kind === 'ability-question' || fact.kind === 'ability-answer') continue
    if (fact.kind === 'publicChoice' || fact.kind === 'publicGuess' || fact.kind === 'verdictDeclared') continue
    const seats = seatObservers(fact.observers)
    const hasModerator = fact.observers.includes('moderator')
    const audiencePublic = fact.audience === 'public'
    const audienceSeats = Array.isArray(fact.audience) ? seatObservers(fact.audience) : undefined
    const privateTo = audiencePublic ? undefined : audienceSeats !== undefined
      ? (audienceSeats.length === 1 ? audienceSeats[0] : undefined)
      : (fact.authoritative ? undefined : (seats.length === 1 ? seats[0] : undefined))
    const publicFact = seats.length === 0 && ['game-over', 'player-died', 'player-revived'].includes(fact.kind)
    const note = fact.authoritative
      ? (audiencePublic
        ? '权威规则记录标明为公开结果。'
        : audienceSeats !== undefined
        ? (audienceSeats.length >= 2
          ? '权威规则记录标明发给这些席位的记录。'
          : audienceSeats.length === 1 ? `权威规则记录标明只发给 ${seatLabel(audienceSeats[0]!)}，其他玩家看不到这一条。`
            : '权威规则记录标明没有玩家受众。')
        : (seats.length === 0
          ? '来自房间权威规则记录；没有会话投影可确认玩家是否读到，不能把「已记录」当作「玩家已知」。'
          : `来自房间权威规则记录；${seats.map(seatLabel).join('、')} 的会话投影中确实读到了它${hasModerator ? '，说书人也可见' : ''}。`))
      : privateTo !== undefined
        ? `只出现在 ${seatLabel(privateTo)}${hasModerator ? ' 与私密裁定' : ''}的记录中：这是该席获准得知的内容，其他玩家会话没有读到。`
        : publicFact ? '规则记录里的公开全局事实（死亡、复活或终局）；未见任何会话读到原文时仍只作为规则记录列出。'
          : seats.length === 0 ? '只有说书人记录中出现；未见玩家会话读到，不能当作已告知玩家。'
            : `见 ${seats.map(seatLabel).join('、')} 的会话记录${hasModerator ? '与说书人记录' : ''}，代表这些会话实际读到了这条记录。`
    items.push({
      key: `fx:${fact.id}`, kind: fact.kind, title: effectLabel(fact.kind), text: describeEffect(fact.kind, fact.data, names),
      observedAt: factTime(fact) ?? 0, observers: fact.observers, reachedSeats: seats, hasModerator,
      note, raw: fact.data, ...(privateTo === undefined ? {} : { privateTo }),
      ...(fact.timeAuthoritative ? { timeAuthoritative: true } : {}),
    })
  }
  return items
}

function effectLabel(kind: string): string {
  const labels: Record<string, string> = {
    'opening-information': '开局技能信息', information: '技能信息', roleInformation: '角色信息',
    fortuneTellerInfo: '占卜师信息', undertakerInfo: '送葬者信息', ravenkeeperInfo: '守鸦人信息',
    'godfather-information': '教父信息', seamstress: '裁缝信息', dreamer: '筑梦师信息',
    'evil-team': '邪恶阵营信息', 'evil-bluffs': '恶魔伪装角色', identity: '身份告知',
    sagePlayers: '贤者信息', 'twin-identity': '双子身份信息', roleChanged: '角色变化',
    'player-died': '玩家死亡', 'player-revived': '玩家复活', 'game-over': '对局结束',
    clockmaker: '钟表匠信息', flowergirl: '卖花女信息', townCrier: '报童信息', oracle: '神谕信息',
    mathematician: '数学家信息', artistAnswer: '艺术家回答', jugglerCount: '杂耍者次数', savant: '博学者信息',
    madness: '疯狂状态', 'ability-choice': '技能选择', 'ability-granted': '获得能力', privateQuestion: '私下询问',
  }
  return labels[kind] ?? '规则结果'
}

export function grimoireSeats(view: DeveloperRoomView, names: ReturnType<typeof roleNamesOf>) {
  const state = view.grimoire && isObj(view.grimoire) ? view.grimoire : undefined
  const players = listOf(state?.players).filter(isObj).map(player => ({
    seat: seatNumber(player.seat),
    roleId: textOf(player.roleId),
    roleName: textOf(player.roleId) ? names[textOf(player.roleId)!] ?? undefined : undefined,
    alignment: textOf(player.alignment),
    alive: player.alive === true,
    perceived: textOf(player.perceived),
    ability: textOf(player.ability),
    statuses: listOf(player.statuses).filter((item): item is string => typeof item === 'string'),
  }))
  const marks = listOf(state?.marks).filter(isObj).map(mark => ({
    id: textOf(mark.id), label: textOf(mark.label), target: seatNumber(mark.target),
    value: typeof mark.value === 'number' || typeof mark.value === 'string' ? mark.value : undefined,
    sourceSeat: seatNumber(mark.sourceSeat), roleId: textOf(mark.roleId),
  }))
  return {
    phase: textOf(state?.phase), day: typeof state?.day === 'number' ? state.day : undefined,
    players, marks, raw: view.grimoire as Json | null,
  }
}
