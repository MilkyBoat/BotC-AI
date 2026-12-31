import { ruleWindowInput, ruleWindowVisibility } from '../../../packages/contracts/src/rules.ts'
import type { RuleEffectEvent, RuleEvent } from '../../../packages/contracts/src/rules.ts'
import type { TableEvent, TableView } from '../../../packages/contracts/src/table.ts'
import { voteCandidateLabel, voteChoiceLabel } from './present.ts'

type RuleData = RuleEffectEvent['data']

function fields(data: RuleData): Record<string, RuleData> {
  return typeof data === 'object' && data !== null && !Array.isArray(data) ? data as Record<string, RuleData> : {}
}

function seatName(view: TableView, seat: number) {
  return view.members.find(member => member.seat === seat)?.name ?? `${seat} 号位`
}

function roleName(view: TableView, role: string) {
  return view.roleNames?.[role] ?? role
}

function factionName(value: RuleData | undefined) {
  if (value === 'good') return '善良阵营'
  if (value === 'evil') return '邪恶阵营'
  return null
}

function phaseName(data: RuleData) {
  const { phase, day } = fields(data)
  const name = phase === 'day' ? '白天' : phase === 'night' ? '夜晚' : null
  return name && typeof day === 'number' && day > 0 ? `第 ${day} 天 · ${name}` : name
}

function displayValue(value: RuleData): string {
  if (value === null) return ''
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return value.map(displayValue).join('、')
  return Object.values(value).map(displayValue).filter(Boolean).join(' · ')
}

const effectTitles: Record<string, string> = {
  'ability-answer': '技能回答',
  'ability-question': '技能询问',
  'adjudicated-message': '说书人消息',
  'day-start': '进入白天',
  'evil-bluffs': '诈称角色',
  'game-over': '对局结束',
  'game-stopped': '对局已强制结束',
  identity: '身份更新',
  'night-start': '进入夜晚',
  'player-died': '玩家死亡',
  'player-executed': '玩家被处决',
  'player-revived': '玩家复活',
}

function choiceText(event: Extract<RuleEvent, { type: 'rule.choice' }>, view: TableView): string {
  const intent = event.window.intent
  const input = ruleWindowInput(event.window)
  const picked = event.window.candidates.find(item => item.id === event.candidateId)
  const privateInput = ruleWindowVisibility(event.window) === 'private'
  if (event.guesses) {
    const label = privateInput ? '私下猜测' : '公开猜测'
    return event.guesses.length
      ? `已提交${label}：${event.guesses.map(guess => `${seatName(view, guess.seat)}=${roleName(view, guess.roleId)}`).join('、')}`
      : `已提交零组${label}`
  }
  if (typeof event.text === 'string' && event.text) {
    return privateInput ? `已提交私下文本：${event.text}` : `已提交陈述：${event.text}`
  }
  if (picked) {
    if (input === 'guess') return '已跳过猜测'
    if (intent === 'ballot-intent') return `已提交提前票：${voteCandidateLabel(picked)}（未计票）`
    if (intent === 'ballot-confirm') return `已确认有效票：${voteCandidateLabel(picked)}`
    if (intent === 'nomination-reason') return '已跳过提名理由陈述'
    if (intent === 'nomination-response') return '已跳过被提名者回应'
    return `已提交：${picked.label}`
  }
  if (input === 'speak' || intent === 'nomination-reason' || intent === 'nomination-response') {
    return privateInput ? '未提交私下文本（超时或无结果）' : '未提交陈述（超时或无结果）'
  }
  if (input === 'guess') return '未提交猜测（超时或无结果）'
  return '操作已超时'
}

export function ruleEventLine(event: RuleEvent, view: TableView): string {
  if (event.type === 'rule.choice') return choiceText(event, view)
  if (event.kind === 'phase') return phaseName(event.data) ?? '阶段推进'
  const data = fields(event.data)
  if (event.kind === 'identity') return `身份更新：${data.name ?? (typeof data.roleId === 'string' ? roleName(view, data.roleId) : '已确认')}`
  if (event.kind === 'evil-bluffs' && Array.isArray(event.data)) {
    return `不在场角色：${event.data.filter(role => typeof role === 'string').map(role => roleName(view, role)).join('、')}`
  }
  if (event.kind === 'nomination-turn' && typeof data.actor === 'number') return `轮到 ${seatName(view, data.actor)} 提名`
  if (event.kind === 'nomination' && typeof data.actor === 'number' && typeof data.target === 'number') {
    return `${seatName(view, data.actor)} 提名 ${seatName(view, data.target)}`
  }
  if (event.kind === 'nomination-reason' && typeof data.actor === 'number' && typeof data.target === 'number') {
    return `${seatName(view, data.actor)} 陈述提名 ${seatName(view, data.target)} 的理由：${String(data.text ?? '')}`
  }
  if (event.kind === 'nomination-response' && typeof data.actor === 'number' && typeof data.target === 'number') {
    return `${seatName(view, data.actor)} 回应 ${seatName(view, data.target)} 的提名：${String(data.text ?? '')}`
  }
  if (event.kind === 'ballot-opened' && typeof data.player === 'number') return `开始对 ${seatName(view, data.player)} 投票`
  if (event.kind === 'ballot-sampling') {
    if (data.phase === 'buffer') return '回应结束，等待开始逐席计票'
    if (data.phase === 'sampling' && typeof data.currentSeat === 'number') return `正在计票：${seatName(view, data.currentSeat)}`
    if (data.phase === 'finished') return '逐席计票完成'
  }
  if (event.kind === 'ballot-intent') {
    const seat = typeof data.seat === 'number' ? data.seat : typeof data.actor === 'number' ? data.actor : undefined
    const target = typeof data.target === 'number' ? data.target : undefined
    if (seat !== undefined) {
      return `${seatName(view, seat)} 公开提前票${target === undefined ? '' : `：对 ${seatName(view, target)}`} ${voteChoiceLabel(String(data.choice ?? ''))}（未计票）`
    }
  }
  if (event.kind === 'ballot-confirm' || event.kind === 'ballot-confirmed') {
    const seat = typeof data.seat === 'number' ? data.seat : typeof data.actor === 'number' ? data.actor : undefined
    const target = typeof data.target === 'number' ? data.target : undefined
    if (seat !== undefined) {
      if (data.status === 'unsubmitted' || data.status === 'timeout' || data.choice === null) {
        return `${seatName(view, seat)}${target === undefined ? '' : ` 对 ${seatName(view, target)}`} 的提前票未计票（${data.status === 'unsubmitted' ? '未提交' : '到点无有效票'}）`
      }
      return `${seatName(view, seat)} 锁定${target === undefined ? '' : `对 ${seatName(view, target)}`}的有效票：${voteChoiceLabel(String(data.choice ?? ''))}`
    }
  }
  if (event.kind === 'ballot-result') {
    if (typeof data.player === 'number') return `${seatName(view, data.player)} 获得 ${data.votes} 张赞成票`
    if (Array.isArray(data.yesVotes)) return `投票结果：${data.yesVotes.length} 张赞成票`
  }
  if (event.kind === 'game-over') {
    const winner = factionName(fields(event.data).winner)
    return winner ? `对局结束：${winner}获胜` : '对局结束'
  }
  if (event.kind === 'game-stopped') {
    return data.reason === 'adjudication-blocked' ? '本局已中止 · 不计胜负' : '对局已强制结束'
  }
  const detail = displayValue(event.data)
  return detail ? `${effectTitles[event.kind] ?? event.kind}：${detail}` : effectTitles[event.kind] ?? event.kind
}

export function tableEventLine(event: TableEvent, view: TableView): string | null {
  if (event.kind === 'host.speech') return `说书人：${event.text}`
  if (event.kind === 'speech.turn') return `轮到 ${seatName(view, event.seat)} 公屏发言`
  if (event.kind === 'speech.done') return `${seatName(view, event.seat)} 已发言`
  if (event.kind === 'speech.skip') return `${seatName(view, event.seat)} 跳过了本轮发言`
  if (event.kind === 'speech.timeout') return `${seatName(view, event.seat)} 发言超时`
  if (event.kind === 'speech.unsubmitted') return `${seatName(view, event.seat)} 未提交发言`
  if (event.kind === 'day.private') return '进入私聊阶段'
  if (event.kind === 'day.poll') return '进入公聊轮询发言'
  if (event.kind === 'day.free') return '进入自由公聊'
  if (event.kind === 'day.nomination') return '进入提名倒计时'
  if (event.kind === 'nomination.skip') return `${seatName(view, event.seat)} 放弃今天的提名`
  if (event.kind === 'nomination.timeout') return `${seatName(view, event.seat)} 提名超时`
  if (event.kind === 'nomination.unsubmitted') {
    if (event.phase === 'reason') return `${seatName(view, event.seat)} 未提交提名理由`
    if (event.phase === 'response') return `${seatName(view, event.seat)} 未提交回应`
    return `${seatName(view, event.seat)} 未完成提名`
  }
  return null
}

export type { PublicNomination, PublicEventLine, StoryLine, OpeningNotice } from './present.ts'
