import { isChatText } from './index.ts'
import type { PublicHostStrategy, SeatMaterials } from './materials.ts'
import type { ScriptCatalogResponse } from './catalog.ts'
import type { RuleGuess, RuleView } from './rules.ts'
import { isRuleId, parseRuleCommand } from './rules.ts'

/** 公聊轮询单席上限：AI 20 秒，真人 120 秒。提名陈述与回应：AI 30 秒，真人 120 秒。 */
export const aiTurnDuration = 20_000
export const humanTurnDuration = 120_000
export const nominationSpeechDuration = 30_000
export const humanNominationSpeechDuration = 120_000
export function turnDuration(controller: 'human' | 'ai'): number {
  return controller === 'ai' ? aiTurnDuration : humanTurnDuration
}
export function nominationSpeechDurationFor(controller: 'human' | 'ai'): number {
  return controller === 'ai' ? nominationSpeechDuration : humanNominationSpeechDuration
}

export type TableAction =
  | { type: 'room.ready'; ready: boolean }
  | { type: 'room.start' }
  | { type: 'room.configure'; setup: RoomSetup }
  | { type: 'chat.public'; text: string }
  | { type: 'chat.private'; seat: number; text: string }
  /** 可撤回的阶段准备：私聊阶段 ready 表示可以进公聊，自由公聊阶段 ready 表示可以进提名。 */
  | { type: 'chat.ready'; stage: 'private' | 'public'; ready: boolean }
  | { type: 'speech.skip' }
  | { type: 'rule.choose'; windowId: string; candidateId: string }
  | { type: 'rule.speak'; windowId: string; text: string }
  | { type: 'rule.guess'; windowId: string; guesses: readonly RuleGuess[] }

export interface TableCommand {
  requestId: string
  epoch: number
  action: TableAction
}

export type ConfigureTableCommand = TableCommand & { action: Extract<TableAction, { type: 'room.configure' }> }

export type AgentConversationAction =
  | { type: 'chat.public' }
  | { type: 'speech.skip' }
  | { type: 'chat.ready'; stage: 'private' | 'public'; ready: boolean }
  | { type: 'chat.private'; seat: number }
  /** 仅为既有 Worker 类型兼容保留；房间不再发出，解析器也拒绝。 */
  | { type: 'chat.reply'; seat: number; accept?: boolean }

export interface AgentConversationOpportunity {
  id: string
  expiresAt: number
  actions: AgentConversationAction[]
}

export type AgentConversationCommandAction =
  | Extract<TableAction, { type: 'chat.public' | 'chat.private' | 'chat.ready' | 'speech.skip' }>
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

/** 开桌设置：剧本、游玩人数和由 AI 控制的席位；其余席位为真人席。 */
export interface RoomSetup {
  scriptId: string
  playerCount: number
  aiSeats: readonly number[]
}

export interface RoomSetupView extends RoomSetup {
  scriptName: string
  hostSeated: boolean
}

/** 房间命令的会话职责标识：由房间依据身份与职责校验管理权限。 */
export type TableSessionActor = { kind: 'seat'; seat: number } | { kind: 'host' } | { kind: 'spectator' }

export interface CreateRoomRequest {
  name: string
  /** 默认 true；false 时房主不入席，只保留管理与开局权限，对局内容只读公开投影。 */
  hostSeated?: boolean
  /** 默认使用服务端默认剧本与人数；提供时按目录校验并创建对应席位配置。 */
  setup?: RoomSetup
}

export interface JoinRoomRequest {
  name: string
  /** 默认 player；spectator 不占座位，任意阶段可加入，只读公开投影。 */
  role?: 'player' | 'spectator'
}

export interface TableSpectator {
  id: string
  name: string
  host: boolean
}

/** 规则流通道：全局规则事件只包含公开项，本席秘密与裁定资料不进入。 */
export interface TableRuleStream {
  viewer: number | 'public'
  cursor: number
  events: RuleView['events']
}

/** 房间公开事件时间线（确认后的公开事件），供旁观者、未入席房主和整桌回看。 */
export type TableTimelineEvent = TableEvent

export interface TableAccess {
  role: 'host' | 'player' | 'spectator'
  /** 入席时为席位号；未入席房主和旁观者为 null。 */
  seat: number | null
  name: string
  isHost: boolean
  canConfigure: boolean
  canStart: boolean
  canReady: boolean
  canChatPublic: boolean
  canChatPrivate: boolean
  canAct: boolean
}

export interface ReceiptMessage {
  ok: boolean
  requestId?: string
  replayed?: boolean
  code?: string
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
  /** 当前可准备阶段（私聊或自由公聊）的已准备人数；只公开数量，不披露席位。 */
  readyCount?: number
  /** 当前可准备阶段的公开存活人数；只公开数量，不披露席位。 */
  readyTotal?: number
  /** 本席在当前阶段是否已准备；未入席、旁观者、非存活及不可准备阶段省略。 */
  selfReady?: boolean
  /** 进入提名后是提名流程截止；此前与开日讨论总截止一致。 */
  nominationsEndsAt: number
  /** 本日仍可提名的席位，包含当前正在作答的席位。 */
  remainingNominators: number[]
  /** 已有待处决人选；与剩余提名席位分开，空位表示当前没有确定人选。 */
  pendingExecution: number | null
  /** 引擎结算：当天是否仍开放白天操作。已实际处决（含未致死）或已入夜后为 false。 */
  dayOpen?: boolean
  /** 引擎结算：当天实际处决的席位；尚未处决为 null。 */
  executedPlayer?: number | null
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
  /** 兼容字段：入席时为席位号；未入席房主和旁观者为 0，请优先读取 access.seat。 */
  viewer: number
  host: number | null
  hostName?: string
  epoch: number
  members: TableMember[]
  /** 旁观者不占游玩席位；未入席房主也列在这里。 */
  spectators?: TableSpectator[]
  roleNames?: Readonly<Record<string, string>>
  /** 当前会话的职责与操作权限；服务端始终按真实会话校验。 */
  access?: TableAccess
  /** 当前房间的开桌设置（存在已配置设置时给出）。 */
  setup?: RoomSetupView
  /** 当前房间公开规则流（已投影的公开规则事件）；未入席房主与旁观者用此字段阅读公开进展。 */
  publicRule?: Pick<RuleView, 'cursor' | 'events'>
  /** 本席获授权的公开规则和感知身份；未入席房主与旁观者只拿公开角色卡。 */
  materials?: SeatMaterials
  rule: RuleView | null
  day?: DayStatus
  agentConversation?: AgentConversationOpportunity
  /** 当前会话按受众投影后的房间事件，不含他席私聊。 */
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

export function parseRoomSetup(value: unknown): RoomSetup | null {
  if (!isRecord(value) || !hasOnly(value, 'scriptId', 'playerCount', 'aiSeats')) return null
  const { scriptId, playerCount, aiSeats } = value
  if (typeof scriptId !== 'string' || !scriptId.trim() || scriptId.length > 256) return null
  if (typeof playerCount !== 'number' || !Number.isSafeInteger(playerCount) || playerCount < 5 || playerCount > 15) return null
  if (!Array.isArray(aiSeats) || aiSeats.length > playerCount ||
      aiSeats.some(seat => !isSeat(seat) || seat > playerCount) || new Set(aiSeats).size !== aiSeats.length) return null
  return { scriptId: scriptId.trim(), playerCount, aiSeats: [...aiSeats as number[]].sort((a, b) => a - b) }
}

export function parseCreateRoomRequest(value: unknown): CreateRoomRequest | null {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 24) return null
  if (Object.keys(value).some(key => !['name', 'hostSeated', 'setup'].includes(key))) return null
  if (value.hostSeated !== undefined && typeof value.hostSeated !== 'boolean') return null
  const setup = value.setup === undefined ? undefined : parseRoomSetup(value.setup)
  if (value.setup !== undefined && !setup) return null
  return {
    name: value.name.trim(),
    ...(value.hostSeated === undefined ? {} : { hostSeated: value.hostSeated }),
    ...(setup ? { setup } : {}),
  }
}

export function parseJoinRoomRequest(value: unknown): JoinRoomRequest | null {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 24) return null
  if (Object.keys(value).some(key => !['name', 'role'].includes(key))) return null
  if (value.role !== undefined && value.role !== 'player' && value.role !== 'spectator') return null
  return { name: value.name.trim(), ...(value.role === undefined ? {} : { role: value.role }) }
}

export type { ScriptCatalogResponse }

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
    case 'room.configure': {
      if (!hasOnly(action, 'type', 'setup')) break
      const setup = parseRoomSetup(action.setup)
      if (setup) return { requestId, epoch, action: { type, setup } }
      break
    }
    case 'chat.public':
      if (hasOnly(action, 'type', 'text') && isChatText(text))
        return { requestId, epoch, action: { type, text: text.trim() } }
      break
    case 'chat.private':
      if (hasOnly(action, 'type', 'seat', 'text') && isSeat(seat) && isChatText(text))
        return { requestId, epoch, action: { type, seat, text: text.trim() } }
      break
    case 'chat.ready':
      if (hasOnly(action, 'type', 'stage', 'ready') &&
          (action.stage === 'private' || action.stage === 'public') && typeof ready === 'boolean')
        return { requestId, epoch, action: { type, stage: action.stage, ready } }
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
  if (action.type !== 'chat.public' && action.type !== 'speech.skip' && action.type !== 'chat.ready' &&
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
