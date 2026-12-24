import type { RuleView, RuleViewer } from '../../contracts/src/rules.ts'

export interface VisibleMessage {
  id: string
  from: number
  audience: 'public' | readonly number[]
  text: string
}

export interface Commitment {
  messageId: string
  condition: string
}

export interface MemoryContext {
  ruleEvents: RuleView['events']
  messages: VisibleMessage[]
  commitments: { source: VisibleMessage; condition: string }[]
}

/** 从同一身份的完整快照读取已提交的事件和发言。 */
export class SeatMemory {
  readonly viewer: RuleViewer
  #ruleEvents: RuleView['events'] = []
  #messages = new Map<string, VisibleMessage>()
  #commitments = new Map<string, Commitment>()

  constructor(viewer: RuleViewer) {
    this.viewer = viewer
  }

  observeRules(view: RuleView): boolean {
    if (view.viewer !== this.viewer || view.events.length !== view.cursor ||
        view.events.some((event, index) => event.cursor !== index + 1)) return false

    this.#ruleEvents = view.events
    return true
  }

  observeMessages(messages: readonly VisibleMessage[]): void {
    this.#messages = new Map(messages
      .filter(({ audience }) => audience === 'public' ||
        (typeof this.viewer === 'number' && audience.includes(this.viewer)))
      .map(message => [message.id, message]))

    for (const id of this.#commitments.keys()) {
      if (!this.#messages.has(id)) this.#commitments.delete(id)
    }
  }

  noteCommitment(commitment: Commitment): boolean {
    if (!this.#messages.has(commitment.messageId)) return false
    this.#commitments.set(commitment.messageId, commitment)
    return true
  }

  context(): MemoryContext {
    const commitments = [...this.#commitments.values()].map(({ messageId, condition }) => ({
      source: this.#messages.get(messageId)!,
      condition,
    }))
    return structuredClone({
      ruleEvents: this.#ruleEvents.slice(-20),
      messages: [...this.#messages.values()].slice(-20),
      commitments,
    })
  }
}
