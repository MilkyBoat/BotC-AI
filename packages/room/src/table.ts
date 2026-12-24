import type { Receipt, Rejection } from '../../contracts/src/index.ts'
import { parseRuleCommand } from '../../contracts/src/rules.ts'
import { parseTableCommand } from '../../contracts/src/table.ts'
import type { TableAction, TableEvent, TableMember, TableView } from '../../contracts/src/table.ts'
import type { RuleMatch } from '../../engine/src/rule-match.ts'
import { projectEvents } from '../../visibility/src/events.ts'

export interface TableProfile {
  title: string
  seats: readonly number[]
  start(now: number): Pick<RuleMatch<never>, 'dispatch' | 'view' | 'nextDeadline'> | null
}

type ChatState = { invitedBy: number } | { active: true }
type ChatAction = Extract<TableAction, { seat: number }>
type StoredEvent = { audience: 'public' | readonly number[]; data: TableEvent }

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

  constructor(id: string, name: string, profile: TableProfile) {
    if (profile.seats.length === 0 || new Set(profile.seats).size !== profile.seats.length ||
        !profile.seats.every(seat => Number.isSafeInteger(seat) && seat > 0)) {
      throw new Error('房间配置必须提供互不重复的正整数席位')
    }
    this.id = id
    this.host = profile.seats[0]!
    this.#profile = profile
    this.join(name)
  }

  get playing(): boolean { return this.#match !== null }
  get deadline(): number | null { return this.#match?.nextDeadline ?? null }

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

  adjudicatorView(now: number) {
    const view = this.#match?.view('moderator', now) ?? null
    if (view && !view.windows.some(window => window.adjudication)) delete view.grimoire
    return view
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
      return null
    }
    return this.#privateCommand(seat, action, now)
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
    return {
      roomId: this.id, title: this.#profile.title, seatLimit: this.#profile.seats.length,
      phase: this.playing ? 'playing' : 'lobby', viewer: seat, host: this.host, epoch: rule?.epoch ?? 0,
      members: this.#profile.seats.flatMap(id => {
        const member = this.#members.get(id)
        return member ? [{ ...member }] : []
      }),
      rule, events: projectEvents(this.#events, seat).events.map(event => event.data), privateChat,
    }
  }
}
