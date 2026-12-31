import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ruleWindowChoices, ruleWindowGuessGroups, ruleWindowInput, ruleWindowVisibility } from '../../../packages/contracts/src/rules.ts'
import type { RuleEffectEvent, RuleGuess } from '../../../packages/contracts/src/rules.ts'
import type { TableEvent, TableView } from '../../../packages/contracts/src/table.ts'
import type { Submit } from './app.tsx'
import { ruleEventLine, tableEventLine } from './table-events.ts'
import { canSendPrivate, executedThisDay, finalResult, isPublicSpeechAllowed, playerWindows, voteCandidateLabel } from './present.ts'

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

export function Participants({ view }: { view: TableView }) {
  return <section className="panel participants" aria-labelledby="participants-title">
    <header className="panel-header">
      <h2 id="participants-title">席位</h2>
      <span>{view.members.length} / {view.seatLimit}</span>
    </header>
    <ul className="seats">
      {view.members.map(member => <li className="seat" key={member.seat}>
        <span className="seat-number">{member.seat}</span>
        <div className="seat-content">
          <div className="seat-name">{member.name}{member.seat === view.viewer && <span className="seat-label">你</span>}</div>
          <span className="seat-status">
            {member.seat === view.host ? '房主' : member.controller === 'ai' ? 'AI 玩家' : '玩家'}
            {view.phase === 'lobby' && (member.ready ? ' · 已准备' : ' · 待准备')}
          </span>
        </div>
      </li>)}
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
  const peers = view.phase === 'playing'
    ? view.members.filter(member => member.seat !== view.viewer).map(member => member.seat)
    : []
  const peer = selectedPeer !== null && peers.includes(selectedPeer) ? selectedPeer : null
  const canPass = view.day && ['private', 'free'].includes(view.day.stage) &&
    view.phase === 'playing' && view.day.dayOpen !== false && !executedThisDay(view) && !finalResult(view) && typeof view.day.selfReady === 'boolean'
  const channel = peer === null ? 'public' : String(peer)
  const canSend = peer === null ? isPublicSpeechAllowed(view) : canSendPrivate(view)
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
    if (!text || disabled || !canSend) return
    const result = await submit(peer === null ? { type: 'chat.public', text } : { type: 'chat.private', seat: peer, text })
    if (result.ok) setDrafts(previous => previous[channel] === draft ? { ...previous, [channel]: '' } : previous)
  }

  return <section className="panel conversation" aria-labelledby="conversation-title">
    <header className="panel-header">
      <h2 id="conversation-title">讨论</h2>
      <span>{peer === null ? '公开' : '私聊'}</span>
    </header>
    <div className="channels" role="group" aria-label="聊天频道">
      <button aria-pressed={peer === null} onClick={() => setSelectedPeer(null)}>全桌</button>
      {peers.map(other => <button key={other} aria-pressed={peer === other}
        onClick={() => setSelectedPeer(other)}>私聊 {seatName(view, other)}</button>)}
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
        {canPass && <button className="quiet" type="button" disabled={disabled}
          onClick={() => void submit({ type: 'chat.ready', stage: view.day?.stage === 'private' ? 'private' : 'public', ready: view.day?.selfReady !== true })}>{view.day?.selfReady ? '撤回准备' : view.day?.stage === 'private' ? '可以进公聊' : '可以进提名'}</button>}
      </div>
      <div className="compose-line">
        <input id="message" value={draft} maxLength={300} onChange={({ target }) => {
          const text = target.value
          setDrafts(previous => ({ ...previous, [channel]: text }))
        }} />
        <button type="submit" className="primary" disabled={disabled || !canSend || !draft.trim()}>发送</button>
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
  const final = finalResult(view)
  if (final) return final.result ? `${final.title} · ${final.result}` : final.title
  const latest = view.rule?.events.findLast(({ data }) =>
    data.type === 'rule.effect' && (data.kind === 'phase' || data.kind === 'game-over'))?.data
  if (latest?.type !== 'rule.effect') return '对局进行中'
  return latest.kind === 'game-over' ? '对局结束' : phaseName(latest.data) ?? '对局进行中'
}

function dayStageLine(day: NonNullable<TableView['day']>, view: TableView): string {
  if (day.stage === 'private') return `私聊阶段 · 已准备 ${day.readyCount ?? 0}/${day.readyTotal ?? view.members.length} 人`
  if (day.stage === 'poll' && day.speechTurn) return `公聊轮询 · 轮到 ${seatName(view, day.speechTurn.seat)}`
  if (day.stage === 'free') return `自由公聊 · 已准备 ${day.readyCount ?? 0}/${day.readyTotal ?? view.members.length} 人`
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


function RuleWindowCard({ window: item, disabled, submit }: {
  window: NonNullable<TableView['rule']>['windows'][number]
  disabled: boolean
  submit: Submit
}) {
  const [text, setText] = useState('')
  const [guesses, setGuesses] = useState<RuleGuess[]>([])
  const input = ruleWindowInput(item)
  const visibility = ruleWindowVisibility(item)
  const isReason = item.intent === 'nomination-reason'
  const isResponse = item.intent === 'nomination-response'
  const isIntent = item.intent === 'ballot-intent'
  const isConfirm = item.intent === 'ballot-confirm'
  const privateInput = visibility === 'private'
  const isPrivateText = input === 'speak' && privateInput
  const guessLabel = privateInput ? '私下猜测' : '公开猜测'
  const groups = ruleWindowGuessGroups(item)
  const seatChoices = groups.seats
  const roleChoices = groups.roles
  const maxGuesses = item.maxGuesses ?? 0
  async function speak(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const content = text.trim()
    if (!content || disabled) return
    const ok = await submit({ type: 'rule.speak', windowId: item.id, text: content })
    if (ok) setText('')
  }
  async function guess() {
    if (disabled) return
    const ok = await submit({ type: 'rule.guess', windowId: item.id, guesses })
    if (ok) setGuesses([])
  }
  function updateGuess(index: number, patch: Partial<RuleGuess>) {
    setGuesses(previous => previous.map((guess, current) => current === index ? { ...guess, ...patch } : guess))
  }
  const guessReady = guesses.every(guess => Number.isSafeInteger(guess.seat) && guess.seat > 0 && guess.roleId)
  return <div className="rule-window">
    {item.prompt && <strong>{item.prompt}</strong>}
    {isReason && <p className="seat-status">A 陈述 · 提名理由</p>}
    {isResponse && <p className="seat-status">B 回应 · 被提名者说明</p>}
    {isIntent && <p className="seat-status">公开意向投票 · 仅表示意向，不等于已上台或有效票</p>}
    {isConfirm && <p className="seat-status">顺时针确认 · 记入实际有效票</p>}
    {isPrivateText && <p className="seat-status">私下文本 · 不通过公开聊天提交</p>}
    {input === 'guess' && <p className="seat-status">{guessLabel} · 最多 {maxGuesses} 组</p>}
    <p className="seat-status">截止 {timeFormat.format(item.expiresAt)}</p>
    {input === 'speak'
      ? <>
          <form className="compose-line" onSubmit={event => void speak(event)}>
            <input aria-label={isReason ? '提名理由' : isResponse ? '被提名者回应' : isPrivateText ? '私下文本' : '陈述'}
              maxLength={item.maxLength ?? 300} value={text} onChange={({ target }) => setText(target.value)} />
            <button type="submit" className="primary" disabled={disabled || !text.trim()}>{isPrivateText ? '提交私下文本' : '提交发言'}</button>
          </form>
          {item.candidates.length > 0 && <div className="rule-options">
            {item.candidates.map(candidate => <button key={candidate.id} disabled={disabled}
              onClick={() => void submit({ type: 'rule.choose', windowId: item.id, candidateId: candidate.id })}
              >{candidate.label}</button>)}
          </div>}
        </>
      : input === 'guess'
        ? <>
            {guesses.map((guess, index) => <div className="compose-line" key={index}>
              <select aria-label={`第 ${index + 1} 组座位`} value={guess.seat || ''}
                onChange={({ target }) => updateGuess(index, { seat: Number(target.value) })}>
                <option value="">选择座位</option>
                {seatChoices.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.label}</option>)}
              </select>
              <select aria-label={`第 ${index + 1} 组角色`} value={guess.roleId}
                onChange={({ target }) => updateGuess(index, { roleId: target.value })}>
                <option value="">选择角色</option>
                {roleChoices.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.label}</option>)}
              </select>
              <button type="button" disabled={disabled} onClick={() => setGuesses(previous => previous.filter((_, current) => current !== index))}>移除</button>
            </div>)}
            <div className="rule-options">
              {guesses.length < maxGuesses && <button type="button" disabled={disabled}
                onClick={() => setGuesses(previous => [...previous, { seat: Number(seatChoices[0]?.id ?? 0), roleId: roleChoices[0]?.id ?? '' }])}>添加猜测</button>}
              <button type="button" className="primary" disabled={disabled || !guessReady}
                onClick={() => void guess()}>{guesses.length ? '提交猜测' : `提交零组${guessLabel}`}</button>
            </div>
            <div className="rule-options">
              {ruleWindowChoices(item).map(candidate =>
                <button key={candidate.id} disabled={disabled}
                  onClick={() => void submit({ type: 'rule.choose', windowId: item.id, candidateId: candidate.id })}
                  >{candidate.label}</button>)}
            </div>
          </>
        : <div className="rule-options">
            {item.candidates.map(candidate => <button key={candidate.id} disabled={disabled}
              onClick={() => void submit({ type: 'rule.choose', windowId: item.id, candidateId: candidate.id })}
              >{isIntent || isConfirm ? voteCandidateLabel(candidate) : candidate.label}</button>)}
          </div>}
  </div>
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
  const windows = playerWindows(view)
  const bluffEvent = log.findLast(({ data }) => data.type === 'rule.effect' && data.kind === 'evil-bluffs')?.data
  const dayEvent = log.findLast(({ data }) => data.type === 'rule.effect' &&
    ['phase', 'game-over', 'nomination-turn', 'ballot-opened', 'ballot-result',
      'nomination-reason', 'nomination-response', 'ballot-intent', 'ballot-confirm', 'ballot-confirmed'].includes(data.kind))?.data
  const dayPhase = log.findLast(({ data }) => data.type === 'rule.effect' && data.kind === 'phase' && fields(data.data).phase === 'day')
  const dayStart = dayPhase?.cursor ?? 0
  const dayTiming = dayPhase?.data.type === 'rule.effect' ? fields(dayPhase.data.data) : {}
  const lastBallot = log.findLast(({ cursor, data }) => cursor > dayStart && data.type === 'rule.effect' && data.kind === 'ballot-result')?.data
  const dayStatus = view.day
    ? dayStageLine(view.day, view)
    : view.phase !== 'ended' && dayEvent?.type === 'rule.effect' && (dayEvent.kind === 'phase' && fields(dayEvent.data).phase === 'day'
      ? '开日讨论进行中。'
      : ['nomination-turn', 'ballot-opened', 'ballot-result', 'nomination-reason',
        'nomination-response', 'ballot-intent', 'ballot-confirm', 'ballot-confirmed'].includes(dayEvent.kind)
        ? ruleEventLine(dayEvent, view) : '')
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
      {bluffEvent && <p>{ruleEventLine(bluffEvent, view)}</p>}
    </section>
    <section className="panel inset" aria-labelledby="actions-title">
      <h2 id="actions-title">待处理动作</h2>
      {dayStatus && <p className="seat-status" role="status">{dayStatus}</p>}
      {view.day
        ? <DayCountdown nominationsEndAt={view.day.nominationsEndsAt} />
        : dayStatus && typeof dayTiming.nominationsEndAt === 'number' &&
          <DayCountdown nominationsEndAt={dayTiming.nominationsEndAt} />}
      {view.day?.stage === 'poll' && view.day.speechTurn?.seat === view.viewer &&
        <button disabled={disabled} onClick={() => void submit({ type: 'speech.skip' })}>跳过本轮发言</button>}
      {dayStatus && lastBallot && lastBallot !== dayEvent && <p className="seat-status">上轮投票 · {ruleEventLine(lastBallot, view)}</p>}
      {windows.length === 0 && <p className="empty">{view.phase === 'ended' ? '对局已结束。' : '当前没有需要你提交的动作。'}</p>}
      {windows.map(window => <RuleWindowCard key={window.id} window={window} disabled={disabled} submit={submit} />)}
    </section>
    <details className="panel inset history">
      <summary>对局记录</summary>
      {log.length === 0 && messages.length === 0 && <p className="empty">还没有可回看的记录。</p>}
      {log.length > 0 && <ul aria-label="规则记录">
        {log.map(({ data, cursor }) => <li key={cursor}>{ruleEventLine(data, view)}</li>)}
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
