import type { RuleView } from '../../contracts/src/rules.ts'
import type { TableEvent } from '../../contracts/src/table.ts'

export interface SeatEvidence {
  ref: string
  source: { kind: 'player'; seat: number } | { kind: 'rule'; event: string }
  audience: 'public' | 'seat' | readonly number[]
  text: string
  status: 'claim' | 'recorded'
  /** 仅开局所知：记录当时被告知的内容，不代表之后仍成立。 */
  note?: string
}

interface EvidenceSnapshot {
  roomId: string
  rule: RuleView
  messages: readonly TableEvent[]
}

interface EvidenceLimits {
  count?: number
  chars?: number
}

const recordedRuleFacts = new Set([
  'phase', 'day-start', 'night-start', 'game-over', 'identity',
  'player-died', 'player-executed', 'player-revived',
])
/** 开局由引擎告知的内容，角色或阵营之后可能变化。 */
const openingKnowledge = new Set(['evil-team', 'evil-bluffs'])
/** 只发给主持的内部裁定过程，不属于本席可引用的材料。 */
const internalKinds = new Set([
  'adjudication-required', 'adjudication-applied', 'adjudication-intervention', 'adjudication-timeout',
])

/** 只索引同一身份已提交的完整视图。聊天引用使用本席可见发言顺序。 */
export function createSeatEvidence({ roomId, rule, messages }: EvidenceSnapshot) {
  const prefix = `${roomId}:${rule.viewer}`
  const chats: SeatEvidence[] = []
  const facts: SeatEvidence[] = []
  if (rule.cursor === rule.events.length && rule.events.every((event, index) => event.cursor === index + 1)) {
    for (const message of messages) {
      let audience: SeatEvidence['audience']
      if (message.kind === 'chat.public') audience = 'public'
      else if (message.kind === 'chat.private' && (message.from === rule.viewer || message.to === rule.viewer)) {
        audience = [message.from, message.to]
      } else continue
      chats.push({
        ref: `${prefix}:chat:${chats.length + 1}`, source: { kind: 'player', seat: message.from },
        audience, text: message.text, status: 'claim',
      })
    }

    // 裁定者的规则投影没有公开受众标注，不能拿它作为公开出处。
    if (rule.viewer !== 'moderator') {
      for (const { cursor, data } of rule.events) {
        if (data.type !== 'rule.effect' || internalKinds.has(data.kind)) continue
        // 本席视图里的规则事件都是引擎发给本席或全桌的事实；裁定者自由转述仍按说法处理。
        const recorded = data.kind !== 'adjudicated-message'
        const opening = openingKnowledge.has(data.kind)
        facts.push({
          ref: `${prefix}:rule:${cursor}`, source: { kind: 'rule', event: data.kind }, audience: 'seat',
          text: typeof data.data === 'string' ? data.data : JSON.stringify(data.data),
          status: recorded ? 'recorded' : 'claim',
          ...(opening ? { note: '开局时得知，角色或阵营之后可能已变化' } : {}),
        })
      }
    }
  }

  const index = new Map([...chats, ...facts].map(evidence => [evidence.ref, evidence]))
  return {
    recent({ count = 10, chars = 2400 }: EvidenceLimits = {}): SeatEvidence[] {
      const result: SeatEvidence[] = []
      let remaining = chars - 2
      for (const evidence of [...facts.slice(-3).reverse(), ...chats.slice(-count).reverse()]) {
        if (result.length >= count) break
        const size = JSON.stringify(evidence).length + (result.length ? 1 : 0)
        if (size > remaining) continue
        result.push(evidence)
        remaining -= size
      }
      return structuredClone(result)
    },
    get(ref: string): SeatEvidence | null {
      return structuredClone(index.get(ref) ?? null)
    },
  }
}
