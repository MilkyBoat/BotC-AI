import type { DeveloperEvent, DeveloperRoomView } from '../../../../packages/contracts/src/developer.ts'
import type { RuleViewer } from '../../../../packages/contracts/src/rules.ts'

export type TimelineCategory = 'chat' | 'ruling' | 'skill' | 'system'
export type TimelineSource = '玩家自述' | '玩家动作' | '玩家选择' | '说书人裁定' | '规则记录' | '系统事实'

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
type ChatKind = 'chat.public' | 'chat.private' | 'chat.invite' | 'chat.reply' | 'chat.leave'

interface ChatFact {
  kind: ChatKind
  from: number
  to?: number
  at: number
  text?: string
  accept?: boolean
}

interface PromptSnapshot {
  event: DeveloperEvent
  prompt: JsonObject
  round?: string
}

interface DecisionContext {
  actor: RuleViewer
  events: DeveloperEvent[]
  snapshots: PromptSnapshot[]
}

interface Proposal {
  tool: 'botc_chat' | 'botc_rule' | 'botc_choose'
  args: JsonObject
  event: DeveloperEvent
  decisionId: string
  actionType: string
  modelKey?: string
  dispatched: boolean
  submitted: boolean
  receipt?: DeveloperEvent
  accepted: boolean
  acceptedAt: number
}

type ParsedChat =
  | { kind: 'chat.public' }
  | { kind: 'chat.private'; to: number }
  | { kind: 'chat.invite'; to: number }
  | { kind: 'chat.reply'; to: number; accept: boolean }
  | { kind: 'chat.leave'; to: number }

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
  'game-over': '对局结束', nomination: '玩家提名', 'ballot-opened': '开始投票',
  'ballot-result': '投票结果', 'nomination-turn': '提名回合', execution: '处决结果',
  'ability-question': '技能询问', 'ability-answer': '技能回答', 'ability-choice': '技能选择',
  privateQuestion: '私下询问', publicClaim: '公开发言', publicGuess: '公开猜测',
  publicChoice: '公开选择', clockmaker: '钟表匠信息', flowergirl: '卖花女信息',
  townCrier: '报童信息', oracle: '神谕信息', mathematician: '数学家信息',
  artistAnswer: '艺术家回答', jugglerCount: '杂耍者次数', savant: '博学者信息', madness: '疯狂状态',
}
const systemFactKinds = new Set([
  'player-died', 'player-executed', 'player-revived', 'game-over', 'nomination',
  'ballot-opened', 'ballot-result', 'nomination-turn', 'execution',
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

function namedRole(value: unknown, view: DeveloperRoomView): string {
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
  return value === 'chat.public' || value === 'chat.private' || value === 'chat.invite' ||
    value === 'chat.reply' || value === 'chat.leave'
}

function parseTableMessage(value: unknown): ChatFact | undefined {
  if (!isRecord(value) || !isChatKind(value.kind)) return undefined
  const from = seatNumber(value.from)
  const at = typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : undefined
  if (from === undefined || at === undefined) return undefined
  if (value.kind === 'chat.public') {
    const text = textOf(value.text)
    return text ? { kind: value.kind, from, at, text } : undefined
  }
  const to = seatNumber(value.to)
  if (to === undefined) return undefined
  if (value.kind === 'chat.private') {
    const text = textOf(value.text)
    return text ? { kind: value.kind, from, to, at, text } : undefined
  }
  if (value.kind === 'chat.reply') {
    return typeof value.accept === 'boolean' ? { kind: value.kind, from, to, at, accept: value.accept } : undefined
  }
  return { kind: value.kind, from, to, at }
}

function parseEvidenceChat(value: unknown): Omit<ChatFact, 'at'> | undefined {
  if (!isRecord(value) || !isRecord(value.source) || value.source.kind !== 'player') return undefined
  const from = seatNumber(value.source.seat)
  const text = textOf(value.text)
  if (from === undefined || !text) return undefined
  if (value.audience === 'public') return { kind: 'chat.public', from, text }
  if (!Array.isArray(value.audience)) return undefined
  const seats = value.audience.map(seatNumber).filter((seat): seat is number => seat !== undefined)
  if (seats.length !== 2 || !seats.includes(from)) return undefined
  const to = seats.find(seat => seat !== from)
  return to === undefined ? undefined : { kind: 'chat.private', from, to, text }
}

function chatFingerprint(fact: { kind: ChatKind; from: number; to?: number; text?: string; accept?: boolean }): string {
  // 只有公聊/私聊正文参与去重。邀请、接受和退出没有正文；不能因为同一句回复文本出现在多个快照里就丢弃动作。
  const body = fact.kind === 'chat.public' || fact.kind === 'chat.private' ? fact.text ?? '' : ''
  return [fact.kind, fact.from, fact.to ?? '', body, fact.accept === undefined ? '' : fact.accept ? '1' : '0'].join('|')
}

function chatItem(id: string, at: number, fact: ChatFact, fromLabel: string, extra: { status?: string; detail?: string; round?: string; timeKind?: TimelineItem['timeKind'] } = {}): TimelineItem {
  let title: string
  if (fact.kind === 'chat.public') title = `${fromLabel}公开发言`
  else if (fact.kind === 'chat.private') title = `${fromLabel} → ${seatLabel(fact.to!)}（私聊）`
  else if (fact.kind === 'chat.invite') title = `${fromLabel}邀请 ${seatLabel(fact.to!)}私聊`
  else if (fact.kind === 'chat.reply') title = `${fromLabel}${fact.accept ? '接受' : '拒绝'} ${seatLabel(fact.to!)}的私聊邀请`
  else title = `${fromLabel}结束与 ${seatLabel(fact.to!)}的私聊`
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
  const privateMatch = /^chat\.private:([1-9]\d*)$/.exec(choice)
  if (privateMatch) return { kind: 'chat.private', to: Number(privateMatch[1]) }
  const inviteMatch = /^chat\.invite:([1-9]\d*)$/.exec(choice)
  if (inviteMatch) return { kind: 'chat.invite', to: Number(inviteMatch[1]) }
  const replyMatch = /^chat\.reply:([1-9]\d*):(accept|decline)$/.exec(choice)
  if (replyMatch) return { kind: 'chat.reply', to: Number(replyMatch[1]), accept: replyMatch[2] === 'accept' }
  const leaveMatch = /^chat\.leave:([1-9]\d*)$/.exec(choice)
  if (leaveMatch) return { kind: 'chat.leave', to: Number(leaveMatch[1]) }
  return undefined
}

function actionTypeFor(tool: Proposal['tool'], args: JsonObject): string | undefined {
  if (tool === 'botc_chat') return typeof args.choice === 'string' ? parseChatChoice(args.choice)?.kind : undefined
  if (tool === 'botc_choose') return textOf(args.candidateId) ? 'rule.choose' : undefined
  return Array.isArray(args.tools) ? 'rule.adjudicate' : undefined
}

function modelKey(details: Record<string, unknown>, tool?: unknown): string {
  return [details.modelRequest, details.turn, details.step, tool ?? details.tool]
    .map(value => value === undefined ? '' : String(value)).join('|')
}

function decisionContexts(view: DeveloperRoomView): DecisionContext[] {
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
        const round = roundForPrompt(prompt)
        snapshots.push({ event, prompt, ...(round ? { round } : {}) })
      }
      contexts.push({ actor: agent.actor, events, snapshots })
    }
  }
  return contexts
}

function acceptedProposals(context: DecisionContext): Proposal[] {
  const proposals: Proposal[] = []
  const byModel = new Map<string, Proposal[]>()
  for (const event of context.events) {
    if (event.event === 'model_tool' && event.content?.kind === 'arguments') {
      const tool = event.details.tool
      if (tool !== 'botc_chat' && tool !== 'botc_rule' && tool !== 'botc_choose') continue
      const args = parseObject(event.content.text)
      if (!args) continue
      const actionType = actionTypeFor(tool, args)
      if (!actionType) continue
      const key = modelKey(event.details)
      const proposal: Proposal = {
        tool, args, event, decisionId: event.decisionId, actionType, modelKey: key,
        dispatched: false, submitted: false, accepted: false, acceptedAt: timestampOf(event.at),
      }
      proposals.push(proposal)
      const list = byModel.get(key) ?? []
      list.push(proposal)
      byModel.set(key, list)
    } else if (event.event === 'tool_dispatched') {
      const tool = event.details.tool
      if (tool !== 'botc_chat' && tool !== 'botc_rule' && tool !== 'botc_choose') continue
      const key = modelKey(event.details, tool)
      const proposal = byModel.get(key)?.find(item => !item.dispatched)
      if (proposal) proposal.dispatched = true
    } else if (event.event === 'engine_submit') {
      const action = typeof event.details.action === 'string' ? event.details.action : undefined
      if (!action) continue
      for (let index = proposals.length - 1; index >= 0; index--) {
        const proposal = proposals[index]!
        if (proposal.dispatched && !proposal.submitted && proposal.actionType === action) {
          proposal.submitted = true
          break
        }
      }
    } else if (event.event === 'engine_receipt') {
      for (let index = proposals.length - 1; index >= 0; index--) {
        const proposal = proposals[index]!
        if (proposal.submitted && !proposal.receipt) {
          proposal.receipt = event
          proposal.accepted = event.details.ok === true
          proposal.acceptedAt = timestampOf(event.at)
          break
        }
      }
    }
  }
  return proposals.filter(proposal => proposal.accepted)
}

function receiptStatus(proposal: Proposal): string {
  return proposal.receipt?.details.replayed === true ? '服务端已受理（重复确认）' : '服务端已受理'
}

function ruleItem(op: JsonObject, base: Omit<TimelineItem, 'id' | 'title' | 'category'>, view: DeveloperRoomView): Omit<TimelineItem, 'id'> | undefined {
  const defaultCategory: TimelineCategory = 'skill'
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
      if (op.audience === 'public') return withItem('说书人公开发布规则信息', text, undefined, 'ruling')
      if (!Array.isArray(op.audience)) return undefined
      const seats = op.audience.map(seatNumber).filter((seat): seat is number => seat !== undefined)
      if (!seats.length) return undefined
      return withItem(`说书人告知 ${seats.map(seatLabel).join('、')}`, text, undefined, 'ruling')
    }
    case 'ask': {
      const question = textOf(op.question)
      if (target === undefined || !question) return undefined
      const candidates = Array.isArray(op.candidates)
        ? op.candidates.filter((id): id is string => typeof id === 'string').map(id => candidateFallback(id, view)) : []
      return withItem(`说书人询问 ${seatLabel(target)}`, question,
        candidates.length ? `候选：${candidates.join('、')}` : undefined, 'ruling')
    }
    case 'mark': {
      if (target === undefined) return undefined
      const label = textOf(op.label) ?? '未命名标记'
      const value = op.value === null || op.value === undefined ? undefined : displayValue(op.value, view)
      return withItem(`说书人裁定：${seatLabel(target)}获得标记「${label}」`, undefined,
        value ? `值：${value}` : undefined)
    }
    case 'effect':
      return target === undefined ? undefined
        : withItem(`说书人裁定：${seatLabel(target)}施加「${effectLabels[String(op.status)] ?? String(op.status)}」`)
    case 'remove': {
      const id = textOf(op.id)
      return id ? withItem(`说书人裁定：移除标记或效果「${id}」`) : undefined
    }
    case 'ability':
      return target === undefined ? undefined
        : withItem(op.roleId === null ? `说书人裁定：清除 ${seatLabel(target)} 的获得能力`
          : `说书人裁定：${seatLabel(target)}获得能力「${namedRole(op.roleId, view)}」`)
    case 'role':
      return target === undefined ? undefined
        : withItem(`说书人裁定：${seatLabel(target)}的角色改为「${namedRole(op.roleId, view)}」`)
    case 'perceived':
      return target === undefined ? undefined
        : withItem(op.roleId === null ? `说书人裁定：清除 ${seatLabel(target)} 的感知角色`
          : `说书人裁定：${seatLabel(target)}感知角色改为「${namedRole(op.roleId, view)}」`)
    case 'alignment':
      return target === undefined ? undefined
        : withItem(`说书人裁定：${seatLabel(target)}阵营改为「${op.alignment === 'evil' ? '邪恶' : '善良'}」`)
    case 'wake':
      return target === undefined ? undefined
        : withItem(`说书人裁定：${op.awake ? '唤醒' : '停止唤醒'} ${seatLabel(target)}`)
    case 'kill':
      return target === undefined ? undefined
        : withItem(`说书人裁定：${seatLabel(target)}死亡（${causeLabel(op.cause) ?? '规则'}）`)
    case 'death':
      return target === undefined ? undefined
        : withItem(`说书人裁定：${op.prevent ? '阻止' : '处理'} ${seatLabel(target)}死亡`)
    case 'revive':
      return target === undefined ? undefined : withItem(`说书人裁定：复活 ${seatLabel(target)}`)
    case 'vote':
      return target === undefined ? undefined
        : withItem(`说书人裁定：${seatLabel(target)}${op.counts ? '计入' : '不计入'}本次投票`)
    case 'nomination':
      return withItem(`说书人裁定：${op.cancel ? '取消' : '允许'}本次提名`)
    case 'schedule':
      return target === undefined ? undefined
        : withItem(`说书人裁定：为 ${seatLabel(target)} 安排${hookLabels[String(op.hook)] ?? '后续'}行动`)
    case 'holdWin':
      return withItem(`说书人裁定：${op.hold ? '暂缓' : '恢复'}胜负结算`, undefined, undefined, 'ruling')
    case 'win':
      return withItem(`说书人裁定：${op.winner === 'good' ? '善良' : op.winner === 'evil' ? '邪恶' : String(op.winner)}阵营获胜`,
        undefined, undefined, 'ruling')
    default:
      return withItem(`说书人裁定：${operation}`)
  }
}

function proposalItems(proposal: Proposal, context: DecisionContext, view: DeveloperRoomView): { items: TimelineItem[]; asked?: string } {
  const { actor } = context
  const latest = context.snapshots.at(-1)
  const round = [...context.snapshots].reverse().find(snapshot => snapshot.round)?.round
  const prompt = latest?.prompt
  const status = receiptStatus(proposal)
  const at = proposal.acceptedAt || timestampOf(proposal.event.at)
  const timeKind: TimelineItem['timeKind'] = proposal.acceptedAt ? 'receipt' : 'event'
  const baseId = `proposal:${String(actor)}:${proposal.decisionId}:${timestampOf(proposal.event.at)}:${String(proposal.event.details.modelRequest ?? '')}:${String(proposal.event.details.step ?? '')}:${String(proposal.event.details.turn ?? '')}:${JSON.stringify(proposal.args)}`
  if (proposal.tool === 'botc_chat') {
    if (typeof actor !== 'number') return { items: [] }
    const choice = textOf(proposal.args.choice)
    const parsed = choice ? parseChatChoice(choice) : undefined
    if (!parsed) return { items: [] }
    const message = textOf(proposal.args.text)
    const hasMessage = parsed.kind === 'chat.public' || parsed.kind === 'chat.private'
    if (hasMessage && !message) return { items: [] }
    const fact: ChatFact = {
      ...parsed, from: actor, at,
      ...(hasMessage && message ? { text: message } : {}),
    }
    return { items: [chatItem(`${baseId}:chat`, at, fact, agentSeatLabel(actor), { status, timeKind, ...(round ? { round } : {}) })] }
  }
  if (proposal.tool === 'botc_choose') {
    const candidateId = textOf(proposal.args.candidateId)
    if (!candidateId) return { items: [] }
    const selected = candidateLabel(prompt, candidateId, view)
    const question = textOf(prompt?.question)
    const title = actor === 'moderator' ? '说书人选择' : `${agentSeatLabel(actor)}技能选择`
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
  if (actor !== 'moderator' || !Array.isArray(proposal.args.tools)) return { items: [] }
  const items: TimelineItem[] = []
  const asked: string[] = []
  for (const [index, rawTool] of proposal.args.tools.entries()) {
    if (!isRecord(rawTool)) continue
    const base = {
      at, source: '说书人裁定' as const, status, timeKind,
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

function ruleEventTitle(kind: string): string {
  return ruleEventTitles[kind] ?? '规则信息'
}

function ruleEventText(kind: string, payload: unknown, view: DeveloperRoomView): string {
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
    case 'ballot-opened': {
      const player = seatNumber(payload.player)
      if (player !== undefined) return `开始对 ${seatLabel(player)} 投票`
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

function parseEvidenceRule(value: unknown): { kind: string; payload: unknown; note?: string } | undefined {
  if (!isRecord(value) || !isRecord(value.source) || value.source.kind !== 'rule') return undefined
  const kind = textOf(value.source.event)
  const raw = textOf(value.text)
  if (!kind || !raw) return undefined
  let payload: unknown = raw
  if (raw.trim().startsWith('{') || raw.trim().startsWith('[')) {
    try { payload = JSON.parse(raw) } catch { payload = raw }
  }
  const note = textOf(value.note) ?? (value.status === 'claim' ? '本席收到的说法，需结合其他证据判断' : undefined)
  return { kind, payload, ...(note ? { note } : {}) }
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
  const acceptedChats = new Set<string>()
  const askedQuestions = new Set<string>()
  const rulingTexts = new Set<string>()
  const promptMessages: { fact: ChatFact; at: number; actor: RuleViewer; round?: string }[] = []
  const evidenceChats: { fact: Omit<ChatFact, 'at'>; at: number; actor: RuleViewer; index: number; round?: string }[] = []
  const recentRuleEvents: { context: DecisionContext; kind: string; payload: unknown; round?: string; index: number; at: number }[] = []
  const evidenceRuleEvents: { context: DecisionContext; kind: string; payload: unknown; note?: string; index: number; at: number; round?: string }[] = []

  for (const context of contexts) {
    const accepted = acceptedProposals(context)
    for (const proposal of accepted) {
      const result = proposalItems(proposal, context, view)
      items.push(...result.items)
      if (result.asked) {
        for (const question of result.asked.split('\n')) askedQuestions.add(question)
      }
      if (proposal.tool === 'botc_rule') {
        for (const item of result.items) {
          if (item.text) rulingTexts.add(item.text)
        }
      }
      if (proposal.tool === 'botc_chat' && typeof context.actor === 'number') {
        const choice = textOf(proposal.args.choice)
        const parsed = choice ? parseChatChoice(choice) : undefined
        const message = textOf(proposal.args.text)
        if (parsed && (parsed.kind !== 'chat.public' && parsed.kind !== 'chat.private' || message)) {
          const hasMessage = parsed.kind === 'chat.public' || parsed.kind === 'chat.private'
          const fact: ChatFact = {
            ...parsed, from: context.actor, at: proposal.acceptedAt,
            ...(hasMessage && message ? { text: message } : {}),
          }
          acceptedChats.add(`${fact.from}|${chatFingerprint(fact)}`)
        }
      }
    }
    for (const snapshot of context.snapshots) {
      const { prompt } = snapshot
      const promptAt = timestampOf(snapshot.event.at)
      if (Array.isArray(prompt.messages)) {
        for (const raw of prompt.messages) {
          const fact = parseTableMessage(raw)
          if (fact) promptMessages.push({ fact, at: fact.at, actor: context.actor, ...(snapshot.round ? { round: snapshot.round } : {}) })
        }
      }
      if (Array.isArray(prompt.evidence)) {
        for (const [index, raw] of prompt.evidence.entries()) {
          const chat = parseEvidenceChat(raw)
          if (chat) evidenceChats.push({ fact: chat, at: promptAt, actor: context.actor, index, ...(snapshot.round ? { round: snapshot.round } : {}) })
          const rule = parseEvidenceRule(raw)
          if (rule) evidenceRuleEvents.push({ context, ...rule, index, at: promptAt, ...(snapshot.round ? { round: snapshot.round } : {}) })
        }
      }
      if (Array.isArray(prompt.recent)) {
        let round = snapshot.round
        for (const [index, raw] of prompt.recent.entries()) {
          if (!isRecord(raw) || !isRecord(raw.data) || raw.data.type !== 'rule.effect') continue
          const kind = textOf(raw.data.kind)
          if (!kind) continue
          const payload = raw.data.data
          if (kind === 'phase' && isRecord(payload)) {
            round = roundLabel(payload.phase, payload.day) ?? round
            continue
          }
          if (kind === 'day-start' || kind === 'night-start') {
            const data = isRecord(payload) ? payload : undefined
            round = roundLabel(kind === 'day-start' ? 'day' : 'night', data?.day) ?? round
            continue
          }
          recentRuleEvents.push({ context, kind, payload, ...(round ? { round } : {}), index, at: promptAt })
        }
      }
    }
  }

  const promptMessageKeys = new Set<string>()
  const promptChatContentKeys = new Set<string>()
  for (const [index, entry] of promptMessages.entries()) {
    const key = chatFingerprint(entry.fact)
    const fullKey = `${key}|${entry.fact.at}`
    if (promptMessageKeys.has(fullKey)) continue
    promptMessageKeys.add(fullKey)
    if (acceptedChats.has(`${entry.fact.from}|${key}`)) continue
    promptChatContentKeys.add(key)
    items.push(chatItem(`message:${entry.actor}:${entry.fact.at}:${index}`, entry.fact.at, entry.fact, seatLabel(entry.fact.from), {
      ...(entry.round ? { round: entry.round } : {}),
      timeKind: 'message',
    }))
  }

  const evidenceChatKeys = new Set<string>()
  for (const [index, entry] of evidenceChats.entries()) {
    const key = chatFingerprint(entry.fact)
    if (promptChatContentKeys.has(key) || evidenceChatKeys.has(key)) continue
    evidenceChatKeys.add(key)
    if (acceptedChats.has(`${entry.fact.from}|${key}`)) continue
    const fact: ChatFact = { ...entry.fact, at: entry.at }
    items.push(chatItem(`evidence:${entry.actor}:${entry.at}:${index}`, entry.at, fact, seatLabel(fact.from), {
      status: '会话快照', detail: '来自会话中的证据快照，时间为读取时记录，不是实际发生时间', timeKind: 'snapshot',
      ...(entry.round ? { round: entry.round } : {}),
    }))
  }

  const seenRuleKeys = new Set<string>()
  for (const entry of recentRuleEvents) {
    if (skippedRuleKinds.has(entry.kind)) continue
    if (entry.kind === 'ability-question') {
      const question = isRecord(entry.payload) ? textOf(entry.payload.text) : textOf(entry.payload)
      if (question && askedQuestions.has(question)) continue
    }
    const payloadKey = typeof entry.payload === 'string' ? entry.payload : JSON.stringify(entry.payload)
    if (entry.kind === 'adjudicated-message') { const messageText = isRecord(entry.payload) ? textOf(entry.payload.text) : textOf(entry.payload); if (messageText && rulingTexts.has(messageText)) continue }
    const key = `${entry.kind}|${payloadKey}`
    if (seenRuleKeys.has(key)) continue
    seenRuleKeys.add(key)
    const visible = entry.context.actor === 'moderator' ? '说书人' : seatLabel(entry.context.actor)
    const source: TimelineSource = systemFactKinds.has(entry.kind) ? '系统事实' : '规则记录'
    items.push({
      id: `recent:${String(entry.context.actor)}:${entry.at}:${entry.index}`,
      at: entry.at, category: systemFactKinds.has(entry.kind) ? 'system' : 'skill', source,
      title: `${ruleEventTitle(entry.kind)}${systemFactKinds.has(entry.kind) ? '' : '（本席获知）'}`,
      text: ruleEventText(entry.kind, entry.payload, view),
      detail: `来自 ${visible} 的会话快照`,
      ...(entry.round ? { round: entry.round } : {}),
      status: '会话快照', timeKind: 'snapshot',
    })
  }

  for (const entry of evidenceRuleEvents) {
    if (skippedRuleKinds.has(entry.kind)) continue
    if (entry.kind === 'ability-question') {
      const question = isRecord(entry.payload) ? textOf(entry.payload.text) : textOf(entry.payload)
      if (question && askedQuestions.has(question)) continue
    }
    const payloadKey = typeof entry.payload === 'string' ? entry.payload : JSON.stringify(entry.payload)
    if (entry.kind === 'adjudicated-message') { const messageText = isRecord(entry.payload) ? textOf(entry.payload.text) : textOf(entry.payload); if (messageText && rulingTexts.has(messageText)) continue }
    const key = `${entry.kind}|${payloadKey}`
    if (seenRuleKeys.has(key)) continue
    seenRuleKeys.add(key)
    const visible = entry.context.actor === 'moderator' ? '说书人' : seatLabel(entry.context.actor)
    const source: TimelineSource = systemFactKinds.has(entry.kind) ? '系统事实' : '规则记录'
    items.push({
      id: `evidence-rule:${String(entry.context.actor)}:${entry.at}:${entry.index}`,
      at: entry.at, category: systemFactKinds.has(entry.kind) ? 'system' : 'skill', source,
      title: `${ruleEventTitle(entry.kind)}${systemFactKinds.has(entry.kind) ? '' : '（本席获知）'}`,
      text: ruleEventText(entry.kind, entry.payload, view),
      detail: `来自 ${visible} 的证据快照`,
      ...(entry.note ? { note: entry.note } : {}),
      ...(entry.round ? { round: entry.round } : {}),
      status: '会话快照', timeKind: 'snapshot',
    })
  }

  items.sort((a, b) => a.at - b.at)
  // 仅用同一角色更早拿到的快照补齐轮次，不把别席或更晚猜测的轮次套到一条记录上。
  const roundsByActor = new Map<string, { at: number; round: string }[]>()
  for (const context of contexts) {
    const key = String(context.actor)
    const list = roundsByActor.get(key) ?? []
    for (const snapshot of context.snapshots) {
      if (snapshot.round) list.push({ at: timestampOf(snapshot.event.at), round: snapshot.round })
    }
    roundsByActor.set(key, list)
  }
  for (const list of roundsByActor.values()) list.sort((a, b) => a.at - b.at)
  for (const item of items) {
    if (item.round || !item.id.includes(':')) continue
    // 只有同一说书人/席位自己的记录才使用其最近已知轮次。
    const actor = item.id.startsWith('proposal:') ? item.id.split(':')[1]
      : item.id.startsWith('recent:') || item.id.startsWith('evidence-rule:') ? item.id.split(':')[1]
        : undefined
    if (!actor) continue
    const latest = roundsByActor.get(actor)?.findLast(entry => entry.at <= item.at)
    if (latest) item.round = latest.round
  }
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
