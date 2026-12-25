import type { RuleView } from '../../contracts/src/rules.ts'
import type { TableEvent } from '../../contracts/src/table.ts'

export interface SeatEvidence {
  ref: string
  source: { kind: 'player'; seat: number } | { kind: 'rule'; event: string }
  audience: 'public' | 'seat' | readonly number[]
  text: string
  status: 'claim' | 'recorded'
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
        if (data.type !== 'rule.effect') continue
        const recorded = recordedRuleFacts.has(data.kind)
        if (!recorded && data.kind !== 'adjudicated-message') continue
        facts.push({
          ref: `${prefix}:rule:${cursor}`, source: { kind: 'rule', event: data.kind }, audience: 'seat',
          text: typeof data.data === 'string' ? data.data : JSON.stringify(data.data),
          status: recorded ? 'recorded' : 'claim',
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
