import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { DeveloperEvent, DeveloperRoomView } from '../../../../packages/contracts/src/developer.ts'
import type { DeveloperActor } from '../../../../packages/contracts/src/developer.ts'
import { mergeDeveloperViews } from './timeline.ts'
import {
  actorLabel, chatGroups, collectRuleFacts, roleNamesOf, roleText, roomGameState, seatLabel, sessionDecisions, timeText,
} from './model.ts'
import type { ChatGroup, SessionAttempt, SessionDecision } from './model.ts'
import {
  buildExecutions, buildNominations, buildRuleEffects, buildStorytellerItems, grimoireSeats, resultStatusLabel, yesSeatsOf,
} from './views.ts'
import type { NominationView } from './views.ts'
import './styles.css'

type TabKey = 'chat' | 'vote' | 'host' | 'skill' | 'grimoire'
const tabs: readonly { key: TabKey; label: string }[] = [
  { key: 'chat', label: '会话' },
  { key: 'vote', label: '提名与处决' },
  { key: 'host', label: '说书人操作' },
  { key: 'skill', label: '技能和规则计算' },
  { key: 'grimoire', label: '魔典' },
]

const clock = (ms: number | string) => timeText(typeof ms === 'number' ? ms : Date.parse(ms))

function RawEvents({ events }: { events: readonly DeveloperEvent[] }) {
  if (events.length === 0) return null
  return <details className="fold">
    <summary>展开原始片段（{events.length} 条记录，仅供核对）</summary>
    <div className="fold-body">{events.map((event, index) => <div key={`${event.at}-${index}`} className="raw-item">
      <div className="raw-head"><time dateTime={event.at}>{clock(event.at)}</time><span>{event.event}</span>
        {typeof event.details.tool === 'string' && <span>工具 {event.details.tool}</span>}
        {typeof event.details.action === 'string' && <span>动作 {event.details.action}</span>}
      </div>
      {event.content && <pre className={event.content.kind === 'input' ? 'raw-input' : ''}>{event.content.kind === 'input'
        ? event.content.text
        : JSON.stringify({ kind: event.content.kind, truncated: event.content.truncated, text: event.content.text }, null, 2)}</pre>}
      <pre>{JSON.stringify(event.details, null, 2)}</pre>
    </div>)}</div>
  </details>
}

function AttemptLine({ attempt }: { attempt: SessionAttempt }) {
  const tone = attempt.status === 'accepted' || attempt.status === 'replayed' ? 'ok'
    : attempt.status === 'rejected' || attempt.status === 'blocked' || attempt.status === 'tool_error' || attempt.status === 'no_receipt' ? 'no' : 'wait'
  return <li className="attempt">
    <span className={`pill ${tone}`}>{attempt.statusText}</span>
    <span className="attempt-action">{attempt.action}</span>
    <span className="attempt-tool">{attempt.toolLabel} · {clock(attempt.at)}</span>
    {attempt.detail && <span className="attempt-detail">{attempt.detail}</span>}
  </li>
}

function ChatTab({ view, names, jump, openActor, clearOpenActor }: { view: DeveloperRoomView; names: ReturnType<typeof roleNamesOf>; jump: Jump; openActor: DeveloperActor | ''; clearOpenActor: () => void }) {
  const groups = useMemo(() => chatGroups(view, null), [view])
  const [groupId, setGroupId] = useState('public')
  const [observer, setObserver] = useState<DeveloperActor | ''>('')
  const activeObserver = openActor !== '' ? openActor : observer
  const group = groups.find(item => item.key === groupId) ?? groups[0]
  const agents = view.agents
  const seats = agents.map(agent => agent.actor).filter((actor): actor is number => typeof actor === 'number').sort((a, b) => a - b)
  const activeActor = activeObserver === '' ? undefined : activeObserver

  if (activeActor !== undefined) {
    const actor = activeActor
    const decisions = sessionDecisions(view, actor, names, null)
    const chosen = decisions.find(item => item.id === jump.decision) ?? decisions.at(-1)
    const selfSeat = typeof actor === 'number' ? actor : undefined
    return <div className="workspace">
      <aside className="panel sidebar" aria-label="会话列表">
        <div className="side-group">
          <span className="side-label">按 AI 会话观察</span>
          {agents.map(agent => <button key={String(agent.actor)} className="pick" aria-pressed={actor === agent.actor}
            onClick={() => { clearOpenActor(); setObserver(agent.actor); jump.setDecision('') }}>
            <span className="dot" aria-hidden="true" />{actorLabel(agent.actor)}
            <small>{agent.actor === 'moderator' ? '私密裁定' : '玩家'}</small>
          </button>)}
        </div>
        <div className="side-group"><span className="side-label">视角说明</span>
          <p className="side-note">只看这一条会话当时收到或提交的内容。开发者魔典、其他会话和后来才发生的事不混入；公开主持与私密裁定是两条独立会话。</p>
        </div>
      </aside>
      <section className="panel">
        <div className="panel-head">
          <div><span className="pill info">会话视角</span><strong>{actorLabel(actor)}</strong></div>
          <div className="row">
            <label className="inline-label" htmlFor="decision-select">行动时点</label>
            <select id="decision-select" value={chosen?.id ?? ''} disabled={decisions.length === 0}
              onChange={event => jump.setDecision(event.target.value)}>
              {decisions.length === 0 && <option value="">没有记录</option>}
              {decisions.map((item, index) => <option key={item.id} value={item.id}>
                {index + 1}. {timeText(item.startedAt)} · {item.title}
              </option>)}
            </select>
            <button className="quiet" onClick={() => { clearOpenActor(); setObserver(''); jump.setDecision('') }}>← 返回房间会话</button>
          </div>
        </div>
        {!chosen && <p className="empty">这个会话没有记录到可回看的行动。不能据此断定它没有行动。</p>}
        {chosen && <DecisionDetail decision={chosen} view={view} names={names} selfSeat={selfSeat} />}
      </section>
    </div>
  }

  return <div className="workspace">
    <aside className="panel sidebar" aria-label="会话分组">
      <div className="side-group">
        <span className="side-label">全桌</span>
        {groups.filter(item => item.kind === 'public').map(item => <button key={item.key} className="pick" aria-pressed={group?.key === item.key}
          onClick={() => setGroupId(item.key)}>
          <span className="dot" aria-hidden="true" /><strong>{item.title}</strong><small>{item.messages.length}</small>
        </button>)}
        <span className="side-label spaced">两人私聊（两方合在一组）</span>
        {groups.filter(item => item.kind === 'private').map(item => <button key={item.key} className="pick" aria-pressed={group?.key === item.key}
          onClick={() => setGroupId(item.key)}>
          <span className="dot private" aria-hidden="true" /><strong>{item.title}</strong><small>{item.messages.length}</small>
        </button>)}
        {groups.filter(item => item.kind === 'private').length === 0 && <p className="list-sub">没有读到私聊记录。</p>}
      </div>
      <div className="side-group">
        <label className="side-label" htmlFor="actor-select">按 AI 会话观察</label>
        <select id="actor-select" value="" onChange={event => { clearOpenActor(); if (event.target.value !== '') setObserver(event.target.value === 'moderator' ? 'moderator' : Number(event.target.value)) }}>
          <option value="">选择玩家或说书人</option>
          {agents.map(agent => <option key={String(agent.actor)} value={String(agent.actor)}>{actorLabel(agent.actor)}</option>)}
        </select>
      </div>
    </aside>
    <section className="talks">
      <div className="panel">
        <div className="panel-head"><strong>{group?.title ?? '公聊'}</strong>
          <span className="pill">{group ? `${group.messages.length} 条已确认消息` : '0 条'}</span></div>
        {group?.authoritative
          ? <p className="scope-strip">来自房间服务确认的已发生消息记录（含真人和 AI 玩家），每条只按发送时间列一次；不含未受理的尝试，也没有「谁已收到」的回执。</p>
          : group && group.observers.length > 0 && <p className="scope-strip">
            这些消息来自 {group.observers.map(actor => actorLabel(actor)).join('、')} 的会话记录。只显示出现过的已确认发言；未见其他真人直接对话，不表示没有发言。
          </p>}
        <div className="chat-scroll" tabIndex={0} aria-label={`${group?.title ?? ''}消息记录`}>
          {(!group || group.messages.length === 0) && <p className="empty">暂时没有读到这组已确认的消息。</p>}
          {group?.messages.map(message => <article className="talk" key={message.key}>
            <div className="talk-line">
              <strong className="sender">{seatLabel(message.from)} 玩家</strong>
              <time dateTime={message.at ? new Date(message.at).toISOString() : undefined}>{message.at ? clock(message.at) : '发送时间未记录'}</time>
            </div>
            <p>{message.text}</p>
          </article>)}
        </div>
      </div>
      <aside className="panel callout">
        <p className="eyebrow">怎么看</p>
        <h3>从对话跳到当时的会话</h3>
        <p className="muted">左侧选一个 AI 玩家或私密裁定，核对那条会话当时收到的资料、实际动作和结果。</p>
        <ul className="hint-list">
          <li>公聊集中一个框；两人私聊合成一组，A 对 B 与 B 对 A 按时间排。</li>
          <li>同一条消息出现在回执、发送方、接收方时只列一次；真的发了两次相同正文会保留两条。</li>
          <li>发言只是玩家说法，不代表对局事实。没有在记录里出现的时间写「发送时间未记录」。</li>
        </ul>
        <button className="quiet" onClick={() => setObserver(seats[0] ?? 'moderator')}>看第一个玩家的会话 →</button>
      </aside>
    </section>
  </div>
}

function DecisionDetail({ decision, view, names, selfSeat }: { decision: SessionDecision; view: DeveloperRoomView; names: ReturnType<typeof roleNamesOf>; selfSeat: number | undefined }) {
  void view; void names
  const [showAllSections, setShowAllSections] = useState(false)
  const lastInput = decision.inputs.at(-1)
  const sections = showAllSections ? decision.inputs : lastInput ? [lastInput] : []
  return <div className="detail">
    <div className="decision-head">
      <div>
        <p className="eyebrow">{timeText(decision.startedAt)} · 窗口 {decision.windowId || '未记录'}</p>
        <h3 className="event-title">{decision.title}</h3>
      </div>
      <span className={`pill ${decision.outcomeTone === 'ok' ? 'ok' : decision.outcomeTone === 'bad' ? 'no' : 'gold'}`}>{decision.outcome}</span>
    </div>
    {decision.notes.map(note => <p key={note} className="event-note">{note}</p>)}

    <section className="step-box">
      <h4><span className="step">01</span>当时收到什么</h4>
      {decision.inputs.length === 0 && <p className="missing-text">没有记录到这次行动给模型的输入资料，无法确认它当时知道什么。</p>}
      {decision.inputs.length > 1 && <p className="muted">这次行动共发出 {decision.inputs.length} 次输入。下方只列最后一次；需要时可查看全部。</p>}
      {sections.map(input => <div key={input.at} className="input-block">
        <p className="muted small">第 {input.attempt} 次输入 · 记录时间 {clock(input.at)}{input.truncated ? ' · 原文已截断' : ''}</p>
        {input.prefix && <details className="fold"><summary>本次给模型的固定指令</summary><pre className="fold-body">{input.prefix}</pre></details>}
        {input.sections.map(section => <div key={section.title} className="evidence">
          <h5>{section.title}</h5>
          <ul>{section.lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
        </div>)}
      </div>)}
      {decision.inputs.length > 1 && <button className="quiet" onClick={() => setShowAllSections(value => !value)}>
        {showAllSections ? '只看最后一次输入' : `显示全部 ${decision.inputs.length} 次输入`}
      </button>}
    </section>

    <section className="step-box">
      <h4><span className="step">02</span>说了什么、选了什么</h4>
      {decision.attempts.length === 0 && <p className="muted">这次行动中没有请求调用任何工具。</p>}
      {decision.attempts.length > 0 && <ul className="attempts">{decision.attempts.map(attempt => <AttemptLine key={attempt.key} attempt={attempt} />)}</ul>}
      {decision.outputs.length > 0 && <details className="fold"><summary>模型发出的文字或表决理由（{decision.outputs.length} 条）</summary>
        <div className="fold-body">{decision.outputs.map(output => <div key={`${output.at}-${output.text}`} className="output-item">
          <p className="muted small">{output.event === 'decision_reason' ? '本机记录的表决理由' : '模型文字输出（不自动提交）'} · {clock(output.at)}</p>
          <p>{output.text}</p>
        </div>)}</div>
      </details>}
    </section>

    <section className="step-box">
      <h4><span className="step">03</span>工具和对局实际怎样处理</h4>
      {decision.attempts.length === 0 && <p className="muted">没有工具调用，因此没有服务端受理或规则结果。</p>}
      <ul className="attempts result-list">{decision.attempts.map(attempt => <li key={attempt.key} className="result-line">
        <strong>{attempt.toolLabel}</strong>：{attempt.statusText}
        {attempt.receiptAt ? `（回执 ${clock(attempt.receiptAt)}）` : ''}
        {attempt.detail ? <span className="muted">；{attempt.detail}</span> : null}
        {attempt.toolResultText && <details className="fold"><summary>展开该工具返回给模型的内容</summary><pre className="fold-body">{attempt.toolResultText}</pre></details>}
      </li>)}</ul>
      <p className="muted small">「已受理」只表示服务端接受这次请求；是否真正改变局面（例如选票计入、玩家死亡）以下面对应页签的规则记录为准。</p>
      {selfSeat !== undefined && <p className="muted small">这是 {seatLabel(selfSeat)} 的会话视角，不含其他席位的私聊、真实角色或之后的答复。</p>}
    </section>

    <RawEvents events={decision.events} />
  </div>
}

interface Jump { decision: string; setDecision: (value: string) => void; openActor: (actor: DeveloperActor, decisionId?: string) => void }

function VoteTab({ view, names, facts, jump }: {
  view: DeveloperRoomView; names: ReturnType<typeof roleNamesOf>; facts: ReturnType<typeof collectRuleFacts>; jump: Jump
}) {
  const nominations = useMemo(() => buildNominations(view, facts), [view, facts])
  const executions = useMemo(() => buildExecutions(facts), [facts])
  const [selected, setSelected] = useState('')
  const current = nominations.find(item => item.key === selected) ?? nominations.at(-1)
  const executionById = new Map(executions.map(item => [item.key, item]))
  const executionFor = (nomination: NominationView) => executions.find(item =>
    item.player !== undefined && nomination.target === item.player &&
    item.observedAt >= nomination.observedAt && item.observedAt >= (nomination.result?.observedAt ?? 0))
  const unmatchedExecutions = executions.filter(execution => !nominations.some(nomination =>
    executionFor(nomination)?.key === execution.key))
  const name = (seat: number | undefined) => seat === undefined ? '座号未记录' : seatLabel(seat)

  const detail = current && (() => {
    const executed = executionFor(current)
    const result = current.result
    const yes = yesSeatsOf(current)
    const confirmYes = current.confirms.filter(item => item.choice === '赞成')
    const noSubmission = current.confirms.filter(item => item.choice === null || item.status === 'timeout' || item.status === 'unsubmitted')
    const status = result?.status
    const statement = (label: string, record: NominationView['reason'], role: 'reason' | 'response') => {
      const recordSeat = role === 'reason' ? current.actor : current.target
      return <div className="evidence">
        <h5>{label}{recordSeat === undefined ? '' : ` · ${seatLabel(recordSeat)}`}</h5>
        {!record && <p className="missing-text">所选记录里没有这一方的陈述，不能当作跳过。</p>}
        {record?.status === 'spoken' && <p className="quote">{record.text ?? '记录了发言，但正文缺失'}</p>}
        {record?.status === 'skipped' && <p className="muted">确认跳过（服务端记录了跳过，不是发言人说了空话）。</p>}
        {record?.status === 'unsubmitted' && <p className="muted">未提交（超时或未作答），没有发言内容。</p>}
        {record && recordSeat !== undefined && recordSeat !== undefined && <button className="inspect" onClick={() => jump.openActor(recordSeat)}>
          看 {seatLabel(recordSeat)} 当时的会话 →
        </button>}
      </div>
    }
    return <>
      <div className="detail">
        <div className="split">
          {statement('提名者陈述', current.reason, 'reason')}
          {statement('被提名者回应', current.response, 'response')}
        </div>
        <div className="evidence">
          <h5>公开提前票（未计票，可改票）</h5>
          {current.intents.length === 0
            ? <p className="muted">没有读到公开提前票记录。</p>
            : <p className="seat-row">{current.intents.map((intent, index) => <span key={index} className="seat-chip">{seatLabel(intent.seat)} {intent.choice}</span>)}</p>}
        </div>
        {current.sampling && <div className="evidence">
          <h5>逐席计票进度</h5>
          <p className="muted">{current.sampling.phase === 'buffer' ? '回应结束，等待 5 秒后开始逐席计票'
            : current.sampling.phase === 'sampling' ? `正在计票：${current.sampling.currentSeat === undefined || current.sampling.currentSeat === null ? '当前席位未记录' : seatLabel(current.sampling.currentSeat)}`
              : current.sampling.phase === 'finished' ? '逐席计票完成' : current.sampling.phase}</p>
        </div>}
        <div className="evidence">
          <h5>计票结果</h5>
          {!result && <p className="muted">尚未读到计票结果记录。已确认的有效选票见下，但未达结果前不能当作已确定处决。</p>}
          {result && <>
            <p className="statline">
              <strong>有效赞成 {result.votes ?? yes.length} 票</strong>
              {result.threshold !== undefined && <span className="pill">门槛 {result.threshold} 票</span>}
              {result.rawVotes !== undefined && result.rawVotes !== result.votes && <span className="pill">原始赞成 {result.rawVotes} 票</span>}
              <span className={`pill ${executed ? 'no' : status === 'highest' ? 'gold' : ''}`}>{resultStatusLabel(status)}</span>
            </p>
            {result.qualifies === false && <p className="muted">规则记录标明未达门槛。</p>}
            {result.topTarget !== undefined && <p className="muted">当前领先席位：{name(result.topTarget)}</p>}
            <div className="seat-row"><span className="muted small">最终有效赞成席位：</span>
              {yes.length === 0 ? <span className="muted">无</span> : yes.map(seat => <span key={seat} className="seat-chip gold">{seatLabel(seat)}</span>)}
            </div>
            {confirmYes.length > 0 && <details className="fold"><summary>逐席采样锁定（{current.confirms.length} 条，含未投赞成）</summary>
              <div className="fold-body"><ul>{current.confirms.map((confirm, index) => <li key={index}>
                {seatLabel(confirm.seat)}：{confirm.choice === null
                  ? (confirm.status === 'timeout' ? '超时未提交' : confirm.status === 'unsubmitted' ? '未提交' : '无有效选择')
                  : confirm.choice}{confirm.target === undefined ? '' : `（对 ${seatLabel(confirm.target)}）`} · 记录时间 {timeText(confirm.observedAt)}
              </li>)}</ul></div></details>}
          </>}
          {noSubmission.length > 0 && !result && <p className="muted small">另有 {noSubmission.length} 条未提交或超时的采样记录。</p>}
        </div>
        {executed && <div className="event-note">
          <strong>{timeText(executed.observedAt)} · 实际处决 {name(executed.player)}</strong>
          <p>规则记录出现了处决事实（{executed.kind === 'execution' ? '技能或规则直接标为处决' : '白天计票后执行'}）。{executed.death
            ? `随后记录了 ${name(executed.player)} 死亡${executed.death.cause === 'execution' ? '（原因：处决）' : ''}。`
            : '没有读到对应的死亡记录：可能是没有致死，或死亡记录缺失。'}</p>
          <p className="muted small">处决是实际执行；是否结束白天、是否入夜以规则记录中的阶段变化为准。</p>
        </div>}
        {result?.status === 'highest' && !executed && <div className="event-note">
          <strong>目前只到待处决</strong>
          <p>最高票且唯一领先才可能进入日终处决；此刻还没有读到实际处决记录。</p>
        </div>}
      </div>
    </>
  })()

  return <div className="workspace">
    <aside className="panel sidebar" aria-label="提名与处决列表">
      <div className="side-group">
        <span className="side-label">提名</span>
        {nominations.length === 0 && <p className="list-sub">没有读到提名记录。</p>}
        {nominations.map(item => <button key={item.key} className="pick" aria-pressed={current?.key === item.key}
          onClick={() => setSelected(item.key)}>
          <span className="dot gold" aria-hidden="true" />
          <strong>{name(item.actor)} 提名 {name(item.target)}</strong>
          <small>{timeText(item.observedAt)}</small>
        </button>)}
      </div>
      {unmatchedExecutions.length > 0 && <div className="side-group">
        <span className="side-label">未关联到提名的处决</span>
        {unmatchedExecutions.map(item => <div key={item.key} className="list-sub">{name(item.player)} · {timeText(item.observedAt)}</div>)}
      </div>}
    </aside>
    <section className="panel">
      <div className="panel-head">
        <strong>{current ? `${name(current.actor)} 提名 ${name(current.target)}` : '还没有提名记录'}</strong>
        {current && <span className="pill gold">{executionFor(current) ? '已出现处决记录' : current.result ? resultStatusLabel(current.result.status) : '计票未完成或记录缺失'}</span>}
      </div>
      {!current && <p className="empty">所选记录里没有提名。没有提名的处决单独列在左侧。</p>}
      {current && detail}
      {unmatchedExecutions.length > 0 && <div className="detail">
        <h4>没有关联提名的实际处决</h4>
        {unmatchedExecutions.map(item => <div key={item.key} className="event-note">
          <strong>{timeText(item.observedAt)} · 实际处决 {name(item.player)}</strong>
          <p>{item.death ? `随后记录了死亡${item.death.cause === 'execution' ? '（原因：处决）' : ''}。` : '没有读到对应的死亡记录：可能未致死，或记录缺失。'}</p>
          <p className="muted small">可能由技能直接执行处决，或来自不在开发者记录里的提名。不据此推断原因。</p>
        </div>)}
      </div>}
    </section>
  </div>
}

function HostTab({ view, names, facts, jump }: {
  view: DeveloperRoomView; names: ReturnType<typeof roleNamesOf>; facts: ReturnType<typeof collectRuleFacts>; jump: Jump
}) {
  const items = useMemo(() => buildStorytellerItems(view, facts, names), [view, facts, names])
  const [selected, setSelected] = useState('')
  const current = items.find(item => item.key === selected) ?? items.at(-1)
  const publicItems = items.filter(item => !item.moderatorOnly && item.reachedSeats.length > 1 && item.kind !== 'answer')
  const privateItems = items.filter(item => !publicItems.includes(item))
  return <div className="workspace">
    <aside className="panel sidebar" aria-label="说书人操作分类">
      <div className="side-group">
        <span className="side-label">全桌可见</span>
        {publicItems.length === 0 && <p className="list-sub">暂无记录。</p>}
        {publicItems.map(item => <button key={item.key} className="pick" aria-pressed={current?.key === item.key} onClick={() => setSelected(item.key)}>
          <span className="dot" aria-hidden="true" /><strong>{item.title}</strong><small>{timeText(item.observedAt)}</small></button>)}
      </div>
      <div className="side-group">
        <span className="side-label">私密或未确认送达</span>
        {privateItems.length === 0 && <p className="list-sub">暂无记录。</p>}
        {privateItems.map(item => <button key={item.key} className="pick" aria-pressed={current?.key === item.key} onClick={() => setSelected(item.key)}>
          <span className="dot private" aria-hidden="true" /><strong>{item.title}</strong><small>{timeText(item.observedAt)}</small></button>)}
      </div>
    </aside>
    <section className="panel">
      <div className="panel-head">
        <strong>{current?.title ?? '还没有说书人操作记录'}</strong>
        {current && <span className={`pill ${publicItems.includes(current) ? 'gold' : 'info'}`}>{publicItems.includes(current) ? '全桌可见' : '私密／未确认'}</span>}
      </div>
      {!current && <p className="empty">从会话记录里没有读到说书人给玩家的告知或提问。这不代表说书人没有做过任何事：未进入会话的真人裁定不会出现在这里。</p>}
      {current && <div className="detail">
        <p className="muted small">{current.timeAuthoritative ? `记录时间 ${timeText(current.observedAt)}` : `会话读到这条记录的时间 ${timeText(current.observedAt)}（不是发送时间）`}</p>
        <div className="evidence"><h5>内容</h5><p className="quote">{current.text}</p></div>
        <div className="evidence"><h5>{current.roomConfirmed ? '写入受众与送达边界' : '谁读到了（无送达回执，按会话记录判断）'}</h5><p>{current.audienceNote}</p>
          {!current.roomConfirmed && current.reachedSeats.length === 0 && <p className="missing-text">没有任何 AI 玩家会话读到这条记录：未确认送达给玩家，不能当作玩家已知。</p>}
          {current.reachedSeats.length > 0 && <p className="muted small">只能确认这些会话读到了；真人席位是否在游戏界面看到，不在此记录里。</p>}
        </div>
        <div className="row">
          {current.observers.includes('moderator') && <button className="inspect" onClick={() => jump.openActor('moderator')}>对照私密裁定会话 →</button>}
          {current.reachedSeats.length > 0 && <button className="inspect" onClick={() => jump.openActor(current.reachedSeats[0] as DeveloperActor)}>
            对照 {seatLabel(current.reachedSeats[0]!)} 当时收到的资料 →
          </button>}
        </div>
        <details className="fold"><summary>看原始记录</summary><pre className="fold-body">{JSON.stringify(current.raw, null, 2)}</pre></details>
      </div>}
    </section>
  </div>
}

function SkillTab({ view, names, facts, jump }: {
  view: DeveloperRoomView; names: ReturnType<typeof roleNamesOf>; facts: ReturnType<typeof collectRuleFacts>; jump: Jump
}) {
  const items = useMemo(() => buildRuleEffects(view, facts, names), [view, facts, names])
  const [selected, setSelected] = useState('')
  const current = items.find(item => item.key === selected) ?? items.at(-1)
  const moderation: { actor: DeveloperActor; decision: SessionDecision }[] = []
  for (const decision of sessionDecisions(view, 'moderator', names, null)) {
    if (decision.attempts.some(attempt => attempt.tool === 'botc_rule')) moderation.push({ actor: 'moderator', decision })
  }
  return <div className="workspace">
    <aside className="panel sidebar" aria-label="技能与规则结果">
      <div className="side-group">
        <span className="side-label">技能与规则结果</span>
        {items.length === 0 && <p className="list-sub">没有读到技能或规则结果记录。</p>}
        {items.map(item => <button key={item.key} className="pick" aria-pressed={current?.key === item.key} onClick={() => setSelected(item.key)}>
          <span className="dot mint" aria-hidden="true" /><strong>{item.title}</strong><small>{timeText(item.observedAt)}</small></button>)}
      </div>
      {moderation.length > 0 && <div className="side-group">
        <span className="side-label">说书人的裁定提交</span>
        {moderation.slice(-8).map(({ decision }) => <button key={decision.id} className="pick" onClick={() => jump.openActor('moderator', decision.id)}>
          <span className="dot gold" aria-hidden="true" /><strong>{decision.title}</strong><small>{timeText(decision.startedAt)}</small>
        </button>)}
      </div>}
    </aside>
    <section className="panel">
      <div className="panel-head">
        <strong>{current?.title ?? '还没有规则结果记录'}</strong>
        {current && <span className={`pill ${current.privateTo !== undefined ? 'info' : current.reachedSeats.length === 0 ? 'gold' : 'ok'}`}>
          {current.privateTo !== undefined ? `仅 ${seatLabel(current.privateTo)} 可见` : current.reachedSeats.length === 0 ? '未确认告知玩家' : '玩家已读到'}
        </span>}
      </div>
      {!current && <p className="empty">比赛记录里没有技能信息、身份变化或死亡结果。技能结算若没有写入任何权限内的会话，这里不会凭空推测。</p>}
      {current && <div className="detail">
        <p className="muted small">{current.timeAuthoritative ? `规则记录时间 ${timeText(current.observedAt)}` : `最早读到时间 ${timeText(current.observedAt)}（记录的读取时间，不是技能发生时间）`}</p>
        <div className="evidence"><h5>实际结果</h5><p className="quote">{current.text}</p></div>
        <div className="evidence"><h5>哪些会话读到了</h5><p>{current.note}</p>
          {current.reachedSeats.length === 0 && <p className="missing-text">没有玩家会话记录读到它，不能当作已告知玩家。</p>}
        </div>
        <div className="row">
          {current.privateTo !== undefined && <button className="inspect" onClick={() => jump.openActor(current.privateTo!)}>
            看 {seatLabel(current.privateTo)} 当时的会话 →
          </button>}
          {current.reachedSeats.length > 1 && <span className="muted small">这是多名玩家会话都读到的结果；具体谁被口头告知，以各自会话为准。</span>}
        </div>
        <details className="fold"><summary>看原始结果记录</summary><pre className="fold-body">{JSON.stringify(current.raw, null, 2)}</pre></details>
      </div>}
    </section>
  </div>
}

function GrimoireTab({ view, names }: { view: DeveloperRoomView; names: ReturnType<typeof roleNamesOf> }) {
  const data = grimoireSeats(view, names)
  const [seat, setSeat] = useState<number | ''>('')
  const current = data.players.find(player => player.seat === seat)
  if (data.raw === null) return <section className="panel"><p className="empty">开局后才会生成引擎魔典。现在没有可核对的身份记录。</p></section>
  if (data.players.length === 0) return <section className="panel"><p className="empty">魔典快照里没有可读的席位记录。</p></section>
  return <div className="talks">
    <section className="panel">
      <div className="panel-head"><strong>真实魔典</strong>
        <span className="pill gold">{data.players.length} 席{data.phase === 'day' ? ' · 白天' : data.phase === 'night' ? ' · 夜晚' : data.phase ? ` · ${data.phase}` : ''}{data.day !== undefined ? ` · 第 ${data.day} 天` : ''}</span></div>
      <p className="scope-strip">这是开发者核对用的真相，普通玩家与其他会话看不到。角色名来自当前房间的剧本资料；缺名时明确标注，不显示成已知。</p>
      <table className="role-table">
        <thead><tr><th scope="col">席位</th><th scope="col">真实角色</th><th scope="col">阵营</th><th scope="col">状态</th></tr></thead>
        <tbody>{data.players.map((player, index) => <tr key={player.seat ?? `row-${index}`} className={seat === player.seat ? 'selected' : ''}>
          <td><button className="mini seat-btn" aria-pressed={seat === player.seat} onClick={() => setSeat(player.seat ?? '')}>
            {player.seat === undefined ? '座号未记录' : seatLabel(player.seat)}
          </button></td>
          <td><strong>{player.roleId ? roleText(names, player.roleId) : '角色名未记录'}</strong>
            {player.perceived && player.perceived !== player.roleId && <span className="role-detail">感知为 {roleText(names, player.perceived)}{player.roleName && player.roleName !== roleText(names, player.perceived) ? '' : ''}</span>}
            {player.ability && <span className="role-detail">获得能力 {roleText(names, player.ability)}</span>}
          </td>
          <td>{player.alignment === 'good' ? '善良' : player.alignment === 'evil' ? '邪恶' : '未记录'}</td>
          <td><span className={`pill ${player.alive ? 'ok' : 'no'}`}>{player.alive ? '存活' : '死亡'}</span>
            {player.statuses.length > 0 && <div className="role-markers">{player.statuses.map(status => <span key={status} className="status-token">{statusLabel(status)}</span>)}</div>}
          </td>
        </tr>)}</tbody>
      </table>
    </section>
    <aside className="panel callout role-detail">
      {current ? <>
        <p className="eyebrow">{current.seat === undefined ? '' : seatLabel(current.seat)}</p>
        <h3>{current.roleId ? roleText(names, current.roleId) : '角色名未记录'}</h3>
        <dl>
          <dt>真实角色</dt><dd>{current.roleId ? roleText(names, current.roleId) : '角色名未记录'}{current.roleId && names[current.roleId] === undefined ? `（编号 ${current.roleId}）` : ''}</dd>
          <dt>阵营</dt><dd>{current.alignment === 'good' ? '善良' : current.alignment === 'evil' ? '邪恶' : '未记录'}</dd>
          <dt>生死</dt><dd>{current.alive ? '存活' : '死亡'}</dd>
          <dt>感知身份</dt><dd>{current.perceived ? roleText(names, current.perceived) : '未记录'}</dd>
          <dt>获得能力</dt><dd>{current.ability ? roleText(names, current.ability) : '无'}</dd>
          <dt>状态</dt><dd>{current.statuses.length ? current.statuses.map(statusLabel).join('、') : '无额外状态'}</dd>
        </dl>
        <p className="muted small">这是当前快照的状态。回看早先时点时，不能用现在的生死回填当时，除非记录中出现过对应变化。</p>
      </> : <p className="muted">选一个席位查看详情。</p>}
      {data.marks.length > 0 && <div className="mark-list">
        <h4>魔典标记</h4>
        {data.marks.map((mark, index) => <p key={mark.id ?? index} className="muted small">
          {mark.label ?? mark.id ?? '未命名标记'}{mark.target === undefined ? '' : ` · ${seatLabel(mark.target)}`}
          {mark.value !== undefined ? ` · ${String(mark.value)}` : ''}{mark.sourceSeat === undefined ? '' : ` · 来源 ${seatLabel(mark.sourceSeat)}`}
        </p>)}
      </div>}
    </aside>
  </div>
}

function statusLabel(value: string): string {
  const labels: Record<string, string> = {
    poisoned: '中毒', drunken: '醉酒', disabled: '能力失效', protected: '受到保护', suppressed: '停止唤醒',
    abilityAfterDeath: '死后保留能力', apparentDead: '假死',
  }
  return labels[value] ?? value
}

function DeveloperWindow() {
  const [room, setRoom] = useState('')
  const [connectedRoom, setConnectedRoom] = useState('')
  const [view, setView] = useState<DeveloperRoomView | null>(null)
  const [tab, setTab] = useState<TabKey>('chat')
  const [decision, setDecision] = useState('')
  const [issue, setIssue] = useState('')
  const [ending, setEnding] = useState(false)
  const [endIssue, setEndIssue] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportNote, setExportNote] = useState('')

  useEffect(() => {
    if (!connectedRoom) return
    const controller = new AbortController()
    let timer: number | undefined
    async function refresh() {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
        const base = `/api/developer/rooms/${connectedRoom}`
        const first = await fetch(`${base}?actor=moderator`, { credentials: 'omit', cache: 'no-store', signal })
        if (controller.signal.aborted) return
        if (first.status === 403 || first.status === 404) {
          const body = await first.json() as { message: string }
          if (!controller.signal.aborted) { setView(null); setConnectedRoom(''); setIssue(body.message) }
          return
        }
        if (!first.ok) throw new Error()
        const initial = await first.json() as DeveloperRoomView
        const actors = initial.agents.map(item => item.actor).filter(item => item !== 'moderator')
        const responses = await Promise.allSettled(actors.map(item =>
          fetch(`${base}?actor=${encodeURIComponent(String(item))}`, { credentials: 'omit', cache: 'no-store', signal })))
        const extras = await Promise.all(responses.map(async result => {
          if (result.status !== 'fulfilled' || !result.value.ok) return null
          return await result.value.json() as DeveloperRoomView
        }))
        if (controller.signal.aborted) return
        const merged = mergeDeveloperViews([initial, ...extras.filter((item): item is DeveloperRoomView => item !== null)])
        if (!merged) throw new Error()
        setView(merged)
        setIssue('')
      } catch {
        if (!controller.signal.aborted) setIssue('连接暂时中断，正在重连。')
      }
      if (!controller.signal.aborted) timer = window.setTimeout(() => void refresh(), 750)
    }
    void refresh()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [connectedRoom])

  const names = useMemo(() => view ? roleNamesOf(view) : {}, [view])
  const facts = useMemo(() => view ? collectRuleFacts(view, null) : [], [view])
  const gameState = view ? roomGameState(view) : 'lobby'
  const discarded = view?.agents.reduce((sum, agent) => sum + agent.discarded, 0) ?? 0
  const [openActorState, setOpenActorState] = useState<DeveloperActor | ''>('')
  const openActor: Jump['openActor'] = (actor, decisionId) => { setTab('chat'); setDecision(decisionId ?? ''); setOpenActorState(actor) }
  const jump: Jump = { decision, setDecision, openActor }

  async function exportArchive(roomId: string) {
    setExporting(true); setEndIssue(''); setExportNote('')
    try {
      const response = await fetch(`/api/developer/rooms/${roomId}/export`, { method: 'POST', credentials: 'omit', signal: AbortSignal.timeout(30000) })
      if (!response.ok) {
        const body = await response.json() as { message?: string }
        setEndIssue(body.message ?? '导出失败')
        return
      }
      const result = await response.json() as { replayPath: string; directory: string }
      setExportNote(`已导出到 ${result.replayPath}`)
    } catch {
      setEndIssue('导出请求未收到回执，请查看服务日志或稍后重试。')
    } finally {
      setExporting(false)
    }
  }

  async function endGame(roomId: string) {
    if (!window.confirm(`结束房间 ${roomId} 的对局？本局会立即停止，并保留会话与魔典。`)) return
    setEnding(true); setEndIssue('')
    try {
      const response = await fetch(`/api/developer/rooms/${roomId}/end`, { method: 'POST', credentials: 'omit', signal: AbortSignal.timeout(5000) })
      if (!response.ok) {
        const body = await response.json() as { message: string }
        setEndIssue(body.message)
        return
      }
      // 不根据按钮点击自行推断终局；等下一次只读刷新读到 game-stopped 记录再显示对局已结束。
      setView(current => current?.roomId === roomId ? { ...current, worker: 'stopped' } : current)
    } catch {
      setEndIssue('结束请求未收到回执，请查看房间状态。')
    } finally {
      setEnding(false)
    }
  }

  return <div className="developer">
    <header className="mast">
      <div className="frame">
        <div className="brand">
          <div className="brand-left">
            <div className="emblem" aria-hidden="true">◈</div>
            <div><h1>开发者工具</h1><div className="brand-sub">对局观察与调优 · 玩家和说书人到底做了什么</div></div>
          </div>
          <div className="brand-right">
            {view && <span className="pill gold">{view.title} · {view.roomId}</span>}
            {view && <span className="pill">打磨试局（本地）</span>}
            {connectedRoom && <span role="status" className="pill">{issue || (view ? `已更新 ${clock(view.capturedAt)}` : '连接中')}</span>}
            {view && gameState === 'playing' && <button className="error" disabled={ending} onClick={() => void endGame(view.roomId)}>强制结束对局</button>}
            {view && <button disabled={exporting} onClick={() => void exportArchive(view.roomId)}>{exporting ? '导出中…' : '导出本局归档'}</button>}
            {view && gameState === 'ended' && <span role="status" className="pill no">对局已结束</span>}
            {view && gameState === 'unknown' && <span className="pill">对局状态待核对</span>}
            {connectedRoom && <button disabled={ending} onClick={() => { setConnectedRoom(''); setView(null); setIssue(''); setEndIssue(''); setOpenActorState('') }}>断开</button>}
          </div>
        </div>
        {view && <nav className="tabs" role="tablist" aria-label="对局观察页签">
          {tabs.map(item => <button key={item.key} role="tab" id={`tab-${item.key}`} aria-controls="panel" aria-selected={tab === item.key}
            className="tab" tabIndex={tab === item.key ? 0 : -1}
            onClick={() => { setTab(item.key); setOpenActorState('') }}
            onKeyDown={event => {
              const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End']
              if (!keys.includes(event.key)) return
              event.preventDefault()
              const index = tabs.findIndex(entry => entry.key === tab)
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : (index + 1) % tabs.length
              setTab(tabs[next]!.key)
              setOpenActorState('')
              document.getElementById(`tab-${tabs[next]!.key}`)?.focus()
            }}>{item.label}</button>)}
        </nav>}
      </div>
    </header>
    {endIssue && <p className="error global-error" role="alert">{endIssue}</p>}
    {exportNote && <p className="scope-strip top-note" role="status">{exportNote}</p>}
    {!connectedRoom && <main className="access">
      <form className="panel" onSubmit={event => {
        event.preventDefault()
        const id = room.trim().toUpperCase()
        if (!/^[0-9A-F]{6}$/.test(id)) { setIssue('请输入六位房间号。'); return }
        setIssue(''); setDecision(''); setOpenActorState(''); setTab('chat')
        setConnectedRoom(id)
      }}>
        <h2>观察本机对局</h2>
        <p className="muted">只在显式开启 <code>--developer</code> 的本机服务上可用。开发者凭据不会发给浏览器。</p>
        <label htmlFor="developer-room">房间号</label>
        <input id="developer-room" value={room} onChange={event => setRoom(event.target.value)} autoComplete="off" required />
        <button className="primary" type="submit">连接</button>
        {issue && <p role="alert" className="error">{issue}</p>}
      </form>
    </main>}
    {view && <main>
      {discarded > 0 && <p className="scope-strip top-note">每个角色只保留最近 180 条会话记录，当前已有 {discarded} 条更早记录被丢弃；早期行动可能缺资料。这不是完整房间回放，也没有进入会话的真人对话。</p>}
      <div role="tabpanel" id="panel" aria-labelledby={`tab-${tab}`}>
        {tab === 'chat' && <ChatTab view={view} names={names} jump={jump} openActor={openActorState} clearOpenActor={() => setOpenActorState('')} />}
        {tab === 'vote' && <VoteTab view={view} names={names} facts={facts} jump={{ decision, setDecision, openActor }} />}
        {tab === 'host' && <HostTab view={view} names={names} facts={facts} jump={{ decision, setDecision, openActor }} />}
        {tab === 'skill' && <SkillTab view={view} names={names} facts={facts} jump={{ decision, setDecision, openActor }} />}
        {tab === 'grimoire' && <GrimoireTab view={view} names={names} />}
      </div>
    </main>}
  </div>
}

createRoot(document.getElementById('root')!).render(<DeveloperWindow />)
