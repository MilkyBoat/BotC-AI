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

export interface SeatMaterials {
  book: TableBook
  /** 本席感知到的身份和技能，可能不是真实角色。 */
  identity?: { roleId: string; name: string; ability: string | null }
}

export interface AdjudicatorMaterials {
  book: TableBook
  /** 仅在当前存在私密裁定窗口时提供本次授权的角色、阶段和来源。 */
  adjudication?: { seat: number; roleId: string; hook: string; sources: readonly string[] }
  /** 当前裁定涉及公开发言时，给出近期公聊原话（不含私聊和身份）。 */
  publicSpeech?: readonly { from: number; text: string }[]
}

/** 只从本席可见的身份事件读取感知身份，不用真实角色补齐。 */
export function seatMaterials(book: TableBook, view: RuleView, seat: number): SeatMaterials {
  const identityEvent = view.events.findLast(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'identity' &&
    typeof data.data === 'object' && data.data !== null && !Array.isArray(data.data) &&
    'player' in data.data && data.data.player === seat)
  if (!identityEvent || identityEvent.data.type !== 'rule.effect') return { book }
  const data = identityEvent.data.data as { roleId?: unknown; name?: unknown }
  if (typeof data.roleId !== 'string') return { book }
  const card = book.roleCards.find(role => role.id === data.roleId)
  return {
    book,
    identity: {
      roleId: data.roleId,
      name: typeof data.name === 'string' ? data.name : card?.name ?? data.roleId,
      ability: card?.ability ?? null,
    },
  }
}

export function adjudicatorMaterials(book: TableBook, view: RuleView): AdjudicatorMaterials {
  const window = view.windows.find(item => item.adjudication)
  if (!window?.adjudication) return { book }
  const { seat, roleId, hook, sources } = window.adjudication
  return { book, adjudication: { seat, roleId, hook, sources: sources ?? [] } }
}

/** 只有白天或提名阶段确实要判断公开发言的裁定才附上最近公聊原话。 */
export function withPublicSpeech(materials: AdjudicatorMaterials, speech: readonly { from: number; text: string }[]): AdjudicatorMaterials {
  const hook = materials.adjudication?.hook
  if (!materials.adjudication || !(hook === 'day' || hook === 'nomination' || hook === 'dayEnd')) return materials
  return { ...materials, publicSpeech: speech.slice(-12) }
}
