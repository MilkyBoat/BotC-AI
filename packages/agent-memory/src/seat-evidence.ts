import type { RuleEffectEvent, RuleView } from '../../contracts/src/rules.ts'
import type { TableEvent } from '../../contracts/src/table.ts'

export interface SeatEvidence {
  ref: string
  source: { kind: 'player'; seat: number } | { kind: 'rule'; event: string }
  audience: 'public' | 'seat' | readonly number[]
  text: string
  status: 'claim' | 'recorded'
  /** 记录当时得到的信息，不代表之后仍成立。 */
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

/** 只保留已接入的结构化技能告知，按类型限制条数。 */
const skillResultLimits = new Map([
  ['clockmaker', 1], ['dreamer', 2], ['oracle', 2],
])
/** 授权主持通过 adjudicated-message 发来的本席线索；与结构化技能结果一起进入有界技能摘要。 */
function skillResultLimit(kind: string): number | undefined {
  if (kind === 'adjudicated-message') return 6
  return skillResultLimits.get(kind)
}
/** 开局由引擎告知的内容，角色或阵营之后可能变化。 */
const openingKnowledge = new Set(['evil-team', 'evil-bluffs'])
/** 只发给主持的内部裁定过程，不属于本席可引用的材料。 */
const internalKinds = new Set([
  'adjudication-required', 'adjudication-applied', 'adjudication-intervention', 'adjudication-timeout',
])

/** 只索引同一身份已提交的完整视图。聊天引用使用本席可见发言顺序。 */
export function createSeatEvidence({ roomId, rule, messages }: EvidenceSnapshot) {
  const prefix = `${roomId}:${rule.viewer}`
  const index = new Map<string, SeatEvidence | RuleEffectEvent>()
  const chats: string[] = []
  const recentFacts: string[] = []
  const skills = new Map<string, { cursor: number; ref: string }[]>()
  if (rule.cursor === rule.events.length && rule.events.every((event, index) => event.cursor === index + 1)) {
    for (const message of messages) {
      let audience: SeatEvidence['audience']
      if (message.kind === 'chat.public') audience = 'public'
      else if (message.kind === 'chat.private' && (message.from === rule.viewer || message.to === rule.viewer)) {
        audience = [message.from, message.to]
      } else continue
      const ref = `${prefix}:chat:${chats.length + 1}`
      chats.push(ref)
      index.set(ref, {
        ref, source: { kind: 'player', seat: message.from }, audience, text: message.text, status: 'claim',
      })
    }

    // 裁定者的规则投影没有公开受众标注，不能拿它作为公开出处。
    if (rule.viewer !== 'moderator') {
      for (const { cursor, data } of rule.events) {
        if (data.type !== 'rule.effect' || internalKinds.has(data.kind)) continue
        const ref = `${prefix}:rule:${cursor}`
        index.set(ref, data)
        recentFacts.push(ref)
        if (recentFacts.length > 3) recentFacts.shift()
        const limit = skillResultLimit(data.kind)
        if (limit === undefined) continue
        const bucket = data.kind === 'adjudicated-message' ? 'adjudicated-message' : data.kind
        const entries = skills.get(bucket) ?? []
        entries.push({ cursor, ref })
        if (entries.length > limit) entries.shift()
        skills.set(bucket, entries)
      }
    }
  }

  function get(ref: string): SeatEvidence | null {
    const entry = index.get(ref)
    if (!entry) return null
    if (!('type' in entry)) return structuredClone(entry)
    const { kind, data } = entry
    const note = openingKnowledge.has(kind) ? '开局时得知，角色或阵营之后可能已变化'
      : kind === 'adjudicated-message' ? '这是授权主持当时发出的消息，需结合其他证据判断，不代表当前局面。'
      : skillResultLimit(kind) !== undefined ? '这是当时收到的技能信息，可能受醉酒、中毒或剧本规则影响，不代表当前局面。'
      : undefined
    // 只序列化实际选入提示或按引用读取的规则事件。
    return {
      ref, source: { kind: 'rule', event: kind }, audience: 'seat',
      text: typeof data === 'string' ? data : JSON.stringify(data),
      status: kind === 'adjudicated-message' ? 'claim' : 'recorded',
      ...(note ? { note } : {}),
    }
  }

  function take(refs: readonly string[], count: number, chars: number): SeatEvidence[] {
    const result: SeatEvidence[] = []
    let remaining = chars - 2
    for (const ref of refs) {
      if (result.length >= count) break
      const evidence = get(ref)!
      const size = JSON.stringify(evidence).length + (result.length ? 1 : 0)
      if (size > remaining) continue
      result.push(evidence)
      remaining -= size
    }
    return result
  }

  return {
    recent({ count = 10, chars = 2400 }: EvidenceLimits = {}): SeatEvidence[] {
      return take([...recentFacts.toReversed(), ...chats.slice(-count).reverse()], count, chars)
    },
    skillResults(): SeatEvidence[] {
      const refs = [...skills.values()].flat().sort((a, b) => b.cursor - a.cursor).map(({ ref }) => ref)
      return take(refs, refs.length, 1600)
    },
    get,
  }
}
