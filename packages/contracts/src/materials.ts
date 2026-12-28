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
}

export interface PublicSpeechEntry {
  from: number
  text: string
  at: number
  day: number | null
}

export interface AdjudicatorMaterials {
  book: TableBook
  /** 仅在当前存在私密裁定窗口时提供本次授权的角色、阶段和来源。 */
  adjudication?: { seat: number; roleId: string; hook: string; sources: readonly string[] }
  /** 只有确实需要判断公开发言的裁定窗口，才给出对应席位和白天的公聊原话。 */
  publicSpeech?: readonly PublicSpeechEntry[]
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
  const { seat, roleId, hook, sources } = window.adjudication
  return { book, adjudication: { seat, roleId, hook, sources: sources ?? [] } }
}

/** 裁定需要判断公开发言时，只取对应席位和对应白天的公聊，不用全桌近期消息代替。 */
export function withPublicSpeech(
  materials: AdjudicatorMaterials, speech: readonly PublicSpeechEntry[], day: number | null,
): AdjudicatorMaterials {
  const context = materials.adjudication
  if (!context || day === null) return materials
  const { roleId, hook, seat } = context
  if (roleId === '3_61' && hook === 'night') {
    // 杂耍艺人夜间读取其本人前一个白天公开说出的猜测。
    return { ...materials, publicSpeech: speech.filter(item => item.from === seat && item.day === day - 1).slice(-20) }
  }
  if ((roleId === '3_59' || roleId === '2_39') && (hook === 'day' || hook === 'nomination')) {
    // 畸形秀演员、造谣者：判断该席位当天公开说过什么。
    return { ...materials, publicSpeech: speech.filter(item => item.from === seat && item.day === day).slice(-20) }
  }
  if (roleId === '3_53' && (hook === 'day' || hook === 'nomination')) {
    // 洗脑师：目标保留在魔典标记里，附当天全桌公聊，由主持按魔典目标核对。
    return { ...materials, publicSpeech: speech.filter(item => item.day === day).slice(-40) }
  }
  return materials
}
