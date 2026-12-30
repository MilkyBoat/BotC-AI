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

const effectLabels: Record<string, string> = {
  'ability-answer': '技能回答', 'ability-question': '技能询问', 'adjudicated-message': '说书人消息',
  'day-start': '进入白天', 'evil-bluffs': '可诈称角色', 'game-over': '对局结束', 'game-stopped': '对局已强制结束',
  identity: '身份更新', 'night-start': '进入夜晚', 'player-died': '玩家死亡', 'player-executed': '玩家被处决',
  'player-revived': '玩家复活',
}

/** 公屏只显示已确认的规则结果。私人裁定、私聊、手记不进入此列表。 */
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
}

export function publicTimeline(view: TableView): PublicEventLine[] {
  const lines: PublicEventLine[] = []
  const ruleEvents = view.rule?.events ?? view.publicRule?.events ?? []
  const seen = new Set<string>()
  let currentDay: number | undefined
  for (const { cursor, data } of ruleEvents) {
    const key = `rule-${cursor}`
    if (data.type === 'rule.choice') continue
    if (data.kind === 'phase' || data.kind === 'day-start' || data.kind === 'night-start') {
      const d = fields(data.data)
      if (data.kind === 'phase') {
        if (d.phase === 'night') {
          const day = typeof d.day === 'number' ? d.day : undefined
          currentDay = day
          lines.push({ key, kind: 'night', text: day ? `第 ${day} 夜` : '夜晚', at: 0, ...(day ? { day } : {}) })
        } else if (d.phase === 'day' || d.phase === 'opening' || d.phase === 'discussion') {
          const day = typeof d.day === 'number' ? d.day : undefined
          if (day !== undefined) currentDay = day
          lines.push({ key, kind: 'day', text: day ? `第 ${day} 天` : '白天', at: 0, ...(day ? { day } : {}) })
        }
      } else if (data.kind === 'day-start') {
        const day = typeof d.day === 'number' ? d.day : undefined
        if (day !== undefined) currentDay = day
        lines.push({ key, kind: 'day', text: day ? `第 ${day} 天` : '白天', at: 0, ...(day ? { day } : {}) })
      } else {
        const day = typeof d.day === 'number' ? d.day : undefined
        lines.push({ key, kind: 'night', text: day ? `第 ${day} 夜` : '夜晚', at: 0, ...(day ? { day } : {}) })
      }
      continue
    }
    if (data.kind === 'nomination-turn') continue
    if (data.kind === 'ballot-opened') {
      const player = typeof fields(data.data).player === 'number' ? fields(data.data).player as number : undefined
      if (player !== undefined) {
        lines.push({ key, kind: 'info', text: `${seatName(view, player)} 开始被投票`, at: 0, target: player })
        seen.add(`ballot-${player}`)
      }
      continue
    }
    if (data.kind === 'ballot-intent') continue
    const d = fields(data.data)
    if (data.kind === 'ballot-confirm' || data.kind === 'ballot-confirmed') {
      const seat = typeof d.seat === 'number' ? d.seat : typeof d.actor === 'number' ? d.actor as number : undefined
      const target = typeof d.target === 'number' ? d.target as number : undefined
      if (seat !== undefined && typeof d.choice === 'string') {
        const choice = d.choice === '赞成' ? '赞成' : d.choice === '反对' ? '反对' : d.choice
        lines.push({ key, kind: 'info', text: `${seatName(view, seat)} 对 ${target === undefined ? '提名' : seatName(view, target)} 确认：${choice}`, at: 0, seat, ...(target === undefined ? {} : { target }) })
      }
      continue
    }
    if (data.kind === 'player-died') {
      const seat = typeof d.player === 'number' ? d.player as number : undefined
      if (seat !== undefined) lines.push({ key, kind: 'death', text: `${seatName(view, seat)} 死亡`, at: 0, seat, ...(currentDay ? { day: currentDay } : {}) })
      continue
    }
    if (data.kind === 'player-executed') {
      const seat = typeof d.player === 'number' ? d.player as number : undefined
      if (seat !== undefined) lines.push({ key, kind: 'execution', text: `${seatName(view, seat)} 被处决`, at: 0, seat, ...(currentDay ? { day: currentDay } : {}) })
      continue
    }
    if (data.kind === 'player-revived') {
      const seat = typeof d.player === 'number' ? d.player as number : undefined
      if (seat !== undefined) lines.push({ key, kind: 'revive', text: `${seatName(view, seat)} 复活`, at: 0, seat })
      continue
    }
    if (data.kind === 'game-over') {
      const winner = factionName(d.winner)
      lines.push({ key, kind: 'info', text: winner ? `${winner}获胜` : '对局结束', at: 0 })
      continue
    }
    if (data.kind === 'game-stopped') { lines.push({ key, kind: 'info', text: '对局已结束', at: 0 }); continue }
    if (data.kind === 'nomination' || data.kind === 'nomination-reason' || data.kind === 'nomination-response') {
      const actor = typeof d.actor === 'number' ? d.actor as number : undefined
      const target = typeof d.target === 'number' ? d.target as number : undefined
      if (actor !== undefined && target !== undefined) {
        if (data.kind === 'nomination') {
          const dup = `nom-${actor}-${target}-${currentDay}`
          if (!seen.has(dup)) {
            seen.add(dup)
            lines.push({ key, kind: 'nom', text: `${seatName(view, actor)} 提名 ${seatName(view, target)}`, at: 0, actor, target })
          }
        } else if (data.kind === 'nomination-reason') {
          lines.push({ key, kind: 'info', text: `${seatName(view, actor)} 陈述提名理由${typeof d.text === 'string' && d.text ? `：${d.text}` : ''}`, at: 0, actor, target })
        } else {
          lines.push({ key, kind: 'info', text: `${seatName(view, target)} 回应${typeof d.text === 'string' && d.text ? `：${d.text}` : ''}`, at: 0, actor, target })
        }
      }
      continue
    }
    if (data.kind === 'ballot-result') {
      const player = typeof d.player === 'number' ? d.player : undefined
      const votes = typeof d.votes === 'number' ? d.votes : undefined
      const threshold = typeof d.threshold === 'number' ? d.threshold : undefined
      const text = player !== undefined && votes !== undefined
        ? `${seatName(view, player)} 投票结果：${votes} 票${threshold !== undefined ? `（门槛 ${threshold} 票）` : ''}${d.qualifies === true ? ' · 过半' : d.qualifies === false ? ' · 未过半' : ''}`
        : ruleEventLine(data, view)
      if (text) lines.push({ key, kind: 'info', text, at: 0 })
      continue
    }
    // 只收录公开结果，不把私人裁定、技能回复或本席私密内容当成公开事件。
  }
  // 房间事件的公开动作用于补齐没有规则游标的提名结果；私聊、公聊、说书人私密回复与手记绝不进入时间线。
  for (const [index, event] of view.events.entries()) {
    if (event.kind === 'host.speech') {
      lines.push({ key: `host-${index}`, kind: 'host', text: `说书人：${event.text}`, at: event.at })
    } else if (event.kind === 'nomination.timeout' || event.kind === 'nomination.skip' || event.kind === 'nomination.unsubmitted') {
      const label = event.kind === 'nomination.skip' ? '放弃今天的提名'
        : event.kind === 'nomination.timeout' ? '提名操作超时'
          : event.phase === 'reason' ? '未提交提名理由' : event.phase === 'response' ? '未提交回应' : '未完成提名'
      lines.push({ key: `ev-${index}`, kind: 'info', text: `${seatName(view, event.seat)} ${label}`, at: event.at })
    }
  }
  return lines
}

/** 本席可见的说书人私密回复（只来自本席受权的规则事件）。 */
export interface StoryLine { id: string; text: string; at: number }
export function storyLines(view: TableView): StoryLine[] {
  const lines: StoryLine[] = []
  for (const { cursor, data } of view.rule?.events ?? []) {
    if (data.type !== 'rule.effect') continue
    if (data.kind !== 'adjudicated-message' && data.kind !== 'ability-answer' && data.kind !== 'ability-question' && data.kind !== 'privateQuestion' && data.kind !== 'artistAnswer') continue
    const d = fields(data.data)
    const text = typeof d.text === 'string' ? d.text : typeof d.answer === 'string' ? d.answer : typeof data.data === 'string' ? data.data : null
    if (text !== null) lines.push({ id: `rule-${cursor}`, text, at: 0 })
  }
  return lines
}

export function phaseName(view: TableView): string {
  if (view.phase === 'lobby') return '等候开局'
  if (view.phase === 'ended') return '对局已结束'
  const events = view.rule?.events ?? view.publicRule?.events ?? []
  const latest = events.findLast(({ data }) => data.type === 'rule.effect' &&
    (data.kind === 'phase' || data.kind === 'game-over' || data.kind === 'game-stopped'))?.data
  if (!latest || latest.type !== 'rule.effect') return '对局进行中'
  if (latest.kind === 'game-over' || latest.kind === 'game-stopped') return '对局已结束'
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
      if (event.window.intent === 'ballot-intent') return `已提交公开意向：${picked.label}（不等于有效票）`
      if (event.window.intent === 'ballot-confirm') return `已确认有效票：${picked.label}`
      if (event.window.intent === 'nomination-reason') return '已跳过提名理由陈述'
      if (event.window.intent === 'nomination-response') return '已跳过被提名者回应'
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
      return `可诈称的角色：${event.data.filter(role => typeof role === 'string').map(role => roleName(view, role)).join('、')}`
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
    if (event.kind === 'ballot-intent') {
      const seat = typeof d.seat === 'number' ? d.seat : typeof d.actor === 'number' ? d.actor as number : undefined
      const target = typeof d.target === 'number' ? d.target as number : undefined
      if (seat !== undefined) return `${seatName(view, seat)} 公开意向${target === undefined ? '' : `：对 ${seatName(view, target)}`} ${String(d.choice ?? '')}（仅意向，未计票）`
    }
    if (event.kind === 'ballot-confirm' || event.kind === 'ballot-confirmed') {
      const seat = typeof d.seat === 'number' ? d.seat : typeof d.actor === 'number' ? d.actor as number : undefined
      const target = typeof d.target === 'number' ? d.target as number : undefined
      if (seat !== undefined) {
        if (d.status === 'unsubmitted' || d.choice === null) {
          return `${seatName(view, seat)}${target === undefined ? '' : ` 对 ${seatName(view, target)}`} 的确认未提交`
        }
        return `${seatName(view, seat)} 确认${target === undefined ? '' : `对 ${seatName(view, target)}`}的有效票：${String(d.choice ?? '')}`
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
  if (!view.day) return true
  if (view.day.stage === 'poll') {
    const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
    return seat !== null && view.day.speechTurn?.seat === seat
  }
  if (view.day.stage === 'free') {
    const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
    return seat !== null && !(view.day.passed ?? []).includes(seat)
  }
  return false
}

export function canSendPrivate(view: TableView): boolean {
  if (view.phase !== 'playing') return false
  if (view.access?.canChatPrivate === false) return false
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  if (seat === null) return false
  if (!view.day) return true
  return view.day.stage === 'private' && !(view.day.passed ?? []).includes(seat)
}

/** 各座位私聊是独立会话入口；能否发送由服务端 authority 与当前阶段共同决定。 */
export function privatePeers(view: TableView): number[] {
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  if (seat === null) return []
  return view.members.filter(member => member.seat !== seat).map(member => member.seat)
}

export function canEndStage(view: TableView): boolean {
  if (view.phase !== 'playing' || !view.day) return false
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  if (seat === null) return false
  const day = view.day
  if (day.stage === 'private' || day.stage === 'poll' || day.stage === 'free') return !(day.passed ?? []).includes(seat)
  return false
}

export function guessWindowChoices(window: RuleWindow) {
  return {
    seats: ruleWindowGuessGroups(window).seats,
    roles: ruleWindowGuessGroups(window).roles,
    skip: ruleWindowChoices(window),
    input: ruleWindowInput(window),
  }
}
