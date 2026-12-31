import { taskActionKey } from './task-action-key.ts'
import type { SeatMaterials, PublicRoleCard } from '../../../packages/contracts/src/materials.ts'
import type { RuleEffectEvent, RuleEvent, RuleGuess, RuleWindow } from '../../../packages/contracts/src/rules.ts'
import { ruleWindowChoices, ruleWindowGuessGroups, ruleWindowInput, ruleWindowVisibility } from '../../../packages/contracts/src/rules.ts'
import type { TableEvent, TableView } from '../../../packages/contracts/src/table.ts'

export type Data = RuleEffectEvent['data']

export function fields(data: Data | undefined): Record<string, Data> {
  return typeof data === 'object' && data !== null && !Array.isArray(data) ? data as Record<string, Data> : {}
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function seatName(view: TableView, seat: number) {
  return view.members.find(member => member.seat === seat)?.name ?? `${seat} 号位`
}

export function roleName(view: TableView, roleId: string) {
  return view.roleNames?.[roleId] ?? view.materials?.book.roleCards.find(card => card.id === roleId)?.name ?? roleId
}

export function teamLabel(team: string) {
  return ({ townsfolk: '镇民', outsider: '外来者', minion: '爪牙', demon: '恶魔', traveler: '旅行者' } as Record<string, string>)[team] ?? team
}

export function factionName(value: unknown) {
  return value === 'good' ? '善良阵营' : value === 'evil' ? '邪恶阵营' : null
}

/** 只有公开 game-stopped 明确标注裁定阻塞时才使用中止文案；普通强制结束保持原样。 */
function isAdjudicationBlocked(data: unknown): boolean {
  return asRecord(data).reason === 'adjudication-blocked'
}

/** 玩家 UI 的投票显示文案：赞成/反对直接使用真实候选语义，不再改写成「本次不投」。 */
export function voteChoiceLabel(value: string): string {
  return value
}

export function voteCandidateLabel(candidate: { id: string; label: string }): string {
  return candidate.id === '反对' || candidate.id === '赞成' ? candidate.id : voteChoiceLabel(candidate.label)
}

const effectLabels: Record<string, string> = {
  'ability-answer': '技能回答', 'ability-question': '技能询问', 'adjudicated-message': '说书人消息',
  'day-start': '进入白天', 'evil-bluffs': '不在场角色', 'game-over': '对局结束', 'game-stopped': '对局已强制结束',
  identity: '身份更新', 'night-start': '进入夜晚', 'player-died': '玩家死亡', 'player-executed': '玩家被处决',
  'player-revived': '玩家复活',
}

export interface ExecutionOutcome {
  /** pending：只有处决事实，尚无后续阶段/终局；continued：随后进入下一阶段；final：直接得到终局/中止。 */
  kind: 'pending' | 'continued' | 'final'
  final?: FinalResult
}

/** 公屏只显示已确认的规则结果。私人裁定、私聊、手记不进入此列表。 */
export interface PublicNomination {
  key: string
  day?: number
  actor: number
  target: number
  statement?: string
  statementState?: 'spoken' | 'skipped' | 'unsubmitted'
  response?: string
  responseState?: 'spoken' | 'skipped' | 'unsubmitted'
  ballotId?: string
  ballotOpened?: true
  cancelled?: true
  voters?: number[]
  thinkUntil?: number
  /** 服务端公开的当前逐席采样：座位、截止与等待开始时间；客户端不得自行推算。 */
  sampling?: {
    phase: 'buffer' | 'sampling' | 'finished'
    startsAt?: number | null
    currentSeat?: number | null
    currentDeadline?: number | null
    order?: number[]
    skipped?: number[]
  }
  /** 服务端公开的提前票，每席最多一项；改票覆盖。 */
  intents?: Array<{ seat: number; choice: '赞成' | '反对' }>
  samples?: Array<{ seat: number; choice: '赞成' | '反对' | null; status: 'chosen' | 'timeout' | 'unsubmitted' }>
  confirmedSeats: number[]
  yesSeats: number[]
  pendingSeat?: number
  executed?: boolean
  /** 该次处决后最近一条规则阶段/终局证据；历史卡只按自己的证据判断，不读取当前全局终局。 */
  executionOutcome?: ExecutionOutcome
  result?: {
    player?: number
    votes?: number
    threshold?: number
    qualifies?: boolean
    status?: string
    topTarget?: number
    topCount?: number
    tied?: boolean
    yesSeats?: number[]
    rawYesSeats?: number[]
  }
}

export interface PublicEventLine {
  key: string
  kind: 'day' | 'night' | 'nom' | 'vote' | 'death' | 'execution' | 'revive' | 'host' | 'info'
  text: string
  at: number
  day?: number
  actor?: number
  target?: number
  seat?: number
  seats?: number[]
  yes?: number
  pass?: boolean
  nomination?: PublicNomination
  executionOutcome?: ExecutionOutcome
}

function publicRuleEvents(view: TableView) {
  return view.publicRule?.events ?? view.rule?.events ?? []
}

function ballotIdOf(data: Record<string, Data>) {
  return typeof data.ballotId === 'string' ? data.ballotId : undefined
}

function seatOf(data: Record<string, Data>) {
  const value = typeof data.seat === 'number' ? data.seat : typeof data.actor === 'number' ? data.actor : undefined
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function updatePendingSeat(nomination: PublicNomination) {
  if (!nomination.voters || nomination.result) {
    delete nomination.pendingSeat
    return
  }
  const next = nomination.voters.find(seat => !nomination.confirmedSeats.includes(seat))
  if (next === undefined) delete nomination.pendingSeat
  else nomination.pendingSeat = next
}

function numberList(value: Data | undefined): number[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list = value.filter((seat): seat is number => typeof seat === 'number' && Number.isSafeInteger(seat) && seat > 0)
  return list.length === value.length ? list : undefined
}

function updateSampling(nomination: PublicNomination, data: Record<string, Data>, kind: string) {
  if (kind === 'ballot-sampling') {
    const phase = data.phase
    if (phase !== 'buffer' && phase !== 'sampling' && phase !== 'finished') return
    const order = numberList(data.order)
    const skipped = numberList(data.skipped)
    nomination.sampling = {
      phase,
      ...(typeof data.startsAt === 'number' ? { startsAt: data.startsAt } : nomination.sampling?.startsAt !== undefined ? { startsAt: nomination.sampling.startsAt } : {}),
      ...(typeof data.currentSeat === 'number' || data.currentSeat === null ? { currentSeat: data.currentSeat as number | null } : {}),
      ...(typeof data.currentDeadline === 'number' || data.currentDeadline === null ? { currentDeadline: data.currentDeadline as number | null } : {}),
      ...(order ? { order } : nomination.sampling?.order ? { order: nomination.sampling.order } : {}),
      ...(skipped ? { skipped } : nomination.sampling?.skipped ? { skipped: nomination.sampling.skipped } : {}),
    }
  }
}

function updateIntents(nomination: PublicNomination, seat: number, choice: Data) {
  if (choice !== '赞成' && choice !== '反对') return
  const next = (nomination.intents ?? []).filter(item => item.seat !== seat)
  next.push({ seat, choice })
  nomination.intents = next
}

type TimedPublicLine = { line: PublicEventLine; at: number | null; order: number; rule: boolean }

function terminalResult(data: RuleEffectEvent): FinalResult | null {
  if (data.kind !== 'game-over' && data.kind !== 'game-stopped') return null
  if (data.kind === 'game-stopped') {
    if (isAdjudicationBlocked(data.data)) {
      return { title: '本局已中止 · 不计胜负', result: null, winner: null, stopped: true, note: '说书人未能完成必要裁定。' }
    }
    return { title: '对局已强制结束', result: '不计胜负', winner: null, stopped: true }
  }
  const winner = fields(data.data).winner
  if (winner === 'good' || winner === 'evil') {
    return { title: '对局结束', result: `${factionName(winner)}获胜`, winner, stopped: false }
  }
  return { title: '对局结束', result: null, winner: null, stopped: false }
}

/** 只读取该处决之后、下一天/下一夜之前实际相邻的阶段或胜负记录。 */
function executionOutcomeAfter(events: readonly { data: RuleEvent }[], index: number): ExecutionOutcome {
  for (let cursor = index + 1; cursor < events.length; cursor++) {
    const data = events[cursor]?.data
    if (data?.type !== 'rule.effect') continue
    if (data.kind === 'game-over' || data.kind === 'game-stopped') {
      const final = terminalResult(data)
      return final ? { kind: 'final', final } : { kind: 'continued' }
    }
    if (data.kind === 'phase' || data.kind === 'day-start' || data.kind === 'night-start') return { kind: 'continued' }
    // 再一次处决说明对局仍在继续；不要向后借用后续处决的终局证据。
    if (data.kind === 'player-executed') return { kind: 'continued' }
  }
  return { kind: 'pending' }
}

function analyzePublic(view: TableView): { lines: PublicEventLine[]; active: PublicNomination | null } {
  const entries: TimedPublicLine[] = []
  const ruleEvents = publicRuleEvents(view)
  let currentDay: number | undefined
  let current: PublicNomination | null = null
  const nominations: PublicNomination[] = []
  // 规则事件和公开主持口述共用引擎/房间的实际写入时刻；同毫秒先规则因果，再保留各来源原顺序。
  const pushRule = (line: PublicEventLine, at: number | null, order: number) => {
    line.at = at ?? 0
    entries.push({ line, at, order, rule: true })
  }
  for (const [eventIndex, event] of ruleEvents.entries()) {
    const { cursor, data } = event
    const at = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : null
    const key = `rule-${cursor}`
    if (data.type === 'rule.choice') continue
    if (data.kind === 'phase' || data.kind === 'day-start' || data.kind === 'night-start') {
      const d = fields(data.data)
      if (data.kind === 'phase') {
        if (d.phase === 'night') {
          const day = typeof d.day === 'number' ? d.day : undefined
          currentDay = day
          pushRule({ key, kind: 'night', text: day ? `第 ${day} 夜` : '夜晚', at: at ?? 0, ...(day ? { day } : {}) }, at, cursor)
        } else if (d.phase === 'day' || d.phase === 'opening' || d.phase === 'discussion') {
          const day = typeof d.day === 'number' ? d.day : undefined
          if (day !== undefined) currentDay = day
          pushRule({ key, kind: 'day', text: day ? `第 ${day} 天` : '白天', at: at ?? 0, ...(day ? { day } : {}) }, at, cursor)
        }
      } else if (data.kind === 'day-start') {
        const day = typeof d.day === 'number' ? d.day : undefined
        if (day !== undefined) currentDay = day
        pushRule({ key, kind: 'day', text: day ? `第 ${day} 天` : '白天', at: at ?? 0, ...(day ? { day } : {}) }, at, cursor)
      } else {
        const day = typeof d.day === 'number' ? d.day : undefined
        pushRule({ key, kind: 'night', text: day ? `第 ${day} 夜` : '夜晚', at: at ?? 0, ...(day ? { day } : {}) }, at, cursor)
      }
      current = null
      continue
    }
    if (data.kind === 'nomination-turn') {
      // 下一次公开提名机会已开始，上一轮未放行的确认不再占据中央。
      if (current && nominationConfirming(current)) current = null
      continue
    }
    const d = fields(data.data)
    if (data.kind === 'nomination-status') {
      if (current && nominationConfirming(current) && d.status === 'cancelled' &&
          d.actor === current.actor && d.target === current.target) {
        current.cancelled = true
        current = null
      }
      continue
    }
    if (data.kind === 'ballot-intent') {
      const ballotId = ballotIdOf(d)
      if (current && (!ballotId || !current.ballotId || ballotId === current.ballotId)) {
        const seat = seatOf(d)
        if (seat !== undefined && d.choice !== undefined) updateIntents(current, seat, d.choice)
      }
      continue
    }
    if (data.kind === 'ballot-sampling') {
      if (current) {
        const ballotId = ballotIdOf(d)
        if (!ballotId || !current.ballotId || ballotId === current.ballotId) updateSampling(current, d, data.kind)
      }
      continue
    }
    if (data.kind === 'ballot-opened') {
      if (current) {
        const player = typeof d.player === 'number' ? d.player : undefined
        const ballotId = ballotIdOf(d)
        if ((player === undefined || player === current.target) && (!ballotId || !current.ballotId || ballotId === current.ballotId)) {
          current.ballotOpened = true
          if (ballotId) current.ballotId = ballotId
          if (Array.isArray(d.voters)) current.voters = d.voters.filter((seat): seat is number => typeof seat === 'number')
          if (typeof d.thinkUntil === 'number') current.thinkUntil = d.thinkUntil
          if (d.state === 'statements' || d.state === 'buffer' || d.state === 'sampling' || d.state === 'finished') {
            updateSampling(current, { ...d, phase: d.state }, 'ballot-sampling')
          }
          if (!current.result) updatePendingSeat(current)
        }
      }
      continue
    }
    if (data.kind === 'nomination') {
      const actor = typeof d.actor === 'number' ? d.actor : undefined
      const target = typeof d.target === 'number' ? d.target : undefined
      if (actor !== undefined && target !== undefined) {
        current = {
          key, ...(currentDay ? { day: currentDay } : {}), actor, target,
          confirmedSeats: [], yesSeats: [],
        }
        nominations.push(current)
        pushRule({
          key, kind: 'nom', text: `${seatName(view, actor)} 提名 ${seatName(view, target)}`, at: at ?? 0,
          actor, target, nomination: current,
        }, at, cursor)
      }
      continue
    }
    if (data.kind === 'nomination-reason' || data.kind === 'nomination-reason-skipped' || data.kind === 'nomination-reason-unsubmitted') {
      if (!current) continue
      if (data.kind === 'nomination-reason') {
        const text = typeof d.text === 'string' ? d.text : ''
        if (text) { current.statement = text; current.statementState = 'spoken' }
      } else {
        current.statementState = data.kind === 'nomination-reason-skipped' ? 'skipped' : 'unsubmitted'
      }
      continue
    }
    if (data.kind === 'nomination-response' || data.kind === 'nomination-response-skipped' || data.kind === 'nomination-response-unsubmitted') {
      if (!current) continue
      if (data.kind === 'nomination-response') {
        const text = typeof d.text === 'string' ? d.text : ''
        if (text) { current.response = text; current.responseState = 'spoken' }
      } else {
        current.responseState = data.kind === 'nomination-response-skipped' ? 'skipped' : 'unsubmitted'
      }
      continue
    }
    if (data.kind === 'ballot-confirm' || data.kind === 'ballot-confirmed') {
      if (!current) continue
      const ballotId = ballotIdOf(d)
      if (ballotId && current.ballotId && ballotId !== current.ballotId) continue
      const seat = seatOf(d)
      if (seat === undefined) continue
      const choice = d.choice === '赞成' || d.choice === '反对' ? d.choice : null
      const status = d.status === 'chosen' || d.status === 'timeout' || d.status === 'unsubmitted'
        ? d.status : choice !== null ? 'chosen' : (d.choice === null ? 'timeout' : 'timeout')
      const samples = (current.samples ?? []).filter(item => item.seat !== seat)
      samples.push({ seat, choice, status })
      current.samples = samples
      if (!current.confirmedSeats.includes(seat)) current.confirmedSeats.push(seat)
      if (!current.yesSeats.includes(seat) && choice === '赞成' && status === 'chosen') current.yesSeats.push(seat)
      // 锁定后才从圆环提前票移除；当前计票席等下一次服务端 ballot-sampling 更新，不本地跳到下一席。
      if (status === 'chosen' && current.intents) current.intents = current.intents.filter(item => item.seat !== seat)
      updatePendingSeat(current)
      continue
    }
    if (data.kind === 'ballot-result') {
      if (current) {
        const player = typeof d.player === 'number' ? d.player : undefined
        const ballotId = ballotIdOf(d)
        if ((player === undefined || player === current.target) && (!ballotId || !current.ballotId || ballotId === current.ballotId)) {
          if (ballotId && !current.ballotId) current.ballotId = ballotId
          current.result = {
            ...(player !== undefined ? { player } : {}),
            ...(typeof d.votes === 'number' ? { votes: d.votes } : {}),
            ...(typeof d.threshold === 'number' ? { threshold: d.threshold } : {}),
            ...(typeof d.qualifies === 'boolean' ? { qualifies: d.qualifies } : {}),
            ...(typeof d.status === 'string' ? { status: d.status } : {}),
            ...(typeof d.topTarget === 'number' ? { topTarget: d.topTarget } : {}),
            ...(typeof d.topCount === 'number' ? { topCount: d.topCount } : {}),
            ...(typeof d.tied === 'boolean' ? { tied: d.tied } : {}),
            ...(numberList(d.yesSeats) ? { yesSeats: numberList(d.yesSeats)! } : {}),
            ...(numberList(d.rawYesSeats) ? { rawYesSeats: numberList(d.rawYesSeats)! } : {}),
          }
          const finalYes = numberList(d.yesSeats)
          if (finalYes) current.yesSeats = finalYes
          updatePendingSeat(current)
        }
      }
      continue
    }
    if (data.kind === 'player-died') {
      const seat = typeof d.player === 'number' ? d.player : undefined
      if (seat !== undefined) pushRule({ key, kind: 'death', text: `${seatName(view, seat)} 死亡`, at: at ?? 0, seat, ...(currentDay ? { day: currentDay } : {}) }, at, cursor)
      continue
    }
    if (data.kind === 'player-executed') {
      const seat = typeof d.player === 'number' ? d.player : undefined
      if (seat !== undefined) {
        if (current && nominationConfirming(current)) current = null
        const executionOutcome = executionOutcomeAfter(ruleEvents, eventIndex)
        const executedNomination = [...nominations].reverse().find(item => item.target === seat && !item.executed &&
          (currentDay === undefined || item.day === undefined || item.day === currentDay))
        if (executedNomination) {
          executedNomination.executed = true
          executedNomination.executionOutcome = executionOutcome
        }
        pushRule({ key, kind: 'execution', text: `${seatName(view, seat)} 被处决`, at: at ?? 0, seat,
          ...(currentDay ? { day: currentDay } : {}), executionOutcome }, at, cursor)
      }
      continue
    }
    if (data.kind === 'player-revived') {
      const seat = typeof d.player === 'number' ? d.player : undefined
      if (seat !== undefined) pushRule({ key, kind: 'revive', text: `${seatName(view, seat)} 复活`, at: at ?? 0, seat }, at, cursor)
      continue
    }
    if (data.kind === 'game-over') {
      current = null
      const winner = factionName(d.winner)
      pushRule({ key, kind: 'info', text: winner ? `${winner}获胜` : '对局结束', at: at ?? 0 }, at, cursor)
      continue
    }
    if (data.kind === 'game-stopped') { current = null; pushRule({ key, kind: 'info', text: isAdjudicationBlocked(data.data) ? '本局已中止 · 不计胜负' : '对局已结束', at: at ?? 0 }, at, cursor); continue }
    // 只收录公开结果，不把私人裁定、技能回复或本席私密内容当成公开事件。
  }
  for (const [index, event] of view.events.entries()) {
    if (event.kind !== 'host.speech') continue
    entries.push({
      line: { key: `host-${index}`, kind: 'host', text: `说书人：${event.text}`, at: event.at },
      at: event.at, order: index, rule: false,
    })
  }
  const exact = entries.every(entry => entry.at !== null)
  entries.sort((a, b) => {
    if (!exact) {
      // 旧 fixture 缺写入时刻时沿用既有顺序：规则按游标，主持保持原序附后，不用名义资料冒充精确时间。
      if (a.rule !== b.rule) return a.rule ? -1 : 1
      return a.order - b.order
    }
    const left = a.at!
    const right = b.at!
    if (left !== right) return left - right
    if (a.rule !== b.rule) return a.rule ? -1 : 1
    return a.order - b.order
  })
  return { lines: entries.map(item => item.line), active: current }
}

export function publicTimeline(view: TableView): PublicEventLine[] {
  return analyzePublic(view).lines
}

export function activeNomination(view: TableView): PublicNomination | null {
  return analyzePublic(view).active
}

/** 只依赖公开提名与放行；历史投票证据也能排除确认态。 */
export function nominationConfirming(nomination: PublicNomination | null): boolean {
  return nomination !== null && !nomination.cancelled && !nomination.ballotOpened && !nomination.ballotId && !nomination.result &&
    !nomination.executed && !nomination.statementState && !nomination.responseState && !nomination.sampling &&
    nomination.confirmedSeats.length === 0
}

/** 仍有计票进度的提名；结算态在中央与事件历史用于展示，不驱动指针。 */
export function liveNomination(view: TableView): PublicNomination | null {
  const active = activeNomination(view)
  return active && !active.result && !active.executed ? active : null
}

/** 服务端公开确认处决后，白天尚未完成的白天操作必须立即撤下，不等待本地计时或他人放弃提名。 */
export function executedThisDay(view: TableView): boolean {
  let executed = false
  for (const { data } of publicRuleEvents(view)) {
    if (data.type !== 'rule.effect') continue
    if (data.kind === 'day-start' || data.kind === 'night-start') { executed = false; continue }
    if (data.kind === 'phase') {
      const d = fields(data.data)
      if (d.phase === 'day' || d.phase === 'night' || d.phase === 'opening' || d.phase === 'discussion') executed = false
      continue
    }
    if (data.kind === 'player-executed') executed = true
  }
  return executed
}

/** 当前计票席只读服务端当前窗口/公开采样事件，不按本地时钟推算或本地推断下一席。 */
export function currentTallySeat(view: TableView, windows: readonly RuleWindow[], now = Date.now()): number | null {
  void now
  const active = liveNomination(view)
  const ballotWindow = windows.find(window => window.intent === 'ballot-intent' || window.intent === 'ballot-confirm')
  const context = ballotWindow?.ballot
  if (active?.sampling) {
    if (active.sampling.phase === 'buffer' || active.sampling.phase === 'finished') return null
    if (typeof active.sampling.currentSeat === 'number') return active.sampling.currentSeat
  }
  if (context) {
    if (context.state === 'buffer' || context.state === 'finished') return null
    if (typeof context.currentSeat === 'number') return context.currentSeat
    if (context.state === 'statements') return null
  }
  // 旧确认窗口仅作为旧 fixture 兼容；新契约不再下发 ballot-confirm 窗口。
  const confirmWindow = windows.find(window => window.intent === 'ballot-confirm')
  if (confirmWindow) {
    if (typeof confirmWindow.ballot?.voter === 'number') return confirmWindow.ballot.voter
    if (typeof confirmWindow.actor === 'number') return confirmWindow.actor
  }
  return null
}

export interface VoteBoardSeat {
  seat: number
  choice: '赞成' | '反对'
}

/** 圆环内侧的公开提前票：只使用服务端已经公开的提前票；没有票/隐藏票/已锁定票不显示。 */
export function publicVoteSeats(view: TableView, windows: readonly RuleWindow[]): VoteBoardSeat[] {
  const nomination = liveNomination(view) ?? activeNomination(view)
  const context = windows.find(window => window.intent === 'ballot-intent' || window.intent === 'ballot-confirm')?.ballot
  if (!nomination || nomination.result || nomination.executed) return []
  const bySeat = new Map<number, '赞成' | '反对'>()
  for (const item of context?.intents ?? []) {
    if (item.choice === '赞成' || item.choice === '反对') bySeat.set(item.seat, item.choice)
  }
  for (const item of nomination?.intents ?? []) {
    if (item.choice === '赞成' || item.choice === '反对') bySeat.set(item.seat, item.choice)
  }
  for (const item of nomination?.confirmedSeats ?? []) bySeat.delete(item)
  for (const sample of nomination?.samples ?? []) if (sample.status === 'chosen' || sample.status === 'timeout' || sample.status === 'unsubmitted') bySeat.delete(sample.seat)
  for (const sample of context?.samples ?? []) if (sample.status === 'chosen' || sample.status === 'timeout' || sample.status === 'unsubmitted') bySeat.delete(sample.seat)
  return [...bySeat.entries()].map(([seat, choice]) => ({ seat, choice })).sort((a, b) => a.seat - b.seat)
}

/** 本席投票按钮的唯一选中来源：服务端已公开的本席提前票。拒收的新点击不改写它。 */
export function ownPublicVote(view: TableView, windows: readonly RuleWindow[], seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)): '赞成' | '反对' | null {
  if (seat === null) return null
  const context = windows.find(window => window.intent === 'ballot-intent' || window.intent === 'ballot-confirm')?.ballot
  const fromContext = context?.intents?.find(item => item.seat === seat)?.choice
  if (fromContext === '赞成' || fromContext === '反对') return fromContext
  const active = liveNomination(view) ?? activeNomination(view)
  const fromEvents = active?.intents?.find(item => item.seat === seat)?.choice
  return fromEvents === '赞成' || fromEvents === '反对' ? fromEvents : null
}

/** 当前采样截止只读服务端权威字段。 */
export function currentVoteDeadline(view: TableView, windows: readonly RuleWindow[]): number | null {
  const nomination = liveNomination(view)
  if (nomination?.sampling?.phase === 'sampling' && typeof nomination.sampling.currentDeadline === 'number') return nomination.sampling.currentDeadline
  const context = windows.find(window => window.intent === 'ballot-intent' || window.intent === 'ballot-confirm')?.ballot
  if (context?.state === 'sampling' && typeof context.currentDeadline === 'number') return context.currentDeadline
  return null
}

/** 当前服务端采样阶段；旧服务器没有阶段字段时返回 null，不能靠本地时间猜。 */
export function voteSamplingPhase(view: TableView, windows: readonly RuleWindow[]): 'statements' | 'buffer' | 'sampling' | 'finished' | null {
  const nomination = liveNomination(view)
  if (nomination?.sampling) return nomination.sampling.phase
  const context = windows.find(window => window.intent === 'ballot-intent' || window.intent === 'ballot-confirm')?.ballot
  return context?.state ?? null
}

export interface StoryLine {
  id: string
  kind: 'reply' | 'action' | 'notice' | 'question'
  text: string
  at: number
  seq: number
  title?: string
}

export interface OpeningNotice {
  id: string
  kind: 'evil-team' | 'evil-bluffs'
  title: string
  details: string[]
  text: string
  seq: number
}

interface OpeningEntry {
  id: string
  kind: 'evil-team' | 'evil-bluffs'
  data: unknown
  seq: number
}

function openingBluffIds(data: unknown): string[] {
  return Array.isArray(data) ? data.filter((id): id is string => typeof id === 'string' && id.length > 0) : []
}

function usefulOpeningData(kind: OpeningEntry['kind'], data: unknown): boolean {
  if (kind === 'evil-bluffs') return openingBluffIds(data).length > 0
  const record = asRecord(data)
  return (Array.isArray(record.demons) && record.demons.length > 0) ||
    (Array.isArray(record.minions) && record.minions.length > 0)
}

/**
 * 首夜材料与规则事件取并集：服务端可能先下发阵营、稍后才生成伪装名单，
 * 也可能只在材料或规则事件中的一侧更新；同一规则游标只保留一条告知。
 */
function openingEntries(view: TableView): OpeningEntry[] {
  if (!ownRule(view)) return []
  const entries = new Map<string, OpeningEntry>()
  const put = (entry: OpeningEntry) => {
    const existing = entries.get(entry.id)
    if (!existing) {
      entries.set(entry.id, entry)
      return
    }
    existing.seq = Math.min(existing.seq, entry.seq)
    // 后到的有效名单覆盖先前的空值；不以空值覆盖已有内容。
    if (usefulOpeningData(entry.kind, entry.data) || !usefulOpeningData(existing.kind, existing.data)) {
      if (usefulOpeningData(entry.kind, entry.data)) existing.data = entry.data
    }
  }
  for (const [index, entry] of (view.materials?.openingKnowledge ?? []).entries()) {
    const cursor = /:rule:(\d+)$/.exec(entry.ref)?.[1]
    put({
      id: cursor === undefined ? (entry.ref || `material-${entry.kind}-${index}`) : `rule-${cursor}`,
      kind: entry.kind,
      data: entry.data,
      seq: cursor === undefined ? index : Number(cursor),
    })
  }
  for (const { cursor, data } of view.rule?.events ?? []) {
    if (data.type !== 'rule.effect' || (data.kind !== 'evil-team' && data.kind !== 'evil-bluffs')) continue
    put({ id: `rule-${cursor}`, kind: data.kind, data: data.data, seq: cursor })
  }
  return [...entries.values()].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))
}

export function openingNotices(view: TableView): OpeningNotice[] {
  const out: OpeningNotice[] = []
  for (const entry of openingEntries(view)) {
    if (entry.kind === 'evil-bluffs') {
      const ids = openingBluffIds(entry.data)
      if (!ids.length) continue
      const roles = ids.map(id => roleName(view, id))
      const details = [`不在场角色：${roles.join('、')}`]
      out.push({ id: entry.id, kind: entry.kind, title: '不在场角色', details, text: details.join('；'), seq: entry.seq })
      continue
    }
    const data = asRecord(entry.data)
    const details: string[] = []
    if (Array.isArray(data.demons)) {
      const seats = data.demons.filter((seat): seat is number => typeof seat === 'number').map(seat => `${seat} 号 ${seatName(view, seat)}`)
      details.push(`恶魔：${seats.join('、') || '无'}`)
    }
    if (Array.isArray(data.minions)) {
      const seats = data.minions.filter((seat): seat is number => typeof seat === 'number').map(seat => `${seat} 号 ${seatName(view, seat)}`)
      details.push(`爪牙：${seats.join('、') || '无'}`)
    }
    if (details.length) out.push({ id: entry.id, kind: entry.kind, title: '邪恶阵营告知', details, text: details.join('；'), seq: entry.seq })
  }
  return out
}

export function openingBluffs(view: TableView): string[] {
  const entry = [...openingEntries(view)].reverse().find(item => item.kind === 'evil-bluffs' && openingBluffIds(item.data).length > 0)
  if (!entry) return []
  return openingBluffIds(entry.data).slice(0, 3)
}

function ownRule(view: TableView) {
  const seat = view.access ? view.access.seat : view.viewer
  return seat !== null && seat > 0 && view.rule?.viewer === seat ? view.rule : null
}

/** 初次快照建立基线；只弹出此后新增的本席告知或答复。同一游标的重放不打断玩家。 */
export function newStoryDeliveries(lines: readonly StoryLine[], seen: Set<string>): StoryLine[] {
  return lines.filter(line => {
    if (seen.has(line.id) || (line.kind !== 'notice' && line.kind !== 'reply')) return false
    seen.add(line.id)
    return true
  })
}

/** 本席可见的说书人会话：首夜告知、已确认回复和本人实际完成的待办动作。 */
export function storyLines(view: TableView): StoryLine[] {
  const rule = ownRule(view)
  if (!rule) return []
  const lines: StoryLine[] = []
  const seen = new Set<string>()
  const push = (line: StoryLine) => {
    if (seen.has(line.id)) return
    seen.add(line.id)
    lines.push(line)
  }
  for (const notice of openingNotices(view)) {
    push({ id: notice.id, kind: 'notice', text: notice.text, title: notice.title, at: 0, seq: notice.seq })
  }
  const publicMessages = new Set(view.publicRule?.events.flatMap(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'adjudicated-message' ? [fields(data.data).text] : []))
  for (const { cursor, data, at } of rule.events) {
    if (data.type === 'rule.choice') {
      if (data.window.actor !== rule.viewer) continue
      const text = storyActionText(data, view)
      if (text) push({ id: `choice-${cursor}`, kind: 'action', text, at: data.at, seq: cursor })
      continue
    }
    if (data.type !== 'rule.effect') continue
    if (data.kind === 'evil-team' || data.kind === 'evil-bluffs') continue
    if (data.kind !== 'adjudicated-message' && data.kind !== 'ability-answer' && data.kind !== 'ability-question' && data.kind !== 'artistAnswer') continue
    const d = fields(data.data)
    // 私问原文已经随本席操作回执记录，不再用 privateQuestion 当作说书人回复。
    if (typeof d.target === 'number' && d.target !== rule.viewer) continue
    if (data.kind === 'adjudicated-message' && publicMessages.has(d.text)) continue
    const text = typeof d.text === 'string' ? d.text : typeof d.answer === 'string' ? d.answer : typeof data.data === 'string' ? data.data : null
    if (text !== null) push({ id: `rule-${cursor}`, kind: data.kind === 'ability-question' ? 'question' : 'reply', text, at: at ?? 0, seq: cursor })
  }
  return lines.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))
}

export function storyActionText(event: Extract<RuleEvent, { type: 'rule.choice' }>, view: TableView): string | null {
  const input = ruleWindowInput(event.window)
  const privateInput = ruleWindowVisibility(event.window) === 'private'
  const intent = event.window.intent
  if (event.guesses) {
    const label = privateInput ? '私下猜测' : '公开猜测'
    return event.guesses.length
      ? `你已提交${label}：${event.guesses.map((guess: RuleGuess) => `${seatName(view, guess.seat)}＝${roleName(view, guess.roleId)}`).join('、')}`
      : `你已提交零组${label}`
  }
  if (typeof event.text === 'string' && event.text) {
    return `你已提交${privateInput ? '私下' : '公开'}陈述：${event.text}`
  }
  if (event.candidateId === null) return null
  const picked = event.window.candidates.find(candidate => candidate.id === event.candidateId)
  const label = picked?.label ?? event.candidateId
  if (input === 'guess') return '你已跳过猜测'
  if (intent === 'ballot-intent') return `你已提交投票意向：${voteChoiceLabel(label)}（未计票，可改票）`
  if (intent === 'ballot-confirm') return `你已确认投票：${voteChoiceLabel(label)}`
  if (label.startsWith('跳过')) {
    if (intent === 'nomination-reason') return '你已跳过提名陈述'
    if (intent === 'nomination-response') return '你已跳过回应'
    if (intent === 'nomination-turn') return '你选择本轮不提名'
    return `你已${label}`
  }
  if (intent === 'nomination-turn') return `你选择提名：${label}`
  return `你已提交：${label}`
}

export function phaseName(view: TableView): string {
  if (view.phase === 'lobby') return '等候开局'
  const final = finalResult(view)
  if (final) return final.result ? `${final.title} · ${final.result}` : final.title
  const events = view.rule?.events ?? view.publicRule?.events ?? []
  const latest = events.findLast(({ data }) => data.type === 'rule.effect' &&
    (data.kind === 'phase' || data.kind === 'game-over' || data.kind === 'game-stopped'))?.data
  if (!latest || latest.type !== 'rule.effect') return '对局进行中'
  const d = fields(latest.data)
  const day = typeof d.day === 'number' && d.day > 0 ? `第 ${d.day} 天 · ` : ''
  if (d.phase === 'night') return typeof d.day === 'number' ? `第 ${d.day} 夜` : '夜晚'
  if (d.phase === 'day') return `${day}白天`
  if (d.phase === 'opening') return `${day}开局`
  if (d.phase === 'discussion') return `${day}讨论`
  return '对局进行中'
}

export function currentDayNumber(view: TableView): number | null {
  if (view.day?.day) return view.day.day
  for (const { data } of [...(view.rule?.events ?? view.publicRule?.events ?? [])].reverse()) {
    if (data.type !== 'rule.effect') continue
    if (data.kind === 'phase' || data.kind === 'day-start' || data.kind === 'night-start') {
      const d = fields(data.data)
      if (typeof d.day === 'number') return d.day
    }
  }
  return null
}

/** 只根据服务端公开确认的死亡事件得到已死亡席位；公开复活后撤掉。 */
export function publicDeathSeats(view: TableView): Set<number> {
  const dead = new Set<number>()
  for (const { data } of publicRuleEvents(view)) {
    if (data.type !== 'rule.effect') continue
    const d = fields(data.data)
    if (data.kind === 'player-died' && typeof d.player === 'number') dead.add(d.player)
    else if (data.kind === 'player-revived' && typeof d.player === 'number') dead.delete(d.player)
  }
  return dead
}

export interface FinalResult {
  title: string
  result: string | null
  winner: 'good' | 'evil' | null
  stopped: boolean
  /** 公开裁定阻塞中止时的中性说明；不携带角色、席位、钩子或窗口。 */
  note?: string
}

/** 只按公开的终局事件和房间阶段显示胜方；强制结束不计胜负，未收到事件时不推断赢家。 */
export function finalResult(view: TableView): FinalResult | null {
  const terminal = publicRuleEvents(view).findLast(({ data }) =>
    data.type === 'rule.effect' && (data.kind === 'game-over' || data.kind === 'game-stopped'))
  if (terminal?.data.type === 'rule.effect') return terminalResult(terminal.data)
  if (view.phase === 'ended') return { title: '对局已结束', result: null, winner: null, stopped: false }
  return null
}

/** 出处决公开提示；历史卡只使用自身相邻的阶段/终局证据，不把当前全局胜方盖到旧处决上。 */
export function executionNoticeText(view: TableView, live = false, outcome?: ExecutionOutcome): string {
  if (outcome?.final) {
    const final = outcome.final
    return final.result ? `已处决 · ${final.result}` : `已处决 · ${final.title}`
  }
  if (outcome) return live && outcome.kind === 'pending' ? '已处决 · 即将入夜' : '已处决'
  const final = finalResult(view)
  if (final) return final.result ? `已处决 · ${final.result}` : `已处决 · ${final.title}`
  return live ? '已处决 · 即将入夜' : '已处决'
}

export interface PlayerTurn {
  kind: 'action' | 'speech'
  windowId?: string
  title: string
}

function turnWindowTitle(window: RuleWindow): string {
  if (window.prompt?.trim()) return window.prompt.trim()
  if (window.intent === 'open-nominations') return '开启提名'
  if (window.intent === 'nomination-reason') return '说明提名理由'
  if (window.intent === 'nomination-response') return '回应提名'
  if (window.intent === 'nomination-turn') return '选择是否提名'
  if (window.intent === 'ballot-intent') return '投票：赞成或反对'
  if (window.intent === 'ballot-confirm') return '确认本席投票'
  if (ruleWindowInput(window) === 'guess') return '完成技能猜测'
  if (window.dayPhase === 'private' || window.dayPhase === 'public') return '处理白天技能'
  return '处理说书人待办'
}

/** 当前可执行本席动作时的统一入口；不根据没有窗口推断不需要行动。 */
export function playerTurn(view: TableView, windows: readonly RuleWindow[]): PlayerTurn | null {
  if (view.phase !== 'playing' || view.day?.dayOpen === false || executedThisDay(view) || finalResult(view)) return null
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  if (seat === null || view.access?.canAct === false) return null
  if (windows.length) {
    const window = windows[0]!
    return { kind: 'action', windowId: window.id, title: turnWindowTitle(window) }
  }
  if (view.day?.stage === 'poll' && view.day.speechTurn?.seat === seat) {
    return { kind: 'speech', title: '公聊发言' }
  }
  return null
}

export interface TaskOutcome {
  key: string
  title: string
  status: 'confirmed' | 'expired' | 'rejected' | 'uncertain'
  text: string
  reason?: string
  at: number | null
  actionKey?: string
  windowId?: string
  cursor?: number
  afterCursor?: number
}

function outcomeWindowTitle(window: RuleWindow): string {
  if (window.prompt?.trim()) return window.prompt.trim()
  if (window.intent === 'nomination-reason') return '说明提名理由'
  if (window.intent === 'nomination-response') return '回应提名'
  if (window.intent === 'nomination-turn') return '选择是否提名'
  if (window.intent === 'open-nominations') return '开启提名'
  if (ruleWindowInput(window) === 'guess') return '技能猜测'
  return '说书人待办'
}

/** 本席非投票待办的服务端结果：只收录已提交和超时未提交，点击与拒收尝试不写成成功。 */
export function nonVoteTaskOutcomes(view: TableView): TaskOutcome[] {
  const rule = ownRule(view)
  if (!rule) return []
  const out: TaskOutcome[] = []
  for (const { cursor, data } of rule.events) {
    if (data.type !== 'rule.choice') continue
    if (data.window.actor !== rule.viewer) continue
    if (data.window.intent === 'ballot-intent' || data.window.intent === 'ballot-confirm') continue
    const timedOut = data.candidateId === null && !data.text && !data.guesses
    const text = timedOut ? '超时未提交' : storyActionText(data, view)
    if (!text) continue
    out.push({
      key: `choice-${cursor}`,
      cursor, windowId: data.window.id,
      ...(!timedOut ? { actionKey: taskActionKey(data.guesses
        ? { type: 'rule.guess', windowId: data.window.id, guesses: data.guesses }
        : data.text ? { type: 'rule.speak', windowId: data.window.id, text: data.text }
          : { type: 'rule.choose', windowId: data.window.id, candidateId: data.candidateId! })! } : {}),
      title: outcomeWindowTitle(data.window),
      status: timedOut ? 'expired' : 'confirmed',
      text,
      ...(timedOut ? { reason: '超时或未提交' } : {}),
      at: data.at,
    })
  }
  return out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.key.localeCompare(b.key))
}

/** 成功项由原会话记录展示；只补异常，且仅以同窗同动作的后到权威记录消除不确定。 */
export function storyOutcomeExtras(view: TableView, attempts: readonly TaskOutcome[]): TaskOutcome[] {
  if (!ownRule(view)) return []
  const authority = nonVoteTaskOutcomes(view)
  const local = [...new Map(attempts.map(attempt => [attempt.key, attempt])).values()]
  return [...authority.filter(outcome => outcome.status === 'expired'), ...local.filter(attempt =>
    // 同一个过期窗口的服务端无提交事件和迟到回执只展示一条。
    !authority.some(outcome => (outcome.cursor ?? 0) > (attempt.afterCursor ?? 0) && (
      (attempt.status === 'uncertain' && outcome.status === 'confirmed' && attempt.actionKey !== undefined && outcome.actionKey === attempt.actionKey) ||
      (attempt.status === 'expired' && outcome.status === 'expired' && attempt.windowId !== undefined && outcome.windowId === attempt.windowId)
    )))].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
}

/** 规则窗口回执的展示文本；与公共规则描述一致，不依赖具体角色名做裁定。 */
export function ruleEventLine(event: RuleEvent, view: TableView): string {
  if (event.type === 'rule.choice') {
    const input = ruleWindowInput(event.window)
    const privateInput = ruleWindowVisibility(event.window) === 'private'
    const picked = event.window.candidates.find(item => item.id === event.candidateId)
    if (event.guesses) {
      const label = privateInput ? '私下猜测' : '公开猜测'
      return event.guesses.length
        ? `已提交${label}：${event.guesses.map((g: RuleGuess) => `${seatName(view, g.seat)}=${roleName(view, g.roleId)}`).join('、')}`
        : `已提交零组${label}`
    }
    if (typeof event.text === 'string' && event.text) return privateInput ? `已提交私下文本：${event.text}` : `已提交陈述：${event.text}`
    if (picked) {
      if (input === 'guess') return '已跳过猜测'
      if (event.window.intent === 'ballot-intent') return `已提交提前票：${voteCandidateLabel(picked)}（未计票）`
      if (event.window.intent === 'ballot-confirm') return `已确认有效票：${voteCandidateLabel(picked)}`
      if (event.window.intent === 'nomination-reason') return '已跳过提名理由陈述'
      if (event.window.intent === 'nomination-response') return '已跳过被提名者回应'
      if (event.window.intent === 'nomination-turn' && (picked.id === '跳过提名' || picked.label.startsWith('跳过'))) return '选择本轮不提名'
      return `已提交：${picked.label}`
    }
    if (input === 'speak' || event.window.intent === 'nomination-reason' || event.window.intent === 'nomination-response') {
      return privateInput ? '未提交私下文本（超时或无结果）' : '未提交陈述（超时或无结果）'
    }
    if (input === 'guess') return '未提交猜测（超时或无结果）'
    return '操作已超时'
  }
  if (event.type === 'rule.effect') {
    const d = fields(event.data)
    if (event.kind === 'phase') {
      const { phase, day } = d
      const name = phase === 'day' ? '白天' : phase === 'night' ? '夜晚' : null
      return name && typeof day === 'number' && day > 0 ? `第 ${day} 天 · ${name}` : name ?? '阶段推进'
    }
    if (event.kind === 'identity') return `身份更新：${typeof d.name === 'string' ? d.name : typeof d.roleId === 'string' ? roleName(view, d.roleId) : '已确认'}`
    if (event.kind === 'evil-bluffs' && Array.isArray(event.data)) {
      return `不在场角色：${event.data.filter(role => typeof role === 'string').map(role => roleName(view, role)).join('、')}`
    }
    if (event.kind === 'evil-team') {
      const details: string[] = []
      if (Array.isArray(d.demons)) details.push(`恶魔：${d.demons.map(seat => typeof seat === 'number' ? seatName(view, seat) : String(seat)).join('、')}`)
      if (Array.isArray(d.minions)) details.push(`爪牙：${d.minions.map(seat => typeof seat === 'number' ? seatName(view, seat) : String(seat)).join('、')}`)
      return details.length ? `邪恶阵营：${details.join('；')}` : '邪恶阵营信息'
    }
    if (event.kind === 'nomination-turn' && typeof d.actor === 'number') return `轮到 ${seatName(view, d.actor)} 提名`
    if (event.kind === 'nomination' && typeof d.actor === 'number' && typeof d.target === 'number') {
      return `${seatName(view, d.actor)} 提名 ${seatName(view, d.target)}`
    }
    if (event.kind === 'nomination-reason' && typeof d.actor === 'number' && typeof d.target === 'number') {
      return `${seatName(view, d.actor)} 陈述提名 ${seatName(view, d.target)} 的理由：${String(d.text ?? '')}`
    }
    if (event.kind === 'nomination-response' && typeof d.actor === 'number' && typeof d.target === 'number') {
      return `${seatName(view, d.target)} 回应 ${seatName(view, d.actor)} 的提名：${String(d.text ?? '')}`
    }
    if (event.kind === 'ballot-opened' && typeof d.player === 'number') return `开始对 ${seatName(view, d.player)} 投票`
    if (event.kind === 'ballot-sampling') {
      if (d.phase === 'buffer') return '回应结束，等待开始逐席计票'
      if (d.phase === 'sampling' && typeof d.currentSeat === 'number') return `正在计票：${seatName(view, d.currentSeat)}`
      if (d.phase === 'finished') return '逐席计票完成'
    }
    if (event.kind === 'ballot-intent') {
      const seat = typeof d.seat === 'number' ? d.seat : typeof d.actor === 'number' ? d.actor as number : undefined
      const target = typeof d.target === 'number' ? d.target as number : undefined
      if (seat !== undefined) return `${seatName(view, seat)} 公开提前票${target === undefined ? '' : `：对 ${seatName(view, target)}`} ${voteChoiceLabel(String(d.choice ?? ''))}（未计票）`
    }
    if (event.kind === 'ballot-confirm' || event.kind === 'ballot-confirmed') {
      const seat = typeof d.seat === 'number' ? d.seat : typeof d.actor === 'number' ? d.actor as number : undefined
      const target = typeof d.target === 'number' ? d.target as number : undefined
      if (seat !== undefined) {
        if (d.status === 'unsubmitted' || d.status === 'timeout' || d.choice === null) {
          return `${seatName(view, seat)}${target === undefined ? '' : ` 对 ${seatName(view, target)}`} 的提前票未计票（${d.status === 'unsubmitted' ? '未提交' : '到点无有效票'}）`
        }
        return `${seatName(view, seat)} 锁定${target === undefined ? '' : `对 ${seatName(view, target)}`}的有效票：${voteChoiceLabel(String(d.choice ?? ''))}`
      }
    }
    if (event.kind === 'ballot-result') {
      if (typeof d.player === 'number') return `${seatName(view, d.player)} 获得 ${String(d.votes)} 张赞成票`
      if (Array.isArray(d.yesVotes)) return `投票结果：${d.yesVotes.length} 张赞成票`
    }
    if (event.kind === 'game-over') {
      const winner = factionName(d.winner)
      return winner ? `对局结束：${winner}获胜` : '对局结束'
    }
    if (event.kind === 'game-stopped') {
      return isAdjudicationBlocked(event.data) ? '本局已中止 · 不计胜负' : '对局已强制结束'
    }
    if (event.kind === 'player-died' && typeof d.player === 'number') return `${seatName(view, d.player)} 死亡`
    if (event.kind === 'player-executed' && typeof d.player === 'number') return `${seatName(view, d.player)} 被处决`
    if (event.kind === 'player-revived' && typeof d.player === 'number') return `${seatName(view, d.player)} 复活`
    const detail = Object.values(d).map(v => typeof v === 'string' || typeof v === 'number' ? String(v) : '').filter(Boolean).join(' · ')
    return effectLabels[event.kind] ? `${effectLabels[event.kind]}${detail ? `：${detail}` : ''}` : ''
  }
  return ''
}

export function ownIdentity(view: TableView): { name: string; alignment?: string; ability?: string } | null {
  const materials = view.materials
  if (!materials) return null
  const identity = materials.identity ?? null
  if (identity) {
    const cards = materials.book.roleCards
    const card = cards.find(item => item.id === identity.roleId)
    const ability = identity.ability ?? card?.ability
    return { name: identity.name, ...(materials.perceivedAlignment ? { alignment: materials.perceivedAlignment } : {}), ...(ability ? { ability } : {}) }
  }
  return null
}

export function ownRoleId(view: TableView): string | null {
  return view.materials?.identity?.roleId ?? null
}

export function isLocalRoleKnown(view: TableView) {
  return Boolean(view.materials?.identity)
}

/** 公开剧本只来自服务端已授权的 materials.book；没有材料就不编造卡片。 */
export function publicRoles(view: TableView): readonly PublicRoleCard[] {
  return view.materials?.book.roleCards ?? []
}

export function roleCountsForStandard(seats: number): [number, number, number, number] | null {
  const table: Record<number, [number, number, number, number]> = {
    5: [3, 0, 1, 1], 6: [3, 1, 1, 1], 7: [5, 0, 1, 1], 8: [5, 1, 1, 1], 9: [5, 2, 1, 1],
    10: [7, 0, 2, 1], 11: [7, 1, 2, 1], 12: [7, 2, 2, 1], 13: [9, 0, 3, 1], 14: [9, 1, 3, 1], 15: [9, 2, 3, 1],
  }
  return table[seats] ?? null
}

export function isPublicSpeechAllowed(view: TableView): boolean {
  if (view.phase !== 'playing') return false
  if (view.access?.canChatPublic === false) return false
  if (view.day && (view.day.dayOpen === false || executedThisDay(view) || finalResult(view))) return false
  if (!view.day) return true
  if (view.day.stage === 'poll') {
    const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
    return seat !== null && view.day.speechTurn?.seat === seat
  }
  // 准备只影响阶段是否提前切换，不关闭会话，也不禁止本席继续发言。
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  return seat !== null && view.day.stage === 'free'
}

export function canSendPrivate(view: TableView): boolean {
  if (view.phase !== 'playing') return false
  if (view.access?.canChatPrivate === false) return false
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  if (seat === null) return false
  if (view.day && (view.day.dayOpen === false || executedThisDay(view) || finalResult(view))) return false
  if (!view.day) return true
  return view.day.stage === 'private'
}

/** 各座位私聊是独立会话入口；能否发送由服务端 authority 与当前阶段共同决定。 */
export function privatePeers(view: TableView): number[] {
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  if (seat === null) return []
  return view.members.filter(member => member.seat !== seat).map(member => member.seat)
}

/** 当前可准备阶段的可撤回状态；只读取服务端下发的准备事实和人数。 */
export interface StageReadiness {
  stage: 'private' | 'public'
  ready: boolean
  count: number
  total: number
  label: string
  nextLabel: string
}

export function stageReadiness(view: TableView): StageReadiness | null {
  if (view.phase !== 'playing' || !view.day) return null
  if (view.day.dayOpen === false || executedThisDay(view) || finalResult(view)) return null
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  if (seat === null || view.access?.canAct === false) return null
  const stage = view.day.stage
  if (stage !== 'private' && stage !== 'free') return null
  // 契约对未入席、旁观、非存活及不可准备阶段省略 selfReady；缺省时不提供准备按钮。
  if (typeof view.day.selfReady !== 'boolean') return null
  const privateStage = stage === 'private'
  const count = view.day.readyCount ?? 0
  return {
    stage: privateStage ? 'private' : 'public',
    ready: view.day.selfReady ?? false,
    count,
    total: view.day.readyTotal ?? view.members.length,
    label: privateStage ? '可以进公聊' : '可以进提名',
    nextLabel: privateStage ? '公聊' : '提名',
  }
}

/** 当前阶段的可读名称与权威截止时间；不把本地计时当作服务端阶段推进。 */
export interface PhaseClock {
  label: string
  deadline: number | null
  remainingMs: number | null
}

function gameEndedByRule(view: TableView): boolean {
  return (view.rule?.events ?? view.publicRule?.events ?? []).some(({ data }) =>
    data.type === 'rule.effect' && (data.kind === 'game-over' || data.kind === 'game-stopped'))
}

function phaseStageLabel(view: TableView): string {
  if (view.phase === 'lobby') return '等候开局'
  const final = finalResult(view)
  if (final) return final.result ? `${final.title} · ${final.result}` : final.title
  if (executedThisDay(view) || view.day?.dayOpen === false) return phaseName(view)
  const day = view.day
  if (day) {
    if (day.stage === 'private') return `第 ${day.day} 天 · 私聊`
    if (day.stage === 'poll') return `第 ${day.day} 天 · 公聊轮询`
    if (day.stage === 'free') return `第 ${day.day} 天 · 自由公聊`
    if (day.stage === 'nomination') return `第 ${day.day} 天 · 提名`
  }
  return phaseName(view)
}

/** 展开对话时仍要显示阶段与服务端下发的时间；不从票数、窗口有无或本地状态推断结束。 */
export function phaseClock(view: TableView, windows: readonly RuleWindow[], now = Date.now()): PhaseClock {
  const label = phaseStageLabel(view)
  if (view.phase !== 'playing' || view.day?.dayOpen === false || executedThisDay(view) || gameEndedByRule(view) || finalResult(view)) {
    return { label, deadline: null, remainingMs: null }
  }
  // 本席有具体操作窗口时，以该窗口的服务端截止为准；没有时才显示当天阶段截止。
  // 正式发言阶段的 ballot-intent 窗 expiresAt 是长有效期占位，不能冒充当前发言/投票倒计时。
  const directWindows = windows.filter(window => window.intent !== 'ballot-intent' && window.intent !== 'ballot-confirm')
  const ballotWindow = windows.find(window => window.intent === 'ballot-intent' || window.intent === 'ballot-confirm')
  const windowDeadlines = directWindows.map(window => window.expiresAt).filter(value => Number.isFinite(value) && value > 0)
  const sampling = ballotWindow ? voteSamplingPhase(view, windows) : null
  const samplingDeadline = ballotWindow && sampling === 'sampling' ? currentVoteDeadline(view, windows) : null
  const bufferStartsAt = ballotWindow && sampling === 'buffer'
    ? (liveNomination(view)?.sampling?.startsAt ?? ballotWindow.ballot?.samplingStartsAt ?? null)
    : null
  const ballotDeadline = samplingDeadline ?? (typeof bufferStartsAt === 'number' ? bufferStartsAt : null)
  const deadlines: number[] = ballotDeadline === null ? [] : [ballotDeadline]
  if (windowDeadlines.length) deadlines.push(...windowDeadlines)
  const day = view.day
  if (!windowDeadlines.length && ballotDeadline === null && day && day.dayOpen !== false) {
    if (day.stage === 'private') deadlines.push(day.publicStartsAt)
    else if (day.stage === 'poll') {
      if (day.speechTurn && Number.isFinite(day.speechTurn.deadline) && day.speechTurn.deadline > 0) deadlines.push(day.speechTurn.deadline)
      deadlines.push(day.discussionEndsAt)
    } else if (day.stage === 'free') deadlines.push(day.discussionEndsAt)
    else if (day.stage === 'nomination') deadlines.push(day.nominationsEndsAt)
  }
  const valid = deadlines.filter(value => Number.isFinite(value) && value > 0)
  if (!valid.length) return { label, deadline: null, remainingMs: null }
  const deadline = Math.min(...valid)
  return { label, deadline, remainingMs: Math.max(0, deadline - now) }
}

/** 本席当前真正可操作的规则窗口；缺少表决上下文时不隐藏本席的合法意向窗。 */
export function playerWindows(view: TableView): RuleWindow[] {
  if (view.phase === 'lobby' || view.phase === 'ended' || view.day?.dayOpen === false || executedThisDay(view) || gameEndedByRule(view)) return []
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  return (view.rule?.windows ?? [])
    .filter(item => typeof item.actor !== 'number' || item.actor === seat)
    .filter(item => !(item.intent === 'ballot-intent' && item.ballot?.state === 'finished'))
    .filter(item => !(item.intent === 'ballot-intent' && item.ballot?.state === undefined && item.ballot?.phase !== undefined && item.ballot.phase !== 'think'))
}

export function guessWindowChoices(window: RuleWindow) {
  return {
    seats: ruleWindowGuessGroups(window).seats,
    roles: ruleWindowGuessGroups(window).roles,
    skip: ruleWindowChoices(window),
    input: ruleWindowInput(window),
  }
}
