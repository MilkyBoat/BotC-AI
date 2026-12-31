import type { DeveloperActor, DeveloperEvent, DeveloperRoomView } from '../../../../packages/contracts/src/developer.ts'
import type { RuleViewer } from '../../../../packages/contracts/src/rules.ts'

export type TimelineCategory = 'chat' | 'ruling' | 'skill' | 'system'
export type TimelineSource = '玩家自述' | '玩家动作' | '玩家选择' | '说书人裁定' | '规则记录' | '系统事实' | '服务端回执'

export interface TimelineItem {
  id: string
  at: number
  category: TimelineCategory
  source: TimelineSource
  title: string
  text?: string
  detail?: string
  note?: string
  round?: string
  status?: string
  timeKind?: 'receipt' | 'event' | 'message' | 'snapshot'
}

type JsonObject = Record<string, unknown>
type ChatKind = 'chat.public' | 'chat.private' | 'chat.pass'

interface ChatFact {
  kind: ChatKind
  from: number
  to?: number
  at: number
  text?: string
}

interface PromptSnapshot {
  event: DeveloperEvent
  prompt: JsonObject
  round?: string
}

export interface DecisionContext {
  actor: DeveloperActor
  events: DeveloperEvent[]
  snapshots: PromptSnapshot[]
}

type ActionTool = 'botc_chat' | 'botc_rule' | 'botc_choose' | 'botc_speak'

export interface Proposal {
  tool?: ActionTool
  args?: JsonObject
  receipt: DeveloperEvent
  order: number
}

type ParsedChat =
  | { kind: 'chat.public' }
  | { kind: 'chat.private'; to: number }
  | { kind: 'chat.pass' }

const seatLabel = (seat: number) => `${seat} 号玩家`
const agentSeatLabel = (seat: number) => seatLabel(seat)

const phaseLabels: Record<string, string> = { day: '白天', night: '夜晚', opening: '开局', discussion: '讨论' }
const hookLabels: Record<string, string> = {
  setup: '开局', firstNight: '首夜', night: '夜晚', dawn: '黎明', day: '白天',
  nomination: '提名', afterVote: '投票后', dayEnd: '日终', beforeDeath: '死亡前',
  afterDeath: '死亡后', death: '死亡', checkWin: '胜负检查', intervention: '干预',
}
const causeLabels: Record<string, string> = {
  night: '夜晚', demon: '恶魔', execution: '处决', ability: '技能', unpreventable: '无法阻止',
}
const effectLabels: Record<string, string> = {
  poisoned: '中毒', drunken: '醉酒', disabled: '能力失效', protected: '受到保护',
  suppressed: '停止唤醒', abilityAfterDeath: '死后保留能力', apparentDead: '假死',
}
const fieldNames: Record<string, string> = {
  player: '席位', target: '目标', seat: '席位', actor: '发起人', roleId: '角色', role: '角色',
  alignment: '阵营', phase: '阶段', day: '天数', winner: '胜方', cause: '原因', answer: '回答',
  text: '内容', question: '问题', value: '值', label: '标签', status: '状态', candidates: '候选',
  yesVotes: '赞成票', demonVotes: '恶魔票', nominate: '提名', demons: '恶魔', minions: '爪牙',
}
const ruleEventTitles: Record<string, string> = {
  'opening-information': '开局技能信息', information: '技能信息', roleInformation: '角色信息',
  'fortuneTellerInfo': '占卜师信息', 'undertakerInfo': '送葬者信息', 'ravenkeeperInfo': '守鸦人信息',
  'godfather-information': '教父信息', seamstress: '裁缝信息', dreamer: '筑梦师信息',
  'evil-team': '邪恶阵营信息', 'evil-bluffs': '恶魔伪装角色', identity: '身份告知',
  'adjudicated-message': '说书人告知',
  sagePlayers: '贤者信息', 'twin-identity': '双子身份信息', roleChanged: '角色变化',
  'player-died': '玩家死亡', 'player-executed': '玩家被处决', 'player-revived': '玩家复活',
  'game-over': '对局结束', nomination: '玩家提名', 'ballot-opened': '开始投票', 'ballot-sampling': '逐席计票',
  'ballot-result': '投票结果', 'nomination-turn': '提名回合', execution: '处决结果',
  'nomination-reason': '提名理由陈述', 'nomination-response': '被提名者回应',
  'ballot-intent': '公开提前票', 'ballot-confirm': '采样锁定', 'ballot-confirmed': '采样锁定',
  'nomination.unsubmitted': '未提交提名环节', 'speech.unsubmitted': '未提交发言', 'chat.pass': '放弃私聊',
  'ability-question': '技能询问', 'ability-answer': '技能回答', 'ability-choice': '技能选择',
  privateQuestion: '私下询问', publicClaim: '公开发言', publicGuess: '公开猜测',
  publicChoice: '公开选择', clockmaker: '钟表匠信息', flowergirl: '卖花女信息',
  townCrier: '报童信息', oracle: '神谕信息', mathematician: '数学家信息',
  artistAnswer: '艺术家回答', jugglerCount: '杂耍者次数', savant: '博学者信息', madness: '疯狂状态',
}
const systemFactKinds = new Set([
  'player-died', 'player-executed', 'player-revived', 'game-over', 'nomination',
  'ballot-opened', 'ballot-sampling', 'ballot-result', 'nomination-turn', 'execution',
  'nomination-reason', 'nomination-response', 'ballot-intent', 'ballot-confirm', 'ballot-confirmed',
  'nomination.unsubmitted', 'speech.unsubmitted', 'chat.pass', 'nomination.skip', 'nomination.timeout', 'speech.skip',
  'speech.timeout',
])
const skippedRuleKinds = new Set(['phase'])

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function seatNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function parseObject(text: unknown): JsonObject | undefined {
  if (typeof text !== 'string') return undefined
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function parsePromptText(text: string): JsonObject | undefined {
  const start = text.indexOf('{')
  return start < 0 ? undefined : parseObject(text.slice(start))
}

function timestampOf(at: string): number {
  const value = Date.parse(at)
  return Number.isFinite(value) ? value : 0
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

function phaseLabel(value: string): string {
  return phaseLabels[value] ?? value
}

function causeLabel(value: unknown): string | undefined {
  return typeof value === 'string' ? causeLabels[value] ?? value : undefined
}

function roundLabel(phase: unknown, day: unknown, hook?: unknown): string | undefined {
  if (day === 0 && hook === 'setup') return '开局'
  const parts: string[] = []
  if (typeof day === 'number' && Number.isFinite(day) && day > 0) parts.push(`第 ${day} 天`)
  if (typeof phase === 'string' && phase) parts.push(phaseLabel(phase))
  const hookText = typeof hook === 'string' ? hookLabels[hook] : undefined
  if (hookText && !parts.includes(hookText)) parts.push(hookText)
  return parts.length ? parts.join(' · ') : undefined
}

function recentRound(recent: unknown): string | undefined {
  if (!Array.isArray(recent)) return undefined
  let round: string | undefined
  for (const item of recent) {
    if (!isRecord(item) || !isRecord(item.data) || item.data.type !== 'rule.effect' || typeof item.data.kind !== 'string') continue
    if (item.data.kind === 'phase' && isRecord(item.data.data)) {
      round = roundLabel(item.data.data.phase, item.data.data.day) ?? round
    } else if (item.data.kind === 'day-start' || item.data.kind === 'night-start') {
      const data = isRecord(item.data.data) ? item.data.data : undefined
      round = roundLabel(item.data.kind === 'day-start' ? 'day' : 'night', data?.day) ?? round
    }
  }
  return round
}

function roundForPrompt(prompt: JsonObject | undefined): string | undefined {
  if (!prompt) return undefined
  const window = isRecord(prompt.window) ? prompt.window : undefined
  const hook = window && typeof window.hook === 'string' ? window.hook : undefined
  if (isRecord(prompt.grimoire)) {
    const round = roundLabel(prompt.grimoire.phase, prompt.grimoire.day, hook)
    if (round) return round
  }
  const recent = recentRound(prompt.recent)
  if (!recent) return undefined
  if (hook && hookLabels[hook] && !recent.includes(hookLabels[hook])) return `${recent} · ${hookLabels[hook]}`
  return recent
}

export function namedRole(value: unknown, view: DeveloperRoomView): string {
  return typeof value === 'string' ? view.roleNames?.[value] ?? value : '未知'
}

function displayField(key: string, value: unknown, view: DeveloperRoomView): string {
  if (typeof value === 'number' && ['player', 'target', 'seat', 'actor'].includes(key)) return seatLabel(value)
  if (typeof value === 'string') {
    if (key === 'roleId' || key === 'role') return namedRole(value, view)
    if (['player', 'target', 'seat', 'actor'].includes(key) && /^[1-9]\d*$/.test(value)) return seatLabel(Number(value))
    if (key === 'phase') return phaseLabel(value)
    if (key === 'winner') return value === 'good' ? '善良阵营' : value === 'evil' ? '邪恶阵营' : value
    if (key === 'alignment') return value === 'good' ? '善良' : value === 'evil' ? '邪恶' : value
    if (key === 'cause') return causeLabel(value) ?? value
    return value
  }
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (value === null || value === undefined) return '无'
  if (Array.isArray(value)) return value.map(item => displayValue(item, view)).join('、')
  if (isRecord(value)) return summarizeObject(value, view)
  return String(value)
}

function summarizeObject(value: JsonObject, view: DeveloperRoomView): string {
  const keys = Object.keys(value)
  if (keys.length === 1 && keys[0] === 'text' && typeof value.text === 'string') return value.text
  return keys.map(key => `${fieldNames[key] ?? key}：${displayField(key, value[key], view)}`).join('；')
}

function displayValue(value: unknown, view: DeveloperRoomView): string {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'number') return String(value)
  if (value === null || value === undefined) return '无'
  if (Array.isArray(value)) return value.map(item => displayValue(item, view)).join('、')
  if (isRecord(value)) return summarizeObject(value, view)
  return String(value)
}

function candidateFallback(id: string, view: DeveloperRoomView): string {
  if (/^[1-9]\d*$/.test(id)) return `${id} 号位`
  return view.roleNames?.[id] ?? id
}

function candidateLabel(prompt: JsonObject | undefined, id: string, view: DeveloperRoomView): string {
  const candidates = prompt && Array.isArray(prompt.candidates) ? prompt.candidates : []
  for (const candidate of candidates) {
    if (isRecord(candidate) && candidate.id === id && typeof candidate.label === 'string') return candidate.label
  }
  return candidateFallback(id, view)
}

function isChatKind(value: unknown): value is ChatKind {
  return value === 'chat.public' || value === 'chat.private' || value === 'chat.pass'
}

export function parseTableMessage(value: unknown): (ChatFact & { explicitAt: boolean }) | undefined {
  if (!isRecord(value) || !isChatKind(value.kind)) return undefined
  const from = seatNumber(value.from)
  if (from === undefined) return undefined
  const explicitAt = typeof value.at === 'number' && Number.isFinite(value.at)
  const at = explicitAt ? value.at as number : 0
  const withAt = (fact: Omit<ChatFact, 'at'>) => ({ ...fact, at, explicitAt })
  if (value.kind === 'chat.public') {
    const text = textOf(value.text)
    return text ? withAt({ kind: value.kind, from, text }) : undefined
  }
  if (value.kind === 'chat.pass') return withAt({ kind: value.kind, from })
  const to = seatNumber(value.to)
  if (to === undefined) return undefined
  const text = textOf(value.text)
  return text ? withAt({ kind: value.kind, from, to, text }) : undefined
}

function parseEvidenceChat(value: unknown): (Omit<ChatFact, 'at'> & { ref?: string }) | undefined {
  if (!isRecord(value) || !isRecord(value.source) || value.source.kind !== 'player') return undefined
  const from = seatNumber(value.source.seat)
  const text = textOf(value.text)
  if (from === undefined || !text) return undefined
  const ref = textOf(value.ref)
  if (value.audience === 'public') return { kind: 'chat.public', from, text, ...(ref ? { ref } : {}) }
  if (!Array.isArray(value.audience)) return undefined
  const seats = value.audience.map(seatNumber).filter((seat): seat is number => seat !== undefined)
  if (seats.length !== 2 || !seats.includes(from)) return undefined
  const to = seats.find(seat => seat !== from)
  return to === undefined ? undefined : { kind: 'chat.private', from, to, text, ...(ref ? { ref } : {}) }
}

function chatFingerprint(fact: { kind: ChatKind; from: number; to?: number; text?: string }): string {
  return [fact.kind, fact.from, fact.to ?? '', fact.text ?? ''].join('|')
}

function chatItem(id: string, at: number, fact: ChatFact, fromLabel: string, extra: { status?: string; detail?: string; round?: string; timeKind?: TimelineItem['timeKind'] } = {}): TimelineItem {
  let title: string
  if (fact.kind === 'chat.public') title = `${fromLabel}公开发言`
  else if (fact.kind === 'chat.private') title = `${fromLabel} → ${seatLabel(fact.to!)}（私聊）`
  else title = `${fromLabel}放弃本阶段私聊`
  const message = fact.kind === 'chat.public' || fact.kind === 'chat.private'
  return {
    id, at, category: 'chat', source: message ? '玩家自述' : '玩家动作', title,
    ...(message && fact.text ? { text: fact.text } : {}),
    ...(extra.detail ? { detail: extra.detail } : {}),
    ...(extra.round ? { round: extra.round } : {}),
    ...(extra.status ? { status: extra.status } : {}),
    ...(extra.timeKind ? { timeKind: extra.timeKind } : {}),
  }
}

function parseChatChoice(choice: string): ParsedChat | undefined {
  if (choice === 'chat.public') return { kind: 'chat.public' }
  if (choice === 'chat.pass') return { kind: 'chat.pass' }
  const privateMatch = /^chat\.private:([1-9]\d*)$/.exec(choice)
  if (privateMatch) return { kind: 'chat.private', to: Number(privateMatch[1]) }
  return undefined
}

function actionTypeFor(tool: ActionTool, args: JsonObject): string | undefined {
  if (tool === 'botc_chat') return typeof args.choice === 'string' ? parseChatChoice(args.choice)?.kind : undefined
  if (tool === 'botc_choose') return textOf(args.candidateId) ? 'rule.choose' : undefined
  if (tool === 'botc_speak') return textOf(args.text) ? 'rule.speak' : undefined
  return Array.isArray(args.tools) ? 'rule.adjudicate' : undefined
}

function modelKey({ details }: DeveloperEvent): string | undefined {
  const { modelRequest, turn, step, tool } = details
  if ((typeof modelRequest !== 'string' && typeof modelRequest !== 'number') ||
      typeof turn !== 'number' || typeof step !== 'number' || typeof tool !== 'string') return undefined
  return JSON.stringify([modelRequest, turn, step, tool])
}

export function decisionContexts(view: DeveloperRoomView): DecisionContext[] {
  const contexts: DecisionContext[] = []
  for (const agent of view.agents) {
    const groups = new Map<string, DeveloperEvent[]>()
    for (const event of agent.events) {
      const key = event.decisionId || `${event.windowId}:${event.at}`
      const list = groups.get(key) ?? []
      list.push(event)
      groups.set(key, list)
    }
    for (const events of groups.values()) {
      const snapshots: PromptSnapshot[] = []
      for (const event of events) {
        const input = event.event === 'session_input' && event.content?.kind === 'input'
        const view = event.event === 'tool_result' && event.details.tool === 'botc_view' &&
          !event.details.toolError && event.content?.kind === 'result'
        if (!input && !view) continue
        const prompt = event.content ? parsePromptText(event.content.text) : undefined
        if (!prompt) continue
        const round = input ? roundForPrompt(prompt) : undefined
        snapshots.push({ event, prompt, ...(round ? { round } : {}) })
      }
      contexts.push({ actor: agent.actor, events, snapshots })
    }
  }
  return contexts
}

function actionToolFor(action: string): Proposal['tool'] | undefined {
  if (action.startsWith('chat.')) return 'botc_chat'
  if (action === 'rule.choose') return 'botc_choose'
  if (action === 'rule.speak') return 'botc_speak'
  if (action === 'rule.adjudicate') return 'botc_rule'
  return undefined
}

export function acceptedProposals(context: DecisionContext): Proposal[] {
  const proposals: Proposal[] = []
  const modelCalls = new Map<string, number | null>()
  const dispatchCounts = new Map<string, number>()
  for (const [index, event] of context.events.entries()) {
    const key = modelKey(event)
    if (!key) continue
    if (event.event === 'model_tool') modelCalls.set(key, modelCalls.has(key) ? null : index)
    if (event.event === 'tool_dispatched') dispatchCounts.set(key, (dispatchCounts.get(key) ?? 0) + 1)
  }

  const active = new Map<DeveloperEvent, number>()
  const submitted = new Set<DeveloperEvent>()
  let pendingCount = 0
  let pending: Pick<Proposal, 'tool' | 'args'> | undefined
  for (const [index, event] of context.events.entries()) {
    if (event.event === 'tool_dispatched') {
      active.set(event, index)
    } else if (event.event === 'tool_result') {
      const toolIndex = seatNumber(event.details.toolIndex)
      if (toolIndex === undefined) continue
      const key = modelKey(event)
      if (!key) continue
      const matches = [...active.keys()].filter(call => call.details.toolIndex === toolIndex && modelKey(call) === key)
      if (matches.length === 1) active.delete(matches[0]!)
    } else if (event.event === 'engine_submit') {
      pendingCount++
      pending = undefined
      if (pendingCount !== 1) continue
      const action = textOf(event.details.action)
      const tool = action ? actionToolFor(action) : undefined
      if (!tool) continue
      pending = { tool }
      // 回执只跟随实际提交；同类调用并存时，不能按分派顺序猜是哪一个提交。
      const matching = [...active].filter(([call]) => call.details.tool === tool)
      if (matching.length !== 1) continue
      const [call, dispatchIndex] = matching[0]!
      if (submitted.has(call)) continue
      submitted.add(call)
      const key = modelKey(call)
      if (!key || dispatchCounts.get(key) !== 1) continue
      const modelIndex = modelCalls.get(key)
      if (modelIndex == null || modelIndex >= dispatchIndex) continue
      const content = context.events[modelIndex]?.content
      const args = content?.kind === 'arguments' && !content.truncated ? parseObject(content.text) : undefined
      if (args && actionTypeFor(tool, args) === action) pending.args = args
    } else if (event.event === 'engine_receipt') {
      if (event.details.ok === true) proposals.push({ ...pending, receipt: event, order: index })
      pendingCount = Math.max(0, pendingCount - 1)
      pending = undefined
    }
  }
  return proposals
}

function receiptStatus(proposal: Proposal): string {
  const replayed = proposal.receipt.details.replayed === true
  if (proposal.tool === 'botc_rule') return replayed ? '指令已受理（重复确认）' : '指令已受理'
  return replayed ? '服务端已受理（重复确认）' : '服务端已受理'
}

export function ruleItem(op: JsonObject, base: Omit<TimelineItem, 'id' | 'title' | 'category'>, view: DeveloperRoomView): Omit<TimelineItem, 'id'> | undefined {
  const defaultCategory: TimelineCategory = 'ruling'
  const operation = textOf(op.op)
  if (!operation) return undefined
  const target = seatNumber(op.target)
  const withItem = (title: string, text?: string, detail?: string, category: TimelineCategory = defaultCategory): Omit<TimelineItem, 'id'> => ({
    ...base, category, title, ...(text ? { text } : {}), ...(detail ? { detail } : {}),
  })
  switch (operation) {
    case 'message': {
      const text = textOf(op.text)
      if (!text) return undefined
      if (op.audience === 'public') return withItem('说书人指令：公开发布规则信息', text, undefined, 'ruling')
      if (!Array.isArray(op.audience)) return undefined
      const seats = op.audience.map(seatNumber).filter((seat): seat is number => seat !== undefined)
      if (!seats.length) return undefined
      return withItem(`说书人指令：向 ${seats.map(seatLabel).join('、')} 发送规则告知`, text, undefined, 'ruling')
    }
    case 'ask': {
      const question = textOf(op.question)
      if (target === undefined || !question) return undefined
      const candidates = Array.isArray(op.candidates)
        ? op.candidates.filter((id): id is string => typeof id === 'string').map(id => candidateFallback(id, view)) : []
      return withItem(`说书人指令：询问 ${seatLabel(target)}`, question,
        candidates.length ? `候选：${candidates.join('、')}` : undefined, 'ruling')
    }
    case 'mark': {
      if (target === undefined) return undefined
      const label = textOf(op.label) ?? '未命名标记'
      const value = op.value === null || op.value === undefined ? undefined : displayValue(op.value, view)
      return withItem(`说书人指令：提交标记「${label}」→ ${seatLabel(target)}`, undefined,
        value ? `值：${value}` : undefined)
    }
    case 'effect':
      return target === undefined ? undefined
        : withItem(`说书人指令：提交效果操作 → ${seatLabel(target)}「${effectLabels[String(op.status)] ?? String(op.status)}」`)
    case 'remove': {
      const id = textOf(op.id)
      return id ? withItem(`说书人指令：提交移除操作 → 「${id}」`) : undefined
    }
    case 'ability':
      return target === undefined ? undefined
        : withItem(op.roleId === null ? `说书人指令：提交清除获得能力操作 → ${seatLabel(target)}`
          : `说书人指令：提交设置获得能力操作 → ${seatLabel(target)}「${namedRole(op.roleId, view)}」`)
    case 'role':
      return target === undefined ? undefined
        : withItem(`说书人指令：提交角色变更操作 → ${seatLabel(target)}「${namedRole(op.roleId, view)}」`)
    case 'perceived':
      return target === undefined ? undefined
        : withItem(op.roleId === null ? `说书人指令：提交清除感知角色操作 → ${seatLabel(target)}`
          : `说书人指令：提交感知角色变更操作 → ${seatLabel(target)}「${namedRole(op.roleId, view)}」`)
    case 'alignment':
      return target === undefined ? undefined
        : withItem(`说书人指令：提交阵营变更操作 → ${seatLabel(target)}「${op.alignment === 'evil' ? '邪恶' : '善良'}」`)
    case 'wake':
      return target === undefined ? undefined
        : withItem(`说书人指令：${op.awake ? '唤醒' : '停止唤醒'} ${seatLabel(target)}`)
    case 'kill':
      return target === undefined ? undefined
        : withItem(`说书人指令：提交击杀操作 → ${seatLabel(target)}（${causeLabel(op.cause) ?? '规则'}）`)
    case 'death':
      return target === undefined ? undefined
        : withItem(`说书人指令：提交${op.prevent ? '阻止' : '执行'}出局处理 → ${seatLabel(target)}`)
    case 'revive':
      return target === undefined ? undefined : withItem(`说书人指令：提交复活操作 → ${seatLabel(target)}`)
    case 'vote':
      return target === undefined ? undefined
        : withItem(`说书人指令：${seatLabel(target)}${op.counts ? '计入' : '不计入'}本次投票`)
    case 'nomination':
      return withItem(`说书人指令：${op.cancel ? '取消' : '允许'}本次提名`)
    case 'schedule':
      return target === undefined ? undefined
        : withItem(`说书人指令：为 ${seatLabel(target)} 安排${hookLabels[String(op.hook)] ?? '后续'}行动`)
    case 'holdWin':
      return withItem(`说书人指令：提交${op.hold ? '暂缓' : '恢复'}胜负结算`, undefined, undefined, 'ruling')
    case 'win':
      return withItem(`说书人指令：提交胜负结算 → ${op.winner === 'good' ? '善良' : op.winner === 'evil' ? '邪恶' : String(op.winner)}阵营`,
        undefined, undefined, 'ruling')
    default:
      return withItem(`说书人指令：${operation}`)
  }
}

function proposalItems(proposal: Proposal, context: DecisionContext, view: DeveloperRoomView): { items: TimelineItem[]; asked?: string } {
  const { actor } = context
  const latest = [...context.snapshots].reverse().find(snapshot => snapshot.event.event === 'session_input') ?? context.snapshots.at(-1)
  const round = [...context.snapshots].reverse().find(snapshot => snapshot.event.event === 'session_input' && snapshot.round)?.round
  const prompt = latest?.prompt
  const status = receiptStatus(proposal)
  const at = timestampOf(proposal.receipt.at)
  const timeKind = 'receipt' as const
  const baseId = `proposal:${String(actor)}:${proposal.receipt.decisionId}:${proposal.receipt.at}:${proposal.order}`
  if (!proposal.args) {
    const label = actor === 'moderator' ? '说书人' : actor === 'publicHost' ? '公开主持' : seatLabel(actor)
    const category: TimelineCategory = proposal.tool === 'botc_chat' ? 'chat' : actor === 'moderator' ? 'ruling' : 'skill'
    const source: TimelineSource = proposal.tool === 'botc_chat' ? '玩家动作'
      : proposal.tool === 'botc_choose' && actor !== 'moderator' ? '玩家选择' : '服务端回执'
    const title = proposal.tool === 'botc_rule' ? '说书人指令' : `${label}的操作回执`
    return {
      items: [{
        id: `${baseId}:unknown`, at, category, source, title: `${title}（参数不可确认）`,
        text: '参数缺失、无法解析，或回执无法唯一对应到工具调用。',
        note: '只确认服务端已受理，实际效果以规则事件为准。',
        status, timeKind,
      }],
    }
  }
  const argsNow = proposal.args
  if (proposal.tool === 'botc_chat') {
    if (typeof actor !== 'number') return { items: [] }
    const choice = textOf(argsNow.choice)
    const parsed = choice ? parseChatChoice(choice) : undefined
    if (!parsed) return { items: [] }
    const message = textOf(argsNow.text)
    const hasMessage = parsed.kind === 'chat.public' || parsed.kind === 'chat.private'
    if (hasMessage && !message) return { items: [] }
    const fact: ChatFact = {
      ...parsed, from: actor, at,
      ...(hasMessage && message ? { text: message } : {}),
    }
    return { items: [chatItem(`${baseId}:chat`, at, fact, agentSeatLabel(actor), { status, timeKind, ...(round ? { round } : {}) })] }
  }
  if (proposal.tool === 'botc_speak') {
    if (typeof actor !== 'number') return { items: [] }
    const content = textOf(argsNow.text)
    if (!content) return { items: [] }
    return {
      items: [{
        id: `${baseId}:speak`, at, category: 'skill', source: '玩家动作',
        title: `${agentSeatLabel(actor)}提交${prompt?.visibility === 'private' ? '私下文本' : '规则文本'}`,
        text: content,
        note: '规则引擎已受理输入，实际受众与效果以规则事件为准。',
        status, timeKind, ...(round ? { round } : {}),
      }],
    }
  }
  if (proposal.tool === 'botc_choose') {
    const candidateId = textOf(argsNow.candidateId)
    if (!candidateId) return { items: [] }
    const selected = candidateLabel(prompt, candidateId, view)
    const question = textOf(prompt?.question)
    const title = actor === 'moderator' ? '说书人选择' : actor === 'publicHost' ? '公开主持选择' : `${agentSeatLabel(actor)}技能选择`
    return {
      items: [{
        id: `${baseId}:choose`, at, category: actor === 'moderator' ? 'ruling' : 'skill',
        source: actor === 'moderator' ? '说书人裁定' : '玩家选择', title,
        text: question ? `${question} → 选择：${selected}` : `选择：${selected}`,
        note: actor === 'moderator'
          ? '规则引擎已受理该选择，不代表后续裁定或效果已经完成。'
          : '规则引擎已受理该选择，不代表技能效果或后续结算已完成。',
        status, timeKind, ...(round ? { round } : {}),
      }],
    }
  }
  if (actor !== 'moderator' || !Array.isArray(argsNow.tools)) return { items: [] }
  const items: TimelineItem[] = []
  const asked: string[] = []
  for (const [index, rawTool] of argsNow.tools.entries()) {
    if (!isRecord(rawTool)) continue
    const base = {
      at, source: '说书人裁定' as const, status, timeKind,
      note: '仅表示服务端受理该指令，不代表规则效果已发生；真实死亡、胜负和告知以规则事件为准。',
      ...(round ? { round } : {}),
    }
    const item = ruleItem(rawTool, base, view)
    if (!item) continue
    if (rawTool.op === 'ask') {
      const question = textOf(rawTool.question)
      if (question) asked.push(question)
    }
    items.push({ ...item, id: `${baseId}:rule:${index}` })
  }
  return { items, ...(asked.length ? { asked: asked.join('\n') } : {}) }
}

export function ruleEventTitle(kind: string): string {
  return ruleEventTitles[kind] ?? '规则信息'
}

export function ruleEventText(kind: string, payload: unknown, view: DeveloperRoomView): string {
  if (kind === 'evil-bluffs' && Array.isArray(payload)) {
    const roles = payload.filter((id): id is string => typeof id === 'string').map(id => namedRole(id, view))
    return roles.length ? `伪装角色：${roles.join('、')}` : '无伪装角色'
  }
  if (typeof payload === 'string') return payload
  if (!isRecord(payload)) return displayValue(payload, view)
  switch (kind) {
    case 'player-died': {
      const player = seatNumber(payload.player)
      const cause = causeLabel(payload.cause)
      if (player !== undefined) return `${seatLabel(player)}死亡${cause ? `（${cause}）` : ''}`
      break
    }
    case 'player-executed': {
      const player = seatNumber(payload.player)
      if (player !== undefined) return `${seatLabel(player)}被处决`
      break
    }
    case 'player-revived': {
      const player = seatNumber(payload.player)
      if (player !== undefined) return `${seatLabel(player)}复活`
      break
    }
    case 'game-over': {
      if (payload.winner === 'good' || payload.winner === 'evil') {
        return `${payload.winner === 'good' ? '善良' : '邪恶'}阵营获胜`
      }
      break
    }
    case 'nomination': {
      const actor = seatNumber(payload.actor)
      const target = seatNumber(payload.target)
      if (actor !== undefined && target !== undefined) return `${seatLabel(actor)}提名 ${seatLabel(target)}`
      break
    }
    case 'nomination-reason':
    case 'nomination-response': {
      const actor = seatNumber(payload.actor)
      const target = seatNumber(payload.target)
      const text = textOf(payload.text)
      if (actor !== undefined && target !== undefined) {
        return kind === 'nomination-reason'
          ? `${seatLabel(actor)}陈述提名 ${seatLabel(target)} 的理由：${text ?? ''}`
          : `${seatLabel(actor)}回应 ${seatLabel(target)} 的提名：${text ?? ''}`
      }
      break
    }
    case 'ballot-intent': {
      const seat = seatNumber(payload.seat) ?? seatNumber(payload.actor)
      const target = seatNumber(payload.target)
      const choice = textOf(payload.choice)
      if (seat !== undefined) {
        return `${seatLabel(seat)}公开提前票${target === undefined ? '' : `对 ${seatLabel(target)}`}：${choice ?? '无'}（未计票，可改票）`
      }
      break
    }
    case 'ballot-confirm':
    case 'ballot-confirmed': {
      const seat = seatNumber(payload.seat) ?? seatNumber(payload.actor)
      const target = seatNumber(payload.target)
      const choice = textOf(payload.choice)
      if (seat !== undefined) {
        if (payload.choice === null || payload.status === 'unsubmitted' || payload.status === 'timeout') {
          return `${seatLabel(seat)}${target === undefined ? '' : `对 ${seatLabel(target)}`}的提前票未计票（${payload.status === 'unsubmitted' ? '未提交' : '到点无有效票'}）`
        }
        return `${seatLabel(seat)}锁定${target === undefined ? '' : `对 ${seatLabel(target)}`}的票：${choice ?? '无'}`
      }
      break
    }
    case 'ballot-result': {
      const player = seatNumber(payload.player)
      if (player !== undefined && typeof payload.votes === 'number') {
        return `${seatLabel(player)}获得 ${payload.votes} 张赞成票`
      }
      if (Array.isArray(payload.yesVotes)) {
        return `投票结果：${payload.yesVotes.length} 张赞成票`
      }
      break
    }
    case 'ballot-opened': {
      const player = seatNumber(payload.player)
      if (player !== undefined) return `开始对 ${seatLabel(player)} 投票`
      break
    }
    case 'ballot-sampling': {
      const player = seatNumber(payload.player)
      const phase = textOf(payload.phase)
      const current = seatNumber(payload.currentSeat)
      if (phase === 'buffer') return `回应结束，等待 5 秒后开始逐席计票`
      if (phase === 'sampling' && current !== undefined) return `正在计票：${seatLabel(current)}`
      if (phase === 'finished') return `逐席计票完成${player === undefined ? '' : `（${seatLabel(player)}）`}`
      break
    }
    case 'nomination-reason':
    case 'nomination-response': {
      const actor = seatNumber(payload.actor)
      const target = seatNumber(payload.target)
      const text = textOf(payload.text)
      if (actor !== undefined && target !== undefined) {
        return kind === 'nomination-reason'
          ? `${seatLabel(actor)}陈述提名 ${seatLabel(target)} 的理由：${text ?? ''}`
          : `${seatLabel(actor)}回应 ${seatLabel(target)} 的提名：${text ?? ''}`
      }
      break
    }
    case 'ballot-intent': {
      const seat = seatNumber(payload.seat) ?? seatNumber(payload.actor)
      const target = seatNumber(payload.target)
      const choice = textOf(payload.choice)
      if (seat !== undefined) {
        return `${seatLabel(seat)}公开提前票${target === undefined ? '' : `对 ${seatLabel(target)}`}：${choice ?? '无'}（未计票，可改票）`
      }
      break
    }
    case 'ballot-confirm':
    case 'ballot-confirmed': {
      const seat = seatNumber(payload.seat) ?? seatNumber(payload.actor)
      const target = seatNumber(payload.target)
      const choice = textOf(payload.choice)
      if (seat !== undefined) {
        if (payload.choice === null || payload.status === 'unsubmitted' || payload.status === 'timeout') {
          return `${seatLabel(seat)}${target === undefined ? '' : `对 ${seatLabel(target)}`}的提前票未计票（${payload.status === 'unsubmitted' ? '未提交' : '到点无有效票'}）`
        }
        return `${seatLabel(seat)}锁定${target === undefined ? '' : `对 ${seatLabel(target)}`}的票：${choice ?? '无'}`
      }
      break
    }
    case 'ballot-result': {
      const player = seatNumber(payload.player)
      if (player !== undefined && typeof payload.votes === 'number') {
        return `${seatLabel(player)}获得 ${payload.votes} 张赞成票`
      }
      if (Array.isArray(payload.yesVotes)) {
        return `投票结果：${payload.yesVotes.length} 张赞成票`
      }
      break
    }
    case 'nomination.unsubmitted': {
      const seat = seatNumber(payload.seat)
      const phase = textOf(payload.phase)
      if (seat !== undefined) {
        if (phase === 'reason') return `${seatLabel(seat)}未提交提名理由`
        if (phase === 'response') return `${seatLabel(seat)}未提交回应`
        return `${seatLabel(seat)}未完成提名`
      }
      break
    }
    case 'speech.unsubmitted': {
      const seat = seatNumber(payload.seat)
      if (seat !== undefined) return `${seatLabel(seat)}未提交发言`
      break
    }
    case 'ability-question': {
      const text = textOf(payload.text)
      if (text) return text
      break
    }
    case 'evil-team': {
      const parts: string[] = []
      if ('demons' in payload && Array.isArray(payload.demons)) {
        const demons = payload.demons.map(seatNumber).filter((seat): seat is number => seat !== undefined).map(seatLabel)
        parts.push(`恶魔：${demons.join('、') || '无'}`)
      }
      if ('minions' in payload && Array.isArray(payload.minions)) {
        const minions = payload.minions.map(seatNumber).filter((seat): seat is number => seat !== undefined).map(seatLabel)
        parts.push(`爪牙：${minions.join('、') || '无'}`)
      }
      if (parts.length) return parts.join('；')
      break
    }
    case 'evil-bluffs': {
      const roles = Array.isArray(payload) ? payload.filter((id): id is string => typeof id === 'string').map(id => namedRole(id, view)) : []
      return roles.length ? `伪装角色：${roles.join('、')}` : '无伪装角色'
    }
    case 'identity': {
      const player = seatNumber(payload.player)
      const role = namedRole(payload.roleId, view)
      const alignment = payload.alignment === 'evil' ? '邪恶' : payload.alignment === 'good' ? '善良' : ''
      if (player !== undefined) return `${seatLabel(player)}：${role}${alignment ? `（${alignment}）` : ''}`
      break
    }
    case 'adjudicated-message': {
      const text = textOf(payload.text)
      if (text) return text
      break
    }
    case 'ability-answer': {
      const target = seatNumber(payload.target)
      const answer = payload.answer
      if (target !== undefined && answer !== undefined) return `${seatLabel(target)}回答：${displayValue(answer, view)}`
      break
    }
  }
  return summarizeObject(payload, view)
}

function parseEvidenceRule(value: unknown): { kind: string; payload: unknown; note?: string; cursor?: number; ref?: string } | undefined {
  if (!isRecord(value) || !isRecord(value.source) || value.source.kind !== 'rule') return undefined
  const kind = textOf(value.source.event)
  const raw = textOf(value.text)
  if (!kind || !raw) return undefined
  let payload: unknown = raw
  if (raw.trim().startsWith('{') || raw.trim().startsWith('[')) {
    try { payload = JSON.parse(raw) } catch { payload = raw }
  }
  const note = textOf(value.note) ?? (value.status === 'claim' ? '本席收到的说法，需结合其他证据判断' : undefined)
  const ref = textOf(value.ref)
  const cursor = ref ? Number(/:rule:([0-9]+)$/.exec(ref)?.[1]) : undefined
  return {
    kind, payload, ...(note ? { note } : {}), ...(ref ? { ref } : {}),
    ...(cursor !== undefined && Number.isSafeInteger(cursor) ? { cursor } : {}),
  }
}

/**
 * 只读现有开发者记录。
 * - 对话/动作优先取已受理的 botc_chat 参数（配合服务端回执），再取会话快照中尚未覆盖的消息。
 * - 裁定行为取已受理的 botc_rule 参数；模型请求快照只显示“本席获知”的记录。
 * - 以下没有真实平台时间、只能按会话读取时间或消息自带时间展示。
 */
export function buildTimeline(view: DeveloperRoomView | null | undefined): TimelineItem[] {
  if (!view) return []
  const contexts = decisionContexts(view)
  const items: TimelineItem[] = []
  const promptMessages: { fact: ChatFact; at: number; actor: DeveloperActor; explicitAt: boolean; snapshotAt: number }[] = []
  const evidenceChats: { fact: Omit<ChatFact, 'at'> & { ref?: string }; at: number; actor: DeveloperActor; index: number }[] = []
  const recentRuleEvents: { context: DecisionContext; kind: string; payload: unknown; cursor?: number; index: number; at: number }[] = []
  const evidenceRuleEvents: { context: DecisionContext; kind: string; payload: unknown; note?: string; cursor?: number; ref?: string; index: number; at: number }[] = []

  for (const context of contexts) {
    for (const proposal of acceptedProposals(context)) items.push(...proposalItems(proposal, context, view).items)
    for (const snapshot of context.snapshots) {
      const { prompt } = snapshot
      const promptAt = timestampOf(snapshot.event.at)
      if (Array.isArray(prompt.messages)) {
        for (const raw of prompt.messages) {
          const parsed = parseTableMessage(raw)
          if (!parsed) continue
          const { explicitAt, ...fact } = parsed
          promptMessages.push({
            fact: explicitAt ? fact : { ...fact, at: promptAt },
            at: explicitAt ? fact.at : promptAt, actor: context.actor, explicitAt, snapshotAt: promptAt,
          })
        }
      }
      if (Array.isArray(prompt.evidence)) {
        for (const [index, raw] of prompt.evidence.entries()) {
          const chat = parseEvidenceChat(raw)
          if (chat) evidenceChats.push({ fact: chat, at: promptAt, actor: context.actor, index })
          const rule = parseEvidenceRule(raw)
          if (rule) evidenceRuleEvents.push({ context, ...rule, index, at: promptAt })
        }
      }
      if (Array.isArray(prompt.recent)) {
        for (const [index, raw] of prompt.recent.entries()) {
          if (!isRecord(raw) || !isRecord(raw.data) || raw.data.type !== 'rule.effect') continue
          const kind = textOf(raw.data.kind)
          if (!kind || skippedRuleKinds.has(kind)) continue
          const cursor = typeof raw.cursor === 'number' && Number.isSafeInteger(raw.cursor) ? raw.cursor : undefined
          recentRuleEvents.push({ context, kind, payload: raw.data.data, ...(cursor !== undefined ? { cursor } : {}), index, at: promptAt })
        }
      }
    }
  }

  const promptMessageKeys = new Set<string>()
  for (const [index, entry] of promptMessages.entries()) {
    const key = entry.explicitAt
      ? `${chatFingerprint(entry.fact)}|${entry.fact.at}`
      : `snapshot:${String(entry.actor)}:${entry.snapshotAt}:${index}`
    if (promptMessageKeys.has(key)) continue
    promptMessageKeys.add(key)
    items.push(chatItem(`message:${entry.actor}:${entry.at}:${index}`, entry.at, entry.fact, seatLabel(entry.fact.from), {
      status: '会话快照',
      detail: entry.explicitAt
        ? '来自会话的视图快照；时间取消息记录自带时间'
        : '来自会话的视图快照；缺消息时间，按读取时间展示',
      timeKind: entry.explicitAt ? 'message' : 'snapshot',
    }))
  }

  const evidenceChatKeys = new Set<string>()
  for (const [index, entry] of evidenceChats.entries()) {
    const ref = entry.fact.ref
    const key = ref ? `ref:${String(entry.actor)}:${ref}` : `snapshot:${String(entry.actor)}:${entry.at}:${index}`
    if (evidenceChatKeys.has(key)) continue
    evidenceChatKeys.add(key)
    const fact: ChatFact = { ...entry.fact, at: entry.at }
    items.push(chatItem(`evidence:${entry.actor}:${entry.at}:${index}`, entry.at, fact, seatLabel(fact.from), {
      status: '会话快照',
      detail: `来自会话的视图快照${ref ? `（证据引用 ${ref}）` : '（无证据引用）'}；时间为读取时记录，不是实际发生时间`,
      timeKind: 'snapshot',
    }))
  }

  const seenRuleEvents = new Set<string>()
  for (const entry of recentRuleEvents) {
    const payloadKey = canonicalJson(entry.payload)
    const key = entry.cursor !== undefined
      ? `cursor:${String(entry.context.actor)}:${entry.cursor}:${entry.kind}:${payloadKey}`
      : `snapshot:${String(entry.context.actor)}:${entry.at}:${entry.index}:${entry.kind}:${payloadKey}`
    if (seenRuleEvents.has(key)) continue
    seenRuleEvents.add(key)
    const visible = entry.context.actor === 'moderator' ? '说书人' : entry.context.actor === 'publicHost' ? '公开主持' : seatLabel(entry.context.actor)
    const source: TimelineSource = systemFactKinds.has(entry.kind) ? '系统事实' : '规则记录'
    items.push({
      id: `recent:${String(entry.context.actor)}:${entry.at}:${entry.index}`,
      at: entry.at, category: systemFactKinds.has(entry.kind) ? 'system' : 'skill', source,
      title: `${ruleEventTitle(entry.kind)}${systemFactKinds.has(entry.kind) ? '' : '（本席获知）'}`,
      text: ruleEventText(entry.kind, entry.payload, view),
      detail: `来自 ${visible} 的视图快照${entry.cursor !== undefined ? `（规则游标 ${entry.cursor}）` : '（无规则游标）'}；轮次未确认`,
      status: '会话快照', timeKind: 'snapshot',
    })
  }

  for (const entry of evidenceRuleEvents) {
    const payloadKey = canonicalJson(entry.payload)
    const key = entry.cursor !== undefined
      ? `cursor:${String(entry.context.actor)}:${entry.cursor}:${entry.kind}:${payloadKey}`
      : entry.ref
        ? `ref:${String(entry.context.actor)}:${entry.ref}:${entry.kind}:${payloadKey}`
        : `snapshot:${String(entry.context.actor)}:${entry.at}:${entry.index}:${entry.kind}:${payloadKey}`
    if (seenRuleEvents.has(key)) continue
    seenRuleEvents.add(key)
    const visible = entry.context.actor === 'moderator' ? '说书人' : entry.context.actor === 'publicHost' ? '公开主持' : seatLabel(entry.context.actor)
    const source: TimelineSource = systemFactKinds.has(entry.kind) ? '系统事实' : '规则记录'
    items.push({
      id: `evidence-rule:${String(entry.context.actor)}:${entry.at}:${entry.index}`,
      at: entry.at, category: systemFactKinds.has(entry.kind) ? 'system' : 'skill', source,
      title: `${ruleEventTitle(entry.kind)}${systemFactKinds.has(entry.kind) ? '' : '（本席获知）'}`,
      text: ruleEventText(entry.kind, entry.payload, view),
      detail: `来自 ${visible} 的视图快照${entry.cursor !== undefined ? `（规则游标 ${entry.cursor}）` : entry.ref ? `（证据引用 ${entry.ref}）` : '（无规则游标）'}；轮次未确认`,
      ...(entry.note ? { note: entry.note } : {}),
      status: '会话快照', timeKind: 'snapshot',
    })
  }

  items.sort((a, b) => a.at - b.at)
  return items
}

/** 合并多个按角色读取的开发者视图；服务端每次只返回一个角色的事件。 */
export function mergeDeveloperViews(views: readonly DeveloperRoomView[]): DeveloperRoomView | null {
  if (!views.length) return null
  const latest = views[views.length - 1]!
  const agents = new Map<string, DeveloperRoomView['agents'][number]>()
  for (const view of views) {
    for (const agent of view.agents) {
      const previous = agents.get(String(agent.actor))
      const events = agent.events.length ? agent.events : previous?.events ?? []
      const discarded = Math.max(previous?.discarded ?? 0, agent.discarded)
      if (!previous || events.length) {
        agents.set(String(agent.actor), { ...agent, events, discarded })
      }
    }
  }
  return { ...latest, agents: [...agents.values()] }
}
