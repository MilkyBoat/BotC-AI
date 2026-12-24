import { createHash } from 'node:crypto'
import type { RuleAudience, RuleCandidate, RuleEffectEvent, RuleViewer, RuleWindow } from '../../contracts/src/rules.ts'
import type { ScriptDocument } from '../../script-format/src/index.ts'
import type { ModuleCoverageIssue, RuleModule, RuleTransition } from './rule-module.ts'

const roleIds = {
  stove: '0a40e150-5611-4646-9ea7-3317d56c44c3',
  escort: '6c8b92c4-4ea0-4e07-8428-66c0af77ae4d',
  doctor: '79416bc6-d4ac-4b0e-b2e8-0719f162cc92',
  incense: 'c1032a68-fc8f-4a11-8800-3ce79f366b0e',
  watch: '808b778f-ef96-4f9c-8a90-e1b467f10091',
  lotus: 'e31d7ac8-2d01-4001-8e97-b0bae2c7743e',
  mother: '1b39bae7-689c-4ed6-a936-8f3035e8300e',
} as const
type Role = keyof typeof roleIds
export const trialRoles = Object.keys(roleIds) as Role[]
export const trialSeats = [1, 2, 3, 4, 5, 6, 7] as const
const supportedIds = Object.values(roleIds)
const scriptSignature = '3d1bdf011fa7ef5d4bd37d508678181454d9bd0d5139d02c1711751d7215466b'
const binding = { moduleId: 'sanjiaojiuliu.local-trial', version: '4.5.1' }

type Player = { seat: number; role: Role; alive: boolean }
type NightAction = 'escort' | 'mother' | 'incense' | 'doctor' | 'watch'
type Action = Exclude<NightAction, 'incense'> | 'doctor-report' | 'successor' | 'day' | 'lotus' | 'vote'
type Window = { window: RuleWindow; action: Action }
type Effect = RuleTransition<unknown>['events'][number]

interface State {
  players: Player[]
  names: Record<Role, string>
  day: number
  nextWindow: number
  windows: Window[]
  nightActions: NightAction[]
  woke: number[]
  poison: number | null
  protectedPlayer: number | null
  incenseVotedWithMother: boolean
  successorDue: boolean
  converted: number | null
  lotusActionUsed: boolean
  ballots: { target: number; yes: number[] }[]
  ballot: { target: number; yes: number[] } | null
  doctorTarget: number | null
  stoveTargets: number[]
  escortDeath: number | null
  incenseMarker: string | null
}

const roleOf = (player: Player) => player.role === 'mother' ? 'demon' : player.role === 'lotus' ? 'minion' : 'townsfolk'
const living = (state: State) => state.players.filter(player => player.alive)
const actorFor = (state: State, role: Role) => state.players.find(player => player.alive && player.role === role)
const label = (id: string, text: string): RuleCandidate => ({ id, label: text })
const target = (player: Player): RuleCandidate => label(String(player.seat), `${player.seat} 号玩家`)
const effect = (audience: RuleAudience, kind: string, data: RuleEffectEvent['data']): Effect =>
  ({ audience, data: { type: 'rule.effect', kind, data } })

function signature(script: ScriptDocument) {
  const definitions = script.roles.map(({ id, source }) => {
    if (typeof source === 'string') return { id }
    const { name, team, ability, firstNight, otherNight } = source
    return { id, name, team, ability, firstNight, otherNight }
  }).sort((a, b) => a.id.localeCompare(b.id))
  return createHash('sha256').update(JSON.stringify(definitions)).digest('hex')
}

export function selectTrialRoles(script: ScriptDocument): ScriptDocument {
  const selected = new Set<string>(trialRoles.filter(role => role !== 'lotus').map(role => roleIds[role]))
  const mother = script.roles.find(role => role.id === roleIds.mother)?.source
  const ability = typeof mother === 'object' ? mother.ability : undefined
  const requiredName = typeof ability === 'string' ? ability.match(/\[\+([^\d\]]+)\]/)?.[1]?.trim() : undefined
  const requiredRole = script.roles.find(({ source }) =>
    requiredName && typeof source === 'object' && source.name === requiredName && source.team === 'minion')
  if (requiredRole?.id !== roleIds.lotus) throw new Error('无生老母的开局配置缺少可接入的白莲教众')
  selected.add(requiredRole.id)

  const roles = script.roles.filter(role => selected.has(role.id))
  const teams = roles.flatMap(({ source }) => typeof source === 'string' ? [] : [source.team])
  const expected = { townsfolk: 5, outsider: 0, minion: 1, demon: 1 }
  for (const [team, count] of Object.entries(expected)) {
    if (teams.filter(value => value === team).length !== count) throw new Error('阵容不符合 7 人局的角色类型配置')
  }
  return {
    metadata: script.metadata,
    roles,
    source: [...(script.metadata ? [script.metadata] : []), ...roles.map(role => role.source)],
  }
}

function offer(state: State, now: number, actor: RuleViewer, action: Action, candidates: RuleCandidate[], minutes = 2) {
  state.windows.push({
    action,
    window: { id: `w-${++state.nextWindow}`, actor, expiresAt: now + minutes * 60_000, candidates },
  })
}

function phase(events: Effect[], state: State, name: 'night' | 'day') {
  events.push(effect('public', 'phase', { phase: name, day: state.day }))
}

function identity(state: State, player: Player) {
  return effect([player.seat, 'moderator'], 'identity', {
    player: player.seat,
    name: state.names[player.role],
    roleId: roleIds[player.role],
    alignment: roleOf(player) === 'townsfolk' ? '善良' : '邪恶',
  })
}

function tellLotus(state: State, lotus: Player, events: Effect[]) {
  const mother = actorFor(state, 'mother')
  if (mother) events.push(effect([lotus.seat, 'moderator'], 'known-mother', { player: mother.seat }))
}

function finish(state: State, events: Effect[], winner: 'good' | 'evil', reason: string) {
  state.windows = []
  events.push(effect('public', 'game-over', { winner, reason }))
}

function eliminate(state: State, victim: Player, events: Effect[], cause: 'execution' | 'day-ability' | 'night-ability') {
  victim.alive = false
  if (victim.role === 'lotus') state.successorDue = true
  // 夜里先给说书人记账，白天才公开死亡，避免夜间行动暴露。
  events.push(effect(cause === 'night-ability' ? ['moderator'] : 'public', 'player-died', { player: victim.seat, cause }))
  if (victim.role === 'mother') finish(state, events, 'good', '恶魔已死亡')
}

function announceStove(state: State, events: Effect[]) {
  const stove = actorFor(state, 'stove')
  if (!stove) return
  const group = [stove, ...living(state).filter(player => player !== stove).slice(0, 2)]
  const count = new Set(group.map(roleOf)).size
  state.stoveTargets = group.slice(1).map(player => player.seat)
  events.push(effect([stove.seat, 'moderator'], 'stove-information', {
    players: group.map(player => player.seat),
    roleTypes: state.poison === stove.seat ? count % 3 + 1 : count,
  }))
}

function dayMenus(state: State, now: number) {
  const candidates = living(state).filter(player => !state.ballots.some(ballot => ballot.target === player.seat))
  offer(state, now, 'moderator', 'day', [label('end', '结束白天并结算'), ...candidates.map(player =>
    label(String(player.seat), `发起对 ${player.seat} 号的投票`))], 10)
  const lotus = actorFor(state, 'lotus')
  if (lotus && !state.lotusActionUsed) {
    const others = living(state).filter(player => player !== lotus)
    if (others.length) offer(state, now, lotus.seat, 'lotus', others.map(target), 10)
  }
}

function dawn(state: State, now: number, events: Effect[]) {
  if (state.escortDeath !== null) {
    events.push(effect('public', 'player-died', { player: state.escortDeath, cause: 'night' }))
  }
  phase(events, state, 'day')
  state.incenseVotedWithMother = false
  state.ballots = []
  state.lotusActionUsed = false
  dayMenus(state, now)
}

function nextNightAction(state: State, now: number, events: Effect[]) {
  let action: NightAction | undefined
  while ((action = state.nightActions.shift())) {
    const player = actorFor(state, action)
    if (!player) continue
    state.woke.push(player.seat)
    if (action === 'incense') {
      const lit = state.poison === player.seat ? state.incenseVotedWithMother : !state.incenseVotedWithMother
      state.incenseMarker = lit ? '香已点燃' : '香未点燃'
      events.push(effect([player.seat, 'moderator'], 'incense-information', { lit }))
      continue
    }
    const candidates = action === 'watch' ? [label('announce', '公开宣告守夜'), label('pass', '跳过')]
      : (action === 'escort' ? living(state) : state.players).map(target)
    offer(state, now, player.seat, action, candidates)
    return
  }
  if (state.day === 1) announceStove(state, events)
  if (state.successorDue) {
    const candidates = living(state).filter(player => player.role !== 'mother')
    if (candidates.length) {
      offer(state, now, 'moderator', 'successor', candidates.map(target))
      return
    }
  }
  dawn(state, now, events)
}

// 来自本阵容角色的夜序。香客的信息在遇到对应夜序时直接发送。
const nightOrder: NightAction[] = ['escort', 'mother', 'incense', 'doctor', 'watch']

function enterNight(state: State, now: number, events: Effect[]) {
  state.day++
  state.protectedPlayer = null
  state.escortDeath = null
  state.incenseMarker = null
  state.woke = []
  state.nightActions = state.day === 1 ? ['mother'] : [...nightOrder]
  phase(events, state, 'night')
  nextNightAction(state, now, events)
}

function openBallot(state: State, now: number, events: Effect[], seat: number) {
  state.windows = []
  state.ballot = { target: seat, yes: [] }
  events.push(effect('public', 'ballot-opened', { player: seat }))
  for (const player of living(state)) {
    offer(state, now, player.seat, 'vote', [label('yes', '赞成'), label('no', '反对')], 1)
  }
}

function closeDay(state: State, now: number, events: Effect[]) {
  state.windows = []
  const threshold = Math.floor(living(state).length / 2) + 1
  const ranked = state.ballots.filter(ballot => ballot.yes.length >= threshold &&
    state.players.some(player => player.alive && player.seat === ballot.target))
    .sort((a, b) => b.yes.length - a.yes.length)
  const [first, second] = ranked
  if (first && first.yes.length !== second?.yes.length) {
    const victim = state.players.find(player => player.seat === first.target)!
    eliminate(state, victim, events, 'execution')
    if (victim.role === 'mother') return
  } else if (state.poison !== actorFor(state, 'mother')?.seat) {
    finish(state, events, 'evil', '白天没有处决，无生老母获胜')
    return
  }
  state.poison = null
  enterNight(state, now, events)
}

function doctorOptions(state: State, seat: number) {
  const options = [label('pass', '不给提示')]
  if (state.poison === seat) options.push(label('poison', '中毒'))
  if (state.converted === seat) options.push(label('converted', '入教'))
  if (state.stoveTargets.includes(seat)) options.push(label('stove', '灶火'))
  if (state.escortDeath === seat) options.push(label('escort', '所托非人'))
  if (state.incenseMarker && actorFor(state, 'incense')?.seat === seat) options.push(label('incense', state.incenseMarker))
  return options
}

export function createSanjiaojiuliuModule(deal: readonly Role[]): RuleModule<State> {
  if (new Set(deal).size !== trialRoles.length || deal.length !== trialRoles.length ||
      deal.some(role => !trialRoles.includes(role))) throw new Error('试局发牌名单必须包含 7 个已接入角色')
  const chosen = [...deal]
  return {
    binding,
    roleIds: supportedIds,
    assess({ script, seats }) {
      const issues: ModuleCoverageIssue[] = []
      if (seats.length !== trialSeats.length) {
        issues.push({ code: 'SEATS_UNSUPPORTED', roleIds: [], message: '当前试局支持 7 名玩家' })
      }
      if (signature(script) !== scriptSignature) {
        issues.push({ code: 'SCRIPT_UNSUPPORTED', roleIds: [], message: '请选择三教九流 V4.5 的 7 人试局阵容' })
      }
      return issues.length ? { outcome: 'incomplete', issues } : { outcome: 'covered' }
    },
    initialize({ script, seats }, now) {
      const names = Object.fromEntries(trialRoles.map(role => {
        const { source } = script.roles.find(entry => entry.id === roleIds[role])!
        return [role, typeof source === 'string' ? source : source.name]
      })) as State['names']
      const state: State = {
        players: seats.map((seat, index) => ({ seat, role: chosen[index]!, alive: true })),
        names, day: 0, nextWindow: 0, windows: [], nightActions: [], woke: [], poison: null,
        protectedPlayer: null, incenseVotedWithMother: false, successorDue: false, converted: null,
        lotusActionUsed: false, ballots: [], ballot: null, doctorTarget: null, stoveTargets: [],
        escortDeath: null, incenseMarker: null,
      }
      const events = state.players.map(player => identity(state, player))
      tellLotus(state, actorFor(state, 'lotus')!, events)
      enterNight(state, now, events)
      return { state, events, windows: state.windows.map(item => item.window) }
    },
    resolve(state, resolution, now) {
      const menu = state.windows.find(item => item.window.id === resolution.window.id)!
      state.windows = state.windows.filter(item => item !== menu)
      const { actor } = menu.window
      const selection = resolution.type === 'choice' ? resolution.candidateId : null
      const seat = Number(selection)
      const events: Effect[] = []
      const actingPlayer = state.players.find(player => player.seat === actor)
      const victim = state.players.find(player => player.seat === seat)
      switch (menu.action) {
        case 'mother': {
          if (victim && state.protectedPlayer !== seat) state.poison = seat
          events.push(effect(['moderator'], 'poison-resolved', { player: seat || null, applied: state.poison === seat }))
          nextNightAction(state, now, events)
          break
        }
        case 'escort': {
          if (victim) {
            state.protectedPlayer = actingPlayer!.seat
            if (roleOf(victim) !== 'townsfolk') {
              state.escortDeath = actingPlayer!.seat
              eliminate(state, actingPlayer!, events, 'night-ability')
            }
          }
          nextNightAction(state, now, events)
          break
        }
        case 'doctor': {
          if (victim && state.poison !== actor) {
            const options = doctorOptions(state, seat)
            if (options.length > 1) {
              state.doctorTarget = seat
              offer(state, now, 'moderator', 'doctor-report', options)
              break
            }
          }
          events.push(effect([actor, 'moderator'], 'doctor-information', { player: victim?.seat ?? null, hint: null }))
          nextNightAction(state, now, events)
          break
        }
        case 'doctor-report': {
          const doctor = actorFor(state, 'doctor')!
          const hint = menu.window.candidates.find(choice => choice.id === selection && choice.id !== 'pass')?.label ?? null
          events.push(effect([doctor.seat, 'moderator'], 'doctor-information', { player: state.doctorTarget, hint }))
          state.doctorTarget = null
          nextNightAction(state, now, events)
          break
        }
        case 'watch': {
          if (selection === 'announce') {
            events.push(effect('public', 'night-watch-announced', { player: actor }))
            const count = new Set(state.woke.filter(seat => seat !== actor)).size
            events.push(effect([actor, 'moderator'], 'watch-information',
              { count: state.poison === actor ? (count + 1) % state.players.length : count }))
          }
          nextNightAction(state, now, events)
          break
        }
        case 'successor': {
          const successor = victim ?? living(state).find(player => player.role !== 'mother')!
          successor.role = 'lotus'
          state.converted = successor.seat
          state.successorDue = false
          events.push(identity(state, successor))
          tellLotus(state, successor, events)
          dawn(state, now, events)
          break
        }
        case 'day': {
          if (victim) openBallot(state, now, events, seat)
          else closeDay(state, now, events)
          break
        }
        case 'lotus': {
          if (!victim) break
          state.windows = []
          state.lotusActionUsed = true
          events.push(effect('public', 'lotus-action', { player: actor, target: seat }))
          eliminate(state, victim, events, 'day-ability')
          if (victim.role !== 'mother') dayMenus(state, now)
          break
        }
        case 'vote': {
          const ballot = state.ballot!
          if (selection === 'yes') ballot.yes.push(actingPlayer!.seat)
          if (!state.windows.length) {
            const incense = actorFor(state, 'incense')
            const mother = actorFor(state, 'mother')
            if (incense && mother && ballot.yes.includes(incense.seat) && ballot.yes.includes(mother.seat)) {
              state.incenseVotedWithMother = true
            }
            state.ballots.push(ballot)
            state.ballot = null
            events.push(effect('public', 'ballot-result', { player: ballot.target, votes: ballot.yes.length }))
            dayMenus(state, now)
          }
          break
        }
      }
      return { state, events, windows: state.windows.map(item => item.window) }
    },
  }
}
