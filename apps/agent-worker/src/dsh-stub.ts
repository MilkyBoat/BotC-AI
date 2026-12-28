import { LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

interface StubCall {
  name: string
  args: Record<string, unknown>
}

type StubDecision = (options: GenerateOptions) => StubCall | readonly StubCall[] | undefined |
  Promise<StubCall | readonly StubCall[] | undefined>

export class DshSyntheticAdapter extends LlmAdapter {
  #decide: StubDecision

  constructor(decide: StubDecision) {
    super()
    this.#decide = decide
  }

  override async resolveModel(provider: string, model: string) {
    return {
      provider, id: model, name: model,
      reasoning: {
        efforts: ['off', 'low', 'medium', 'high'].map(id => ({ id: ReasoningEffortId(id), name: id })),
        defaultEffort: ReasoningEffortId('high'),
      },
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 仅在新的用户输入（含同决策补问）后决策；工具结果回传不重复触发动作。
    const last = options.messages.findLast(message => message.role !== 'system')
    const decision = last?.role === 'user' ? await this.#decide(options) : undefined
    if (options.signal?.aborted) return
    if (!decision) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const calls = 'name' in decision ? [decision] : decision
    for (const [index, call] of calls.entries()) {
      const id = ('stub-' + index) as Extract<StreamChunk, { type: 'tool-call-delta' }>['id']
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: JSON.stringify(call.args) } }
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

/** 无密钥联调用。普通候选固定取第一项，私密规则裁定由外部提供模拟响应。 */
export function selectFirstCandidate(options: GenerateOptions): StubCall | undefined {
  if (!options.tools?.some(tool => tool.name === 'botc_choose')) return
  const lastUser = options.messages.findLast(message => message.role === 'user')
  const text = lastUser?.content.find(item => item.type === 'text')?.text
  if (!text) return
  const input = JSON.parse(text.slice(text.indexOf('\n') + 1)) as { candidates?: { id: string }[] }
  const candidateId = input.candidates?.[0]?.id
  if (candidateId) return { name: 'botc_choose', args: { candidateId } }
}
