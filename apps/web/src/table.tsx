import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { RuleEffectEvent, RuleEvent } from '../../../packages/contracts/src/rules.ts'
import type { TableEvent, TableView } from '../../../packages/contracts/src/table.ts'
import type { Submit } from './app.tsx'

type PanelProps = { view: TableView; submit: Submit; disabled: boolean }
type Message = Extract<TableEvent, { kind: 'chat.public' | 'chat.private' }>
type RuleData = RuleEffectEvent['data']

const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

function seatName(view: TableView, seat: number) {
  return view.members.find(member => member.seat === seat)?.name ?? `${seat} 号位`
}

function roleName(view: TableView, role: string) {
  return view.roleNames?.[role] ?? role
}

export function Participants({ view, submit, disabled }: PanelProps) {
  const { incomingInvites, outgoingInvites, connectedPeers } = view.privateChat
  return <section className="panel participants" aria-labelledby="participants-title">
    <header className="panel-header">
      <h2 id="participants-title">席位</h2>
      <span>{view.members.length} / {view.seatLimit}</span>
    </header>
    <ul className="seats">
      {view.members.map(member => {
        const inviteable = member.seat !== view.viewer && (member.controller === 'human' || member.privateChatAvailable)
        const accepting = incomingInvites.includes(member.seat)
        const invited = outgoingInvites.includes(member.seat)
        const connected = connectedPeers.includes(member.seat)
        const canInvite = view.phase === 'playing' && inviteable && !accepting && !invited && !connected
        return <li className="seat" key={member.seat}>
          <span className="seat-number">{member.seat}</span>
          <div className="seat-content">
            <div className="seat-name">{member.name}{member.seat === view.viewer && <span className="seat-label">你</span>}</div>
            <span className="seat-status">
              {member.seat === view.host ? '房主' : member.controller === 'ai' ? 'AI 玩家' : '玩家'}
              {view.phase === 'lobby' && (member.ready ? ' · 已准备' : ' · 待准备')}
              {invited && ' · 私聊待确认'}{connected && ' · 私聊已开启'}
            </span>
            {canInvite && <button className="invite quiet" aria-label={`邀请${member.name}私聊`}
              disabled={disabled} onClick={() => void submit({ type: 'chat.invite', seat: member.seat })}>邀请私聊</button>}
            {accepting && <div className="invite-response">
              <span>邀请你私聊</span>
              <div className="button-row">
                <button disabled={disabled}
                  onClick={() => void submit({ type: 'chat.reply', seat: member.seat, accept: true })}>接受</button>
                <button disabled={disabled}
                  onClick={() => void submit({ type: 'chat.reply', seat: member.seat, accept: false })}>拒绝</button>
              </div>
            </div>}
          </div>
        </li>
      })}
    </ul>
  </section>
}

function isMessage(event: TableEvent): event is Message {
  return event.kind === 'chat.public' || event.kind === 'chat.private'
}

function chatLine(message: Message, view: TableView) {
  return message.kind === 'chat.private'
    ? `${seatName(view, message.from)}与${seatName(view, message.to)}的私聊`
    : seatName(view, message.from)
}

export function Conversation({ view, submit, disabled }: PanelProps) {
  const [selectedPeer, setSelectedPeer] = useState<number | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const log = useRef<HTMLUListElement>(null)
  const connected = view.privateChat.connectedPeers
  const peer = selectedPeer !== null && connected.includes(selectedPeer) ? selectedPeer : null
  const channel = peer === null ? 'public' : String(peer)
  const draft = drafts[channel] ?? ''
  const audience = peer === null ? '全桌' : seatName(view, peer)
  const messages = view.events.filter(isMessage).filter(message => peer === null
    ? message.kind === 'chat.public'
    : message.kind === 'chat.private' && (message.to === peer || message.from === peer))

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [channel, messages.length])

  useEffect(() => {
    if (selectedPeer !== null && peer === null) setSelectedPeer(null)
  }, [selectedPeer, peer])

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || disabled) return
    const ok = await submit(peer === null ? { type: 'chat.public', text } : { type: 'chat.private', text, seat: peer })
    if (ok) setDrafts(previous => previous[channel] === draft ? { ...previous, [channel]: '' } : previous)
  }

  return <section className="panel conversation" aria-labelledby="conversation-title">
    <header className="panel-header">
      <h2 id="conversation-title">讨论</h2>
      <span>{peer === null ? '公开' : '私聊'}</span>
    </header>
    <div className="channels" role="group" aria-label="聊天频道">
      <button aria-pressed={peer === null} onClick={() => setSelectedPeer(null)}>全桌</button>
      {connected.map(other => <button key={other} aria-pressed={peer === other}
        onClick={() => setSelectedPeer(other)}>{seatName(view, other)}</button>)}
    </div>
    <ul className="messages" aria-label={`${audience}消息`} aria-live="polite" ref={log}>
      {messages.length === 0 && <li className="empty">这里还没有消息。</li>}
      {messages.map((message, index) => <li key={`${message.at}-${index}`} className="message">
        <div className="message-meta">
          <strong>{seatName(view, message.from)}</strong>
          <time>{timeFormat.format(message.at)}</time>
        </div>
        <p>{message.text}</p>
      </li>)}
    </ul>
    <form className="composer" onSubmit={event => void send(event)}>
      <div className="composer-meta">
        <label htmlFor="message">消息</label>
        <span>发给 {audience}</span>
        {peer !== null && <button className="quiet" type="button" disabled={disabled}
          onClick={() => void submit({ type: 'chat.leave', seat: peer })}>结束私聊</button>}
      </div>
      <div className="compose-line">
        <input id="message" value={draft} maxLength={300} onChange={({ target }) => {
          const text = target.value
          setDrafts(previous => ({ ...previous, [channel]: text }))
        }} />
        <button type="submit" className="primary" disabled={disabled || !draft.trim()}>发送</button>
      </div>
    </form>
  </section>
}

function fields(data: RuleData): Record<string, RuleData> {
  return typeof data === 'object' && data !== null && !Array.isArray(data) ? data as Record<string, RuleData> : {}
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

export function phaseLabel(view: TableView) {
  if (view.phase === 'lobby') return '等候开局'
  if (view.phase === 'ended') return '对局已强制结束'
  const latest = view.rule?.events.findLast(({ data }) =>
    data.type === 'rule.effect' && (data.kind === 'phase' || data.kind === 'game-over'))?.data
  if (latest?.type !== 'rule.effect') return '对局进行中'
  return latest.kind === 'game-over' ? '对局结束' : phaseName(latest.data) ?? '对局进行中'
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

function displayValue(value: RuleData): string {
  if (value === null) return ''
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return value.map(displayValue).join('、')
  return Object.values(value).map(displayValue).filter(Boolean).join(' · ')
}

function ruleLine(event: RuleEvent, view: TableView) {
  if (event.type === 'rule.choice') {
    const picked = event.window.candidates.find(item => item.id === event.candidateId)
    return picked ? `已提交：${picked.label}` : '操作已超时'
  }
  if (event.kind === 'phase') return phaseName(event.data) ?? '阶段推进'
  const data = fields(event.data)
  if (event.kind === 'identity') return `身份更新：${data.name ?? (typeof data.roleId === 'string' ? roleName(view, data.roleId) : '已确认')}`
  if (event.kind === 'evil-bluffs' && Array.isArray(event.data)) {
    return `可诈称的角色：${event.data.filter(role => typeof role === 'string').map(role => roleName(view, role)).join('、')}`
  }
  if (event.kind === 'nomination-turn' && typeof data.actor === 'number') return `轮到 ${seatName(view, data.actor)} 提名`
  if (event.kind === 'nomination' && typeof data.actor === 'number' && typeof data.target === 'number') {
    return `${seatName(view, data.actor)} 提名 ${seatName(view, data.target)}`
  }
  if (event.kind === 'ballot-opened' && typeof data.player === 'number') return `开始对 ${seatName(view, data.player)} 投票`
  if (event.kind === 'ballot-result' && typeof data.player === 'number') return `${seatName(view, data.player)} 获得 ${data.votes} 张赞成票`
  if (event.kind === 'game-over') {
    const winner = factionName(fields(event.data).winner)
    return winner ? `对局结束：${winner}获胜` : '对局结束'
  }
  const detail = displayValue(event.data)
  return detail ? `${effectTitles[event.kind] ?? event.kind}：${detail}` : effectTitles[event.kind] ?? event.kind
}

function tableEventLine(event: TableEvent, view: TableView): string | null {
  if (event.kind === 'host.speech') return `说书人：${event.text}`
  if (event.kind === 'speech.turn') return `轮到 ${seatName(view, event.seat)} 公屏发言`
  if (event.kind === 'speech.done') return `${seatName(view, event.seat)} 已发言`
  if (event.kind === 'speech.skip') return `${seatName(view, event.seat)} 跳过了本轮发言`
  if (event.kind === 'speech.timeout') return `${seatName(view, event.seat)} 发言超时`
  if (event.kind === 'day.free') return '进入自由公聊与私聊'
  if (event.kind === 'day.nomination') return '进入提名倒计时'
  if (event.kind === 'nomination.skip') return `${seatName(view, event.seat)} 放弃今天的提名`
  if (event.kind === 'nomination.timeout') return `${seatName(view, event.seat)} 提名超时`
  return null
}

function dayStageLine(day: NonNullable<TableView['day']>, view: TableView): string {
  if (day.stage === 'speech' && day.speechTurn) return `逐席公屏发言 · 轮到 ${seatName(view, day.speechTurn.seat)}`
  if (day.stage === 'free') return '自由公聊与私聊'
  const onlySelf = day.remainingNominators.length === 1 && day.remainingNominators[0] === view.viewer
  const remaining = day.remainingNominators.length === 0
    ? '本日已无席位可提名'
    : onlySelf ? '只剩你可以提名' : `仍可提名：${day.remainingNominators.map(seat => seatName(view, seat)).join('、')}`
  const pending = day.pendingExecution !== null ? `待处决人选：${seatName(view, day.pendingExecution)}` : '暂无确定待处决人选'
  return `${remaining} · ${pending}`
}

function DayCountdown({ nominationsEndAt }: { nominationsEndAt: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const timeLeft = (deadline: number) => {
    const seconds = Math.max(0, Math.ceil((deadline - now) / 1000))
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }
  if (now >= nominationsEndAt) return <p className="seat-status">提名已截止</p>
  return <p className="seat-status">提名截止 {timeLeft(nominationsEndAt)}</p>
}

export function RulePanel({ view, disabled, submit }: PanelProps) {
  const log = view.rule?.events ?? []
  const identity = log.findLast(({ data }) => data.type === 'rule.effect' && data.kind === 'identity' &&
    fields(data.data).player === view.viewer)?.data
  const own = identity?.type === 'rule.effect' ? fields(identity.data) : {}
  const identityName = typeof own.name === 'string' ? own.name : typeof own.roleId === 'string' ? roleName(view, own.roleId) : null
  const alignment = factionName(own.alignment)
  const outcome = log.findLast(({ data }) => data.type === 'rule.effect' && data.kind === 'game-over')?.data
  const winner = outcome?.type === 'rule.effect' ? factionName(fields(outcome.data).winner) : null
  const windows = view.rule?.windows ?? []
  const bluffEvent = log.findLast(({ data }) => data.type === 'rule.effect' && data.kind === 'evil-bluffs')?.data
  const dayEvent = log.findLast(({ data }) => data.type === 'rule.effect' &&
    ['phase', 'game-over', 'nomination-turn', 'ballot-opened', 'ballot-result'].includes(data.kind))?.data
  const dayPhase = log.findLast(({ data }) => data.type === 'rule.effect' && data.kind === 'phase' && fields(data.data).phase === 'day')
  const dayStart = dayPhase?.cursor ?? 0
  const dayTiming = dayPhase?.data.type === 'rule.effect' ? fields(dayPhase.data.data) : {}
  const lastBallot = log.findLast(({ cursor, data }) => cursor > dayStart && data.type === 'rule.effect' && data.kind === 'ballot-result')?.data
  const dayStatus = view.day
    ? dayStageLine(view.day, view)
    : view.phase !== 'ended' && dayEvent?.type === 'rule.effect' && (dayEvent.kind === 'phase' && fields(dayEvent.data).phase === 'day'
      ? '自由讨论，等待房主开启提名。'
      : ['nomination-turn', 'ballot-opened', 'ballot-result'].includes(dayEvent.kind) ? ruleLine(dayEvent, view) : '')
  const messages = view.events.filter(isMessage)

  return <aside className="rule-panel">
    {winner && <section className="panel inset" aria-labelledby="outcome-title">
      <h2 id="outcome-title">结算结果</h2>
      <strong>{winner}获胜</strong>
    </section>}
    <section className="panel inset identity" aria-labelledby="identity-title">
      <h2 id="identity-title">我的身份</h2>
      {identityName ? <strong className="identity-name">{identityName}</strong> : <p>等待身份公布。</p>}
      {alignment && <span className="seat-status">{alignment}</span>}
      {bluffEvent && <p>{ruleLine(bluffEvent, view)}</p>}
    </section>
    <section className="panel inset" aria-labelledby="actions-title">
      <h2 id="actions-title">待处理动作</h2>
      {dayStatus && <p className="seat-status" role="status">{dayStatus}</p>}
      {view.day
        ? <DayCountdown nominationsEndAt={view.day.nominationsEndsAt} />
        : dayStatus && typeof dayTiming.nominationsEndAt === 'number' &&
          <DayCountdown nominationsEndAt={dayTiming.nominationsEndAt} />}
      {view.day?.stage === 'speech' && view.day.speechTurn?.seat === view.viewer &&
        <button disabled={disabled} onClick={() => void submit({ type: 'speech.skip' })}>跳过本轮发言</button>}
      {dayStatus && lastBallot && lastBallot !== dayEvent && <p className="seat-status">上轮投票 · {ruleLine(lastBallot, view)}</p>}
      {windows.length === 0 && <p className="empty">当前没有待提交的动作。</p>}
      {windows.map(window => <div className="rule-window" key={window.id}>
        {window.prompt && <strong>{window.prompt}</strong>}
        <p className="seat-status">截止 {timeFormat.format(window.expiresAt)}</p>
        <div className="rule-options">
          {window.candidates.map(candidate => <button key={candidate.id} disabled={disabled}
            onClick={() => void submit({ type: 'rule.choose', windowId: window.id, candidateId: candidate.id })}
            >{candidate.label}</button>)}
        </div>
      </div>)}
    </section>
    <details className="panel inset history">
      <summary>对局记录</summary>
      {log.length === 0 && messages.length === 0 && <p className="empty">还没有可回看的记录。</p>}
      {log.length > 0 && <ul aria-label="规则记录">
        {log.map(({ data, cursor }) => <li key={cursor}>{ruleLine(data, view)}</li>)}
      </ul>}
      {messages.length > 0 && <ul aria-label="可见聊天记录">
        {messages.map((message, index) => <li key={`${message.at}-${index}`}>{chatLine(message, view)}：{message.text}</li>)}
      </ul>}
      {view.events.map((event, index) => tableEventLine(event, view)).filter(Boolean).length > 0 && <ul aria-label="阶段记录">
        {view.events.map((event, index) => {
          const line = tableEventLine(event, view)
          return line ? <li key={`stage-${event.at}-${index}`}>{line}</li> : null
        })}
      </ul>}
    </details>
  </aside>
}
