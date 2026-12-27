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
