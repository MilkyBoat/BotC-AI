import type { Cursor, RequestId } from './index.ts'
import type { AdjudicatorMaterials, PublicSpeechRule } from './materials.ts'

export type RuleViewer = number | 'moderator'
export type RuleActor = RuleViewer | 'system'
export type RuleDayPhase = 'private' | 'public' | 'nomination'
export type RuleAudience = 'public' | readonly RuleViewer[]

export interface RuleCandidate {
  id: string
  label: string
}

export type EffectExpiry = { phase: 'night' | 'dawn' | 'dayEnd'; day: number } | null
export type EffectPolicy = 'persistent' | 'source-alive' | 'source-active' | 'source-role'
export type GrimoireTool =
  | { op: 'mark'; id: string; target: number; label: string; value: Json; expires: EffectExpiry }
  | { op: 'effect'; id: string; target: number; status: 'poisoned' | 'drunken' | 'disabled' | 'protected' | 'suppressed' | 'abilityAfterDeath' | 'apparentDead'; expires: EffectExpiry; policy: EffectPolicy }
  | { op: 'remove'; id: string }
  | { op: 'ability'; target: number; roleId: string | null }
  | { op: 'role'; target: number; roleId: string }
  | { op: 'alignment'; target: number; alignment: 'good' | 'evil' }
  | { op: 'perceived'; target: number; roleId: string | null; alignment: 'good' | 'evil' | null }
  | { op: 'wake'; target: number; awake: boolean }
  | { op: 'kill'; target: number; cause: 'demon' | 'execution' | 'ability' | 'unpreventable' }
  | { op: 'revive'; target: number; resetAbility: boolean }
  | { op: 'death'; prevent: boolean; target: number }
  | { op: 'suppressDeaths'; suppressDemon: boolean }
  | { op: 'vote'; target: number; counts: boolean }
  | { op: 'nomination'; cancel: boolean }
  | { op: 'schedule'; target: number; hook: 'firstNight' | 'night' | 'day' }
  | { op: 'holdWin'; hold: boolean }
  | { op: 'win'; winner: 'good' | 'evil' }
  | { op: 'ask'; target: number; candidates: readonly string[]; question: string }
  | { op: 'message'; audience: RuleAudience; text: string }

export interface RuleRuling {
  mode: 'normal' | 'exception'
  reason: string
  sources: readonly string[]
  tools: readonly GrimoireTool[]
}

export interface RuleGuess { seat: number; roleId: string }

export interface BallotContext {
  ballotId: string
  target: number
  voter: number
  /** 本次有投票资格的席位，按目标下一席起顺时针排列，目标最后。 */
  order: readonly number[]
  position: number
  votes: number
  threshold: number
  pendingSeats: readonly number[]
  pendingExecution: number | null
  /** 旧字段兼容：采样前为 think，进入逐席采样后为 confirm。优先读取 state。 */
  phase?: 'think' | 'confirm'
  /** 正式提名后的发言、5 秒缓冲、逐席采样和结束阶段。 */
  state: 'statements' | 'buffer' | 'sampling' | 'finished'
  /** 被提名方回应结束后的权威采样开始时间；尚未进入缓冲时为 null。 */
  samplingStartsAt: number | null
  /** 当前正在计票的席位及该席截止时间；未进入采样为 null。 */
  currentSeat: number | null
  currentDeadline: number | null
  /** 因无投票资格被跳过的席位。 */
  skipped: readonly number[]
  /** 已公开的当前提前票（每席最多一项）；隐藏票不进入此投影。 */
  intents: readonly { seat: number; choice: '赞成' | '反对' }[]
  /** 已到点采样并锁定的席位结果；choice 为 null 表示未提交或超时，不等于主动反对。 */
  samples: readonly { seat: number; choice: '赞成' | '反对' | null; status: 'chosen' | 'timeout' | 'unsubmitted' }[]
}

export interface NominationContext {
  actor: number | null
  target: number | null
  remainingNominators: readonly number[]
  pendingExecution: number | null
  votes: number
  threshold: number
  skipped: readonly number[]
  nominated: readonly number[]
}

export type RuleWindowInput = 'choose' | 'speak' | 'guess'
export type RuleWindowVisibility = 'private' | 'public'

export interface RuleWindow {
  id: string
  actor: RuleViewer
  expiresAt: number
  prompt?: string
  /** 通用输入类型：候选选择、文本输入或结构化座位/角色猜测；决定复用哪种既有规则动作。 */
  input?: RuleWindowInput
  /** 输入以私下或公开方式呈现；不改变窗口、回执或规则事件的投影受众。 */
  visibility?: RuleWindowVisibility
  /** 机制步骤的可选结构化用途，避免房间层依赖展示文案判断窗口职责。 */
  intent?: 'open-nominations' | 'nomination-turn' | 'nomination-reason' | 'nomination-response' | 'ballot-intent' | 'ballot-confirm'
  /** 白天主动技能所属阶段；房间只在对应阶段向本席展示并允许提交。 */
  dayPhase?: 'private' | 'public'
  /** 同一次正常提名投票的稳定标识；意向和按座次确认窗口共用。 */
  ballotId?: string
  /** 本次投票的权威上下文摘要：供玩家快速判断，不替代公开事件。 */
  ballot?: BallotContext
  /** 当前白天的权威提名摘要（仅提名相关窗口携带）。 */
  nomination?: NominationContext
  /** 通用猜测窗口最多允许的组数；用于一次提交的多组猜测。 */
  maxGuesses?: number
  /** 通用猜测窗口允许的座位候选 ID（显式分组，不从其他 ID 形态推断）。 */
  guessSeats?: readonly string[]
  /** 通用猜测窗口允许的角色候选 ID（显式分组，不从其他 ID 形态推断）。 */
  guessRoles?: readonly string[]
  /** 引擎内部等待计时窗，不向普通或主持视图暴露。 */
  timer?: true
  /** 旧字段：本窗接受 rule.speak（另有 skip 候选）；新窗口以 input:'speak' 与 visibility 声明。 */
  speech?: true
  /** 陈述正文长度上限（按 Unicode 字符计）。 */
  maxLength?: number
  candidates: readonly RuleCandidate[]
  adjudication?: {
    seat: number
    roleId: string
    hook: string
    rules: string
    reminders: readonly string[]
    sources?: readonly string[]
    /** 本钩子需要核查公聊时，由规则声明取证席位范围及是否取前一日。 */
    publicSpeech?: PublicSpeechRule
    /** 当前窗口允许提交的工具操作；缺省表示旧窗口未声明，保持全部旧操作，但 suppressDeaths 必须显式声明。 */
    allowedOps?: readonly GrimoireTool['op'][]
    /** 当前窗口生效的裁定约束说明；越权与条件仍由引擎校验拒绝。 */
    constraints?: readonly string[]
  }
}

export function ruleWindowInput(window: Pick<RuleWindow, 'input'>): RuleWindowInput {
  return window.input ?? 'choose'
}

export function ruleWindowVisibility(window: Pick<RuleWindow, 'visibility'>): RuleWindowVisibility {
  return window.visibility ?? 'public'
}

/** 猜测窗口的混合候选表还包含展示数据，只有显式跳过可以作为普通选择。 */
export function ruleWindowChoices(window: RuleWindow): readonly RuleCandidate[] {
  if (ruleWindowInput(window) !== 'guess') return window.candidates
  const skip = window.candidates.find(candidate => candidate.id === '跳过')
  return skip ? [{ id: skip.id, label: '跳过' }] : []
}

export const maxRuleGuesses = 20

export function ruleWindowAcceptsGuesses(window: RuleWindow, guesses: readonly RuleGuess[]): boolean {
  return ruleWindowInput(window) === 'guess' && window.maxGuesses !== undefined &&
    guesses.length <= window.maxGuesses && guesses.every(({ seat, roleId }) =>
      window.guessSeats?.includes(String(seat)) && window.guessRoles?.includes(roleId))
}

export function ruleWindowGuessGroups(window: Pick<RuleWindow, 'candidates' | 'guessSeats' | 'guessRoles'>) {
  const seatIds = new Set(window.guessSeats ?? [])
  const roleIds = new Set(window.guessRoles ?? [])
  return {
    seats: window.candidates.filter(candidate => seatIds.has(candidate.id)),
    roles: window.candidates.filter(candidate => roleIds.has(candidate.id)),
  }
}

export type RuleAction =
  | { type: 'rule.choose'; windowId: string; candidateId: string }
  | { type: 'rule.speak'; windowId: string; text: string }
  | { type: 'rule.guess'; windowId: string; guesses: readonly RuleGuess[] }
  | { type: 'rule.adjudicate'; windowId: string; ruling: RuleRuling }
  | { type: 'rule.intervene'; windowId: string; sourceSeat: number; reason: string }
  | { type: 'tick' }

export interface RuleCommand {
  requestId: RequestId
  epoch: number
  action: RuleAction
}

export type Json = null | boolean | number | string | readonly Json[] | { readonly [name: string]: Json }

export interface RuleEffectEvent {
  type: 'rule.effect'
  kind: string
  data: Json
}

export type RuleEvent = RuleEffectEvent | {
  type: 'rule.choice'
  window: RuleWindow
  candidateId: string | null
  at: number
  /** 仅陈述窗口的本人回执携带正文；公开正文由规则模块的公开事件发布。 */
  text?: string
  /** 仅结构化多组猜测窗口的本人回执。 */
  guesses?: readonly RuleGuess[]
}

/** 规则事件的只读审计条目：引擎内稳定游标、原受众与原始事件；只有规则事件自身带的时间。 */
export interface RuleEventAudit {
  cursor: Cursor
  audience: RuleAudience
  data: RuleEvent
  at?: number
}

export interface RuleView {
  viewer: RuleViewer
  epoch: number
  windows: RuleWindow[]
  cursor: Cursor
  /** 每条投影事件带引擎实际写入时刻 at，用于公开时间线与同毫秒规则因果排序；旧 fixture 可省略。 */
  events: { cursor: Cursor; data: RuleEvent; at?: number }[]
  grimoire?: Json
  /** 仅私密裁定视图携带：本桌公开规则和当次授权材料。 */
  materials?: AdjudicatorMaterials
}

const requestIdPattern = /^[A-Za-z0-9_-]{1,64}$/

export function isRuleId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value === value.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnly(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

export function parseRuleCommand(value: unknown): RuleCommand | null {
  if (!isRecord(value) || !hasOnly(value, 'requestId', 'epoch', 'action') ||
      typeof value.requestId !== 'string' || !requestIdPattern.test(value.requestId) ||
      typeof value.epoch !== 'number' || !Number.isSafeInteger(value.epoch) || value.epoch < 0 ||
      !isRecord(value.action)) return null

  const { requestId, epoch, action } = value
  if (action.type === 'tick' && hasOnly(action, 'type')) {
    return { requestId, epoch, action: { type: 'tick' } }
  }
  if (action.type === 'rule.choose' && hasOnly(action, 'type', 'windowId', 'candidateId') &&
      isRuleId(action.windowId) && isRuleId(action.candidateId)) {
    return { requestId, epoch, action: { type: 'rule.choose', windowId: action.windowId, candidateId: action.candidateId } }
  }
  if (action.type === 'rule.speak' && hasOnly(action, 'type', 'windowId', 'text') &&
      isRuleId(action.windowId) && text(action.text)) {
    return { requestId, epoch, action: { type: 'rule.speak', windowId: action.windowId, text: action.text.trim() } }
  }
  if (action.type === 'rule.guess' && hasOnly(action, 'type', 'windowId', 'guesses') &&
      isRuleId(action.windowId) && Array.isArray(action.guesses) && action.guesses.length <= maxRuleGuesses &&
      action.guesses.every(item => isRecord(item) && hasOnly(item, 'seat', 'roleId') &&
        seat(item.seat) && isRuleId(item.roleId))) {
    return { requestId, epoch, action: { type: 'rule.guess', windowId: action.windowId,
      guesses: action.guesses.map(item => ({ seat: item.seat as number, roleId: item.roleId as string })) } }
  }
  if (action.type === 'rule.intervene' && hasOnly(action, 'type', 'windowId', 'sourceSeat', 'reason') &&
      isRuleId(action.windowId) && seat(action.sourceSeat) && text(action.reason)) {
    return { requestId, epoch, action: { type: 'rule.intervene', windowId: action.windowId,
      sourceSeat: action.sourceSeat, reason: action.reason } }
  }
  if (action.type === 'rule.adjudicate' && hasOnly(action, 'type', 'windowId', 'ruling') &&
      isRuleId(action.windowId) && validRuling(action.ruling)) {
    return { requestId, epoch, action: { type: 'rule.adjudicate', windowId: action.windowId, ruling: action.ruling } }
  }
  return null
}

const seat = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 100_000
const oneOf = (value: unknown, options: readonly string[]) => typeof value === 'string' && options.includes(value)
function json(value: unknown): value is Json {
  return value === null || typeof value === 'boolean' || typeof value === 'string' ||
    typeof value === 'number' && Number.isFinite(value) ||
    Array.isArray(value) && value.every(json) || isRecord(value) && Object.values(value).every(json)
}
function expiry(value: unknown): boolean {
  return value === null || isRecord(value) && hasOnly(value, 'phase', 'day') &&
    oneOf(value.phase, ['night', 'dawn', 'dayEnd']) && seat(value.day)
}
function tool(value: unknown): value is GrimoireTool {
  if (!isRecord(value)) return false
  switch (value.op) {
    case 'mark': return hasOnly(value, 'op', 'id', 'target', 'label', 'value', 'expires') &&
      isRuleId(value.id) && seat(value.target) && text(value.label) && json(value.value) && expiry(value.expires)
    case 'effect': return hasOnly(value, 'op', 'id', 'target', 'status', 'expires', 'policy') &&
      isRuleId(value.id) && seat(value.target) && oneOf(value.status,
        ['poisoned', 'drunken', 'disabled', 'protected', 'suppressed', 'abilityAfterDeath', 'apparentDead']) &&
      expiry(value.expires) && oneOf(value.policy, ['persistent', 'source-alive', 'source-active', 'source-role'])
    case 'remove': return hasOnly(value, 'op', 'id') && isRuleId(value.id)
    case 'ability': return hasOnly(value, 'op', 'target', 'roleId') && seat(value.target) && (value.roleId === null || isRuleId(value.roleId))
    case 'role': return hasOnly(value, 'op', 'target', 'roleId') && seat(value.target) && isRuleId(value.roleId)
    case 'alignment': return hasOnly(value, 'op', 'target', 'alignment') && seat(value.target) && oneOf(value.alignment, ['good', 'evil'])
    case 'perceived': return hasOnly(value, 'op', 'target', 'roleId', 'alignment') && seat(value.target) &&
      (value.roleId === null || isRuleId(value.roleId)) && (value.alignment === null || oneOf(value.alignment, ['good', 'evil']))
    case 'wake': return hasOnly(value, 'op', 'target', 'awake') && seat(value.target) && typeof value.awake === 'boolean'
    case 'kill': return hasOnly(value, 'op', 'target', 'cause') && seat(value.target) && oneOf(value.cause, ['demon', 'execution', 'ability', 'unpreventable'])
    case 'revive': return hasOnly(value, 'op', 'target', 'resetAbility') && seat(value.target) && typeof value.resetAbility === 'boolean'
    case 'death': return hasOnly(value, 'op', 'prevent', 'target') && typeof value.prevent === 'boolean' && seat(value.target)
    case 'suppressDeaths': return hasOnly(value, 'op', 'suppressDemon') && typeof value.suppressDemon === 'boolean'
    case 'vote': return hasOnly(value, 'op', 'target', 'counts') && seat(value.target) && typeof value.counts === 'boolean'
    case 'nomination': return hasOnly(value, 'op', 'cancel') && typeof value.cancel === 'boolean'
    case 'schedule': return hasOnly(value, 'op', 'target', 'hook') && seat(value.target) && oneOf(value.hook, ['firstNight', 'night', 'day'])
    case 'holdWin': return hasOnly(value, 'op', 'hold') && typeof value.hold === 'boolean'
    case 'win': return hasOnly(value, 'op', 'winner') && oneOf(value.winner, ['good', 'evil'])
    case 'ask': return hasOnly(value, 'op', 'target', 'candidates', 'question') && seat(value.target) && text(value.question) &&
      Array.isArray(value.candidates) && value.candidates.length > 0 && value.candidates.length <= 128 &&
      value.candidates.every(isRuleId) && new Set(value.candidates).size === value.candidates.length
    case 'message': return hasOnly(value, 'op', 'audience', 'text') && text(value.text) &&
      (value.audience === 'public' || Array.isArray(value.audience) && value.audience.length > 0 &&
        value.audience.every(item => item === 'moderator' || seat(item)))
    default: return false
  }
}
function validRuling(value: unknown): value is RuleRuling {
  return isRecord(value) && hasOnly(value, 'mode', 'reason', 'sources', 'tools') &&
    oneOf(value.mode, ['normal', 'exception']) && text(value.reason) && Array.isArray(value.sources) &&
    value.sources.length > 0 && value.sources.every(isRuleId) && Array.isArray(value.tools) &&
    value.tools.length <= 64 && value.tools.every(tool)
}
