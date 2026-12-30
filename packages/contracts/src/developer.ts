import type { Json, RuleViewer } from './rules.ts'
import type { TableView } from './table.ts'

export type DeveloperContent = {
  kind: 'input' | 'assistant' | 'arguments' | 'result'
  text: string
  truncated: boolean
}

export interface DeveloperEvent {
  actor: RuleViewer
  at: string
  event: string
  decisionId: string
  windowId: string
  details: Record<string, unknown>
  content?: DeveloperContent
}

export type ModelUsageScene = 'private-chat' | 'public-chat-turn' | 'public-chat-free' | 'conversation'
  | 'nomination' | 'nomination-reason' | 'nomination-response' | 'vote-intent' | 'vote-confirm'
  | 'skill-private-text' | 'skill-public-text' | 'skill-choice' | 'skill-guess'
  | 'private-adjudication' | 'public-host' | 'compaction' | 'branch'

export type ModelTextOutput = 'private-chat' | 'public-chat' | 'player-speech' | 'public-host-speech'
  | 'storyteller-question' | 'storyteller-private-message' | 'storyteller-public-message'

/** 仅用于本机用量归档；不携带提示词、正文、受众或游戏状态。 */
export type ModelUsageRecord = {
  actor: RuleViewer | 'publicHost'
  requestId: string
  at: string
  model: string
  source: 'decision' | 'compaction' | 'branch'
  scene: ModelUsageScene
} & ({ phase: 'started' } | {
  phase: 'ended'
  status: 'completed' | 'cancelled' | 'error' | 'incomplete'
  elapsedMs: number
  firstTokenMs?: number
  firstJsonTokenMs?: number
  /** 模型产出的提案类型，不是房间回执。 */
  textOutputs?: ModelTextOutput[]
  usage?: {
    /** 不含缓存读取和写入的输入量；三者相加才是完整输入。 */
    inputTokens: number
    outputTokens: number
    totalTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
  }
})

export interface DeveloperAgent {
  actor: RuleViewer
  events: DeveloperEvent[]
  discarded: number
}

export interface DeveloperRoomView {
  roomId: string
  title: string
  phase: TableView['phase']
  capturedAt: number
  roleNames?: Readonly<Record<string, string>>
  worker: 'waiting' | 'running' | 'stopped' | 'failed'
  agents: (DeveloperAgent & { active: boolean })[]
  grimoire: Json | null
}
