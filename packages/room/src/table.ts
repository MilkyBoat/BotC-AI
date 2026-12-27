import { randomUUID } from 'node:crypto'
import type { Receipt, Rejection } from '../../contracts/src/index.ts'
import { parseRuleCommand } from '../../contracts/src/rules.ts'
import { parseAgentConversationCommand, parseTableCommand } from '../../contracts/src/table.ts'
import type {
  AgentConversationAction, AgentConversationOpportunity, PublicHostView, TableAction, TableEvent, TableMember, TableView,
} from '../../contracts/src/table.ts'
import type { RuleMatch } from '../../engine/src/rule-match.ts'
import { projectEvents } from '../../visibility/src/events.ts'

export interface TableProfile {
  title: string
  roleNames?: Readonly<Record<string, string>>
  seats: readonly number[]
  start(now: number): Pick<RuleMatch<never>, 'dispatch' | 'view' | 'publicView' | 'nextDeadline' | 'grimoireSnapshot' | 'stop'> | null
}

type ChatState = { invitedBy: number } | { active: true }
type ChatAction = Extract<TableAction, { seat: number }>
type StoredEvent = { audience: 'public' | readonly number[]; data: TableEvent }
type PendingConversation = { phase: number; opportunity: AgentConversationOpportunity }

const conversationDuration = 45_000

function peerKey(seat: number, peer: number): string {
  return seat < peer ? `${seat}:${peer}` : `${peer}:${seat}`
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
  #tickId = 0
  #externalAi: boolean
  #conversations = new Map<number, PendingConversation>()
  #publicSpeakerIndex = 0
  #stopped = false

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
  get deadline(): number | null { return this.#match?.nextDeadline ?? null }
  get phase(): TableView['phase'] { return this.#stopped ? 'ended' : this.playing ? 'playing' : 'lobby' }

  forceEnd(now: number): boolean {
    if (this.#stopped) return true
    if (!this.#match?.stop(now)) return false
    this.#stopped = true
    this.#conversations.clear()
    return true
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
    const deadline = this.deadline
    return deadline !== null && now >= deadline && this.#match!.dispatch('system', {
      requestId: `table-clock-${++this.#tickId}`, epoch: 0, action: { type: 'tick' },
    }, now).ok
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
    if (this.#stopped) return reject('WRONG_PHASE')
    if (action.type === 'rule.choose') {
      if (!this.#match) return reject('WRONG_PHASE')
      const receipt = this.#match.dispatch(seat, { ...command, action }, now)
      if (!receipt.ok) return receipt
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
    if (!this.#match) return reject('WRONG_PHASE')
    if (epoch !== this.#match.view(seat, now).epoch) return reject('STALE_CONTROL')
    const key = `${seat}:${epoch}:${requestId}`
    const payload = JSON.stringify({ opportunityId, action })
    const previous = this.#accepted.get(key)
    if (previous !== undefined) {
      return previous === payload ? { ok: true, requestId, replayed: true } : reject('REQUEST_CONFLICT')
    }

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
    return {
      roomId: this.id,
      title: this.#profile.title,
      phase: this.phase,
      members: [...this.#members.values()].map(member => ({ ...member })),
      rule: this.#match?.publicView(now) ?? { cursor: 0, events: [] },
      messages: this.#events.flatMap(({ audience, data }) =>
        audience === 'public' && data.kind === 'chat.public' ? [{ ...data }] : []),
    }
  }

  adjudicatorView(now: number) {
    const view = this.#match?.view('moderator', now) ?? null
    if (view && !view.windows.some(window => window.adjudication)) delete view.grimoire
    return view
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
    return this.#match.dispatch('moderator', command, now)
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
      return null
    }
    if (!this.playing) return 'WRONG_PHASE'
    if (action.type === 'chat.public') {
      this.#events.push({ audience: 'public', data: { kind: action.type, from: seat, at: now, text: action.text } })
      if (member.controller === 'human') this.#offerPublicConversation(seat, now)
      return null
    }
    const withAi = this.#externalAi && member.controller === 'human' && this.isAiSeat(action.seat)
    const phase = withAi ? this.#conversationPhase(now) : null
    if (withAi && phase === null && action.type !== 'chat.leave') return 'WRONG_PHASE'
    const rejection = this.#privateCommand(seat, action, now)
    if (rejection || phase === null) return rejection
    if (action.type === 'chat.invite') {
      this.#offerConversation(action.seat, phase, [{ type: 'chat.reply', seat }], now)
    } else if (action.type === 'chat.private' || (action.type === 'chat.reply' && action.accept)) {
      this.#offerConversation(action.seat, phase, [{ type: 'chat.private', seat }], now)
    }
    return null
  }

  #conversationPhase(now: number): number | null {
    const latest = this.#match?.publicView(now).events.findLast(({ data }) =>
      data.type === 'rule.effect' && ['phase', 'day-start', 'night-start', 'game-over', 'game-stopped'].includes(data.kind))
    if (!latest || latest.data.type !== 'rule.effect') return null
    const { kind, data } = latest.data
    if (kind === 'day-start') return latest.cursor
    if (kind !== 'phase' || !data || typeof data !== 'object' || !('phase' in data)) return null
    const phase = data.phase
    return phase === 'day' || phase === 'opening' || phase === 'discussion' ? latest.cursor : null
  }

  #offerConversation(seat: number, phase: number, actions: AgentConversationAction[], now: number) {
    this.#conversations.set(seat, {
      phase,
      opportunity: { id: randomUUID(), expiresAt: now + conversationDuration, actions },
    })
  }

  #conversation(seat: number, now: number, phase = this.#conversationPhase(now)): AgentConversationOpportunity | undefined {
    const pending = this.#conversations.get(seat)
    if (!this.#externalAi || !pending || pending.phase !== phase || now >= pending.opportunity.expiresAt) return
    const actions = pending.opportunity.actions.filter(action => {
      if (action.type === 'chat.public') return true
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
    const seats = this.aiSeats
    for (let offset = 0; offset < seats.length; offset++) {
      const index = (this.#publicSpeakerIndex + offset) % seats.length
      const seat = seats[index]!
      if (this.#conversation(seat, now, phase)?.actions.some(action => action.type !== 'chat.public' && action.type !== 'chat.invite')) {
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
        this.#chats.set(pair, { invitedBy: seat })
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

  view(seat: number, now: number): TableView {
    if (!this.#members.has(seat)) throw new Error('该席位不属于此房间')
    const rule = this.#match?.view(seat, now) ?? null
    const privateChat: TableView['privateChat'] = { incomingInvites: [], outgoingInvites: [], connectedPeers: [] }
    for (const peer of this.#profile.seats) {
      const chat = this.#chats.get(peerKey(seat, peer))
      if (!chat) continue
      if ('active' in chat) privateChat.connectedPeers.push(peer)
      else if (chat.invitedBy === seat) privateChat.outgoingInvites.push(peer)
      else privateChat.incomingInvites.push(peer)
    }
    const aiChatAvailable = this.#externalAi && this.#conversationPhase(now) !== null
    return {
      roomId: this.id, title: this.#profile.title, seatLimit: this.#profile.seats.length,
      phase: this.phase, viewer: seat, host: this.host, epoch: rule?.epoch ?? 0,
      ...(this.#profile.roleNames ? { roleNames: this.#profile.roleNames } : {}),
      members: this.#profile.seats.flatMap(id => {
        const member = this.#members.get(id)
        if (!member) return []
        return [{ ...member, ...(member.controller === 'ai' && aiChatAvailable ? { privateChatAvailable: true } : {}) }]
      }),
      rule, events: projectEvents(this.#events, seat).events.map(event => event.data), privateChat,
    }
  }
}
