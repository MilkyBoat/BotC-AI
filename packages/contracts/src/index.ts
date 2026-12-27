export const protocolVersion = 1
export const seats = [1, 2, 3, 4, 5, 6] as const
export const phases = ['lobby', 'opening', 'discussion', 'decision', 'ended'] as const
export type Seat = typeof seats[number]
export type Phase = typeof phases[number]
export type Faction = 'guard' | 'disruptor'
export type Actor = Seat | 'moderator' | 'system'
export type Viewer = Exclude<Actor, 'system'>
export type ClueId = 'relay' | 'delivery'
export type Ballot = Seat | null
export type RoomId = string
export type RequestId = string
export type Cursor = number

export interface Scenario {
  id: string
  factions: Record<Seat, Faction>
  briefings: Record<Seat, string>
  clues: Record<ClueId, string>
}

export type Action =
  | { type: 'ready'; ready: boolean }
  | { type: 'start' }
  | { type: 'speech'; text: string }
  | { type: 'pass' }
  | { type: 'whisper.invite'; to: Seat }
  | { type: 'whisper.reply'; from: Seat; accept: boolean }
  | { type: 'whisper.leave'; peer: Seat }
  | { type: 'whisper.send'; to: Seat; text: string }
  | { type: 'moderate'; clue: ClueId | null }
  | { type: 'vote'; target: Ballot }
  | { type: 'tick' }

export interface Command {
  requestId: RequestId
  epoch: number
  action: Action
}

export interface Result {
  winner: Faction
  counts: Record<Seat, number>
  abstentions: number
  selected: Seat | null
  factions: Record<Seat, Faction>
}

export type RoomEvent =
  | { type: 'ready'; seat: Seat; ready: boolean }
  | { type: 'phase'; phase: Phase; deadline: number | null }
  | { type: 'briefing'; seat: Seat; faction: Faction; text: string }
  | { type: 'turn'; seat: Seat; deadline: number }
  | { type: 'speech'; seat: Seat; text: string }
  | { type: 'pass'; seat: Seat }
  | { type: 'whisper.invited'; from: Seat; to: Seat }
  | { type: 'whisper.replied'; from: Seat; to: Seat; accept: boolean }
  | { type: 'whisper.left'; seat: Seat; peer: Seat }
  | { type: 'whisper.message'; from: Seat; to: Seat; text: string }
  | { type: 'clue'; id: ClueId; text: string }
  | { type: 'control.changed'; seat: Seat; controller: Member['controller'] }
  | { type: 'vote.received'; seat: Seat; target: Ballot }
  | { type: 'result'; result: Result }

export type Audience = 'public' | readonly Seat[]
export interface StoredEvent { audience: Audience; data: RoomEvent }
export interface VisibleEvent { cursor: Cursor; data: RoomEvent }
export type Rejection =
  | 'INVALID_COMMAND' | 'INVALID_ACTOR' | 'STALE_CONTROL' | 'REQUEST_CONFLICT'
  | 'WRONG_PHASE' | 'NOT_ALLOWED' | 'EXPIRED' | 'NOT_READY' | 'ALREADY_DONE'
export interface AdjudicationRejection {
  issue: 'source' | 'ask_alone' | 'target' | 'expiration' | 'role' | 'audience' | 'win_last' | 'hook' | 'ownership' | 'missing_mark' | 'mode'
  | 'already_asked' | 'win_permission' | 'ability_required' | 'choice_required'
  operation?: number
}
export type Receipt =
  | { ok: true; requestId: RequestId; replayed: boolean }
  | { ok: false; requestId: RequestId; code: Rejection; adjudication?: AdjudicationRejection }
export interface Member { seat: Seat; name: string; controller: 'human' | 'ai' }
export interface Affordances {
  actions: Action['type'][]
  peers: Seat[]
  incomingInvites: Seat[]
  outgoingInvites: Seat[]
  connectedPeers: Seat[]
  ballotOptions: Seat[]
  clues: { id: ClueId; text: string }[]
}
export interface RoomView {
  roomId: RoomId
  phase: Phase
  members: readonly Member[]
  owner: Seat
  deadline: number | null
  turn: Seat | null
  viewer: Viewer
  epoch: number
  cursor: Cursor
  events: VisibleEvent[]
  affordances: Affordances
}

export function isSeat(value: unknown): value is Seat {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 6
}

const clueIds = new Set(['relay', 'delivery'])
const idPattern = /^[a-zA-Z0-9_-]{1,64}$/
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isChatText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 300
}

function hasOnly(value: object, ...keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}
function isAction(action: unknown): action is Action {
  if (!isRecord(action) || typeof action.type !== 'string') return false
  switch (action.type) {
    case 'start': case 'pass': case 'tick': return hasOnly(action, 'type')
    case 'ready': return hasOnly(action, 'type', 'ready') && typeof action.ready === 'boolean'
    case 'speech': return hasOnly(action, 'type', 'text') && isChatText(action.text)
    case 'whisper.invite': return hasOnly(action, 'type', 'to') && isSeat(action.to)
    case 'whisper.reply':
      return hasOnly(action, 'type', 'from', 'accept') && isSeat(action.from) && typeof action.accept === 'boolean'
    case 'whisper.leave': return hasOnly(action, 'type', 'peer') && isSeat(action.peer)
    case 'whisper.send':
      return hasOnly(action, 'type', 'to', 'text') && isSeat(action.to) && isChatText(action.text)
    case 'moderate':
      return hasOnly(action, 'type', 'clue') &&
        (action.clue === null || (typeof action.clue === 'string' && clueIds.has(action.clue)))
    case 'vote': return hasOnly(action, 'type', 'target') && (action.target === null || isSeat(action.target))
    default: return false
  }
}

export function parseCommand(value: unknown): Command | null {
  if (!isRecord(value) || !hasOnly(value, 'requestId', 'epoch', 'action') ||
      typeof value.requestId !== 'string' || !idPattern.test(value.requestId) ||
      typeof value.epoch !== 'number' || !Number.isSafeInteger(value.epoch) || value.epoch < 0 ||
      !isAction(value.action)) return null
  return { requestId: value.requestId, epoch: value.epoch, action: value.action }
}
