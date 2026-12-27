import { isChatText } from './index.ts'
import type { SeatMaterials } from './materials.ts'
import type { RuleView } from './rules.ts'
import { isRuleId, parseRuleCommand } from './rules.ts'

export type TableAction =
  | { type: 'room.ready'; ready: boolean }
  | { type: 'room.start' }
  | { type: 'chat.public'; text: string }
  | { type: 'chat.invite'; seat: number }
  | { type: 'chat.leave'; seat: number }
  | { type: 'chat.reply'; seat: number; accept: boolean }
  | { type: 'chat.private'; seat: number; text: string }
  | { type: 'rule.choose'; windowId: string; candidateId: string }

export interface TableCommand {
  requestId: string
  epoch: number
  action: TableAction
}

export type AgentConversationAction =
  | { type: 'chat.public' }
  | { type: 'chat.invite' | 'chat.reply' | 'chat.private'; seat: number }

export interface AgentConversationOpportunity {
  id: string
  expiresAt: number
  actions: AgentConversationAction[]
}

export interface AgentConversationCommand {
  requestId: string
  epoch: number
  opportunityId: string
  action: Extract<TableAction, { type: AgentConversationAction['type'] }>
}

export interface TableMember {
  seat: number
  name: string
  controller: 'human' | 'ai'
  ready: boolean
  privateChatAvailable?: boolean
}

export type TableEvent = { from: number; at: number } & (
  | { kind: 'chat.public'; text: string }
  | { kind: 'chat.invite' | 'chat.leave'; to: number }
  | { kind: 'chat.reply'; to: number; accept: boolean }
  | { kind: 'chat.private'; to: number; text: string }
)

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
  agentConversation?: AgentConversationOpportunity
  events: TableEvent[]
  privateChat: {
    incomingInvites: number[]
    outgoingInvites: number[]
    connectedPeers: number[]
  }
}

export interface PublicHostView {
  roomId: string
  title: string
  phase: TableView['phase']
  members: TableMember[]
  rule: Pick<RuleView, 'cursor' | 'events'>
  messages: Extract<TableEvent, { kind: 'chat.public' }>[]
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
  const { type, seat, text, ready, accept } = action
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
    case 'chat.invite':
    case 'chat.leave':
      if (hasOnly(action, 'type', 'seat') && isSeat(seat))
        return { requestId, epoch, action: { type, seat } }
      break
    case 'chat.reply':
      if (hasOnly(action, 'type', 'seat', 'accept') && isSeat(seat) && typeof accept === 'boolean')
        return { requestId, epoch, action: { type, seat, accept } }
      break
    case 'chat.private':
      if (hasOnly(action, 'type', 'seat', 'text') && isSeat(seat) && isChatText(text))
        return { requestId, epoch, action: { type, seat, text: text.trim() } }
      break
    case 'rule.choose': {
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
  if (action.type !== 'chat.public' && action?.type !== 'chat.invite' &&
      action?.type !== 'chat.reply' && action?.type !== 'chat.private') return null
  return { requestId: command.requestId, epoch: command.epoch, opportunityId: value.opportunityId, action }
}
