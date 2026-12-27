import { useEffect, useRef, useState } from 'react'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { TableAction, TableView } from '../../../packages/contracts/src/table.ts'
import { Conversation, Participants, phaseLabel, RulePanel } from './table.tsx'
import { request, RoomApiError, roomPath, useRoom } from './transport.ts'

const rejectionMessage: Record<string, string> = {
  WRONG_PHASE: '当前阶段不能执行这个操作。',
  NOT_READY: '请等所有玩家准备就绪。',
  EXPIRED: '这个行动已经超时。',
  NOT_ALLOWED: '当前不能执行这个操作。',
  ALREADY_DONE: '这个操作已经完成。',
  STALE_CONTROL: '席位的控制权已变更，请重新入席。',
  REQUEST_CONFLICT: '本次操作与已处理的请求冲突。',
  INVALID_COMMAND: '服务端无法识别这个操作。',
  INVALID_ACTOR: '当前会话无权执行这个操作。',
}

function roomIdFrom(input: string) {
  const fromLink = input.trim().match(/(?:^|\/)room\/([a-z0-9_-]+)\/?(?:[?#].*)?$/i)?.[1]
  return (fromLink ?? input.trim()).toUpperCase()
}

function currentRoom() {
  return /^\/room\/[a-z0-9_-]+\/?$/i.test(window.location.pathname) ? roomIdFrom(window.location.pathname) : ''
}

function Entry({ roomId, enter }: { roomId: string; enter: (id: string) => void }) {
  const [name, setName] = useState('')
  const [joinId, setJoinId] = useState(roomId)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const submitting = useRef(false)

  async function submit(join: boolean) {
    if (submitting.current) return
    const proposedName = name.trim()
    const proposedRoom = roomIdFrom(joinId)
    if (!proposedName) {
      setProblem('请先填写昵称。')
      return
    }
    if (join && !/^[A-Z0-9_-]{1,64}$/.test(proposedRoom)) {
      setProblem('请输入有效的房间号或邀请链接。')
      return
    }
    submitting.current = true
    setBusy(true)
    setProblem('')
    try {
      const result = await request<{ roomId: string }>(join ? `${roomPath(proposedRoom)}/join` : '/api/rooms',
        { name: proposedName })
      enter(result.roomId)
    } catch (error) {
      setProblem(error instanceof RoomApiError ? error.message : '暂时连不上房间，请稍后重试。')
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return <div className="entry-page">
    <header className="entry-header"><span className="brand-mark" aria-hidden="true">◆</span> Evolving</header>
    <main className="entry">
      <h1>{roomId ? '加入游戏桌' : '文字游戏桌'}</h1>
      <form className="panel entry-form" onSubmit={event => {
        event.preventDefault()
        void submit(true)
      }}>
        <label htmlFor="name">昵称</label>
        <input id="name" autoComplete="nickname" maxLength={32} value={name}
          onChange={({ target }) => setName(target.value)} />
        <label htmlFor="room-id">房间号</label>
        <input id="room-id" placeholder="输入房间号或邀请链接" maxLength={240} value={joinId}
          onChange={({ target }) => setJoinId(target.value)} />
        <div className="button-row">
          {!roomId && <button className={joinId.trim() ? '' : 'primary'} type="button" disabled={busy}
            onClick={() => void submit(false)}>创建房间</button>}
          <button className={joinId.trim() ? 'primary' : ''} type="submit" value="join" disabled={busy}>加入房间</button>
        </div>
        {problem && <p className="error" role="alert">{problem}</p>}
      </form>
    </main>
  </div>
}

export type Submit = (action: TableAction) => Promise<boolean>

function useSubmit(view: TableView) {
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null)
  const inFlight = useRef(false)
  const retries = useRef(new Map<string, string>())

  const submit: Submit = async (action) => {
    if (inFlight.current) return false
    inFlight.current = true
    setBusy(true)
    setFeedback(null)
    const key = JSON.stringify({ epoch: view.epoch, action })
    const requestId = retries.current.get(key) ??
      Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, '0')).join('')
    try {
      const receipt = await request<Receipt>(`${roomPath(view.roomId)}/commands`,
        { requestId, epoch: view.epoch, action })
      retries.current.delete(key)
      setFeedback(receipt.ok
        ? { ok: true, message: receipt.replayed ? '操作已确认。' : '操作已提交。' }
        : { ok: false, message: rejectionMessage[receipt.code] ?? '服务端未接受这个操作。' })
      return receipt.ok
    } catch (error) {
      if (!(error instanceof RoomApiError) || error.status >= 500) retries.current.set(key, requestId)
      setFeedback({ ok: false, message: error instanceof RoomApiError ? error.message : '连接失败，请重试。' })
      return false
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }
  return { submit, busy, feedback }
}

function Table({ view, link, leave }: {
  view: TableView
  link: ReturnType<typeof useRoom>['link']
  leave: () => void
}) {
  const { submit, busy, feedback } = useSubmit(view)
  const [invite, setInvite] = useState<'copied' | 'visible' | null>(null)
  const seat = view.members.find(member => member.seat === view.viewer)
  const ready = seat?.ready ?? false
  const isHost = view.viewer === view.host
  const canStart = view.members.every(member => member.controller === 'ai' || member.ready)

  async function copyInvite() {
    try {
      await navigator.clipboard.writeText(window.location.href)
      setInvite('copied')
    } catch {
      setInvite('visible')
    }
  }

  return <div className="page">
    <header className="top-bar">
      <div className="top-content">
        <div className="table-title">
          <button className="quiet back" onClick={leave}>返回大厅</button>
          <h1>{view.title}</h1>
          <span className="room-code">房间 {view.roomId}</span>
          {view.phase !== 'lobby' && <span className="room-phase">{phaseLabel(view)}</span>}
        </div>
        <div className="top-actions">
          <span className={link === 'online' ? 'link-state online' : 'link-state'} role="status">
            {link === 'online' ? '已连接' : link === 'unavailable' ? '会话已失效' : '正在重连'}
          </span>
          <button onClick={() => void copyInvite()}>{invite === 'copied' ? '已复制链接' : '复制邀请链接'}</button>
          {invite === 'visible' && <input aria-label="邀请链接" readOnly value={window.location.href}
            onFocus={event => event.target.select()} />}
        </div>
      </div>
    </header>

    <main className={view.phase === 'lobby' ? 'workspace waiting' : 'workspace'}>
      <Participants view={view} submit={submit} disabled={busy || view.phase === 'ended'} />
      {view.phase === 'lobby'
        ? <section className="panel lobby">
            <h2>等候开局</h2>
            <p>你在 {view.viewer} 号位{isHost ? '，是本桌房主' : ''}。</p>
            {isHost && <p>玩家都准备后即可开局，空位由 AI 补齐。</p>}
            <div className="button-row">
              <button disabled={busy} onClick={() => void submit({ type: 'room.ready', ready: !ready })}
                >{ready ? '取消准备' : '准备'}</button>
              {isHost && <button className="primary" disabled={busy || !canStart}
                onClick={() => void submit({ type: 'room.start' })}>开始对局</button>}
            </div>
            {feedback && <p role="status" className={feedback.ok ? 'feedback' : 'error'}>{feedback.message}</p>}
          </section>
        : <>
            <Conversation view={view} submit={submit} disabled={busy || view.phase === 'ended'} />
            <RulePanel view={view} submit={submit} disabled={busy} />
            {feedback && <p role="status" className={feedback.ok ? 'feedback table-feedback' : 'error table-feedback'}
              >{feedback.message}</p>}
          </>}
    </main>
  </div>
}

function Room({ id, navigate }: { id: string; navigate: (roomId: string) => void }) {
  const [entered, setEntered] = useState(0)
  return <RoomConnection key={entered} id={id} navigate={navigate}
    rejoin={(roomId) => { navigate(roomId); setEntered(count => count + 1) }} />
}

function RoomConnection({ id, navigate, rejoin }: {
  id: string
  navigate: (roomId: string) => void
  rejoin: (roomId: string) => void
}) {
  const { view, link, problem } = useRoom(id)
  if (link === 'unavailable') {
    return <>
      {problem && <p className="entry-alert error" role="alert">{problem}</p>}
      <Entry roomId={id} enter={rejoin} />
    </>
  }
  if (view) return <Table view={view} link={link} leave={() => navigate('')} />
  return <main className="entry">
    <button className="quiet back" onClick={() => navigate('')}>返回大厅</button>
    <h1>房间 {id}</h1>
    <p role="status">{link === 'retrying' ? '暂未连上房间，正在重试。' : '正在连接房间…'}</p>
  </main>
}

export function App() {
  const [roomId, setRoomId] = useState(currentRoom)
  useEffect(() => {
    const goBack = () => setRoomId(currentRoom())
    window.addEventListener('popstate', goBack)
    return () => window.removeEventListener('popstate', goBack)
  }, [])

  function navigate(id: string) {
    const path = id ? `/room/${encodeURIComponent(id)}` : '/'
    if (path !== window.location.pathname) window.history.pushState(null, '', path)
    setRoomId(id)
  }

  return roomId
    ? <Room key={roomId} id={roomId} navigate={navigate} />
    : <Entry roomId="" enter={navigate} />
}
