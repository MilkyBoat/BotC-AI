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

/** 仅用于本机用量归档；不携带提示词、正文或游戏状态。 */
export type ModelUsageRecord = {
  actor: RuleViewer | 'publicHost'
  requestId: string
  at: string
  model: string
  source: 'decision' | 'compaction' | 'branch'
} & ({ phase: 'started' } | {
  phase: 'ended'
  status: 'completed' | 'cancelled' | 'error' | 'incomplete'
  elapsedMs: number
  firstOutputMs?: number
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
