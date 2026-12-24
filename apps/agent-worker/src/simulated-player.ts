import { RuleAgent } from '../../../packages/agent-runtime/src/rule-agent.ts'
import type { RuleAgentOptions } from '../../../packages/agent-runtime/src/rule-agent.ts'
import type { VisibleMessage } from '../../../packages/agent-memory/src/seat-memory.ts'

type PlayerChatEvent = { from: number } & (
  | { kind: 'chat.public'; text: string }
  | { kind: 'chat.private'; to: number; text: string }
  | { kind: 'chat.invite' | 'chat.reply' | 'chat.leave' }
)

type SimulatedPlayerOptions = Pick<RuleAgentOptions, 'view' | 'submit' | 'now'> & {
  seat: number
  tableView?: () => { viewer: number; events: readonly PlayerChatEvent[] } | null
}

/** 模拟席位固定选择第一个合法候选，用于本地联调。 */
export function createSimulatedPlayer({ seat, tableView, ...options }: SimulatedPlayerOptions): RuleAgent {
  return new RuleAgent({
    ...options,
    viewer: seat,
    messages() {
      const view = tableView?.()
      if (view?.viewer !== seat) return []
      return view.events.flatMap<VisibleMessage>((event, index) => {
        if (event.kind !== 'chat.public' && event.kind !== 'chat.private') return []
        const { from, text } = event
        const audience = event.kind === 'chat.public' ? 'public' : [from, event.to]
        return [{ id: `chat-${index + 1}`, from, audience, text }]
      })
    },
    decide: ({ window }) => window.candidates[0]?.id ?? null,
  })
}
