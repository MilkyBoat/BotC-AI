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
  tableView?: () => { viewer: number; events: readonly { kind: string }[] } | null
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
        const chat = event as { kind: 'chat.public'; from: number; text: string } | { kind: 'chat.private'; from: number; to: number; text: string }
        const audience = chat.kind === 'chat.public' ? 'public' as const : [chat.from, chat.to] as [number, number]
        return [{ id: `chat-${index + 1}`, from: chat.from, audience, text: chat.text }]
      })
    },
    decide: ({ window }) => window.candidates[0]?.id ?? null,
  })
}
