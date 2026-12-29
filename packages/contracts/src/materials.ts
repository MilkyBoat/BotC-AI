import type { RuleView } from './rules.ts'

/** 本桌公开资料：只含剧本公开角色卡和公开规则，不含实际阵容。 */
export interface PublicRoleCard {
  id: string
  name: string
  team: string
  ability: string
}

export interface TableBook {
  format: 'table-book/1'
  scriptName: string
  rulesVersion: string
  publicRules: readonly string[]
  winConditions: readonly string[]
  roleCards: readonly PublicRoleCard[]
}

/** 服务端按规则版本和本席感知身份下发的玩家策略正文，不是公开角色卡。 */
export interface PlayerStrategy {
  rulesVersion: string
  common: string[]
  negotiationStyles: string[]
  evilNotes: string[]
  demon: { knownTeam: string; knownBluffsOnly: string; unknown: string }
  minion: { knownDemon: string; unknown: string }
  evil: { known: string; unknown: string }
  good: string[]
  neutral: { base: string; staleOpening: string; evil: string; good: string }
  poll: string[]
  roleAdvice?: Record<string, string[]>
}

export interface PublicHostStrategy {
  rulesVersion: string
  instructions: string[]
}

export interface AdjudicatorStrategy {
  rulesVersion: string
  general: string[]
  drunkPoison: string
  bluffs: string
  roleAdvice: string[]
}

export interface OpeningKnowledgeEntry {
  /** 本席提交视图内的规则事件引用，可直接交给证据查询。 */
  ref: string
  kind: 'evil-team' | 'evil-bluffs'
  /** 开局时得知的原文内容。 */
  data: unknown
  note: string
}

export interface SeatMaterials {
  book: TableBook
  /** 本席感知到的身份和技能，可能不是真实角色。 */
  identity?: { roleId: string; name: string; ability: string | null }
  /** 本席最新可见身份事件中的感知阵营，只用于本席策略，不代表真实阵营。 */
  perceivedAlignment?: 'good' | 'evil' | null
  /** 开局由引擎告知本席的邪恶队友或伪装角色，之后角色可能变化。 */
  openingKnowledge?: readonly OpeningKnowledgeEntry[]
  /** 服务端按本席感知身份选择并下发的策略正文。 */
  strategy?: PlayerStrategy
}

export interface PublicSpeechEntry {
  from: number
  text: string
  at: number
  day: number | null
}

/** 规则按裁定钩子声明的公聊取证范围。 */
export interface PublicSpeechRule {
  scope: 'seat' | 'table'
  /** 取前一个白天的公聊；仅在前一日回溯取证时显式声明。 */
  previousDay?: true
}

export interface AdjudicatorMaterials {
  book: TableBook
  /** 仅在当前存在私密裁定窗口时提供本次授权的角色、阶段和来源。 */
  adjudication?: { seat: number; roleId: string; hook: string; sources: readonly string[]; publicSpeech?: PublicSpeechRule }
  /** 只有确实需要判断公开发言的裁定窗口，才给出对应席位和白天的公聊原话。 */
  publicSpeech?: readonly PublicSpeechEntry[]
  /** 仅私密裁定者：按本桌可用规则版本和角色池选择后的策略正文。 */
  strategy?: AdjudicatorStrategy
}

/** 只从本席可见的身份事件读取感知身份，不用真实角色补齐。 */
export function seatMaterials(book: TableBook, view: RuleView, seat: number, roomId?: string): SeatMaterials {
  const identityEvent = view.events.findLast(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'identity' &&
    typeof data.data === 'object' && data.data !== null && !Array.isArray(data.data) &&
    'player' in data.data && data.data.player === seat)
  if (!identityEvent || identityEvent.data.type !== 'rule.effect') return { book }
  const data = identityEvent.data.data as { roleId?: unknown; name?: unknown }
  if (typeof data.roleId !== 'string') return { book }
  const card = book.roleCards.find(role => role.id === data.roleId)
  const opening = openingKnowledge(view, seat, roomId)
  const perceivedAlignment = (data as { alignment?: unknown }).alignment
  return {
    book,
    identity: {
      roleId: data.roleId,
      name: typeof data.name === 'string' ? data.name : card?.name ?? data.roleId,
      ability: card?.ability ?? null,
    },
    ...(perceivedAlignment === 'good' || perceivedAlignment === 'evil' ? { perceivedAlignment } : {}),
    ...(opening.length ? { openingKnowledge: opening } : {}),
  }
}

/** 开局发的邪恶队友和伪装角色来自本席自己的规则事件，每次查询都随本席材料给出引用。 */
function openingKnowledge(view: RuleView, seat: number, roomId?: string): OpeningKnowledgeEntry[] {
  const prefix = roomId ? `${roomId}:${seat}` : String(seat)
  return view.events.flatMap(({ cursor, data }): OpeningKnowledgeEntry[] => {
    if (data.type !== 'rule.effect' || (data.kind !== 'evil-team' && data.kind !== 'evil-bluffs')) return []
    return [{
      ref: `${prefix}:rule:${cursor}`,
      kind: data.kind,
      data: data.data,
      note: '开局时得知，角色或阵营之后可能已变化；仍是开局当时的记录。',
    }]
  })
}

export function adjudicatorMaterials(book: TableBook, view: RuleView): AdjudicatorMaterials {
  const window = view.windows.find(item => item.adjudication)
  if (!window?.adjudication) return { book }
  const { seat, roleId, hook, sources, publicSpeech } = window.adjudication
  return {
    book,
    adjudication: {
      seat, roleId, hook, sources: sources ?? [],
      ...(publicSpeech ? { publicSpeech } : {}),
    },
  }
}

/** 按规则声明取证：本席或全桌、当天或前一日，分别取末 20 或 40 条，不用全桌近期消息代替。 */
export function withPublicSpeech(
  materials: AdjudicatorMaterials, speech: readonly PublicSpeechEntry[], day: number | null,
): AdjudicatorMaterials {
  const context = materials.adjudication
  if (!context?.publicSpeech || day === null) return materials
  const { seat, publicSpeech } = context
  const targetDay = publicSpeech.previousDay ? day - 1 : day
  const matching = speech.filter(item =>
    item.day === targetDay && (publicSpeech.scope === 'table' || item.from === seat))
  return { ...materials, publicSpeech: matching.slice(-(publicSpeech.scope === 'seat' ? 20 : 40)) }
}
