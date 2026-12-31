import type { Json, RuleAudience, RuleEvent, RuleViewer } from './rules.ts'
import type { TableEvent, TableMember, TableView } from './table.ts'

export type DeveloperContent = {
  kind: 'input' | 'assistant' | 'arguments' | 'result'
  text: string
  truncated: boolean
}

/** 开发者观察里的会话身份：玩家/私密裁定之外，公开主持是独立主线。 */
export type DeveloperActor = RuleViewer | 'publicHost'

export interface DeveloperEvent {
  actor: DeveloperActor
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
  actor: DeveloperActor
  events: DeveloperEvent[]
  discarded: number
}

/**
 * 房间权威事件信封：已确认写入的房间事件本体（与 `TableEvent` 同字段，聊天类带服务端 `at`），
 * 另带房间内稳定游标 `cursor` 与发生受众 `audience`。只读；不含手记、草稿或未确认文字。
 */
export type DeveloperRoomEventEnvelope = TableEvent & {
  /** 房间事件流绝对游标（含所有受众事件），同一房间内稳定，不随查看者或视角变化。 */
  cursor: number
  /** 发生受众：全桌公开，或获准收到这条事件的席位号。 */
  audience: 'public' | readonly number[]
}

/** 规则权威事件信封：只读、引擎内稳定游标、原事件受众；`at` 只在规则事件自身带时间时出现。 */
export interface DeveloperRuleEventEnvelope {
  cursor: number
  audience: RuleAudience
  data: RuleEvent
  /** 规则事件自身的服务端时间（`rule.choice.at`）；其它规则效果不逐条带时间，留空而不是补抓取时间。 */
  at?: number
}

export interface DeveloperRoomView {
  roomId: string
  title: string
  phase: TableView['phase']
  capturedAt: number
  roleNames?: Readonly<Record<string, string>>
  worker: 'waiting' | 'running' | 'stopped' | 'failed'
  agents: (DeveloperAgent & { active: boolean })[]
  /** 本机开发者只读的房间成员快照，用于把座号显示成昵称。 */
  members?: readonly TableMember[]
  grimoire: Json | null
  /**
   * 仅本机开发者模式：房间已确认的公私聊事件（含真人与 AI），按房间绝对游标排序。
   * 这是服务端写入记录，不是任何玩家已读证明；不含手记、草稿或未确认文字。
   */
  roomEvents?: readonly DeveloperRoomEventEnvelope[]
  /**
   * 仅本机开发者模式：引擎已结算的全部规则事件（按原事件受众），按引擎绝对游标排序。
   * 只原样转发已有规则记录；没有逐条时间的规则效果不伪造时间。
   */
  ruleEvents?: readonly DeveloperRuleEventEnvelope[]
}
