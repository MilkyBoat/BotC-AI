import type { Cursor, RequestId } from './index.ts'

export type RuleViewer = number | 'moderator'
export type RuleActor = RuleViewer | 'system'
export type RuleAudience = 'public' | readonly RuleViewer[]

export interface RuleCandidate {
  id: string
  label: string
}

export interface RuleWindow {
  id: string
  actor: RuleViewer
  expiresAt: number
  candidates: readonly RuleCandidate[]
}

export type RuleAction =
  | { type: 'rule.choose'; windowId: string; candidateId: string }
  | { type: 'tick' }

export interface RuleCommand {
  requestId: RequestId
  epoch: number
  action: RuleAction
}

type Json = null | boolean | number | string | readonly Json[] | { readonly [name: string]: Json }

export interface RuleEffectEvent {
  type: 'rule.effect'
  kind: string
  data: Json
}

export type RuleEvent = RuleEffectEvent | {
  type: 'rule.choice'
  window: RuleWindow
  candidateId: string | null
  at: number
}

export interface RuleView {
  viewer: RuleViewer
  epoch: number
  windows: RuleWindow[]
  cursor: Cursor
  events: { cursor: Cursor; data: RuleEvent }[]
}

const requestIdPattern = /^[A-Za-z0-9_-]{1,64}$/

export function isRuleId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value === value.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnly(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

export function parseRuleCommand(value: unknown): RuleCommand | null {
  if (!isRecord(value) || !hasOnly(value, 'requestId', 'epoch', 'action') ||
      typeof value.requestId !== 'string' || !requestIdPattern.test(value.requestId) ||
      typeof value.epoch !== 'number' || !Number.isSafeInteger(value.epoch) || value.epoch < 0 ||
      !isRecord(value.action)) return null

  const { requestId, epoch, action } = value
  if (action.type === 'tick' && hasOnly(action, 'type')) {
    return { requestId, epoch, action: { type: 'tick' } }
  }
  if (action.type === 'rule.choose' && hasOnly(action, 'type', 'windowId', 'candidateId') &&
      isRuleId(action.windowId) && isRuleId(action.candidateId)) {
    return { requestId, epoch, action: { type: 'rule.choose', windowId: action.windowId, candidateId: action.candidateId } }
  }
  return null
}
