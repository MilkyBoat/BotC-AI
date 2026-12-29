import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { DeveloperEvent, DeveloperRoomView } from '../../../../packages/contracts/src/developer.ts'
import type { Json, RuleViewer } from '../../../../packages/contracts/src/rules.ts'
import { buildTimeline, mergeDeveloperViews } from './timeline.ts'
import type { TimelineCategory, TimelineItem } from './timeline.ts'
import './styles.css'

const labels: Record<string, string> = {
  decision_started: '行动窗口开启', session_input: '会话输入', model_started: '发起模型请求',
  model_usage: '模型用量', model_finish: '模型结束生成', model_ended: '模型请求结束',
  model_text: '模型回复', model_tool: '模型请求调用工具', tool_dispatched: '执行工具',
  tool_result: '工具返回', engine_submit: '提交引擎', engine_receipt: '引擎回执',
  command_validation: '命令校验', decision_ended: '行动窗口会话结束', decision_error: '会话故障',
  agent_error: '运行故障', submission_error: '提交故障', submission_skipped: '跳过重复提交',
}
const workerLabel = { waiting: '等待开局', running: '运行中', stopped: '已停止', failed: '运行故障' }
const filters = {
  全部: () => true,
  会话: (event: string) => event.startsWith('model_') || event.startsWith('session_') || event.startsWith('decision_'),
  工具: (event: string) => event.startsWith('tool_') || event === 'model_tool',
  回执: (event: string) => event.startsWith('engine_') || event.startsWith('submission_') || event === 'command_validation',
}
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hour12: false })
const actorLabel = (actor: RuleViewer) => actor === 'moderator' ? '说书人' : `${actor} 号 AI 玩家`
const time = (value: number | string) => timeFormat.format(new Date(value))

function observationSummary(event: DeveloperEvent) {
  const { details } = event
  if (event.event === 'engine_receipt') {
    return details.ok ? details.replayed ? '重复请求已确认' : '已接受' : `已拒绝${details.issue ? ` · ${String(details.issue)}` : ` · ${String(details.code)}`}`
  }
  if (event.event === 'tool_result') return [details.tool, details.toolError ? '失败' : '完成', details.code].filter(Boolean).join(' · ')
  if (event.event === 'model_ended') return [details.finish, `${String(details.elapsedMs)} ms`].join(' · ')
  if (event.event === 'model_usage') return `输入 ${String(details.inputTokens)} · 输出 ${String(details.outputTokens)} token`
  return [details.tool, details.action, details.hook, details.code].filter(Boolean).join(' · ')
}

function Observation({ event }: { event: DeveloperEvent }) {
  const failed = event.details.ok === false || event.details.toolError === true || event.event.endsWith('_error')
  return <details className={`observation${failed ? ' rejected' : ''}`}>
    <summary>
      <time dateTime={event.at}>{time(event.at)}</time>
      <strong>{labels[event.event] ?? event.event}</strong>
      <span>{observationSummary(event)}</span>
    </summary>
    <pre>{JSON.stringify(event.details, null, 2)}</pre>
    {event.content && <><pre className="observation-content">{event.content.text}</pre>
      {event.content.truncated && <p className="note">仅显示前 12,000 个字符。</p>}</>}
  </details>
}

function isJsonObject(value: Json): value is Readonly<Record<string, Json>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const playerStatus: Record<string, string> = {
  poisoned: '中毒', drunken: '醉酒', disabled: '能力失效', protected: '受到保护',
  suppressed: '停止唤醒', abilityAfterDeath: '死后保留能力', apparentDead: '假死',
}

function Grimoire({ value, roleNames }: { value: Json; roleNames: DeveloperRoomView['roleNames'] }) {
  const state = isJsonObject(value) ? value : null
  const players: readonly Json[] = state && Array.isArray(state.players) ? state.players : []
  const marks: readonly Json[] = state && Array.isArray(state.marks) ? state.marks : []
  const roleName = (value: Json | undefined) => typeof value === 'string' ? roleNames?.[value] ?? value : '未知'
  return <section className="panel grimoire" aria-labelledby="grimoire-title">
    <header className="panel-heading"><h2 id="grimoire-title">真实魔典</h2>
      {state && <span>{state.phase === 'day' ? '白天' : state.phase === 'night' ? '夜晚' : String(state.phase ?? '开局')}
        {typeof state.day === 'number' ? ` · 第 ${state.day} 天` : ''}</span>}
    </header>
    {value === null ? <p className="empty">开局后显示规则引擎的魔典。</p> : <>
      {players.length > 0 && <table>
        <thead><tr><th>席位</th><th>真实角色</th><th>状态与标记</th></tr></thead>
        <tbody>{players.filter(isJsonObject).map(player => <tr key={String(player.seat)}>
          <td>{String(player.seat)}</td><td><strong>{roleName(player.roleId)}</strong>
            <span className="role-detail">{player.alignment === 'good' ? '善良' : player.alignment === 'evil' ? '邪恶' : '未知'}</span>
            {player.perceived && player.perceived !== player.roleId && <span className="role-detail">感知为 {roleName(player.perceived)}</span>}
            {player.ability && <span className="role-detail">获得 {roleName(player.ability)}</span>}
          </td>
          <td><ul className="role-markers">
            <li>{player.alive ? '存活' : '死亡'}</li>
            {Array.isArray(player.statuses) && player.statuses.filter(status => typeof status === 'string').map(status =>
              <li key={status} className="status-token">{playerStatus[status] ?? status}</li>)}
            {marks.filter(isJsonObject).filter(mark => mark.target === player.seat).map(mark => <li key={String(mark.id)}
              title={`${typeof mark.roleId === 'string' ? roleName(mark.roleId) : '规则'} · ${String(mark.sourceSeat)} 号位`}>
              {typeof mark.label === 'string' ? mark.label : String(mark.id)}
              {typeof mark.value === 'number' || typeof mark.value === 'string' ? ` · ${mark.value}` : ''}
            </li>)}
          </ul></td>
        </tr>)}</tbody>
      </table>}
      <details className="grimoire-data"><summary>完整魔典数据</summary><pre>{JSON.stringify(value, null, 2)}</pre></details>
    </>}
  </section>
}

const timelineFilters: { key: 'all' | TimelineCategory; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'chat', label: '对话' },
  { key: 'ruling', label: '说书人' },
  { key: 'skill', label: '技能与结算' },
  { key: 'system', label: '规则结算' },
]

function timeLabel(item: TimelineItem): string {
  if (item.timeKind === 'snapshot') return `读取于 ${time(item.at)}`
  if (item.timeKind === 'message') return `消息时间 ${time(item.at)}`
  if (item.timeKind === 'receipt') return `回执时间 ${time(item.at)}`
  return `事件时间 ${time(item.at)}`
}

function TimelineRow({ item }: { item: TimelineItem }) {
  return <article className={`timeline-item ${item.category}`}>
    <header>
      <time dateTime={new Date(item.at).toISOString()}>{timeLabel(item)}</time>
      <span className="timeline-source">{item.source}</span>
      {item.round && <span className="timeline-round">{item.round}</span>}
      {item.status && <span className="timeline-status">{item.status}</span>}
    </header>
    <strong>{item.title}</strong>
    {item.text && <p className="timeline-text">{item.text}</p>}
    {item.note && <p className="timeline-note">{item.note}</p>}
    {item.detail && <pre className="timeline-detail">{item.detail}</pre>}
  </article>
}

function Timeline({ view }: { view: DeveloperRoomView | null }) {
  const [category, setCategory] = useState<'all' | TimelineCategory>('all')
  const items = buildTimeline(view)
  const visible = category === 'all' ? items : items.filter(item => item.category === category)
  return <section className="panel timeline" aria-labelledby="timeline-title">
    <header className="panel-heading"><h2 id="timeline-title">对局时间线</h2>
      <span>{items.length ? `共 ${items.length} 条` : ''}</span>
    </header>
    <p className="note timeline-scope" role="note">开发者会话可见范围：只显示已开启本机开发者记录后收集到的会话和动作，每个角色最多保留最近 180 条，可能缺早期记录；这不是完整房间回放，也不会显示没有进入会话的真人对话。</p>
    <nav className="filters timeline-filters" aria-label="对局时间线筛选">
      {timelineFilters.map(item => <button key={item.key} aria-pressed={category === item.key}
        onClick={() => setCategory(item.key)}>{item.label}</button>)}
    </nav>
    {visible.length === 0 && <p className="empty">{items.length
      ? '这个分类暂无记录。'
      : view ? '暂未收到可读的对话、技能或规则记录；连接后页面会继续刷新。' : '连接房间后显示。'}</p>}
    <div className="timeline-list">{visible.map(item => <TimelineRow key={item.id} item={item} />)}</div>
    <p className="note timeline-footnote">只展示页面已收到的授权记录。已受理内容取自模型提交参数，受理状态取自服务端回执。“玩家自述”仅是发言，不代表事实；“会话快照”是模型当时收到的资料，时间按读取时记录，可能不完整。</p>
  </section>
}

function DeveloperWindow() {
  const [room, setRoom] = useState('')
  const [connectedRoom, setConnectedRoom] = useState('')
  const [view, setView] = useState<DeveloperRoomView | null>(null)
  const [actor, setActor] = useState<RuleViewer>('moderator')
  const [decision, setDecision] = useState('')
  const [filter, setFilter] = useState<keyof typeof filters>('全部')
  const [issue, setIssue] = useState('')
  const [ending, setEnding] = useState(false)
  const [endIssue, setEndIssue] = useState('')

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
          if (!controller.signal.aborted) {
            setView(null)
            setConnectedRoom('')
            setIssue(body.message)
          }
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

  const agent = view?.agents.find(item => item.actor === actor)
  const sessions = new Map<string, DeveloperEvent>()
  for (const event of agent?.events ?? []) if (!sessions.has(event.decisionId)) sessions.set(event.decisionId, event)
  const current = sessions.has(decision) ? decision : [...sessions.keys()].at(-1)
  const timeline = agent?.events.filter(event => event.decisionId === current && filters[filter](event.event)) ?? []

  async function endGame(roomId: string) {
    if (!window.confirm(`结束房间 ${roomId} 的对局？本局会立即停止，并保留会话与魔典。`)) return
    setEnding(true)
    setEndIssue('')
    try {
      const response = await fetch(`/api/developer/rooms/${roomId}/end`, {
        method: 'POST', credentials: 'omit', signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) {
        const body = await response.json() as { message: string }
        setEndIssue(body.message)
        return
      }
      setView(current => current?.roomId === roomId ? { ...current, phase: 'ended', worker: 'stopped' } : current)
    } catch {
      setEndIssue('结束请求未收到回执，请查看房间状态。')
    } finally {
      setEnding(false)
    }
  }

  return <div className="developer">
    <header className="topbar">
      <div><h1>开发者窗口</h1>{view && <span className="room-label">{view.title} · {view.roomId}</span>}</div>
      {connectedRoom && <div className="connection"><span role="status">{issue || (view ? `已更新 ${time(view.capturedAt)}` : '连接中')}</span>
        {view?.phase === 'playing' && <button className="error" disabled={ending}
          onClick={() => void endGame(view.roomId)}>强制结束对局</button>}
        {view?.phase === 'ended' && <span role="status">对局已结束</span>}
        <button disabled={ending} onClick={() => { setConnectedRoom(''); setView(null); setIssue(''); setEndIssue('') }}>断开</button></div>}
    </header>
    {endIssue && <p className="error" role="alert">{endIssue}</p>}
    {!connectedRoom && <main className="access">
      <form className="panel" onSubmit={event => {
        event.preventDefault()
        const id = room.trim().toUpperCase()
        if (!/^[0-9A-F]{6}$/.test(id)) { setIssue('请输入六位房间号。'); return }
        setIssue(''); setActor('moderator'); setDecision('')
        setConnectedRoom(id)
      }}>
        <h2>观察本机对局</h2>
        <label htmlFor="developer-room">房间号</label>
        <input id="developer-room" value={room} onChange={event => setRoom(event.target.value)} autoComplete="off" required />
        <button className="primary" type="submit">连接</button>
        {issue && <p role="alert" className="error">{issue}</p>}
      </form>
    </main>}

    {view && <main className="developer-main">
      <section className="timeline-section"><Timeline view={view} /></section>
      <details className="panel raw-log">
        <summary>底层会话与工具日志（按角色与窗口查看）</summary>
        <div className="raw-grid">
          <aside className="panel agents" aria-label="说书人与 AI 玩家">
            <header className="panel-heading"><h2>说书人与 AI</h2><span>{workerLabel[view.worker]}</span></header>
            {view.agents.length === 0 && <p className="empty">开局后显示会话。</p>}
            {view.agents.map(item => <button key={item.actor} aria-pressed={actor === item.actor} onClick={() => { setActor(item.actor); setDecision('') }}>
              {actorLabel(item.actor)}<span>{view.worker !== 'running' ? workerLabel[view.worker] : item.active ? '行动中' : '等待行动'}</span>
            </button>)}
          </aside>
          <section className="panel session" aria-labelledby="session-title">
            <header className="panel-heading"><h2 id="session-title">{actorLabel(actor)}的会话</h2>
              <select aria-label="行动窗口" value={sessions.has(decision) ? decision : ''} onChange={event => setDecision(event.target.value)}>
                <option value="">跟随最新窗口</option>
                {[...sessions.values()].reverse().map(event => <option key={event.decisionId} value={event.decisionId}>
                  {event.windowId} · {time(event.at)}
                </option>)}
              </select>
            </header>
            <nav className="filters" aria-label="会话记录筛选">
              {(Object.keys(filters) as (keyof typeof filters)[]).map(label => <button key={label} aria-pressed={filter === label} onClick={() => setFilter(label)}>{label}</button>)}
            </nav>
            {timeline.length === 0 && <p className="empty">{sessions.size ? '这个窗口暂无此类记录。' : '暂未收到该角色的会话记录。'}</p>}
            {timeline.map((event, index) => <Observation key={`${event.decisionId}-${event.at}-${event.event}-${index}`} event={event} />)}
            {!!agent?.discarded && <p className="note archive-note">保留最近 180 条记录，较早的 {agent.discarded} 条已清理。</p>}
          </section>
        </div>
      </details>
      <Grimoire value={view.grimoire} roleNames={view.roleNames} />
    </main>}
  </div>
}

createRoot(document.getElementById('root')!).render(<DeveloperWindow />)
