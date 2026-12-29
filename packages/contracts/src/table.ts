import { isChatText } from './index.ts'
import type { PublicHostStrategy, SeatMaterials } from './materials.ts'
import type { RuleGuess, RuleView } from './rules.ts'
import { isRuleId, parseRuleCommand } from './rules.ts'

/** 公聊轮询单席上限：AI 20 秒，真人 120 秒；提名陈述与回应另按规则窗口各 30 秒。 */
export const aiTurnDuration = 20_000
export const humanTurnDuration = 120_000
export const nominationSpeechDuration = 30_000
export function turnDuration(controller: 'human' | 'ai'): number {
  return controller === 'ai' ? aiTurnDuration : humanTurnDuration
}

export type TableAction =
  | { type: 'room.ready'; ready: boolean }
  | { type: 'room.start' }
  | { type: 'chat.public'; text: string }
  | { type: 'chat.private'; seat: number; text: string }
  | { type: 'chat.end'; stage: 'private' | 'public' }
  | { type: 'speech.skip' }
  | { type: 'rule.choose'; windowId: string; candidateId: string }
  | { type: 'rule.speak'; windowId: string; text: string }
  | { type: 'rule.guess'; windowId: string; guesses: readonly RuleGuess[] }

export interface TableCommand {
  requestId: string
  epoch: number
  action: TableAction
}

export type AgentConversationAction =
  | { type: 'chat.public' }
  | { type: 'speech.skip' }
  | { type: 'chat.end'; stage: 'private' | 'public' }
  | { type: 'chat.private'; seat: number }
  /** 仅为既有 Worker 类型兼容保留；房间不再发出，解析器也拒绝。 */
  | { type: 'chat.reply'; seat: number; accept?: boolean }

export interface AgentConversationOpportunity {
  id: string
  expiresAt: number
  actions: AgentConversationAction[]
}

export type AgentConversationCommandAction =
  | Extract<TableAction, { type: 'chat.public' | 'chat.private' | 'chat.end' | 'speech.skip' }>
  | { type: 'chat.reply'; seat: number; accept?: boolean }

export interface AgentConversationCommand {
  requestId: string
  epoch: number
  opportunityId: string
  action: AgentConversationCommandAction
}

/** 玩家 Worker 专用：告诉房间/规则本席指定窗口没有提交，不代替本人选择或投票。 */
export interface NoSubmissionCommand {
  requestId: string
  epoch: number
  windowId: string
}

export interface TableMember {
  seat: number
  name: string
  controller: 'human' | 'ai'
  ready: boolean
}

export interface DayStatus {
  day: number
  /** private：开日直达私聊；poll：公聊轮询；free：公聊自由发言；nomination：提名。 */
  stage: 'private' | 'poll' | 'free' | 'nomination'
  /** 开日讨论的共用起算点：到 publicStartsAt 自动进入公聊，到 discussionEndsAt 自动进入提名。 */
  publicStartsAt: number
  discussionEndsAt: number
  /** 公聊轮询阶段当前席位及个人发言截止；不重起开日共用计时。 */
  speechTurn?: { seat: number; deadline: number }
  /** 本阶段已明确结束的席位；公私阶段分开记录、不相互继承。 */
  privateEnded?: number[]
  publicEnded?: number[]
  /** 当前阶段已结束名单（UI/兼容展示）。 */
  passed?: number[]
  /** 进入提名后是提名流程截止；此前与开日讨论总截止一致。 */
  nominationsEndsAt: number
  /** 本日仍可提名的席位，包含当前正在作答的席位。 */
  remainingNominators: number[]
  /** 已有待处决人选；与剩余提名席位分开，空位表示当前没有确定人选。 */
  pendingExecution: number | null
}

export type TableEvent =
  | { from: number; at: number } & (
      | { kind: 'chat.public'; text: string }
      | { kind: 'chat.private'; to: number; text: string }
    )
  | { at: number } & (
      | { kind: 'speech.turn'; day: number; seat: number; deadline: number }
      | { kind: 'speech.done'; day: number; seat: number }
      | { kind: 'speech.skip'; day: number; seat: number }
      | { kind: 'speech.timeout'; day: number; seat: number }
      | { kind: 'speech.unsubmitted'; day: number; seat: number }
      | { kind: 'chat.end'; day: number; seat: number; stage: 'private' | 'public' }
      | { kind: 'day.private'; day: number; deadline: number; publicStartsAt: number }
      | { kind: 'day.poll'; day: number; deadline: number }
      | { kind: 'day.free'; day: number; deadline: number }
      | { kind: 'day.nomination'; day: number; deadline: number }
      | { kind: 'nomination.skip'; day: number; seat: number }
      | { kind: 'nomination.timeout'; day: number; seat: number }
      | { kind: 'nomination.unsubmitted'; day: number; seat: number; phase: 'nomination' | 'reason' | 'response' }
      | { kind: 'host.speech'; text: string }
    )

export type PublicHostAction = { type: 'host.speak'; text: string }
export interface PublicHostCommand {
  requestId: string
  action: PublicHostAction
}

export interface TableView {
  roomId: string
  title: string
  seatLimit: number
  phase: 'lobby' | 'playing' | 'ended'
  viewer: number
  host: number
  epoch: number
  members: TableMember[]
  roleNames?: Readonly<Record<string, string>>
  /** 本席获授权的公开规则和感知身份；不是真实阵容。 */
  materials?: SeatMaterials
  rule: RuleView | null
  day?: DayStatus
  agentConversation?: AgentConversationOpportunity
  events: TableEvent[]
}

export interface PublicHostView {
  roomId: string
  title: string
  phase: TableView['phase']
  members: TableMember[]
  rule: Pick<RuleView, 'cursor' | 'events'>
  day?: DayStatus
  messages: Extract<TableEvent, { kind: 'chat.public' }>[]
  hostSpeech: Extract<TableEvent, { kind: 'host.speech' }>[]
  /** 仅公开主持：按规则版本下发的公开发言策略，不含玩家或私密裁定策略。 */
  strategy?: PublicHostStrategy
}

export interface TableErrorResponse {
  code: string
  message: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnly(record: Record<string, unknown>, ...fields: string[]): boolean {
  return Object.keys(record).length === fields.length && fields.every(field => Object.hasOwn(record, field))
}

function isSeat(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function parseTableCommand(value: unknown): TableCommand | null {
  if (!isRecord(value) || !hasOnly(value, 'requestId', 'epoch', 'action') ||
      typeof value.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.requestId) ||
      typeof value.epoch !== 'number' || !Number.isSafeInteger(value.epoch) || value.epoch < 0 ||
      !isRecord(value.action)) return null

  const { requestId, epoch, action } = value
  const { type, seat, text, ready } = action
  switch (type) {
    case 'room.ready':
      if (hasOnly(action, 'type', 'ready') && typeof ready === 'boolean')
        return { requestId, epoch, action: { type, ready } }
      break
    case 'room.start':
      if (hasOnly(action, 'type')) return { requestId, epoch, action: { type } }
      break
    case 'chat.public':
      if (hasOnly(action, 'type', 'text') && isChatText(text))
        return { requestId, epoch, action: { type, text: text.trim() } }
      break
    case 'chat.private':
      if (hasOnly(action, 'type', 'seat', 'text') && isSeat(seat) && isChatText(text))
        return { requestId, epoch, action: { type, seat, text: text.trim() } }
      break
    case 'chat.end':
      if (hasOnly(action, 'type', 'stage') && (action.stage === 'private' || action.stage === 'public'))
        return { requestId, epoch, action: { type, stage: action.stage } }
      break
    case 'speech.skip':
      if (hasOnly(action, 'type')) return { requestId, epoch, action: { type } }
      break
    case 'rule.choose':
    case 'rule.speak':
    case 'rule.guess': {
      const rule = parseRuleCommand(value)
      if (rule?.action.type === type) return { ...rule, action: rule.action }
      break
    }
  }
  return null
}

export function parseAgentConversationCommand(value: unknown): AgentConversationCommand | null {
  if (!isRecord(value) || !hasOnly(value, 'requestId', 'epoch', 'opportunityId', 'action') ||
      !isRuleId(value.opportunityId)) return null

  const command = parseTableCommand({ requestId: value.requestId, epoch: value.epoch, action: value.action })
  if (!command) return null
  const { action } = command
  if (action.type !== 'chat.public' && action.type !== 'speech.skip' && action.type !== 'chat.end' &&
      action.type !== 'chat.private') return null
  return { requestId: command.requestId, epoch: command.epoch, opportunityId: value.opportunityId, action }
}

export function parseNoSubmissionCommand(value: unknown): NoSubmissionCommand | null {
  if (!isRecord(value) || !hasOnly(value, 'requestId', 'epoch', 'windowId') ||
      typeof value.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.requestId) ||
      typeof value.epoch !== 'number' || !Number.isSafeInteger(value.epoch) || value.epoch < 0 ||
      !isRuleId(value.windowId)) return null
  return { requestId: value.requestId, epoch: value.epoch, windowId: value.windowId }
}

export function parsePublicHostCommand(value: unknown): PublicHostCommand | null {
  if (!isRecord(value) || !hasOnly(value, 'requestId', 'action') ||
      typeof value.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.requestId) ||
      !isRecord(value.action)) return null
  const { type, text } = value.action
  if (type === 'host.speak' && hasOnly(value.action, 'type', 'text') && isChatText(text)) {
    return { requestId: value.requestId, action: { type, text: text.trim() } }
  }
  return null
}
