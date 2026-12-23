import { isSeat, parseCommand, seats } from '../../contracts/src/index.ts'
import type {
  Action, Actor, Affordances, Audience, Ballot, ClueId, Command, Member, Phase,
  Receipt, Rejection, Result, RoomEvent, RoomView, Scenario, Seat, StoredEvent, Viewer,
} from '../../contracts/src/index.ts'
import { projectEvents } from '../../visibility/src/events.ts'

interface RoomConfig {
  roomId: string
  owner: Seat
  members: readonly Member[]
  scenario: Scenario
  timing?: { opening: number; discussion: number; decision: number }
}
type PhaseWithDeadline = 'opening' | 'discussion' | 'decision'
const defaultTiming = { opening: 45_000, discussion: 240_000, decision: 60_000 }
const clueIds: ClueId[] = ['relay', 'delivery']
const isViewer = (actor: Actor): actor is Viewer => actor === 'moderator' || isSeat(actor)
const pair = (a: Seat, b: Seat) => a < b ? `${a}:${b}` : `${b}:${a}`
const directed = (a: Seat, b: Seat) => `${a}:${b}`
const seatCounts = (): Record<Seat, number> => ({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 })

export function tally(scenario: Scenario, votes: ReadonlyMap<Seat, Ballot>): Result {
  const counts = seatCounts()
  let abstentions = 0
  for (const seat of seats) {
    const vote = votes.get(seat)
    if (isSeat(vote) && vote !== seat) counts[vote]++
    else abstentions++
  }
  const max = Math.max(...Object.values(counts))
  const highest = seats.filter(seat => counts[seat] === max)
  const selected = max > 0 && highest.length === 1 ? (highest[0] ?? null) : null
  return {
    counts, abstentions, selected,
    winner: selected !== null && scenario.factions[selected] === 'disruptor' ? 'guard' : 'disruptor',
    factions: { ...scenario.factions },
  }
}

/** Domain object owned by a trusted, serialized room process. Browser input never supplies the actor or clock. */
export class Room {
  #roomId: string
  #owner: Seat
  #members: Member[]
  #scenario: Scenario
  #timing: Record<PhaseWithDeadline, number>
  #phase: Phase = 'lobby'
  #deadline: number | null = null
  #turn: Seat | null = null
  #events: StoredEvent[] = []
  #ready = new Set<Seat>()
  #votes = new Map<Seat, Ballot>()
  #invites = new Set<string>()
  #chats = new Set<string>()
  #moderated = false
  #epochs = new Map<Actor, number>()
  #receipts = new Map<string, string>()
  #lastTime = 0

  constructor(config: RoomConfig) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(config.roomId) ||
        config.members.length !== 6 ||
        !seats.every(seat => config.members.some(member => member.seat === seat)) ||
        !config.members.some(member => member.seat === config.owner && member.controller === 'human') ||
        config.members.some(member => !member.name.trim() || member.name.length > 24 ||
          !['human', 'ai'].includes(member.controller))) {
      throw new Error('房间需要六个不同席位和一位真人房主')
    }
    if (seats.filter(seat => config.scenario.factions[seat] === 'guard').length !== 4 ||
        seats.filter(seat => config.scenario.factions[seat] === 'disruptor').length !== 2 ||
        !seats.every(seat => config.scenario.briefings[seat]?.trim()) ||
        !clueIds.every(id => config.scenario.clues[id]?.trim())) throw new Error('剧本配置不完整')
    this.#roomId = config.roomId
    this.#owner = config.owner
    this.#members = structuredClone([...config.members]).sort((a, b) => a.seat - b.seat)
    this.#scenario = structuredClone(config.scenario)
    this.#timing = { ...defaultTiming, ...config.timing }
    if (!Object.values(this.#timing).every(value => Number.isSafeInteger(value) && value > 0 && value <= 600_000)) {
      throw new Error('阶段时限超出范围')
    }
  }

  #epoch(actor: Actor) { return this.#epochs.get(actor) ?? 0 }

  /** Called by the trusted session layer once the previous controller has been revoked. */
  replaceControl(seat: Seat, controller: Member['controller']): number {
    const member = this.#members.find(item => item.seat === seat)
    if (!member) throw new Error('席位不存在')
    member.controller = controller
    const epoch = this.#epoch(seat) + 1
    this.#epochs.set(seat, epoch)
    this.#emit({ type: 'control.changed', seat, controller })
    if (this.#phase === 'lobby' && this.#ready.delete(seat)) this.#emit({ type: 'ready', seat, ready: false })
    return epoch
  }

  #emit(data: RoomEvent, audience: Audience = 'public') { this.#events.push({ data, audience }) }

  #setPhase(phase: Phase, now: number) {
    this.#phase = phase
    this.#deadline = phase === 'lobby' || phase === 'ended' ? null : now + this.#timing[phase]
    this.#emit({ type: 'phase', phase, deadline: this.#deadline })
    if (phase === 'decision') {
      this.#invites.clear()
      this.#chats.clear()
    }
  }

  #setTurn(seat: Seat, now: number) {
    this.#turn = seat
    const deadline = now + this.#timing.opening
    this.#deadline = deadline
    this.#emit({ type: 'turn', seat, deadline })
  }

  #nextTurn(now: number) {
    const next = seats.find(seat => this.#turn !== null && seat > this.#turn)
    if (next) this.#setTurn(next, now)
    else {
      this.#turn = null
      this.#setPhase('discussion', now)
    }
  }

  #settle(now: number) {
    this.#setPhase('ended', now)
    this.#emit({ type: 'result', result: tally(this.#scenario, this.#votes) })
  }

  #tick(now: number): Rejection | undefined {
    if (this.#deadline === null || now < this.#deadline) return 'NOT_ALLOWED'
    if (this.#phase === 'opening' && this.#turn !== null) {
      this.#emit({ type: 'pass', seat: this.#turn })
      this.#nextTurn(now)
    } else if (this.#phase === 'discussion') {
      this.#setPhase('decision', now)
    } else if (this.#phase === 'decision') {
      this.#settle(now)
    }
  }

  #moderate(action: Action): Rejection | undefined {
    if (action.type !== 'moderate') return 'NOT_ALLOWED'
    if (this.#phase !== 'discussion') return 'WRONG_PHASE'
    if (this.#moderated) return 'ALREADY_DONE'
    this.#moderated = true
    if (action.clue) this.#emit({ type: 'clue', id: action.clue, text: this.#scenario.clues[action.clue] })
  }

  #lobby(seat: Seat, action: Action, now: number): Rejection | undefined {
    if (action.type === 'ready') {
      if (action.ready) this.#ready.add(seat)
      else this.#ready.delete(seat)
      this.#emit({ type: 'ready', seat, ready: action.ready })
      return
    }
    if (action.type !== 'start') return 'WRONG_PHASE'
    if (seat !== this.#owner) return 'NOT_ALLOWED'
    if (!this.#members.every(member => member.controller === 'ai' || this.#ready.has(member.seat))) return 'NOT_READY'
    for (const target of seats) {
      this.#emit({ type: 'briefing', seat: target, faction: this.#scenario.factions[target], text: this.#scenario.briefings[target] }, [target])
    }
    this.#setPhase('opening', now)
    this.#setTurn(1, now)
  }

  #discussion(seat: Seat, action: Action): Rejection | undefined {
    if (action.type === 'speech') {
      this.#emit({ type: 'speech', seat, text: action.text.trim() })
      return
    }
    if (action.type === 'whisper.reply') {
      const invitation = directed(action.from, seat)
      if (!this.#invites.delete(invitation)) return 'NOT_ALLOWED'
      if (action.accept) this.#chats.add(pair(action.from, seat))
      this.#emit({ type: 'whisper.replied', from: action.from, to: seat, accept: action.accept }, [action.from, seat])
      return
    }
    if (action.type === 'whisper.leave') {
      if (!this.#chats.delete(pair(seat, action.peer))) return 'NOT_ALLOWED'
      this.#emit({ type: 'whisper.left', seat, peer: action.peer }, [seat, action.peer])
      return
    }
    if (action.type === 'whisper.invite' || action.type === 'whisper.send') {
      const peer = action.to
      const channel = pair(seat, peer)
      if (peer === seat) return 'NOT_ALLOWED'
      if (action.type === 'whisper.send') {
        if (!this.#chats.has(channel)) return 'NOT_ALLOWED'
        this.#emit({ type: 'whisper.message', from: seat, to: peer, text: action.text.trim() }, [seat, peer])
        return
      }
      if (this.#chats.has(channel) || this.#invites.has(directed(seat, peer)) || this.#invites.has(directed(peer, seat))) return 'ALREADY_DONE'
      this.#invites.add(directed(seat, peer))
      this.#emit({ type: 'whisper.invited', from: seat, to: peer }, [seat, peer])
      return
    }
    return 'WRONG_PHASE'
  }

  #apply(actor: Actor, action: Action, now: number): Rejection | undefined {
    if (actor === 'system') return action.type === 'tick' ? this.#tick(now) : 'NOT_ALLOWED'
    if (this.#deadline !== null && now >= this.#deadline) return 'EXPIRED'
    if (actor === 'moderator') return this.#moderate(action)
    if (this.#phase === 'lobby') return this.#lobby(actor, action, now)
    if (this.#phase === 'discussion') return this.#discussion(actor, action)
    if (this.#phase === 'opening') {
      if (this.#turn !== actor || (action.type !== 'speech' && action.type !== 'pass')) return 'NOT_ALLOWED'
      if (action.type === 'speech') this.#emit({ type: 'speech', seat: actor, text: action.text.trim() })
      else this.#emit({ type: 'pass', seat: actor })
      this.#nextTurn(now)
      return
    }
    if (this.#phase !== 'decision' || action.type !== 'vote') return 'WRONG_PHASE'
    if (action.target === actor) return 'NOT_ALLOWED'
    if (this.#votes.has(actor)) return 'ALREADY_DONE'
    this.#votes.set(actor, action.target)
    this.#emit({ type: 'vote.received', seat: actor, target: action.target }, [actor])
    if (this.#votes.size === seats.length) this.#settle(now)
  }

  dispatch(actor: Actor, input: unknown, now: number): Receipt {
    const command = parseCommand(input)
    const requestId = command?.requestId ?? ''
    const reject = (code: Rejection): Receipt => ({ ok: false, requestId, code })
    if (!command) return reject('INVALID_COMMAND')
    if (!(isViewer(actor) || actor === 'system')) return reject('INVALID_ACTOR')
    if (command.epoch !== this.#epoch(actor)) return reject('STALE_CONTROL')
    const key = `${actor}:${command.epoch}:${requestId}`
    const payload = Room.#fingerprint(command)
    const previous = this.#receipts.get(key)
    if (previous !== undefined) {
      return previous === payload ? { ok: true, requestId, replayed: true } : reject('REQUEST_CONFLICT')
    }
    if (!Number.isSafeInteger(now) || now < this.#lastTime || now > Number.MAX_SAFE_INTEGER - 600_000) {
      return reject('INVALID_COMMAND')
    }
    const error = this.#apply(actor, command.action, now)
    if (error) return reject(error)
    this.#lastTime = now
    this.#receipts.set(key, payload)
    return { ok: true, requestId, replayed: false }
  }

  static #fingerprint(command: Command) {
    return JSON.stringify(Object.entries(command.action).sort(([left], [right]) => left.localeCompare(right)))
  }

  #affordances(viewer: Viewer): Affordances {
    const none: Affordances = { actions: [], peers: [], incomingInvites: [], outgoingInvites: [], connectedPeers: [], ballotOptions: [], clues: [] }
    if (viewer === 'moderator') {
      return this.#phase === 'discussion' && !this.#moderated
        ? { ...none, actions: ['moderate'], clues: clueIds.map(id => ({ id, text: this.#scenario.clues[id] })) } : none
    }
    if (this.#phase === 'lobby') {
      const canStart = viewer === this.#owner && this.#members.every(member => member.controller === 'ai' || this.#ready.has(member.seat))
      return { ...none, actions: canStart ? ['ready', 'start'] : ['ready'] }
    }
    if (this.#phase === 'opening' && this.#turn === viewer) return { ...none, actions: ['speech', 'pass'] }
    const others = seats.filter(seat => seat !== viewer)
    if (this.#phase === 'decision' && !this.#votes.has(viewer)) return { ...none, actions: ['vote'], ballotOptions: others }
    if (this.#phase !== 'discussion') return none
    const incomingInvites = others.filter(seat => this.#invites.has(directed(seat, viewer)))
    const outgoingInvites = others.filter(seat => this.#invites.has(directed(viewer, seat)))
    const connectedPeers = others.filter(seat => this.#chats.has(pair(viewer, seat)))
    const peers = others.filter(seat => !incomingInvites.includes(seat) && !outgoingInvites.includes(seat) && !connectedPeers.includes(seat))
    const actions: Action['type'][] = ['speech']
    if (peers.length) actions.push('whisper.invite')
    if (incomingInvites.length) actions.push('whisper.reply')
    if (connectedPeers.length) actions.push('whisper.send', 'whisper.leave')
    return { ...none, actions, peers, incomingInvites, outgoingInvites, connectedPeers }
  }

  view(viewer: Viewer, after = 0): RoomView {
    if (!isViewer(viewer)) throw new Error('视角无效')
    const projection = projectEvents(this.#events, viewer)
    const validAfter = Number.isSafeInteger(after) && after >= 0 && after <= projection.cursor ? after : 0
    return {
      roomId: this.#roomId, owner: this.#owner, phase: this.#phase, turn: this.#turn,
      members: structuredClone(this.#members), deadline: this.#deadline,
      viewer, epoch: this.#epoch(viewer), cursor: projection.cursor,
      events: projection.events.slice(validAfter), affordances: this.#affordances(viewer),
    }
  }
}
