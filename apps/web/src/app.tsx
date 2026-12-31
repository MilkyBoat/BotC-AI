import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { RuleGuess, RuleWindow } from '../../../packages/contracts/src/rules.ts'
import { ruleWindowChoices, ruleWindowGuessGroups, ruleWindowInput } from '../../../packages/contracts/src/rules.ts'
import type { RoomSetup, TableAction, TableView } from '../../../packages/contracts/src/table.ts'
import type { ScriptCatalogEntry } from '../../../packages/contracts/src/catalog.ts'
import type { PublicRoleCard } from '../../../packages/contracts/src/materials.ts'
import { layoutRing } from './ring-layout.ts'
import { emblemMarkup, fallbackDisc, icon, quickIconUrls } from './icons.ts'
import { roleImages } from './role-images.ts'
import { defsSvg, sceneSvg } from './demo-assets.ts'
import {
  activeNomination, canSendPrivate, currentTallySeat, currentVoteDeadline, executedThisDay, executionNoticeText, finalResult, isPublicSpeechAllowed, newStoryDeliveries,
  nonVoteTaskOutcomes, openingBluffs, ownIdentity, ownPublicVote, phaseClock, phaseName, playerTurn, playerWindows, privatePeers, publicDeathSeats, publicTimeline, publicVoteSeats, voteSamplingPhase,
  roleCountsForStandard, roleName, seatName, stageReadiness, storyLines, teamLabel, voteCandidateLabel,
} from './present.ts'
import type { PlayerTurn, PublicEventLine, PublicNomination, StoryLine, TaskOutcome, VoteBoardSeat } from './present.ts'
import { createRoom, joinRoom, loadScripts, request, RoomApiError, roomPath, useRoom } from './transport.ts'
import './demo.css'
import { TaskPanel } from './task-panel.tsx'
import { taskPanelKey } from './task-panel-layout.ts'
import './app.css'
import './panel-height.css'
import { usePanelHeight } from './panel-height.ts'
import './task-panels.css'

const rejection: Record<string, string> = {
  WRONG_PHASE: '当前阶段不能执行这个操作。', NOT_READY: '请等所有玩家准备就绪。', EXPIRED: '操作已过期，未生效。',
  NOT_ALLOWED: '当前不能执行这个操作。', ALREADY_DONE: '这个操作已经完成。',
  STALE_CONTROL: '席位的控制权已变更，请重新入席。', REQUEST_CONFLICT: '本次操作与已处理的请求冲突。',
  INVALID_COMMAND: '服务端无法识别这个操作。', INVALID_ACTOR: '当前会话无权执行这个操作。',
}

type DisplayState = { token: number; brightness: number; motion: boolean }
type NoteState = { roleId: string | null; tokens: string[]; notes: string[]; guess: string }
type RoleDoc = PublicRoleCard & { image?: string; reminders?: readonly string[]; teamId?: string }
type TaskDraft = { text: string; guesses: RuleGuess[]; signature?: string | undefined; submitted?: string | undefined; chosen?: string | undefined; status?: 'sending' | 'done' | 'failed' | undefined; error?: string | undefined }
type TaskDrafts = Record<string, TaskDraft>
const EMPTY_TASK: TaskDraft = { text: '', guesses: [] }
type Notes = Record<string, NoteState>
export type SubmitResult = { ok: boolean; error?: string; code?: string; replayed?: boolean }
export type Submit = (action: TableAction) => Promise<SubmitResult>
type Catalogs = { loading: boolean; available: boolean; scripts: ScriptCatalogEntry[]; problem: string }
const DISPLAY_KEY = 'evolving-display'

function loadDisplay(): DisplayState {
  try {
    const raw = localStorage.getItem(DISPLAY_KEY)
    if (raw) return { token: 100, brightness: 0, motion: true, ...JSON.parse(raw) as Partial<DisplayState> }
  } catch { /* 本机显示设置不可用时使用默认值 */ }
  return { token: 100, brightness: 0, motion: true }
}

function mmss(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

function useSubmit(view: TableView | null) {
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const retries = useRef(new Map<string, string>())
  async function submit(action: TableAction): Promise<SubmitResult> {
    if (!view || inFlight.current) return { ok: false, error: '正在提交上一个操作，请稍候。' }
    inFlight.current = true
    setBusy(true)
    const key = JSON.stringify({ room: view.roomId, epoch: view.epoch, action })
    const requestId = retries.current.get(key) ??
      Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, '0')).join('')
    try {
      const receipt = await request<Receipt>(`${roomPath(view.roomId)}/commands`, { requestId, epoch: view.epoch, action })
      retries.current.delete(key)
      if (receipt.ok) return { ok: true, ...(receipt.replayed ? { replayed: true } : {}) }
      return { ok: false, code: receipt.code, error: rejection[receipt.code] ?? '服务端未接受这个操作。' }
    } catch (error) {
      if (!(error instanceof RoomApiError) || error.status >= 500) retries.current.set(key, requestId)
      else retries.current.delete(key)
      return { ok: false, error: error instanceof RoomApiError ? error.message : '连接失败，请重试。' }
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }
  return { submit, busy }
}
function Entry({ roomId, catalogs, onJoin, onCreated }: {
  roomId: string
  catalogs: Catalogs
  onJoin: (id: string) => void
  onCreated: (id: string) => void
}) {
  const [name, setName] = useState('')
  const [joinId, setJoinId] = useState(roomId)
  const [joinRole, setJoinRole] = useState<'player' | 'spectator'>('player')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [createHostSeated, setCreateHostSeated] = useState(true)
  const [scriptId, setScriptId] = useState('')
  const [playerCount, setPlayerCount] = useState(8)
  const [aiCount, setAiCount] = useState(0)
  const [createOpen, setCreateOpen] = useState(false)
  const scripts = catalogs.scripts
  const selectedScript = scripts.find(script => script.id === scriptId && script.available) ?? scripts.find(script => script.available) ?? scripts[0]
  useEffect(() => {
    if (!scriptId && scripts.length) setScriptId((scripts.find(script => script.available) ?? scripts[0])!.id)
  }, [scripts, scriptId])
  useEffect(() => {
    if (selectedScript && !selectedScript.availableCounts.includes(playerCount)) {
      setPlayerCount(selectedScript.availableCounts[0] ?? 8)
    }
  }, [selectedScript, playerCount])
  useEffect(() => {
    setAiCount(current => Math.min(current, Math.max(0, playerCount - (createHostSeated ? 1 : 0))))
  }, [playerCount, createHostSeated])
  const range = selectedScript?.availableCounts ?? []
  const minSeats = range.length ? Math.min(...range) : 5
  const maxSeats = range.length ? Math.max(...range) : 15
  const submitting = useRef(false)

  function roomFrom(input: string) {
    const fromLink = input.trim().match(/(?:^|\/)room\/([0-9a-f]{6})\/?(?:[?#].*)?$/i)?.[1]
    return (fromLink ?? input.trim()).toUpperCase()
  }
  async function submitJoin(event?: FormEvent) {
    if (event) event.preventDefault()
    if (submitting.current) return
    const proposedName = name.trim()
    const proposedRoom = roomFrom(roomId || joinId)
    if (!proposedName) { setProblem('请先填写昵称。'); return }
    if (!/^[A-Z0-9_-]{1,64}$/.test(proposedRoom)) { setProblem('请输入有效的房间号或邀请链接。'); return }
    submitting.current = true; setBusy(true); setProblem('')
    try {
      await joinRoom(proposedRoom, { name: proposedName, role: joinRole })
      onJoin(proposedRoom)
    } catch (error) {
      setProblem(error instanceof RoomApiError ? error.message : '暂时连不上房间，请稍后重试。')
    } finally { submitting.current = false; setBusy(false) }
  }
  async function submitCreate() {
    if (submitting.current) return
    const proposedName = name.trim()
    if (!proposedName) { setProblem('请先填写昵称。'); return }
    if (!selectedScript && !catalogs.loading && catalogs.available) { setProblem('服务端没有可用的剧本列表，请先在本机导入剧本。'); return }
    if (catalogs.loading) { setProblem('正在读取剧本列表。'); return }
    if (selectedScript && !selectedScript.available) { setProblem(selectedScript.issue ?? '这个剧本当前不可用。'); return }
    if (selectedScript && !selectedScript.availableCounts.includes(playerCount)) { setProblem('当前剧本不支持这个人数。'); return }
    submitting.current = true; setBusy(true); setProblem('')
    try {
      const aiSeats = Array.from({ length: aiCount }, (_, index) => playerCount - index).sort((a, b) => a - b)
      const result = await createRoom(selectedScript
        ? { name: proposedName, hostSeated: createHostSeated, setup: { scriptId: selectedScript.id, playerCount, aiSeats } }
        : { name: proposedName })
      onCreated(result.roomId)
    } catch (error) {
      setProblem(error instanceof RoomApiError ? error.message : '暂时连不上房间，请稍后重试。')
    } finally { submitting.current = false; setBusy(false) }
  }

  return <div className="entry-layer">
    <div className="setup entry-card" role="main" aria-label="进入游戏桌">
      <div className="setup-crest" aria-hidden="true">
        <svg viewBox="0 0 64 64" fill="none" stroke="#c7a56d" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M32 7l5.5 12.5L50 21l-9.5 8.5L43 43l-11-6.5L21 43l2.5-13.5L14 21l12.5-1.5z"/><circle cx="32" cy="30" r="4.5"/><path d="M16 53h32M22 58h20"/></svg>
      </div>
      <div className="entry-title">魔典</div>
      <form className="entry-form" onSubmit={event => void submitJoin(event)}>
        <div className="field"><label htmlFor="entry-name">昵称</label><input id="entry-name" autoComplete="nickname" maxLength={24} value={name}
          onChange={event => setName(event.target.value)} /></div>
        {!roomId && <div className="field"><label htmlFor="entry-room">房间号</label><input id="entry-room" placeholder="房间号或邀请链接" maxLength={240} value={joinId}
          onChange={event => setJoinId(event.target.value)} /></div>}
        {roomId && <p className="entry-note">邀请房间：{roomId}</p>}
        <div className="field"><label htmlFor="entry-role">身份</label>
          <select id="entry-role" value={joinRole} onChange={event => setJoinRole(event.target.value as 'player' | 'spectator')}>
            <option value="player">入席游玩</option><option value="spectator">旁观</option>
          </select></div>
        <div className="entry-actions">
          {!roomId && <button type="button" className="np-clear" onClick={() => { setCreateOpen(value => !value); setProblem('') }} aria-expanded={createOpen}>开新桌</button>}
          <button type="submit" className="start-btn entry-submit" disabled={busy}>{busy ? '正在加入…' : '加入房间'}</button>
        </div>
      </form>
      {createOpen && !roomId && <section className="entry-create" aria-label="开新桌设置">
        <div className="entry-sep" />
        {!catalogs.loading && !catalogs.available && <p className="entry-note">服务端未提供剧本目录，暂时无法开桌。</p>}
        {catalogs.problem && <p className="error-note" role="alert">{catalogs.problem}</p>}
        {scripts.length > 0 && <div className="field"><label htmlFor="entry-script">剧本</label>
          <select id="entry-script" value={selectedScript?.id ?? ''} onChange={event => setScriptId(event.target.value)}>
            {scripts.map(script => <option key={script.id} value={script.id} disabled={!script.available}>{script.name}{script.available ? '' : '（不可用）'}</option>)}
          </select></div>}
        {selectedScript && <p className="entry-note">{selectedScript.issue ?? `角色 ${selectedScript.roleCount} · 可选人数 ${selectedScript.availableCounts.join(' / ')}`}</p>}
        <div className="field"><label htmlFor="entry-count">游玩人数</label>
          <div className="stepper">
            <button type="button" className="step-btn" aria-label="减少人数" disabled={!selectedScript || playerCount <= minSeats} onClick={() => {
              const next = selectedScript?.availableCounts.filter(n => n < playerCount).at(-1)
              if (next !== undefined) setPlayerCount(next)
            }}>−</button>
            <span className="step-val" id="entry-count" aria-live="polite">{playerCount}</span>
            <button type="button" className="step-btn" aria-label="增加人数" disabled={!selectedScript || playerCount >= maxSeats} onClick={() => {
              const next = selectedScript?.availableCounts.find(n => n > playerCount)
              if (next !== undefined) setPlayerCount(next)
            }}>+</button>
          </div></div>
        <div className="field"><label htmlFor="entry-ai">AI 玩家</label>
          <div className="stepper">
            <button type="button" className="step-btn" aria-label="减少 AI 玩家" disabled={aiCount <= 0} onClick={() => setAiCount(value => value - 1)}>−</button>
            <span className="step-val" id="entry-ai">{aiCount}</span>
            <button type="button" className="step-btn" aria-label="增加 AI 玩家" disabled={aiCount >= playerCount - (createHostSeated ? 1 : 0)} onClick={() => setAiCount(value => value + 1)}>+</button>
          </div></div>
        <label className="entry-toggle"><input type="checkbox" checked={createHostSeated} onChange={event => setCreateHostSeated(event.target.checked)} />房主入席（关闭后只管理房间、旁观对局）</label>
        <button type="button" className="start-btn" disabled={busy || (catalogs.available && !selectedScript?.available)} onClick={() => void submitCreate()}>开新桌</button>
      </section>}
      {problem && <p className="error-note" role="alert">{problem}</p>}
    </div>
  </div>
}

function roleTeamKey(role: RoleDoc): string {
  if (role.teamId) return role.teamId
  const map: Record<string, string> = { 镇民: 'townsfolk', 外来者: 'outsider', 爪牙: 'minion', 恶魔: 'demon', 旅行者: 'traveler' }
  return map[role.team] ?? role.team
}

function roleDocs(view: TableView, catalogs?: Catalogs | null): RoleDoc[] {
  const name = view.setup?.scriptName ?? view.materials?.book.scriptName ?? view.title
  const catalog = catalogs?.scripts.find(script => script.name === name || script.id === view.setup?.scriptId)
  const source = catalog?.roles ?? view.materials?.book.roleCards ?? []
  return source.map(role => role as RoleDoc)
}

function NotesPanel({ seat, name, roles, note, onChange, onClose }: {
  seat: number
  name: string
  roles: readonly RoleDoc[]
  note: NoteState
  onChange: (note: NoteState) => void
  onClose: () => void
}) {
  const [picker, setPicker] = useState<'role' | null>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const [query, setQuery] = useState('')
  const [team, setTeam] = useState('all')
  const [custom, setCustom] = useState('')
  const [page, setPage] = useState(0)
  const [tokenPage, setTokenPage] = useState(0)
  const allReminders = roles.flatMap(role => (role.reminders ?? []).map(reminder => ({ role, reminder, key: `${role.id}::${reminder}` })))
  const filteredReminders = allReminders.filter(item => !query.trim() || item.reminder.includes(query.trim()) || item.role.name.includes(query.trim()))
  const tokenPageSize = filteredReminders.length > 30 ? 30 : Math.max(1, filteredReminders.length)
  const shownReminders = filteredReminders.slice(tokenPage * tokenPageSize, tokenPage * tokenPageSize + tokenPageSize)
  const roleList = roles.filter(role => (team === 'all' || roleTeamKey(role) === team) && (!query.trim() ||
    role.name.includes(query.trim()) || role.ability.includes(query.trim()) || teamLabel(roleTeamKey(role)).includes(query.trim())))
  const pageSize = roleList.length > 40 ? 20 : Math.max(1, roleList.length)
  const shownRoles = roleList.slice(page * pageSize, page * pageSize + pageSize)
  const selectedRole = note.roleId ? roles.find(role => role.id === note.roleId) : null
  useEffect(() => { setPage(0); setTokenPage(0) }, [query, team, picker])
  useEffect(() => {
    const place = () => {
      const pop = popRef.current
      if (!pop) return
      const w = pop.offsetWidth, h = pop.offsetHeight
      const seatEl = document.querySelector<HTMLElement>(`.seat[data-seat="${seat}"]`)
      if (!seatEl || !seatEl.getBoundingClientRect().height) { setPosition({ left: Math.max(10, (window.innerWidth - w) / 2), top: Math.max(12, (window.innerHeight - h) / 2) }); return }
      const r = seatEl.getBoundingClientRect()
      const gap = 16
      const rightSpace = window.innerWidth - r.right
      const leftSpace = r.left
      const side = rightSpace >= w + gap + 10 ? 'right' : leftSpace >= w + gap + 10 ? 'left' : (rightSpace >= leftSpace ? 'right' : 'left')
      const left = Math.max(10, Math.min(window.innerWidth - w - 10, side === 'right' ? r.right + gap : r.left - w - gap))
      const top = Math.max(12, Math.min(window.innerHeight - h - 12, r.top + r.height / 2 - h * 0.36))
      setPosition({ left, top })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [seat, picker, note.roleId, note.tokens.length, roleList.length, tokenPage])
  const roleImage = (card: RoleDoc) => card.image ?? roleImages[card.name] ?? fallbackDisc
  return <div ref={popRef} className="note-pop" role="dialog" aria-label={`${name} 的标记`} style={{ left: position?.left ?? 10, top: position?.top ?? 10, visibility: position ? 'visible' : 'hidden' }}>
    <div className="np-head"><span className="np-title">{seat} 号 · {name}</span><button className="close-btn" type="button" aria-label="关闭标记面板" onClick={onClose}>×</button></div>
    <div className="np-identity">
      <button type="button" className="np-role-btn" aria-expanded={picker === 'role'} onClick={() => setPicker(picker === 'role' ? null : 'role')}>
        <span className="np-role-mini">{selectedRole ? <><img src={roleImage(selectedRole)} alt="" onError={event => { event.currentTarget.src = fallbackDisc }} /><span>{selectedRole.name}</span></> : <><span className="sym">◌</span><span>标记角色身份</span></>}</span>
      </button>
      {selectedRole && <button type="button" className="np-clear" onClick={() => onChange({ ...note, roleId: null })}>清除</button>}
    </div>
    {picker === 'role' ? <div className="np-role-picker">
      <div className="np-search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="5.5"/><path d="M15 15l4.5 4.5"/></svg><input value={query} maxLength={24} placeholder="搜索角色" aria-label="搜索角色" onChange={event => setQuery(event.target.value)} /></div>
      <div className="np-cats">{['all', 'townsfolk', 'outsider', 'minion', 'demon'].map(t =>
        <button key={t} type="button" className="np-cat" aria-pressed={team === t} onClick={() => setTeam(t)}>{t === 'all' ? '全部' : teamLabel(t)}</button>)}</div>
      <div className="np-role-grid">{shownRoles.length ? shownRoles.map(role =>
        <button key={role.id} type="button" className="np-role-item" aria-pressed={note.roleId === role.id} title={`${role.name} · ${teamLabel(roleTeamKey(role))}`}
          onClick={() => { onChange({ ...note, roleId: role.id }); setPicker(null) }}>
          <span className="np-role-disc"><img src={roleImage(role)} alt="" onError={event => { event.currentTarget.src = fallbackDisc }} />{note.roleId === role.id && <span className="chk" aria-hidden="true">✓</span>}</span><span className="lbl">{role.name}</span>
        </button>) : <div className="np-none">无匹配</div>}</div>
      {roleList.length > pageSize && <div className="np-pager"><button type="button" className="page-btn" aria-label="上一页" disabled={page <= 0} onClick={() => setPage(p => p - 1)}>‹</button><span>{page + 1} / {Math.ceil(roleList.length / pageSize)}</span><button type="button" className="page-btn" aria-label="下一页" disabled={(page + 1) * pageSize >= roleList.length} onClick={() => setPage(p => p + 1)}>›</button></div>}
    </div> : <>
      <div className="np-quick" role="group" aria-label="快速标记">
        {(['good', 'evil'] as const).map(kind => <button key={kind} type="button" aria-pressed={note.tokens.includes(kind)} onClick={() => {
          const tokens = note.tokens.filter(token => token !== 'good' && token !== 'evil')
          onChange({ ...note, tokens: note.tokens.includes(kind) ? tokens : [...tokens, kind] })
        }}><img src={quickIconUrls[kind]} alt="" onError={event => { event.currentTarget.src = fallbackDisc }} />{kind === 'good' ? '善良' : '邪恶'}</button>)}
        <button type="button" className="q-clear" onClick={() => onChange({ ...note, tokens: [] })}><span className="x" aria-hidden="true">×</span>清空</button>
      </div>
      {note.tokens.length > 0 && <div className="np-current">{note.tokens.map(token => <span className="np-current-chip" key={token}>{token.startsWith('custom:') ? token.slice(7) : token === 'good' ? '善良' : token === 'evil' ? '邪恶' : token}<button type="button" aria-label={`删除 ${token}`} onClick={() => onChange({ ...note, tokens: note.tokens.filter(item => item !== token) })}>×</button></span>)}</div>}
      <div className="np-section"><span>技能标记</span></div>
      <div className="np-token-grid">{shownReminders.map(item => {
        const tokens = note.tokens
        const on = tokens.includes(item.key)
        return <button key={item.key} type="button" className="np-token-item" aria-pressed={on} title={`${item.role.name} · ${item.reminder}`}
          onClick={() => onChange({ ...note, tokens: on ? tokens.filter(token => token !== item.key) : [...tokens, item.key].slice(-30) })}>
          <img src={roleImage(item.role)} alt="" onError={event => { event.currentTarget.src = fallbackDisc }} /><span className="lbl">{item.reminder}</span>{on && <span className="chk" aria-hidden="true">✓</span>}
        </button>
      })}</div>
      {filteredReminders.length > tokenPageSize && <div className="np-pager"><button type="button" className="page-btn" aria-label="上一页" disabled={tokenPage <= 0} onClick={() => setTokenPage(p => p - 1)}>‹</button><span>{tokenPage + 1} / {Math.ceil(filteredReminders.length / tokenPageSize)}</span><button type="button" className="page-btn" aria-label="下一页" disabled={(tokenPage + 1) * tokenPageSize >= filteredReminders.length} onClick={() => setTokenPage(p => p + 1)}>›</button></div>}
      <div className="np-section"><span>自定义笔记</span></div>
      <form className="np-custom" onSubmit={event => { event.preventDefault(); const text = custom.trim(); if (!text) return; onChange({ ...note, tokens: [...note.tokens, `custom:${text}`], notes: [...note.notes, text] }); setCustom('') }}>
        <input value={custom} maxLength={18} placeholder="输入短标记" aria-label="自定义笔记" onChange={event => setCustom(event.target.value)} /><button type="submit">添加</button>
      </form>
    </>}
  </div>
}

function MarkerLayer({ view, notes, roleDocs, tokenScale = 1, tallySeat = null, voteMarks = [], onChangeNote, onOpenNote }: {
  view: TableView
  notes: Notes
  roleDocs: readonly RoleDoc[]
  tokenScale?: number
  tallySeat?: number | null
  voteMarks?: readonly VoteBoardSeat[]
  onChangeNote: (seat: number, note: NoteState) => void
  onOpenNote: (seat: number) => void
}) {
  const [trash, setTrash] = useState(false)
  const [focusAfterMove, setFocusAfterMove] = useState<{ seat: number; index: number } | null>(null)
  const [viewport, setViewport] = useState(`${window.innerWidth}x${window.innerHeight}`)
  const drag = useRef<{ seat: number; index: number; pointerId: number; x: number; y: number; active: boolean; button: HTMLElement } | null>(null)
  const cancelDrag = () => {
    const d = drag.current
    if (!d) return
    try { if (d.button.hasPointerCapture(d.pointerId)) d.button.releasePointerCapture(d.pointerId) } catch { /* 忽略已丢失捕获 */ }
    d.button.classList.remove('dragging')
    document.querySelectorAll('.ring-token.drop-target').forEach(node => node.classList.remove('drop-target'))
    trashRef.current?.classList.remove('drop-active')
    drag.current = null
    setTrash(false)
  }
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && drag.current) { event.preventDefault(); event.stopPropagation(); cancelDrag() } }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])
  const trashRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const update = () => setViewport(`${window.innerWidth}x${window.innerHeight}`)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  const emptyNote: NoteState = { roleId: null, tokens: [], notes: [], guess: '' }
  const mySeat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  const roles = view.members.map(member => {
    const note = notes[String(member.seat)]
    const guessed = note?.roleId ? roleDocs.find(card => card.id === note.roleId)?.name : undefined
    const label = guessed ?? (member.seat === mySeat ? ownIdentity(view)?.name : undefined) ?? member.name
    return { name: label, tokens: note?.tokens.length ?? 0 }
  })
  const layout = layoutRing(window.innerWidth, window.innerHeight, Math.min(108, Math.max(70, window.innerHeight * 0.112)) * tokenScale, roles)
  const deadSeats = publicDeathSeats(view)
  const voteMarkBySeat = new Map(voteMarks.map(mark => [mark.seat, mark]))
  useEffect(() => {
    const root = document.getElementById('playRoot')
    if (!root) return
    root.style.setProperty('--table-x', `${layout.cx}px`)
    root.style.setProperty('--table-y', `${layout.cy}px`)
    root.style.setProperty('--ring-token-layout', `${layout.T}px`)
    root.style.setProperty('--needle-length', `${Math.max(26, layout.R - layout.T / 2 - 6)}px`)
  }, [layout.cx, layout.cy, layout.R, layout.T])
  function noteAt(memberSeat: number) { return notes[String(memberSeat)] ?? emptyNote }
  useEffect(() => () => { document.querySelectorAll('.ring-token.dragging,.ring-token.drop-target').forEach(node => node.classList.remove('dragging', 'drop-target')); document.getElementById('ringTrash')?.classList.remove('drop-active') }, [])
  useEffect(() => {
    if (!focusAfterMove) return
    const target = document.querySelector<HTMLElement>(`.ring-token[data-seat="${focusAfterMove.seat}"][data-idx="${focusAfterMove.index}"]`)
    target?.focus({ preventScroll: true })
    setFocusAfterMove(null)
  }, [focusAfterMove, notes])
  function overTrash(x: number, y: number) {
    const rect = trashRef.current?.getBoundingClientRect()
    return Boolean(rect && Math.hypot(x - rect.x - rect.width / 2, y - rect.y - rect.height / 2) <= rect.width / 2)
  }
  const ringStyle = {
    '--ring-token': `${layout.T}px`, '--ring-name-font': `${layout.nameFont}px`,
    '--ring-pad-x': `${layout.padX}px`, '--ring-pad-y': `${layout.padY}px`,
    '--ring-cx': `${layout.cx}px`, '--ring-cy': `${layout.cy}px`,
  } as React.CSSProperties
  return <div className="ring" aria-label="魔典盘面" style={ringStyle}>
    <div className="ring-center" title="他人身份为标记示意，不是真实阵容"><div className="script-mark">{view.setup?.scriptName ?? view.materials?.book.scriptName ?? view.title}</div></div>
    {view.members.map((member, index) => {
      const p = layout.seats[index]!
      const note = notes[String(member.seat)]
      const guessed = note?.roleId ? roleDocs.find(card => card.id === note.roleId) : undefined
      const isYou = member.seat === mySeat
      const own = isYou ? ownIdentity(view) : null
      const shownRole = guessed?.name ?? own?.name ?? member.name
      const image = guessed ? (guessed.image ?? roleImages[guessed.name]) : undefined
      const dead = deadSeats.has(member.seat)
      const voteMark = voteMarkBySeat.get(member.seat)
      return <div key={member.seat} className={`seat ${isYou ? 'self' : 'guess'} ${guessed ? 'has-guess' : ''}${dead ? ' dead' : ''}${tallySeat === member.seat ? ' tally-seat' : ''}`} data-seat={member.seat} style={{ left: p.sx, top: p.sy }}>
        <button type="button" className="token-btn" aria-label={`${shownRole}${isYou ? '，本席' : '，标记身份'}${dead ? '，已死亡' : ''}，打开标记面板`} title="点击添加标记" aria-haspopup="dialog" onClick={() => onOpenNote(member.seat)}>
          {guessed ? <><svg viewBox="0 0 120 120" aria-hidden="true"><use href="#disc" /></svg><img src={image ?? fallbackDisc} alt={guessed.name} data-official-role={guessed.name} onError={event => { event.currentTarget.src = fallbackDisc }} /></> : <span className="token-art" dangerouslySetInnerHTML={{ __html: emblemMarkup(own?.name ?? member.name) }} />}
          {isYou && <span className="self-seal" aria-hidden="true" />}
          {dead && <span className="death-shroud" aria-hidden="true" />}
        </button>
        {voteMark && <span className={`seat-vote ${voteMark.choice === '赞成' ? 'yes' : 'no'}`} role="img"
          style={{ ['--vote-x' as string]: `${-Math.cos(p.theta) * layout.T * 0.34}px`, ['--vote-y' as string]: `${-Math.sin(p.theta) * layout.T * 0.34}px` }}
          aria-label={`${member.seat} 号${shownRole} 提前票：${voteMark.choice}`}
          title={`提前票：${voteMark.choice}`}>
          <span aria-hidden="true">{voteMark.choice === '赞成' ? '✓' : '✕'}</span>
        </span>}
        <div className="nameplate" title={guessed ? '标记身份' : '玩家'}>{shownRole}</div>
        {dead && <span className="death-label" role="img" aria-label="已死亡">已死亡</span>}
      </div>
    })}
    {layout.seats.flatMap((seatLayout, seatIndex) => {
      const member = view.members[seatIndex]
      if (!member) return []
      const note = notes[String(member.seat)] ?? emptyNote
      return seatLayout.tokens.flatMap((token, tokenIndex) => {
        const value = note.tokens[tokenIndex]
        if (!value) return []
        const isCustom = value.startsWith('custom:')
        const isQuick = value === 'good' || value === 'evil'
        const reminderRoleId = value.includes('::') ? value.split('::')[0] ?? '' : ''
        const reminderRole = roleDocs.find(role => role.id === reminderRoleId)
        const label = isCustom ? value.slice(7) : isQuick ? (value === 'good' ? '善良' : '邪恶') : (reminderRole ? `${reminderRole.name} · ${value.split('::').slice(-1)[0]}` : value)
        const imageSrc = isQuick ? quickIconUrls[value as 'good' | 'evil'] : (reminderRole?.image ?? roleImages[reminderRole?.name ?? ''] ?? fallbackDisc)
        const d = drag.current
        return <button type="button" key={`${member.seat}-${tokenIndex}`} className={`ring-token kind-${isCustom ? 'custom' : isQuick ? 'quick' : 'token'}${isQuick ? ` quick-${value}` : ''}`}
          data-seat={member.seat} data-idx={tokenIndex} data-ring-token="1" title={label} aria-label={`${label}，${member.seat} 号标记，第 ${tokenIndex + 1} 个，拖动或按左右键调整顺序`}
          style={{ left: token.x, top: token.y, width: token.r * 2, height: token.r * 2 }}
          onPointerEnter={event => { if (event.pointerType !== 'touch' && !drag.current) setTrash(true) }}
          onPointerLeave={() => { if (!drag.current) setTrash(false) }}
          onPointerDown={event => {
            if (event.button !== 0) return
            event.preventDefault(); event.stopPropagation()
            event.currentTarget.setPointerCapture(event.pointerId)
            drag.current = { seat: member.seat, index: tokenIndex, pointerId: event.pointerId, x: event.clientX, y: event.clientY, active: false, button: event.currentTarget }
            setTrash(true)
          }}
          onPointerMove={event => {
            const current = drag.current
            if (!current || current.pointerId !== event.pointerId) return
            if (!current.active && Math.hypot(event.clientX - current.x, event.clientY - current.y) > 5) { current.active = true; current.button.classList.add('dragging') }
            if (!current.active) return
            const over = overTrash(event.clientX, event.clientY)
            trashRef.current?.classList.toggle('drop-active', over)
            const target = over ? null : document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.ring-token')
            document.querySelectorAll('.ring-token').forEach(node => node.classList.toggle('drop-target', node === target && Number(target?.dataset.seat) === current.seat && Number(target?.dataset.idx) !== current.index))
          }}
          onPointerUp={event => {
            const current = drag.current
            if (!current || current.pointerId !== event.pointerId) return
            const remove = current.active && overTrash(event.clientX, event.clientY)
            const target = !remove && current.active ? document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.ring-token') : null
            const targetNote = noteAt(current.seat)
            if (remove) onChangeNote(current.seat, { ...targetNote, tokens: targetNote.tokens.filter((_, i) => i !== current.index) })
            else if (target && Number(target.dataset.seat) === current.seat) {
              const to = Number(target.dataset.idx)
              if (to !== current.index) {
                const tokens = [...targetNote.tokens]; const [moved] = tokens.splice(current.index, 1); tokens.splice(to, 0, moved!)
                onChangeNote(current.seat, { ...targetNote, tokens })
              }
            }
            current.button.classList.remove('dragging')
            document.querySelectorAll('.ring-token.drop-target').forEach(node => node.classList.remove('drop-target'))
            trashRef.current?.classList.remove('drop-active')
            drag.current = null; setTrash(false)
          }}
          onPointerCancel={cancelDrag}
          onLostPointerCapture={event => { if (drag.current?.pointerId === event.pointerId) cancelDrag() }}
          onKeyDown={event => {
            const currentNote = noteAt(member.seat)
            let dir = 0
            if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') dir = -1
            if (event.key === 'ArrowRight' || event.key === 'ArrowDown') dir = 1
            if (event.key === 'Delete' || event.key === 'Backspace') {
              event.preventDefault(); onChangeNote(member.seat, { ...currentNote, tokens: currentNote.tokens.filter((_, i) => i !== tokenIndex) }); return
            }
            if (!dir) return
            event.preventDefault(); event.stopPropagation()
            const targetIndex = tokenIndex + dir
            if (targetIndex < 0 || targetIndex >= currentNote.tokens.length) return
            const tokens = [...currentNote.tokens]; const [moved] = tokens.splice(tokenIndex, 1); tokens.splice(targetIndex, 0, moved!)
            onChangeNote(member.seat, { ...currentNote, tokens })
            setFocusAfterMove({ seat: member.seat, index: targetIndex })
          }}>
          {isCustom ? <span className="rt-txt">{label}</span> : <><img src={imageSrc} alt="" onError={event => { event.currentTarget.src = fallbackDisc }} /><span className="rt-lbl">{reminderRole ? value.split('::').slice(-1)[0] : label}</span></>}
        </button>
      })
    })}
    <div ref={trashRef} id="ringTrash" hidden={!trash} aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon('trash') }} />
  </div>
}

function isVoteWindow(item: RuleWindow) {
  return item.intent === 'ballot-intent' || item.intent === 'ballot-confirm'
}

function taskTitle(item: RuleWindow) {
  if (item.prompt?.trim()) return item.prompt
  if (item.intent === 'open-nominations') return '开启提名'
  if (item.intent === 'nomination-reason') return '说明提名理由'
  if (item.intent === 'nomination-response') return '回应提名'
  if (item.intent === 'nomination-turn') return '选择是否提名'
  if (item.intent === 'ballot-intent') return '投票：赞成或反对'
  return '当前待办'
}

function taskPrompt(item: RuleWindow) {
  const title = taskTitle(item)
  return item.prompt && item.prompt !== title ? item.prompt : null
}

function choiceLabel(item: RuleWindow, candidate: RuleWindow['candidates'][number]) {
  if (item.intent === 'nomination-turn' && candidate.label.startsWith('跳过')) return '本轮不提名'
  return candidate.label
}

function windowSignature(item: RuleWindow) {
  return `${item.id}|${item.intent ?? ''}|${ruleWindowInput(item)}`
}

/** 同一窗口 ID 换了语义后，旧草稿、旧完成状态绝不能显示成新窗口的结果。 */
function draftForTask(drafts: TaskDrafts, item: RuleWindow): TaskDraft {
  const draft = drafts[item.id]
  return draft?.signature === windowSignature(item) ? draft : EMPTY_TASK
}

function TaskBody({ item, view, draft, updateTask, submitTask, disabled, now, variant }: {
  item: RuleWindow
  view: TableView
  draft: TaskDraft
  updateTask: (patch: Partial<TaskDraft>) => void
  submitTask: (action: TableAction, patch?: Partial<TaskDraft>) => Promise<SubmitResult>
  disabled: boolean
  now: number
  variant: 'center' | 'chat'
}) {
  const input = ruleWindowInput(item)
  const groups = ruleWindowGuessGroups(item)
  const skipChoices = ruleWindowChoices(item)
  const maxGuesses = item.maxGuesses ?? 0
  const seconds = mmss(Math.max(0, item.expiresAt - now))
  const done = draft.status === 'done'
  const sending = draft.status === 'sending'
  const locked = disabled || done || sending
  const optClass = variant === 'center' ? 'stt-opt' : 'stc-opt'
  const numClass = variant === 'center' ? 'stt-num' : 'stc-num'
  const okClass = variant === 'center' ? 'stt-ok' : 'stc-ok'
  const doneClass = variant === 'center' ? 'stt-done' : 'stc-done'
  const footClass = variant === 'center' ? 'stt-foot' : 'stc-foot'
  const optsClass = variant === 'center' ? 'stt-opts' : 'stc-opts'
  const canGuess = draft.guesses.every(guess => Number.isSafeInteger(guess.seat) && guess.seat > 0 && guess.roleId)
  const status = done
    ? <span className={doneClass} role="status">已确认 ✓{draft.submitted ? ` ${draft.submitted}` : ''}</span>
    : sending ? <span className="stt-count" role="status">提交中…</span> : null
  const failure = !done && !sending && draft.error ? <span className="st-error" role="alert">{draft.error}</span> : null
  // 选择落到共享草稿；只有服务端回执成功才标记完成，失败保留输入便于原位重试。
  function chooseCandidate(candidateId: string, label: string) {
    updateTask({ chosen: candidateId, submitted: undefined, status: 'sending', error: undefined })
    return submitTask({ type: 'rule.choose', windowId: item.id, candidateId }, { submitted: label, chosen: candidateId })
  }

  if (input === 'speak') {
    return <>
      <form className="stt-compose" onSubmit={event => {
        event.preventDefault()
        const content = draft.text.trim()
        if (!content || locked) return
        updateTask({ submitted: undefined, status: 'sending', error: undefined })
        void submitTask({ type: 'rule.speak', windowId: item.id, text: content }, { submitted: content })
      }}>
        <input value={draft.text} maxLength={item.maxLength ?? 300} disabled={locked} placeholder="输入陈述" aria-label="陈述"
          onChange={event => updateTask({ text: event.target.value, error: undefined })} />
        <button type="submit" disabled={locked || !draft.text.trim()} aria-label="提交陈述" dangerouslySetInnerHTML={{ __html: icon('send') }} />
      </form>
      <div className={footClass}>
        {status ?? <>
          {failure}
          {skipChoices.map(candidate => <button key={candidate.id} type="button" className={okClass} disabled={locked}
            onClick={() => void chooseCandidate(candidate.id, choiceLabel(item, candidate))}>{choiceLabel(item, candidate)}</button>)}
          <span className="stt-count">{seconds}</span>
        </>}
      </div>
    </>
  }

  if (input === 'guess') {
    return <>
      <div className="stt-ability">最多 {maxGuesses} 组 · 当前 {draft.guesses.length} 组</div>
      <div className="st-candidates" tabIndex={0} role="region" aria-label="猜测组，可上下滚动">
        {draft.guesses.map((guess, index) => <div className="stt-compose guess-row" key={index}>
          <select className="np-custom-select" aria-label={`第 ${index + 1} 组座位`} value={guess.seat || ''} disabled={locked} onChange={event => {
            const seat = Number(event.target.value)
            updateTask({ guesses: draft.guesses.map((itemGuess, i) => i === index ? { ...itemGuess, seat } : itemGuess) })
          }}><option value="">选座位</option>{groups.seats.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.label}</option>)}</select>
          <select className="np-custom-select" aria-label={`第 ${index + 1} 组角色`} value={guess.roleId} disabled={locked} onChange={event => {
            const roleId = event.target.value
            updateTask({ guesses: draft.guesses.map((itemGuess, i) => i === index ? { ...itemGuess, roleId } : itemGuess) })
          }}><option value="">选角色</option>{groups.roles.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.label}</option>)}</select>
          <button type="button" className="np-clear" disabled={locked} aria-label="移除这组猜测" onClick={() => updateTask({ guesses: draft.guesses.filter((_, i) => i !== index) })}>×</button>
        </div>)}
      </div>
      <div className={footClass}>
        {status ?? <>
          {failure}
          <button type="button" className="pc-btn" disabled={locked || draft.guesses.length >= maxGuesses || !groups.seats.length || !groups.roles.length}
            onClick={() => updateTask({ guesses: [...draft.guesses, { seat: Number(groups.seats[0]?.id ?? 0), roleId: groups.roles[0]?.id ?? '' }] })}>添加猜测</button>
          <button type="button" className={okClass} disabled={locked || !canGuess}
            onClick={() => { updateTask({ submitted: undefined, status: 'sending', error: undefined }); void submitTask({ type: 'rule.guess', windowId: item.id, guesses: draft.guesses }, { submitted: draft.guesses.length ? draft.guesses.map(guess => `${seatName(view, guess.seat)}＝${roleName(view, guess.roleId)}`).join('、') : '零组猜测' }) }}>{draft.guesses.length ? '提交猜测' : '零组'}</button>
          <span className="stt-count">{seconds}</span>
        </>}
      </div>
      {!done && !sending && <div className={footClass}>{skipChoices.map(candidate => <button key={candidate.id} type="button" className="pc-btn" disabled={locked}
        onClick={() => void chooseCandidate(candidate.id, choiceLabel(item, candidate))}>{choiceLabel(item, candidate)}</button>)}</div>}
    </>
  }

  const numeric = item.candidates.filter(candidate => /^\d+$/.test(candidate.id))
  const nonNumeric = item.candidates.filter(candidate => !/^\d+$/.test(candidate.id))
  const seatDicts = item.intent === 'nomination-turn' || (input === 'choose' && numeric.length === item.candidates.length)
  if (seatDicts && numeric.length > 0) {
    return <>
      <div className="st-candidates" role="group" aria-label="选择候选人" tabIndex={0}>
        {numeric.map(candidate => {
          const on = draft.chosen === candidate.id
          return <button key={candidate.id} type="button" className={`${optClass}${on ? ' on' : ''}`} aria-pressed={on} disabled={locked}
            aria-label={`${item.intent === 'nomination-turn' ? '提名' : '选择'} ${choiceLabel(item, candidate)}`}
            onClick={() => void chooseCandidate(candidate.id, choiceLabel(item, candidate))}>
            <span dangerouslySetInnerHTML={{ __html: '<svg viewBox="0 0 120 120" aria-hidden="true"><use href="#disc"/></svg>' }} />
            <span className={numClass}>{candidate.id}</span>
            {on && <span className={variant === 'center' ? 'stt-chk' : 'stc-chk'} aria-hidden="true">✓</span>}
          </button>
        })}
      </div>
      <div className={footClass}>
        {status ?? <>
          {failure}
          {nonNumeric.map(candidate => <button key={candidate.id} type="button" className="pc-btn" disabled={locked}
            onClick={() => void chooseCandidate(candidate.id, choiceLabel(item, candidate))}>{choiceLabel(item, candidate)}</button>)}
          <span className="stt-count">{item.nomination ? `仍可提名 ${item.nomination.remainingNominators.length} 人` : ''}{item.nomination ? ' · ' : ''}{seconds}</span>
        </>}
      </div>
    </>
  }
  const primaryChoice = item.intent === 'open-nominations' ? okClass : 'pc-btn'
  return <>
    <div className="st-candidates" role="group" aria-label="选择一项" tabIndex={0}>
      {item.candidates.map(candidate => {
        const on = draft.chosen === candidate.id
        return <button key={candidate.id} type="button" className={`st-role-option${on ? ' on' : ''}`} aria-pressed={on} disabled={locked}
          onClick={() => void chooseCandidate(candidate.id, choiceLabel(item, candidate))}>{choiceLabel(item, candidate)}{on ? ' ✓' : ''}</button>
      })}
    </div>
    <div className={footClass}>
      {status ?? <>{failure}<span className="stt-count">{seconds}</span></>}
    </div>
  </>
}

function PromptCard({ item, view, draft, updateTask, submitTask, disabled, now, onCollapse, cardRef }: {
  item: RuleWindow
  view: TableView
  draft: TaskDraft
  updateTask: (patch: Partial<TaskDraft>) => void
  submitTask: (action: TableAction, patch?: Partial<TaskDraft>) => Promise<SubmitResult>
  disabled: boolean
  now: number
  onCollapse: () => void
  cardRef?: { current: HTMLElement | null }
}) {
  const prompt = taskPrompt(item)
  return <section className="st-todo" role="region" aria-label="说书人待办" tabIndex={-1} ref={cardRef}>
    <div className="stt-head">
      <span className="stt-k" dangerouslySetInnerHTML={{ __html: icon('bell') + '说书人' }} />
      <span className="stt-title">{taskTitle(item)}</span>
      <button type="button" className="stt-x" aria-label="收起说书人" title="收起说书人" onClick={onCollapse}>‹</button>
    </div>
    {prompt && <p className="stt-ability">{prompt}</p>}
    <TaskBody item={item} view={view} draft={draft} updateTask={updateTask} submitTask={submitTask} disabled={disabled} now={now} variant="center" />
  </section>
}

function NominationPanel({ view, nomination, voteWindow, draft, submitTask, disabled, now, tasks, drafts, updateTask, submitWindowTask }: {
  view: TableView
  nomination: PublicNomination | null
  voteWindow: RuleWindow | null
  draft: TaskDraft
  submitTask: (action: TableAction, patch?: Partial<TaskDraft>) => Promise<SubmitResult>
  disabled: boolean
  now: number
  tasks: readonly RuleWindow[]
  drafts: TaskDrafts
  updateTask: (windowId: string, patch: Partial<TaskDraft>) => void
  submitWindowTask: (windowId: string, action: TableAction, patch?: Partial<TaskDraft>) => Promise<SubmitResult>
}) {
  const ballot = voteWindow?.ballot
  const target = nomination?.target ?? ballot?.target ?? voteWindow?.nomination?.target ?? null
  const nominator = nomination?.actor ?? voteWindow?.nomination?.actor ?? (voteWindow && !isVoteWindow(voteWindow) && typeof voteWindow.actor === 'number' ? voteWindow.actor : null)
  const sampling = voteSamplingPhase(view, voteWindow ? [voteWindow] : [])
  const samplingDeadline = currentVoteDeadline(view, voteWindow ? [voteWindow] : [])
  const ownSeat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  const ownSample = ownSeat === null ? undefined : nomination?.samples?.find(item => item.seat === ownSeat)
  const ownIntent = ownPublicVote(view, voteWindow ? [voteWindow] : [], ownSeat) ?? undefined
  // 只显示服务端公开的缓冲/逐席采样截止；正式发言阶段的意向窗 expiresAt 是引擎长有效期占位，不是陈述倒计时。
  const bufferStartsAt = nomination?.sampling?.startsAt ?? voteWindow?.ballot?.samplingStartsAt
  const bufferLeft = sampling === 'buffer' && typeof bufferStartsAt === 'number' ? Math.max(0, bufferStartsAt - now) : null
  const deadlineLeft = sampling === 'sampling' && samplingDeadline !== null ? Math.max(0, samplingDeadline - now) : null
  const shownLeft = sampling === 'buffer' ? bufferLeft : sampling === 'sampling' ? deadlineLeft : null
  const tickDuration = sampling === 'buffer' ? 5000 : sampling === 'sampling' ? 2000 : 0
  const pct = shownLeft !== null && tickDuration > 0 ? Math.max(0, Math.min(100, shownLeft / tickDuration * 100)) : null
  // 只有服务端收回本席窗口（或被采样记为无有效票）时，才不能再改票；提交成功只是一张新的公开提前票。
  const locked = !voteWindow && Boolean(ownSample)
  const submitting = draft.status === 'sending'
  // 本席按钮只反映服务端已公开的提前票；点击中的新选择不覆盖权威票，拒收后仍保留原票。
  const choice = ownIntent
  const yes = nomination?.yesSeats ?? []
  const words: Array<[string, string]> = []
  if (nomination?.statement) words.push(['陈述', nomination.statement])
  if (nomination?.response) words.push(['回应', nomination.response])
  const currentSeat = nomination?.sampling?.currentSeat ?? voteWindow?.ballot?.currentSeat ?? null
  let stage = ''
  if (nomination?.executed) stage = executionNoticeText(view, true, nomination.executionOutcome)
  else if (nomination?.result) {
    if (nomination.result.status === 'highest') stage = '当前最高票 · 尚未执行处决'
    else if (nomination.result.status === 'tied' || nomination.result.tied) stage = '最高票并列 · 尚未处决'
    else if (nomination.result.status === 'lower') stage = '未超过当前最高票 · 待处决'
    else if (nomination.result.status === 'below-threshold') stage = '未过门槛 · 未通过'
    else if (nomination.result.qualifies === true) stage = '已计票 · 等待说书人宣布'
    else stage = '未通过'
  } else if (sampling === 'buffer') stage = bufferLeft !== null ? `回应结束 · ${mmss(bufferLeft)} 后开始计票` : '回应结束 · 即将开始计票'
  else if (sampling === 'sampling') stage = currentSeat ? `正在计票：${currentSeat} 号 ${seatName(view, currentSeat)}` : '正在逐席计票'
  else if (nomination?.confirmedSeats.length) stage = `已锁定 ${nomination.confirmedSeats.length} 席`
  else if (nomination?.response || nomination?.responseState === 'skipped' || nomination?.responseState === 'unsubmitted') stage = '等待开始计票'
  else if (nomination?.statement || nomination?.statementState === 'skipped' || nomination?.statementState === 'unsubmitted') stage = '等待被提名方回应'
  else if (nomination) stage = '等待提名方陈述'
  const intent = voteWindow?.intent === 'ballot-intent'
  const confirm = voteWindow?.intent === 'ballot-confirm'
  return <section className="vote-panel" role="group" aria-label="公开提名" aria-live="polite">
    <div className="vp-line">
      <span className="vp-seat">{nominator === null ? '提名' : `${nominator} 号 ${seatName(view, nominator)}`}</span>
      {nominator !== null && target !== null && <span className="vp-word">提名</span>}
      {target !== null && <span className="vp-seat">{target} 号 {seatName(view, target)}</span>}
    </div>
    {words.length > 0 && <dl className="vp-words">
      {words.map(([label, text]) => <div key={label}><dt>{label}</dt><dd>{text}</dd></div>)}
    </dl>}
    {yes.length > 0 && <div className="vp-votes"><span>公开赞成</span><span className="vp-vote-list">{yes.map(seat => `${seat} 号`).join(' · ')}</span><b>{yes.length} 票</b></div>}
    {shownLeft !== null && pct !== null && <>
      <div className="vp-timer"><span className="vp-clock" dangerouslySetInnerHTML={{ __html: icon('clock') }} /><span className="vp-num">{mmss(shownLeft)}</span></div>
      <div className="vp-bar" aria-hidden="true"><i style={{ width: `${pct.toFixed(1)}%` }} /></div>
    </>}
    {voteWindow && <>
      <div className={`vp-actions${intent || confirm ? ' vote-kit' : ''}`}>
        {voteWindow.candidates.map(candidate => {
          const on = choice === candidate.id
          const label = voteCandidateLabel(candidate)
          return <button key={candidate.id} type="button" className={`vp-btn ${candidate.id === '赞成' ? 'yes' : 'no'}${on ? ' on' : ''}`}
            aria-pressed={on} aria-label={`${label}${on ? '（已选，可改票）' : ''}`} disabled={disabled || locked || submitting} onClick={() => {
              // 只提交新票；提交中不把点击当权威票，服务端公开后再更新选中态与圆环标记。
              void submitTask({ type: 'rule.choose', windowId: voteWindow.id, candidateId: candidate.id }, { submitted: label })
            }}>
            {label}{on ? <span className="vp-tick" aria-hidden="true">✓</span> : null}
          </button>
        })}
      </div>
    </>}
    {voteWindow && (submitting
      ? <div className="vp-stage" role="status">提交中…</div>
      : draft.error ? <div className="vp-stage st-error" role="alert">{draft.error}</div>
      : locked ? <div className="vp-stage">本席已锁定：{ownSample?.choice ?? '未提交'}</div>
      : intent ? <div className="vp-stage">{choice ? `已公开提前票：${choice}（未计票，可改票）` : '公开提前票不计票，被采样后锁定'}</div>
      : <div className="vp-stage">{choice ? `本席已确认：${choice} ✓` : '顺时针确认有效票'}</div>)}
    {!voteWindow && locked && <div className="vp-stage">本席已锁定：{ownSample?.choice ?? '未提交'}</div>}
    {tasks.map(item => <section key={item.id} className="nom-task" aria-label={taskTitle(item)}>
      <div className="stc-title">{taskTitle(item)}</div>
      {taskPrompt(item) && <p className="stc-ability">{taskPrompt(item)}</p>}
      <TaskBody item={item} view={view} draft={draftForTask(drafts, item)}
        updateTask={patch => updateTask(item.id, { ...patch, signature: windowSignature(item) })}
        submitTask={(action, patch) => submitWindowTask(windowSignature(item), action, patch)}
        disabled={disabled} now={now} variant="center" />
    </section>)}
    {stage && <div className={`vp-stage${nomination?.executed ? ' vp-done' : ''}`}>{stage}</div>}
  </section>
}

function CenterRest({ view, submit, disabled, now }: {
  view: TableView
  submit: (action: TableAction) => Promise<SubmitResult>
  disabled: boolean
  now: number
}) {
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  useEffect(() => { setError('') }, [view.phase, view.day?.day, view.day?.stage])
  const final = finalResult(view)
  if (final) return <div className="pc-phase pc-final">{final.note && final.result ? `${final.title} · ${final.result}` : final.result ?? final.title}</div>
  if (!view.day || view.phase === 'ended') return <div className="pc-phase">{phaseName(view)}</div>
  if (executedThisDay(view)) return <div className="pc-phase">{executionNoticeText(view, true)}</div>
  const day = view.day
  const iAmCurrent = day.stage === 'poll' && day.speechTurn?.seat === seat
  const ready = stageReadiness(view)
  async function act(action: TableAction) {
    if (sending) return
    setSending(true); setError('')
    const result = await submit(action)
    if (!result.ok) setError(result.error ?? '提交失败，请重试。')
    setSending(false)
  }
  return <>
    <div className="pc-phase">{phaseLabel(view, day, now)}</div>
    {day.stage === 'poll' && <div className="pc-row">{iAmCurrent ? <><span className="pc-btn pc-turn">轮到你发言 · {mmss(day.speechTurn!.deadline - now)}</span><button type="button" className="pc-btn" disabled={disabled || sending} onClick={() => void act({ type: 'speech.skip' })}>跳过本次发言</button></> : <span className="pc-btn">等待 {day.speechTurn ? seatName(view, day.speechTurn.seat) : '下一席'} 发言</span>}</div>}
    {ready && <div className="pc-row">
      <span className="pc-ready">已准备 {ready.count}/{ready.total} 人 · 下一阶段{ready.nextLabel}</span>
      <button type="button" className={`pc-btn ${ready.ready ? '' : 'primary'}`} disabled={disabled || sending}
        aria-pressed={ready.ready} onClick={() => void act({ type: 'chat.ready', stage: ready.stage, ready: !ready.ready })}>
        {ready.ready ? '撤回准备' : ready.label}
      </button>
    </div>}
    {day.stage === 'nomination' && <div className="pc-row"><span className="pc-btn">提名阶段 · {mmss(day.nominationsEndsAt - now)}</span></div>}
    {sending && <div className="pc-receipt" role="status">提交中…</div>}
    {error && <div className="pc-receipt st-error" role="alert">{error}</div>}
  </>
}

function StoryDeliveryCard({ lines, onDismiss }: { lines: readonly StoryLine[]; onDismiss: () => void }) {
  const title = lines.every(line => line.kind === 'notice') ? '首夜告知' : '说书人回复'
  return <section className="st-todo st-notice-card" role="region" aria-label={title} aria-live="polite">
    <div className="stt-head">
      <span className="stt-k" dangerouslySetInnerHTML={{ __html: icon('bell') + '说书人' }} />
      <span className="stt-title">{title}</span>
      <button type="button" className="stt-x" aria-label="收起说书人消息" title="收起说书人消息" onClick={onDismiss}>‹</button>
    </div>
    {lines.map(line => <div key={line.id} className="st-notice-block">
      {line.title && <div className="st-notice-title">{line.title}</div>}
      <p className="st-notice-text">{line.text}</p>
    </div>)}
  </section>
}

function VoteNeedle({ angle, resetKey }: { angle: number; resetKey: string }) {
  const [animated, setAnimated] = useState(false)
  useEffect(() => {
    setAnimated(false)
    const frame = requestAnimationFrame(() => setAnimated(true))
    return () => cancelAnimationFrame(frame)
  }, [resetKey])
  return <div id="voteDial" aria-hidden="true">
    <div id="voteNeedle" data-snap={animated ? undefined : 'true'} style={{ ['--angle' as string]: `${angle}deg` }}>
      <svg viewBox="0 0 20 100" preserveAspectRatio="none"><path d="M10 0 18 9H12L10 100 8 9H2Z" fill="#d5a260" stroke="#fae0a4" strokeWidth=".65" vectorEffect="non-scaling-stroke" /></svg>
    </div>
  </div>
}

function PlayLayer({ view, windows, drafts, updateTask, submitTask, submit, disabled, now, chatOpen, menuOpen, noteOpen, deliveries, outcomes, turn, taskCollapsed, collapseTask, expandTask, dismissDelivery, openTurn, taskCardRef, taskTabRef }: {
  view: TableView
  windows: readonly RuleWindow[]
  drafts: TaskDrafts
  updateTask: (windowId: string, patch: Partial<TaskDraft>) => void
  submitTask: (windowId: string, action: TableAction, patch?: Partial<TaskDraft>) => Promise<SubmitResult>
  submit: (action: TableAction) => Promise<SubmitResult>
  disabled: boolean
  now: number
  chatOpen: boolean
  menuOpen: boolean
  noteOpen: boolean
  deliveries: readonly StoryLine[]
  outcomes: readonly TaskOutcome[]
  turn: PlayerTurn | null
  taskCollapsed: boolean
  collapseTask: () => void
  dismissDelivery: () => void
  expandTask: () => void
  openTurn: () => void
  taskCardRef: { current: HTMLElement | null }
  taskTabRef: { current: HTMLButtonElement | null }
}) {
  const voteWindows = windows.filter(isVoteWindow)
  const taskWindows = windows.filter(item => !isVoteWindow(item))
  const hidden = chatOpen || menuOpen || noteOpen
  const nomination = activeNomination(view)
  const voteWindow = voteWindows[0] ?? null
  const final = finalResult(view)
  const noticeVisible = deliveries.length > 0 && !hidden && !final
  const voting = !hidden && !final && !executedThisDay(view) && (nomination !== null || voteWindow !== null)
  const hasTodo = !voting && taskWindows.length > 0 && !hidden
  const todoExpanded = hasTodo && !noticeVisible && !taskCollapsed
  const showTab = hasTodo && !noticeVisible && taskCollapsed
  const showRest = !voting && !hasTodo && !noticeVisible && !hidden && !final
  const primaryDraft = taskWindows[0] ? draftForTask(drafts, taskWindows[0]) : EMPTY_TASK
  const dial = currentTallySeat(view, windows, now)
  const showTurn = turn !== null && !final && !menuOpen && !noteOpen
  const panelKey = taskPanelKey(view.roomId, view.access?.role ?? 'player', view.access ? view.access.seat : view.viewer, view.epoch)
  const panelVersion = useMemo(() => ({}), [view, drafts, deliveries.length])
  const liveVotePanel = voting && (!nomination?.result || voteWindow !== null || taskWindows.length > 0)
  const nominationPanel = !noticeVisible && voting && <NominationPanel view={view} nomination={nomination} voteWindow={voteWindow} draft={voteWindow ? draftForTask(drafts, voteWindow) : EMPTY_TASK}
    disabled={disabled} now={now}
    tasks={taskWindows}
    drafts={drafts} updateTask={updateTask} submitWindowTask={submitTask}
    submitTask={(action, patch) => voteWindow ? submitTask(windowSignature(voteWindow), action, patch) : Promise.resolve({ ok: false, error: '当前没有可提交的投票窗口。' })} />
  const panelKind = noticeVisible ? 'notice' : liveVotePanel ? 'vote' : todoExpanded ? 'todo' : null
  const panelContent = panelKind === 'notice' ? (deliveries[0]?.id ?? '')
    : panelKind === 'vote' ? (nomination?.key ?? voteWindow?.id ?? '') : taskWindows.map(windowSignature).join('|')
  return <div id="playRoot" className={`${voting && !noticeVisible ? 'play-voting' : ''} ${todoExpanded ? 'play-todo' : ''} ${noticeVisible ? 'play-notice' : ''}`.trim()}>
    {dial !== null && !hidden && !noticeVisible && (() => {
      const index = Math.max(0, view.members.findIndex(member => member.seat === dial))
      const angle = (index * 360) / Math.max(1, view.members.length)
      return <VoteNeedle key={nomination?.key ?? voteWindow?.id ?? 'dial'} angle={angle} resetKey={nomination?.key ?? voteWindow?.id ?? 'dial'} />
    })()}
    <div id="playCenter" className={`${showRest ? 'center-rest' : ''} ${showRest && chatOpen ? 'chat-open' : ''}`.trim()}>
      {final && !hidden && <div className="pc-final-card" role="status">
        <span className="pc-final-title">{final.title}</span>
        {final.result && <strong className={`pc-final-result ${final.winner ?? 'stopped'}`}>{final.result}</strong>}
        {final.note && <span className="pc-final-note">{final.note}</span>}
        {!final.note && !final.result && final.stopped && <span className="pc-final-note">本局不计胜负</span>}
      </div>}
      {!hidden && !noticeVisible && !voting && !todoExpanded && !final && outcomes.length > 0 && <section className="st-task-receipt stt-reply" role="status" aria-label="说书人待办结果">
        {outcomes.map(outcome => <div key={outcome.key} className={`task-outcome ${outcome.status}`}>
          <span className="to-mark" aria-hidden="true">{outcome.status === 'confirmed' ? '✓' : '!'}</span>
          <span className="to-body"><b>{outcome.title}</b><span>{outcome.text}{outcome.reason ? ` · ${outcome.reason}` : ''}</span></span>
        </div>)}
      </section>}
      {!liveVotePanel && nominationPanel}
      {!noticeVisible && showRest && <CenterRest view={view} submit={submit} disabled={disabled} now={now} />}
    </div>
    <TaskPanel key={panelKey} storageKey={panelKey} kind={panelKind} contentKey={panelContent} layoutVersion={panelVersion}>
      {panelKind === 'notice' && <StoryDeliveryCard lines={deliveries} onDismiss={dismissDelivery} />}
      {panelKind === 'vote' && nominationPanel}
      {panelKind === 'todo' && taskWindows.map((item, index) => <PromptCard key={item.id} item={item} view={view}
        draft={draftForTask(drafts, item)} updateTask={patch => updateTask(item.id, { ...patch, signature: windowSignature(item) })}
        submitTask={(action, patch) => submitTask(windowSignature(item), action, patch)} disabled={disabled} now={now}
        onCollapse={collapseTask} {...(index === 0 ? { cardRef: taskCardRef } : {})} />)}
    </TaskPanel>
    {!noticeVisible && showTab && <button id="stTab" ref={taskTabRef} type="button" className={`stt-tab${showTurn ? ' with-turn' : ''}`} aria-label="展开说书人待办" aria-expanded="false" title="展开说书人" onClick={expandTask}>
      <span className="stt-tab-k">说书人</span><span className="stt-tab-dot" aria-hidden="true" hidden={primaryDraft.status === 'done'} />
    </button>}
  </div>
}

function phaseLabel(view: TableView, day: NonNullable<TableView['day']>, now = Date.now()) {
  const final = finalResult(view)
  if (final) return final.result ?? final.title
  if (view.phase === 'ended') return '对局已结束'
  if (executedThisDay(view)) return phaseName(view)
  if (day.stage === 'private') return `第 ${day.day} 天 · 私聊 ${mmss(day.publicStartsAt - now)}`
  if (day.stage === 'poll') return `第 ${day.day} 天 · 公聊轮询`
  if (day.stage === 'free') return `第 ${day.day} 天 · 自由公聊 ${mmss(day.discussionEndsAt - now)}`
  return `第 ${day.day} 天 · 提名 ${mmss(day.nominationsEndsAt - now)}`
}

type ChatMessage = { id: string; who: string; text: string; mine: boolean; at: number | null; kind?: StoryLine['kind']; title?: string }

function ChatShell({ view, narratorLines, windows, drafts: taskDrafts, updateTask, submitTask, now, submit, disabled, notes, open, onOpen, onClose, onScrimClick, clock, turn, turnRequest, onTurn }: {
  view: TableView
  narratorLines: readonly StoryLine[]
  windows: readonly RuleWindow[]
  drafts: TaskDrafts
  updateTask: (windowId: string, patch: Partial<TaskDraft>) => void
  submitTask: (windowId: string, action: TableAction, patch?: Partial<TaskDraft>) => Promise<SubmitResult>
  now: number
  submit: (action: TableAction) => Promise<SubmitResult>
  disabled: boolean
  notes: Notes
  open: boolean
  onOpen: () => void
  onClose: () => void
  onScrimClick: () => void
  clock: { label: string; remainingMs: number | null }
  turn: PlayerTurn | null
  turnRequest: { id: number; kind: PlayerTurn['kind'] } | null
  onTurn: () => void
}) {
  const resize = usePanelHeight(view.roomId, 'chat', open)
  const [active, setActive] = useState<'public' | 'story' | number>('public')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [sendingKey, setSendingKey] = useState<string | null>(null)
  const [unread, setUnread] = useState<Record<string, number>>({})
  const [jumpState, setJumpState] = useState<{ visible: boolean; fresh: number }>({ visible: false, fresh: 0 })
  useEffect(() => {
    if (!turnRequest) return
    setActive(turnRequest.kind === 'action' ? 'story' : 'public')
  }, [turnRequest?.id])
  const wrapRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<Record<string, { top: number; pinned: boolean; count: number; fresh: number }>>({})
  const renderedRef = useRef<string | null>(null)
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  const me = seat
  const publicMsgs: ChatMessage[] = view.events.flatMap((event, index) => {
    if (event.kind === 'chat.public') return [{ id: `p-${index}`, who: seatName(view, event.from), text: event.text, mine: event.from === me, at: event.at }]
    if (event.kind === 'host.speech') return [{ id: `host-${index}`, who: '说书人', text: event.text, mine: false, at: event.at }]
    return []
  }).sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  const peers = privatePeers(view)
  const activeKey = String(active)
  const storyWindows = windows.filter(item => !isVoteWindow(item))
  const hasStory = active === 'story'
  const privateMsgs: ChatMessage[] = active === 'public' || hasStory ? [] : view.events.flatMap((event, index) => {
    if (event.kind !== 'chat.private') return []
    if (!((event.from === active && event.to === me) || (event.from === me && event.to === active))) return []
    return [{ id: `d-${index}`, who: seatName(view, event.from), text: event.text, mine: event.from === me, at: event.at }]
  }).sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  const messages: ChatMessage[] = active === 'public'
    ? publicMsgs
    : hasStory
      ? [
          ...narratorLines.map(line => ({ id: line.id, who: line.kind === 'action' ? '我' : '说书人', text: line.text, mine: line.kind === 'action', at: null, kind: line.kind, ...(line.title ? { title: line.title } : {}) })),
          ...storyWindows.map(item => ({ id: `window-${item.id}`, who: '说书人', text: taskPrompt(item) ?? '', mine: false, at: null })),
        ]
      : privateMsgs
  const channelLabel = active === 'public' ? '公聊' : active === 'story' ? '说书人' : `${seatName(view, active)}`
  const canPublic = isPublicSpeechAllowed(view)
  const canPrivate = active !== 'public' && active !== 'story' && !disabled && canSendPrivate(view)
  const canSend = active === 'public' ? canPublic : active === 'story' ? false : canPrivate
  const draft = drafts[activeKey] ?? ''
  const error = errors[activeKey] ?? ''
  const hasPendingTask = storyWindows.some(item => {
    const draft = taskDrafts[item.id]
    return !(draft?.signature === windowSignature(item) && draft.status === 'done')
  })
  const sending = sendingKey === activeKey
  useEffect(() => {
    if (!open) return
    if (unread[activeKey]) setUnread(current => ({ ...current, [activeKey]: 0 }))
  }, [open, activeKey])
  // 连续滚动消息不上翻页；只有不在底部时新来的确认消息累计未读，并保留原阅读位置。
  useEffect(() => {
    const box = wrapRef.current
    if (!box) return
    const previous = scrollRef.current[activeKey]
    if (!open) return
    if (!previous || renderedRef.current !== activeKey) {
      const pinned = previous?.pinned ?? true
      const top = pinned ? box.scrollHeight - box.clientHeight : Math.min(previous?.top ?? 0, Math.max(0, box.scrollHeight - box.clientHeight))
      box.scrollTop = Math.max(0, top)
      const fresh = pinned ? 0 : previous?.fresh || 0
      scrollRef.current[activeKey] = { top: box.scrollTop, pinned, count: messages.length, fresh }
      renderedRef.current = activeKey
      setJumpState({ visible: !pinned && box.scrollHeight > box.clientHeight + 1, fresh })
      return
    }
    const previousCount = previous.count
    const grew = messages.length > previousCount
    const atBottom = box.scrollHeight - box.clientHeight - box.scrollTop < 24
    if (!grew) {
      const max = Math.max(0, box.scrollHeight - box.clientHeight)
      box.scrollTop = previous.pinned ? max : Math.min(previous.top, max)
    } else if (previous.pinned || atBottom) {
      box.scrollTop = box.scrollHeight
      scrollRef.current[activeKey] = { top: box.scrollTop, pinned: true, count: messages.length, fresh: 0 }
      setJumpState({ visible: false, fresh: 0 })
    } else {
      box.scrollTop = previous.top
      const fresh = previous.fresh + (messages.length - previousCount)
      const next = { top: previous.top, pinned: false, count: messages.length, fresh }
      scrollRef.current[activeKey] = next
      setJumpState({ visible: true, fresh })
      setUnread(current => ({ ...current, [activeKey]: (current[activeKey] ?? 0) + (messages.length - previousCount) }))
    }
  }, [messages.length, activeKey, open, hasStory, storyWindows.length, narratorLines.length])
  useEffect(() => {
    const box = wrapRef.current
    if (!box) return
    const previous = scrollRef.current[activeKey]
    const pinned = previous?.pinned ?? true
    if (pinned) box.scrollTop = box.scrollHeight
  }, [open])
  useEffect(() => {
    const box = wrapRef.current
    if (!open || !box) return
    const observer = new ResizeObserver(() => {
      if (scrollRef.current[activeKey]?.pinned) box.scrollTop = box.scrollHeight
    })
    observer.observe(box)
    return () => observer.disconnect()
  }, [open, activeKey])
  const unreadTotal = Object.values(unread).reduce((sum, n) => sum + n, 0)
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || disabled || !canSend || sendingKey !== null || (typeof active !== 'number' && active !== 'public')) return
    const action: TableAction = active === 'public' ? { type: 'chat.public', text } : { type: 'chat.private', seat: active, text }
    const targetKey = activeKey
    setSendingKey(targetKey)
    setErrors(current => ({ ...current, [targetKey]: '' }))
    const result = await submit(action)
    setSendingKey(null)
    if (result.ok) {
      setDrafts(current => ({ ...current, [targetKey]: '' }))
      scrollRef.current[targetKey] = { top: wrapRef.current?.scrollHeight ?? 0, pinned: true, count: messages.length, fresh: 0 }
    } else {
      setErrors(current => ({ ...current, [targetKey]: result.error ?? '发送失败，请重试。' }))
    }
  }
  const sessions: Array<{ id: 'public' | 'story' | number; title: string }> = [
    { id: 'public', title: '公聊' }, { id: 'story', title: '说书人' },
    ...peers.map(peer => ({ id: peer, title: `${peer} 号` })),
  ]
  const preview = active === 'public' ? messages.at(-1)?.text ?? '' : ''
  const narrativeCount = active === 'story' ? narratorLines.length : messages.length
  function scrollToBottom() {
    const box = wrapRef.current
    if (!box) return
    box.scrollTop = box.scrollHeight
    scrollRef.current[activeKey] = { top: box.scrollTop, pinned: true, count: messages.length, fresh: 0 }
    setJumpState({ visible: false, fresh: 0 })
    setUnread(current => ({ ...current, [activeKey]: 0 }))
  }
  return <>
    <div id="chatScrim" hidden={!open} aria-hidden="true" onMouseDown={event => { event.preventDefault(); event.stopPropagation() }} onClick={event => { event.stopPropagation(); onScrimClick() }} />
    <section id="chat" className={`chat-shell ${open ? 'open' : ''} ${hasPendingTask ? 'st-urgent' : ''}`} aria-label="对话"
      ref={resize.panelRef} style={resize.style} data-height-panel data-resizing={resize.dragging || undefined}>
      <div className="panel-height-grip panel-height-grip--top" role="separator" aria-label="调整会话窗高度"
        aria-controls="chatFull" aria-hidden={!open} tabIndex={open ? 0 : -1} {...resize.handle} />
      <button type="button" className="chat-mini" aria-expanded={open} aria-controls="chatFull" tabIndex={open ? -1 : 0} onClick={onOpen} id="chatMini">
        <span className="cm-ic" dangerouslySetInnerHTML={{ __html: icon('chat') }} />
        <span className="cm-label">对话</span>
        <span className="cm-preview">{preview ? <><b>{channelLabel}</b>{`${messages.at(-1)?.who ?? ''}：${preview}`}</> : null}</span>
        <span className="cm-badge" style={{ display: unreadTotal ? 'inline-block' : 'none' }}>{unreadTotal}</span>
      </button>
      <div className="chat-full" id="chatFull" aria-hidden={!open}>
        <div className="chat-side" id="chatSide" role="tablist" aria-label="会话">
          {sessions.map(session => <button key={String(session.id)} type="button" className={`sess ${session.id === 'story' ? 'sess-st' : ''}`} role="tab" aria-selected={active === session.id} aria-label={session.id === 'public' ? '公聊' : session.id === 'story' ? '说书人' : `与 ${session.title} 私聊`}
            onClick={() => { setActive(session.id); setUnread(current => ({ ...current, [String(session.id)]: 0 })); window.setTimeout(() => document.getElementById('chatInput')?.focus(), 0) }}>
            <span dangerouslySetInnerHTML={{ __html: icon(session.id === 'public' ? 'chat' : session.id === 'story' ? 'bell' : 'person') }} /><span className="s-lbl">{session.title}</span>
            {unread[String(session.id)] ? <span className="cm-badge" aria-label={`${unread[String(session.id)]} 条未读`}>{unread[String(session.id)]}</span> : null}
          </button>)}
        </div>
        <div className="chat-main">
          <div className="chat-head"><span className="chat-title" id="chatTitle">{active === 'public' ? '公聊' : active === 'story' ? <><span>说书人</span><span className="ct-sub">待办与回看</span></> : <><span>{channelLabel}</span><span className="ct-sub">私聊</span></>}</span>
            <span className="chat-phase" id="chatPhase" aria-label="当前阶段与剩余时间"><span className="cp-lbl">{clock.label}</span>{clock.remainingMs !== null && <span className="cp-time">{mmss(clock.remainingMs)}</span>}</span>
            {turn && !finalResult(view) && <button type="button" className="chat-turn-hint" onClick={onTurn} aria-label={`轮到你：${turn.title}，打开处理`}>轮到你 · {turn.title}</button>}
            <button type="button" className="close-btn" id="chatClose" aria-label="收起对话" onClick={onClose}>×</button></div>
          <div className="chat-msgs" id="chatMsgs" ref={wrapRef} tabIndex={0} role="region" aria-label="会话历史，上下滚动" aria-live="polite"
            onScroll={event => {
              const box = event.currentTarget
              const pinned = box.scrollHeight - box.clientHeight - box.scrollTop < 24
              const previous = scrollRef.current[activeKey]
              scrollRef.current[activeKey] = { top: box.scrollTop, pinned, count: messages.length, fresh: pinned ? 0 : previous?.fresh ?? 0 }
              setJumpState({ visible: !pinned && box.scrollHeight > box.clientHeight + 1, fresh: pinned ? 0 : previous?.fresh ?? 0 })
              if (pinned && (unread[activeKey] ?? 0) > 0) setUnread(current => ({ ...current, [activeKey]: 0 }))
            }}>
            {hasStory
              ? (storyWindows.length || narratorLines.length
                ? <>
                  {narratorLines.map(line => <div key={line.id} className={`bubble ${line.kind === 'action' ? 'mine st-confirmed' : line.kind === 'notice' ? 'st-notice' : 'st-msg'}`}>
                    {line.kind === 'notice' && <span className="st-notice-title">{line.title ?? '说书人告知'}</span>}
                    <span className="who">{line.kind === 'action' ? '我 · 已确认' : '说书人'}</span><span className="txt">{line.text}</span>
                  </div>)}
                  {storyWindows.map(item => <div key={item.id} className="bubble st-card">
                    <div className="stc-head"><span className="who">说书人</span></div>
                    <div className="stc-title">{taskTitle(item)}</div>
                    {taskPrompt(item) && <p className="stc-ability">{taskPrompt(item)}</p>}
                    <TaskBody item={item} view={view} draft={draftForTask(taskDrafts, item)}
                      updateTask={patch => updateTask(item.id, { ...patch, signature: windowSignature(item) })}
                      submitTask={(action, patch) => submitTask(windowSignature(item), action, patch)}
                      disabled={disabled} now={now} variant="chat" />
                  </div>)}
                </>
                : <div className="chat-empty">暂无能回看的说书人回复</div>)
              : (messages.length ? messages.map(msg => <div key={msg.id} className={`bubble ${msg.mine ? 'mine' : ''}`}><span className="who">{msg.who}</span><span className="txt">{msg.text}</span></div>)
                : <div className="chat-empty">暂无消息</div>)}
          </div>
          <div className="chat-foot"><span className="chat-jump-hint" id="chatJumpHint">{jumpState.visible ? (jumpState.fresh ? `有 ${jumpState.fresh} 条新消息 · 未自动跳到底部` : '正在回看更早的消息') : `共 ${narrativeCount} 条已确认消息`}</span><button type="button" className="chat-jump" id="chatJump" hidden={!jumpState.visible} onClick={scrollToBottom}>回到最新 ↓</button></div>
          <form className="chat-composer" onSubmit={event => void send(event)}>
            <button type="button" className="voice-btn" disabled aria-label="语音输入（暂未开放）" title="语音输入（暂未开放）" dangerouslySetInnerHTML={{ __html: icon('voice') }} />
            <input id="chatInput" type="text" maxLength={300} autoComplete="off" placeholder={active === 'story' ? (storyWindows.length ? '请在待办中完成选择或陈述' : '说书人消息仅作回看') : canSend ? `发给 ${active === 'public' ? '全桌' : channelLabel}…` : active === 'public' ? '当前阶段不能公聊' : '当前阶段不能私聊'}
              aria-label="消息" value={draft} disabled={!canSend || disabled} onChange={event => { const value = event.target.value; setDrafts(current => ({ ...current, [activeKey]: value })) }} />
            <button type="submit" className="send-btn" aria-label="发送" disabled={!canSend || disabled || sending || !draft.trim()} dangerouslySetInnerHTML={{ __html: icon('send') }} />
          </form>
          {sending && <div className="chat-status" role="status">正在发送给{active === 'public' ? '全桌' : channelLabel}…</div>}
          {error && <div className="chat-status st-error" role="alert">{error}</div>}
        </div>
      </div>
    </section>
  </>
}

function EventRecap({ view }: { view: TableView }) {
  const events = publicTimeline(view)
  const [open, setOpen] = useState(false)
  const resize = usePanelHeight(view.roomId, 'recap', open)
  const wrapRef = resize.panelRef
  const [focusRestore, setFocusRestore] = useState(false)
  const closeTimer = useRef<number | undefined>(undefined)
  const listRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLSpanElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const hoverRef = useRef(false)
  const touchRef = useRef(false)
  const miniRef = useRef<HTMLButtonElement>(null)
  useEffect(() => () => window.clearTimeout(closeTimer.current), [])
  function scheduleClose() {
    window.clearTimeout(closeTimer.current)
    if (resize.isDragging()) return
    closeTimer.current = window.setTimeout(() => {
      if (!resize.isDragging() && !hoverRef.current && !touchRef.current && !wrapRef.current?.contains(document.activeElement)) setOpen(false)
    }, 130)
  }
  function closeRestore() { setOpen(false); setFocusRestore(true) }
  useEffect(() => { if (focusRestore && !open) { miniRef.current?.focus(); setFocusRestore(false) } }, [focusRestore, open])
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!resize.isDragging() && touchRef.current && !wrapRef.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented && open) { event.preventDefault(); closeRestore() } }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])
  useEffect(() => {
    const list = listRef.current; const thumb = thumbRef.current; const track = trackRef.current
    if (!list || !thumb || !track) return
    const sync = () => {
      const max = list.scrollHeight - list.clientHeight
      if (max <= 0) { track.style.visibility = 'hidden'; return }
      track.style.visibility = 'visible'
      const height = Math.max(18, track.clientHeight * list.clientHeight / list.scrollHeight)
      thumb.style.height = `${height}px`
      thumb.style.top = `${(track.clientHeight - height) * list.scrollTop / max}px`
    }
    list.addEventListener('scroll', sync, { passive: true })
    const observer = new ResizeObserver(sync); observer.observe(list)
    sync()
    return () => { list.removeEventListener('scroll', sync); observer.disconnect() }
  }, [open, events.length])
  function scrub(event: React.PointerEvent<HTMLDivElement>) {
    const list = listRef.current; const track = trackRef.current
    if (!list || !track) return
    const rect = track.getBoundingClientRect()
    const height = Math.max(18, track.clientHeight * list.clientHeight / list.scrollHeight)
    const span = rect.height - height
    if (span <= 0) return
    list.scrollTop = Math.max(0, Math.min(1, (event.clientY - rect.top - height / 2) / span)) * (list.scrollHeight - list.clientHeight)
  }
  const last = events.at(-1)
  const lineText = last ? (last.kind === 'vote' ? `${last.text} · ${last.pass ? '过半处决' : '未过半'}` : last.text) : '暂无公开事件'
  return <section id="recap" className={`recap ${open ? 'open' : ''}`} aria-label="事件回顾" ref={wrapRef} style={resize.style}
    data-height-panel data-resizing={resize.dragging || undefined}
    onPointerEnter={event => { if (event.pointerType === 'touch') return; hoverRef.current = true; setOpen(true) }}
    onPointerLeave={event => { if (event.pointerType === 'touch') return; hoverRef.current = false; scheduleClose() }}
    onFocus={() => setOpen(true)} onBlur={event => { if (!wrapRef.current?.contains(event.relatedTarget as Node)) scheduleClose() }}>
    <div className="panel-height-grip panel-height-grip--bottom" role="separator" aria-label="调整事件历史高度"
      aria-controls="recapFull" aria-hidden={!open} tabIndex={open ? 0 : -1} {...resize.handle}
      onPointerUp={event => { resize.handle.onPointerUp(event); scheduleClose() }}
      onLostPointerCapture={event => { resize.handle.onLostPointerCapture(event); scheduleClose() }} />
    <button type="button" className="recap-mini" ref={miniRef} tabIndex={open ? -1 : 0} aria-label="事件回顾" aria-controls="recapFull" aria-expanded={open}
      onPointerUp={event => { if (event.pointerType === 'touch') { touchRef.current = true; setOpen(true) } }}
      onClick={() => { if (!open) setOpen(true) }}>
      <span className="rm-ic" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icon('bookmark') }} />
      <span className="rm-title">事件</span><span className="rm-latest">{lineText}</span>
    </button>
    <div className="recap-full" id="recapFull" aria-hidden={!open}>
      <div className="rf-head"><span className="rf-title">事件回顾</span></div>
      <div className="rf-track-wrap">
        <div className="rf-list" id="recapList" ref={listRef} tabIndex={0} role="region" aria-label="公开事件时间线">
          {events.length ? events.map(event => {
            if (event.kind === 'day' || event.kind === 'night') return <div key={event.key} className={`ev-day ${event.kind}`}><span>{event.text}</span><i aria-hidden="true" /></div>
            if (event.kind === 'nom' && event.nomination) return <NominationCard key={event.key} view={view} nomination={event.nomination} />
            if (event.kind === 'death' || event.kind === 'execution') return <div key={event.key} className="ev-row"><span className="ev-seat">{event.seat} 号</span><span className="ev-word">{event.kind === 'death' ? '死亡' : '被处决'}</span></div>
            if (event.kind === 'revive') return <div key={event.key} className="ev-row"><span className="ev-seat">{event.seat} 号</span><span className="ev-word">复活</span></div>
            return <div key={event.key} className="ev-row"><span>{event.text}</span></div>
          }) : <div className="ev-row">暂无公开事件</div>}
        </div>
        <div className="rf-scrollbar" ref={trackRef} aria-hidden="true" onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); scrub(event) }} onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) scrub(event) }}><span ref={thumbRef} /></div>
      </div>
    </div>
  </section>
}

function NominationCard({ view, nomination }: { view: TableView; nomination: PublicNomination }) {
  const statementState = nomination.statementState
  const responseState = nomination.responseState
  const result = nomination.result
  const tallying = Boolean(result) || nomination.confirmedSeats.length > 0 || nomination.pendingSeat !== undefined || nomination.sampling?.phase === 'buffer' || nomination.sampling?.phase === 'sampling' || nomination.sampling?.currentSeat != null
  let verdict = <span className="evc-verdict pending">陈述与回应完成后开始计票</span>
  if (nomination.executed) verdict = <span className="evc-verdict pass">{executionNoticeText(view, true, nomination.executionOutcome)}</span>
  else if (result) {
    const status = result.status
    if (status === 'highest') verdict = <span className="evc-verdict pass">当前最高票 · 尚未执行处决</span>
    else if (status === 'tied' || result.tied) verdict = <span className="evc-verdict fail">最高票并列 · 尚未处决</span>
    else if (status === 'lower') verdict = <span className="evc-verdict fail">未超过当前最高票 · 待处决</span>
    else if (status === 'below-threshold') verdict = <span className="evc-verdict fail">未过门槛 · 未通过</span>
    else verdict = <span className="evc-verdict fail">已计票 · 结果以说书人宣布为准</span>
  } else if (tallying) verdict = <span className="evc-verdict pending">计票中 · 仅显示已确认公开票</span>
  return <article className="ev-card" data-nom-id={nomination.key}>
    <div className="evc-head">
      <span className="evc-person"><span className="ev-seat">{nomination.actor} 号</span><span className="evc-name">{seatName(view, nomination.actor)}</span></span>
      <span className="evc-word">提名</span>
      <span className="evc-person"><span className="ev-seat">{nomination.target} 号</span><span className="evc-name">{seatName(view, nomination.target)}</span></span>
    </div>
    <div className="evc-lines">
      {nomination.statement
        ? <div className="evc-line"><span className="evc-k">陈述</span><span className="evc-text">{nomination.statement}</span></div>
        : statementState === 'skipped' ? <div className="evc-line"><span className="evc-k">陈述</span><span className="evc-text">已跳过陈述</span></div>
        : statementState === 'unsubmitted' ? <div className="evc-line pending"><span className="evc-k">陈述</span><span className="evc-text">未提交陈述</span></div>
        : <div className="evc-line pending"><span className="evc-k">陈述</span><span className="evc-text">等待公开陈述</span></div>}
      {nomination.response
        ? <div className="evc-line"><span className="evc-k">回应</span><span className="evc-text">{nomination.response}</span></div>
        : responseState === 'skipped' ? <div className="evc-line"><span className="evc-k">回应</span><span className="evc-text">已跳过回应</span></div>
        : responseState === 'unsubmitted' ? <div className="evc-line pending"><span className="evc-k">回应</span><span className="evc-text">未提交回应</span></div>
        : (nomination.statement || statementState === 'skipped' || statementState === 'unsubmitted')
          ? <div className="evc-line pending"><span className="evc-k">回应</span><span className="evc-text">等待公开回应</span></div>
          : null}
    </div>
    <div className="evc-vote">
      {tallying && <div className="evc-yes"><span className="evc-k">赞成</span><span className="evc-voters">{nomination.yesSeats.length ? nomination.yesSeats.map(seat => <span className="ev-voter" key={seat}>{seat} 号</span>) : <span className="evc-empty">{result ? '无人赞成' : '暂无公开赞成票'}</span>}</span><span className="evc-tally">{nomination.yesSeats.length} 票</span></div>}
      <div className="evc-foot">{verdict}</div>
    </div>
  </article>
}


function CornerPanels({ view, open, onToggle }: { view: TableView; open: { absent: boolean; legend: boolean }; onToggle: (name: 'absent' | 'legend') => void }) {
  const bluffs = openingBluffs(view)
  const roles = roleDocs(view)
  return <div className="hud">
    <div className="bl-group"><button type="button" className={`corner-btn ${open.absent ? 'active' : ''}`} aria-controls="corner-absent" aria-label="不在场身份" aria-expanded={open.absent} onClick={() => onToggle('absent')}>
      <span className="corner-tip">不在场身份</span><span dangerouslySetInnerHTML={{ __html: icon('absent') }} /></button></div>
    <div className="br-group"><button type="button" className={`corner-btn ${open.legend ? 'active' : ''}`} aria-controls="corner-legend" aria-label="传奇角色" aria-expanded={open.legend} onClick={() => onToggle('legend')}>
      <span className="corner-tip">传奇角色</span><span dangerouslySetInnerHTML={{ __html: icon('legend') }} /></button></div>
    {open.absent && <section className="corner-panel" id="corner-absent" data-pos="left" data-panel="absent" aria-label="不在场身份">
      <div className="cp-head"><span className="cp-title">不在场身份</span></div>
      <div className="cp-body"><div className="cp-tray">{[0, 1, 2].map(i => {
        const roleId = bluffs[i]
        const role = roleId ? roles.find(card => card.id === roleId) : undefined
        const name = roleId ? role?.name ?? roleName(view, roleId) : ''
        return <div className="cp-item" key={i}>
          <div className="cp-disc">{name ? <img src={role?.image ?? roleImages[name] ?? fallbackDisc} alt={name} onError={event => { event.currentTarget.src = fallbackDisc }} /> : <svg viewBox="0 0 120 120" aria-hidden="true"><use href="#disc" /><circle cx="60" cy="60" r="8" fill="#6a5335" opacity=".35" /></svg>}</div>
          <div className="cp-name">{name || '—'}</div>
        </div>
      })}</div></div>
    </section>}
    {open.legend && <section className="corner-panel" id="corner-legend" data-pos="right" data-panel="legend" aria-label="传奇角色">
      <div className="cp-head"><span className="cp-title">传奇角色</span></div>
      <div className="cp-body" tabIndex={0} role="region" aria-label="传奇角色，左右滚动"><div className="cp-tray"><div className="v4m-note" style={{ width: '200px' }}>当前未公布传奇角色</div></div></div>
    </section>}
  </div>
}

function Stats({ view }: { view: TableView }) {
  const count = view.setup?.playerCount ?? view.seatLimit
  const std = roleCountsForStandard(count)
  const humans = view.members.filter(member => member.controller === 'human').length
  const ai = view.members.filter(member => member.controller === 'ai').length
  const spectators = view.spectators?.length ?? 0
  const marks = ['民', '外', '爪', '恶']
  const roomIcons: Record<string, string> = {
    human: '<circle cx="8" cy="4.5" r="2.5" fill="currentColor" stroke="none"/><path d="M2.8 13.6v-1.1a5.2 5.2 0 0 1 10.4 0v1.1z" fill="currentColor" stroke="none"/>',
    machine: '<rect x="2.7" y="5" width="10.6" height="7.8" rx="2"/><path d="M8 5V2.6m-1 0h2M1.3 7.5v3m13.4-3v3m-9 0h.1m4.4 0h.1"/>',
    watcher: '<path d="M1 8s2.5-4.6 7-4.6S15 8 15 8s-2.5 4.6-7 4.6S1 8 1 8Z"/><circle cx="8" cy="8" r="2"/>',
    members: '<circle cx="6" cy="5" r="2.2"/><path d="M1.7 13.5v-1a4.3 4.3 0 0 1 8.6 0v1zM10 3.1a2.1 2.1 0 1 1 0 4.2m1.6 2.1A3.7 3.7 0 0 1 14.3 13v.5h-2.4"/>',
  }
  const roomSvg = (kind: string) => `<svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${roomIcons[kind]}</svg>`
  return <section id="tableStats" className="table-stats" aria-label="当前剧本与人数">
    <div className="stat-script" id="tableScript">{view.setup?.scriptName ?? view.materials?.book.scriptName ?? view.title}</div>
    {std && <div id="roleCounts" className="stat-row" role="group" aria-label="标准开局人数，不表示实际身份">
      {std.map((value, i) => <span key={i} className={`stat-badge ${i < 2 ? 'town' : 'evil'}`} tabIndex={0} role="img" aria-label={`${value} ${['镇民', '外来者', '爪牙', '恶魔'][i]}`} data-tip={`${value} ${['镇民', '外来者', '爪牙', '恶魔'][i]}`}><span data-figure aria-hidden="true">{value}</span><span className="stat-mark" aria-hidden="true">{marks[i]}</span></span>)}
    </div>}
    <div id="roomCounts" className="stat-row" role="group" aria-label="房间人数">
      {[['human', '真人', humans], ['machine', 'AI', ai], ['watcher', '旁观', spectators], ['members', '人在房间', humans + spectators]].map(([kind, label, value]) => <span key={String(kind)} className={`stat-badge ${kind}`} tabIndex={0} role="img" aria-label={`${value} ${label}`} data-tip={`${value} ${label}`}><span data-figure aria-hidden="true">{value}</span><span dangerouslySetInnerHTML={{ __html: roomSvg(String(kind)) }} /></span>)}
    </div>
  </section>
}

function DocsPanel({ view, catalogs }: { view: TableView; catalogs: Catalogs }) {
  const [tab, setTab] = useState<'roles' | 'night' | 'script'>('roles')
  const [query, setQuery] = useState('')
  const scriptName = view.setup?.scriptName ?? view.materials?.book.scriptName ?? view.title
  const catalog = catalogs.scripts.find(script => script.name === scriptName)
  const roles = catalog?.roles ?? view.materials?.book.roleCards.map(card => ({ ...card, teamId: card.team, reminders: [], remindersGlobal: [], firstNight: 0, otherNight: 0 })) ?? []
  const [team, setTeam] = useState('all')
  const filtered = roles.filter(role => (!query.trim() || role.name.includes(query.trim()) || role.ability.includes(query.trim()) || (role.team ?? role.teamId ?? '').includes(query.trim())))
  const teams = ['townsfolk', 'outsider', 'minion', 'demon', 'traveler']
  const teamClass: Record<string, string> = { 镇民: 'townsfolk', 外来者: 'outsider', 爪牙: 'minion', 恶魔: 'demon', 旅行者: 'traveler' }
  const roleTeam = (role: { team?: string; teamId?: string }) => role.teamId ?? teamClass[role.team ?? ''] ?? role.team ?? 'townsfolk'
  return <>
    <div className="v4m-docs-tabs" role="tablist" aria-label="查资料类别">
      <button type="button" className="v4m-dtab" role="tab" aria-selected={tab === 'roles'} onClick={() => setTab('roles')}>角色</button>
      <button type="button" className="v4m-dtab" role="tab" aria-selected={tab === 'night'} onClick={() => setTab('night')}>夜序</button>
      <button type="button" className="v4m-dtab" role="tab" aria-selected={tab === 'script'} onClick={() => setTab('script')}>剧本</button>
      <span className="v4m-spacer" /><span className="v4m-cnt">{scriptName}</span>
    </div>
    {tab === 'roles' && <>
      <div className="v4m-search"><span dangerouslySetInnerHTML={{ __html: icon('search') }} /><input type="text" maxLength={20} placeholder="搜角色或能力" aria-label="搜角色或能力" value={query} onChange={event => setQuery(event.target.value)} /></div>
      <div className="v4m-scroll" role="region" aria-label={`${scriptName} 角色能力`}>
        {!filtered.length ? <div className="v4m-empty">没有匹配的角色</div> : filtered.map(role => <div className="v4m-role" key={role.id}>
          <span className={`v4m-tag v4m-t-${roleTeam(role)}`} title={teamLabel(roleTeam(role))}>{teamLabel(roleTeam(role)).slice(0, 1)}</span>
          <span className="v4m-role-name">{role.name}</span><span className="v4m-role-ab">{role.ability}</span>
        </div>)}
      </div>
    </>}
    {tab === 'night' && <div className="v4m-nights" role="region" aria-label={`${scriptName} 夜晚顺序`}>
      {(['firstNight', 'otherNight'] as const).map((key, index) => <div className="v4m-col" key={key}><h4>{index === 0 ? '首夜' : '其他夜晚'}<span>{catalog ? (key === 'firstNight' ? catalog.nightOrder.firstNight.length : catalog.nightOrder.otherNight.length) : 0}</span></h4>
        {catalog ? (key === 'firstNight' ? catalog.nightOrder.firstNight : catalog.nightOrder.otherNight).map(item => <div className="v4m-nrow" key={item.roleId}><b>{item.order}</b><span>{item.name}</span></div>) : <div className="v4m-empty">暂无夜序资料</div>}
      </div>)}
    </div>}
    {tab === 'script' && <div className="v4m-scroll" role="region" aria-label={`${scriptName} 剧本概况`}><div className="v4m-comp">
      <div className="v4m-comp-row"><span>剧本</span><b>{scriptName}</b></div>
      <div className="v4m-comp-row"><span>角色数</span><b>{roles.length}</b></div>
      {teams.map(t => <div className="v4m-comp-row" key={t}><span>{teamLabel(t)}</span><b>{roles.filter(role => roleTeam(role) === t).length}</b></div>)}
      <div className="v4m-note">角色资料来自当前剧本公开定义，不包括真实阵容。</div>
    </div></div>}
  </>
}

function RoomPanel({ view, catalogs, copyInvite, leave, hostSetup, onConfigure }: {
  view: TableView
  catalogs: Catalogs
  copyInvite: () => Promise<void>
  leave: () => void
  hostSetup: RoomSetup | null
  onConfigure: (setup: RoomSetup) => void
}) {
  const isHost = view.access?.isHost ?? (view.host !== null && view.viewer === view.host)
  const humans = view.members.filter(member => member.controller === 'human').length
  const ai = view.members.filter(member => member.controller === 'ai').length
  const spectators = view.spectators ?? []
  return <>
    <div className="v4m-line"><span dangerouslySetInnerHTML={{ __html: icon('link') }} /><span className="v4m-txt">房间号</span><span className="v4m-val">{view.roomId} · {view.title}</span><span className={`v4m-dot ${view.phase === 'playing' ? '' : 'off'}`} aria-hidden="true" /></div>
    <div className="v4m-actions"><button type="button" className="v4m-btn" onClick={() => void copyInvite()}>复制邀请</button></div>
    <div className="v4m-sep" aria-hidden="true" />
    <div className="v4m-cap"><span>成员</span><b>{view.members.length} 席 · {spectators.length} 旁观</b></div>
    <div className="v4m-scroll" role="region" aria-label="房间成员">
      <div className="v4m-cap"><span>玩家</span><b>真人 {humans} · AI {ai}</b></div>
      {view.members.map(member => <div className="v4m-seat" key={member.seat}><b>{member.seat} 号</b><span className="v4m-nm">{member.name}</span>{member.seat === view.host && <span className="v4m-mtag host">房主</span>}<span className="v4m-mtag">{member.controller === 'ai' ? 'AI' : '真人'}</span>{view.phase === 'lobby' && <span className="v4m-mtag">{member.ready ? '已准备' : '待准备'}</span>}</div>)}
      <div className="v4m-cap"><span>旁观</span><b>{spectators.length} 人 · 不占座</b></div>
      {spectators.length ? spectators.map(person => <div className="v4m-seat spect" key={person.id}><span className="v4m-nm">{person.name}</span>{person.host && <span className="v4m-mtag host">房主</span>}<span className="v4m-mtag">旁观</span></div>) : <div className="v4m-empty">暂无旁观者</div>}
      {isHost && view.phase === 'lobby' && <HostSetupForm view={view} catalogs={catalogs} setup={hostSetup} onConfigure={onConfigure} />}
    </div>
    <div className="v4m-sep" aria-hidden="true" />
    <button type="button" className="v4m-row" onClick={leave}><span dangerouslySetInnerHTML={{ __html: icon('exit') }} /><span className="v4m-txt">返回大厅</span><span className="v4m-chev" aria-hidden="true">›</span></button>
    {isHost && <div className="v4m-note">房主只管理开桌与席位；对局流程和裁定由规则与 AI 说书人负责。</div>}
  </>
}

function HostSetupForm({ view, catalogs, setup, onConfigure }: { view: TableView; catalogs: Catalogs; setup: RoomSetup | null; onConfigure: (setup: RoomSetup) => void }) {
  const scripts = catalogs.scripts.filter(script => script.available)
  const current = setup ?? (view.setup ? { scriptId: view.setup.scriptId, playerCount: view.setup.playerCount, aiSeats: view.setup.aiSeats } : null)
  if (!scripts.length) return <div className="v4m-note">剧本目录不可用，无法调整开桌设置。</div>
  const script = scripts.find(item => item.id === current?.scriptId) ?? scripts[0]
  if (!script) return null
  const playerCount = current?.playerCount ?? script.availableCounts[0] ?? 8
  const aiSeats = current?.aiSeats ?? []
  function update(patch: Partial<RoomSetup>) {
    const next = { scriptId: script!.id, playerCount, aiSeats, ...patch }
    onConfigure(next)
  }
  return <div className="v4m-set" style={{ paddingTop: '6px' }}>
    <div className="v4m-cap"><span>开桌设置</span><b>开局前</b></div>
    <div className="field"><label htmlFor="room-script">剧本</label><select id="room-script" value={script.id} onChange={event => onConfigure({ scriptId: event.target.value, playerCount: scripts.find(s => s.id === event.target.value)?.availableCounts[0] ?? 8, aiSeats: [] })}>
      {scripts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></div>
    <div className="field"><label htmlFor="room-count">人数</label><select id="room-count" value={playerCount} onChange={event => update({ playerCount: Number(event.target.value), aiSeats: aiSeats.filter(seat => seat <= Number(event.target.value)) })}>
      {script.availableCounts.map(count => <option key={count} value={count}>{count}</option>)}
    </select></div>
    <div className="field"><label htmlFor="room-ai-count">AI 席位</label><span className="step-val" id="room-ai-count">{aiSeats.length}</span>
      <div className="stepper"><button type="button" className="step-btn" aria-label="减少 AI 席位" disabled={aiSeats.length <= 0} onClick={() => update({ aiSeats: aiSeats.slice(1) })}>−</button><button type="button" className="step-btn" aria-label="增加 AI 席位" disabled={aiSeats.length >= playerCount - (view.setup?.hostSeated ? 1 : 0)} onClick={() => {
        const used = new Set(aiSeats); const extra = Array.from({ length: playerCount }, (_, i) => i + 1).reverse().find(seat => !used.has(seat) && (!view.setup?.hostSeated || seat !== 1))
        if (extra !== undefined) update({ aiSeats: [...aiSeats, extra].sort((a, b) => a - b) })
      }}>+</button></div>
    </div>
    <div className="v4m-note">已配置 AI 席位：{aiSeats.length ? aiSeats.map(s => `${s} 号`).join('、') : '无'}。</div>
  </div>
}

function DisplayPanel({ display, setDisplay }: { display: DisplayState; setDisplay: (patch: Partial<DisplayState>) => void }) {
  return <div className="v4m-scroll" role="region" aria-label="显示设置"><div className="v4m-set">
    <div className="v4m-set-row"><span dangerouslySetInnerHTML={{ __html: icon('image') }} /><span className="v4m-txt">角色牌大小</span><span className="v4m-seg" role="group" aria-label="角色牌大小">
      {[{ v: 88, l: '小' }, { v: 100, l: '中' }, { v: 114, l: '大' }].map(o => <button key={o.v} type="button" aria-pressed={display.token === o.v} onClick={() => setDisplay({ token: o.v })}>{o.l}</button>)}</span></div>
    <div className="v4m-set-row"><span dangerouslySetInnerHTML={{ __html: icon('sun') }} /><span className="v4m-txt">背景亮度</span><span className="v4m-seg" role="group" aria-label="背景亮度">
      {[{ v: -0.18, l: '暗' }, { v: 0, l: '中' }, { v: 0.16, l: '亮' }].map(o => <button key={o.v} type="button" aria-pressed={display.brightness === o.v} onClick={() => setDisplay({ brightness: o.v })}>{o.l}</button>)}</span></div>
    <div className="v4m-set-row"><span dangerouslySetInnerHTML={{ __html: icon('motion') }} /><span className="v4m-txt">减少动画</span><button type="button" className="v4m-switch" aria-pressed={!display.motion} aria-label="减少动画" onClick={() => setDisplay({ motion: !display.motion })} /></div>
    <div className="v4m-note">只改本机显示，不影响房间与 AI 说书人。</div>
  </div></div>
}

function TableScreen({ view, link, problem, catalogs, onHome }: {
  view: TableView
  link: string
  problem: string
  catalogs: Catalogs
  onHome: () => void
}) {
  const { submit, busy } = useSubmit(view)
  const [notes, setNotes] = useState<Notes>({})
  const [noteSeat, setNoteSeat] = useState<number | null>(null)
  const [display, setDisplayState] = useState<DisplayState>(loadDisplay)
  const [menu, setMenu] = useState<'docs' | 'room' | 'view' | null>(null)
  const [corners, setCorners] = useState({ absent: false, legend: false })
  const [chatOpen, setChatOpen] = useState(false)
  const [hostSetup, setHostSetup] = useState<RoomSetup | null>(null)
  const [toast, setToast] = useState('')
  const [taskDrafts, setTaskDrafts] = useState<TaskDrafts>({})
  const [taskCollapsed, setTaskCollapsed] = useState(false)
  const [turnRequest, setTurnRequest] = useState<{ id: number; kind: PlayerTurn['kind'] } | null>(null)
  const [attemptOutcomes, setAttemptOutcomes] = useState<TaskOutcome[]>([])
  const [deliveryIds, setDeliveryIds] = useState<string[]>([])
  const narratorLines = useMemo(() => storyLines(view), [view])
  const deliveries = narratorLines.filter(line => deliveryIds.includes(line.id))
  // 首次拿到的房间快照只是历史；在大厅等开局时，开局后的告知仍是实时新增。
  const seenDeliveries = useRef(new Set(narratorLines.map(line => line.id)))
  const gearRef = useRef<HTMLButtonElement>(null)
  const taskCardRef = useRef<HTMLElement | null>(null)
  const taskTabRef = useRef<HTMLButtonElement | null>(null)
  const now = useNow(view.phase === 'playing')
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  const visibleWindows = playerWindows(view)
  const clock = phaseClock(view, visibleWindows, now)
  const taskWindows = visibleWindows.filter(item => !isVoteWindow(item))
  const voting = visibleWindows.length > taskWindows.length
  const activeVoteSeat = currentTallySeat(view, visibleWindows, now)
  const voteMarks = publicVoteSeats(view, visibleWindows)
  const taskKey = taskWindows.map(item => item.id).join('|')
  const previousTaskKey = useRef(taskKey)
  const latestWindows = useRef(visibleWindows)
  latestWindows.current = visibleWindows
  const serverOutcomes = nonVoteTaskOutcomes(view)
  const outcomes = [...serverOutcomes, ...attemptOutcomes].sort((a, b) => (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER))
  // 服务端已经确认的窗口由服务端结果展示；不再保留同窗的本地拒收提示，避免同一操作出现两条。
  const visibleOutcomes = outcomes.filter((outcome, index, all) => !outcome.key.startsWith('attempt-') ||
    !all.some(item => !item.key.startsWith('attempt-') && item.title === outcome.title && item.text === outcome.text))
  const turn = playerTurn(view, visibleWindows)
  const currentNote = noteSeat !== null ? notes[String(noteSeat)] ?? { roleId: null, tokens: [], notes: [], guess: '' } : null
  const roles: RoleDoc[] = roleDocs(view, catalogs)
  function setDisplay(patch: Partial<DisplayState>) { setDisplayState(current => ({ ...current, ...patch })) }
  useEffect(() => { setNoteSeat(null) }, [view.roomId])
  useEffect(() => {
    document.documentElement.style.setProperty('--board-token-scale', String(display.token / 100))
    document.getElementById('app')?.classList.toggle('v4m-reduce-motion', !display.motion)
    const scene = document.querySelector<HTMLElement>('.scene')
    if (scene) scene.style.filter = display.brightness ? `brightness(${1 + display.brightness})` : ''
    try { localStorage.setItem(DISPLAY_KEY, JSON.stringify(display)) } catch { /* 仅当前页 */ }
  }, [display])
  useEffect(() => {
    const fresh = newStoryDeliveries(narratorLines, seenDeliveries.current)
    if (!fresh.length) return
    // 同一时间段内后到的首夜告知或回复与尚未收起的卡片合并展示，不能把先到的阵营信息替换掉。
    setDeliveryIds(previous => [...previous, ...fresh.map(line => line.id)])
    setChatOpen(false)
    setMenu(null)
    setNoteSeat(null)
  }, [narratorLines])
  useEffect(() => {
    if (previousTaskKey.current === taskKey) return
    previousTaskKey.current = taskKey
    setTaskCollapsed(false)
  }, [taskKey])
  useEffect(() => {
    if (!visibleWindows.length) return
    setTaskDrafts(current => {
      let changed = false
      const next = { ...current }
      for (const item of visibleWindows) {
        const existingDraft = next[item.id]
        const signature = windowSignature(item)
        if (existingDraft?.signature && existingDraft.signature !== signature) {
          next[item.id] = { ...EMPTY_TASK, signature }
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [visibleWindows.map(item => `${item.id}:${windowSignature(item)}`).join('|')])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (noteSeat !== null) { setNoteSeat(null); return }
      if (chatOpen) { setChatOpen(false); window.setTimeout(() => document.querySelector<HTMLButtonElement>('.chat-mini')?.focus(), 0); return }
      if (menu) { setMenu(null); gearRef.current?.focus(); return }
      if (deliveries.length) { event.preventDefault(); setDeliveryIds([]); return }
      if (!taskWindows.length || voting || taskCollapsed) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.recap, .note-pop, .chat-shell, .v4m-menu, .v4m-scrim')) return
      event.preventDefault()
      collapseTask()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [noteSeat, chatOpen, menu, deliveries.length, taskWindows.length, voting, taskCollapsed])
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (noteSeat === null) return
      const target = event.target as Element
      if (target.closest('.note-pop') || target.closest('.seat')) return
      setNoteSeat(null)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [noteSeat])
  function changeNote(seatNumber: number, note: NoteState) {
    setNotes(current => ({ ...current, [String(seatNumber)]: note }))
  }
  function updateTask(windowId: string, patch: Partial<TaskDraft>) {
    setTaskDrafts(current => ({ ...current, [windowId]: { ...(current[windowId] ?? EMPTY_TASK), ...patch } }))
  }
  async function submitTask(windowKey: string, action: TableAction, patch?: Partial<TaskDraft>) {
    const item = visibleWindows.find(window => windowSignature(window) === windowKey)
      ?? (typeof action === 'object' && 'windowId' in action ? visibleWindows.find(window => window.id === action.windowId) : undefined)
    const targetId = item?.id ?? (typeof action === 'object' && 'windowId' in action ? action.windowId : windowKey.split('|')[0] ?? windowKey)
    const signature = item ? windowSignature(item) : windowKey
    const label = patch?.submitted ?? ''
    updateTask(targetId, { status: 'sending', submitted: undefined, error: undefined, signature })
    const result = await submit(action)
    // 迟到的回执只属于原窗口；同一 ID 已切到新语义时，不把它写进新窗口的成功状态。
    const stillCurrent = () => {
      const live = latestWindows.current
      return !live.some(window => window.id === targetId) || live.some(window => windowSignature(window) === signature)
    }
    if (result.ok) {
      if (patch && stillCurrent()) updateTask(targetId, { ...patch, status: 'done', error: undefined, signature })
      else if (stillCurrent()) updateTask(targetId, { status: 'done', error: undefined, signature })
    } else {
      const statusValue: 'expired' | 'rejected' | 'uncertain' = result.code === 'EXPIRED' ? 'expired'
        : result.code ? 'rejected' : 'uncertain'
      updateTask(targetId, {
        status: 'failed', submitted: undefined, error: result.error ?? '提交失败，请重试。', signature,
      })
      if (label && item && !isVoteWindow(item)) {
        setAttemptOutcomes(previous => [...previous, {
          key: `attempt-${targetId}-${previous.length}`,
          title: taskTitle(item),
          status: statusValue,
          text: label,
          reason: result.code === 'EXPIRED' ? '已超时，未生效' : result.code ? '被服务端拒绝，未生效' : '连接失败，未确认生效',
          at: null,
        }])
      }
    }
    return result
  }
  function collapseTask() {
    setTaskCollapsed(true)
    window.setTimeout(() => taskTabRef.current?.focus({ preventScroll: true }), 0)
  }
  function expandTask() {
    setTaskCollapsed(false)
    window.setTimeout(() => taskCardRef.current?.focus({ preventScroll: true }), 0)
  }
  async function copyInvite() {
    try { await navigator.clipboard.writeText(window.location.href); setToast('邀请链接已复制') }
    catch { setToast('无法访问剪贴板，请手动复制地址栏链接') }
  }
  async function leave() {
    if (view.phase === 'playing' && !window.confirm('返回大厅会离开当前房间页面，未开始的对局仍在服务端。确定返回？')) return
    onHome()
  }
  function toggleMenu(tab: 'docs' | 'room' | 'view') { setMenu(current => current === tab ? null : tab) }
  function openChat() { setChatOpen(true); setMenu(null); setNoteSeat(null) }
  function openTurn() {
    setMenu(null); setNoteSeat(null)
    if (!turn) return
    if (turn.kind === 'action') setDeliveryIds([])
    setTurnRequest(previous => ({ id: (previous?.id ?? 0) + 1, kind: turn.kind }))
    if (turn.kind === 'action') {
      setTaskCollapsed(false)
      setChatOpen(false)
      return
    }
    setChatOpen(true)
  }
  function closeChat(restoreFocus = true) {
    setChatOpen(false)
    if (restoreFocus) window.setTimeout(() => document.querySelector<HTMLButtonElement>('.chat-mini')?.focus({ preventScroll: true }), 0)
  }
  function isHost() { return view.access?.isHost ?? (view.host !== null && view.viewer === view.host) }
  const inLobby = view.phase === 'lobby'
  const scriptName = view.setup?.scriptName ?? view.materials?.book.scriptName ?? view.title
  return <>
    {!inLobby && <>
      <Stats view={view} />
      {noteSeat !== null && <NotesPanel seat={noteSeat} name={view.members.find(m => m.seat === noteSeat)?.name ?? `${noteSeat} 号位`} roles={roles} note={currentNote!} onChange={note => changeNote(noteSeat, note)} onClose={() => { setNoteSeat(null); document.querySelector<HTMLButtonElement>(`.seat[data-seat="${noteSeat}"] .token-btn`)?.focus() }} />}
      <MarkerLayer view={view} notes={notes} roleDocs={roles} tokenScale={display.token / 100} tallySeat={activeVoteSeat} voteMarks={voteMarks} onChangeNote={changeNote} onOpenNote={seatNumber => setNoteSeat(seatNumber)} />
    </>}
    {inLobby && <LobbyScreen view={view} submit={submit} busy={busy} isHost={isHost()} catalogs={catalogs} onHome={onHome} onConfigured={(setup) => { setHostSetup(setup); void submit({ type: 'room.configure', setup }) }} hostSetup={hostSetup} />}
    {!inLobby && <>
      <CornerPanels view={view} open={corners} onToggle={name => setCorners(current => ({ ...current, [name]: !current[name] }))} />
      <div className="hud">
        <button type="button" id="gearBtn" ref={gearRef} className={`gear-btn ${menu ? 'active' : ''}`} aria-label="功能菜单" aria-expanded={Boolean(menu)} onClick={() => toggleMenu(menu ?? 'docs')}>
          <span className="corner-tip">菜单</span><span dangerouslySetInnerHTML={{ __html: icon('gear') }} />
        </button>
      </div>
      {menu && <>
        <div className="v4m-scrim open" aria-hidden="true" onClick={() => { setMenu(null); gearRef.current?.focus() }} />
        <section className={`v4m-menu ${menu === 'docs' ? 'docs' : ''}`} role="dialog" aria-modal="false" aria-label="菜单">
          <div className="v4m-top"><span className="v4m-title">菜单</span>{isHost() && <span className="v4m-badge">房主</span>}<button type="button" className="v4m-x" aria-label="收起菜单" onClick={() => { setMenu(null); gearRef.current?.focus() }}>×</button></div>
          <div className="v4m-tabs" role="tablist" aria-label="菜单分类">
            {([['docs', '查资料', 'book'], ['room', '房间', 'seat'], ['view', '显示', 'image']] as const).map(([id, label, ic]) => <button key={id} type="button" className="v4m-tab" role="tab" aria-selected={menu === id} onClick={() => toggleMenu(id)}><span dangerouslySetInnerHTML={{ __html: icon(ic) }} /><span>{label}</span></button>)}
          </div>
          <div className="v4m-body">
            {menu === 'docs' && <DocsPanel view={view} catalogs={catalogs} />}
            {menu === 'room' && <RoomPanel view={view} catalogs={catalogs} copyInvite={copyInvite} leave={() => void leave()} hostSetup={hostSetup} onConfigure={setup => { setHostSetup(setup); void submit({ type: 'room.configure', setup }) }} />}
            {menu === 'view' && <DisplayPanel display={display} setDisplay={setDisplay} />}
          </div>
        </section>
      </>}
      <EventRecap view={view} />
      <ChatShell view={view} narratorLines={narratorLines} windows={visibleWindows} drafts={taskDrafts} updateTask={updateTask} submitTask={submitTask} now={now}
        submit={submit} disabled={busy || view.phase === 'ended'} notes={notes} open={chatOpen} onOpen={openChat} onClose={() => closeChat()} onScrimClick={() => closeChat()} clock={clock} turn={turn} turnRequest={turnRequest} onTurn={openTurn} />
      {turn && !finalResult(view) && menu === null && noteSeat === null && <button type="button" className="your-turn" aria-label={`轮到你：${turn.title}，打开处理`} onClick={openTurn}>
        <span className="yt-mark" aria-hidden="true">!</span><span className="yt-text"><b>轮到你</b><span>{turn.title}</span></span><span className="yt-go" aria-hidden="true">›</span>
      </button>}
      <PlayLayer view={view} windows={visibleWindows} drafts={taskDrafts} updateTask={updateTask} submitTask={submitTask}
        submit={submit} disabled={busy || view.phase === 'ended'} now={now}
        chatOpen={chatOpen} menuOpen={menu !== null} noteOpen={noteSeat !== null}
        deliveries={deliveries} outcomes={visibleOutcomes} turn={turn} dismissDelivery={() => setDeliveryIds([])}
        taskCollapsed={taskCollapsed} collapseTask={collapseTask} expandTask={expandTask} openTurn={openTurn}
        taskCardRef={taskCardRef} taskTabRef={taskTabRef} />
    </>}
    <div className="v4m-toast" role="status" style={{ display: toast || link !== 'online' ? 'block' : 'none' }}>
      {toast || (link === 'retrying' ? '正在重连房间…' : link === 'connecting' ? '正在连接房间…' : '')}
    </div>
    {problem && <div className="entry-alert error" role="alert">{problem}</div>}
  </>
}

function LobbyScreen({ view, submit, busy, isHost, catalogs, onHome, hostSetup, onConfigured }: {
  view: TableView
  submit: (action: TableAction) => Promise<SubmitResult>
  busy: boolean
  isHost: boolean
  catalogs: Catalogs
  onHome: () => void
  hostSetup: RoomSetup | null
  onConfigured: (setup: RoomSetup) => void
}) {
  const seat = view.access?.seat ?? (view.viewer > 0 ? view.viewer : null)
  const me = view.members.find(member => member.seat === seat)
  const ready = me?.ready ?? false
  const canStart = view.access?.canStart ?? isHost
  const canReady = (view.access?.canReady ?? (seat !== null)) && (me?.ready !== true || seat !== view.host)
  const [localSetup, setLocalSetup] = useState<RoomSetup | null>(hostSetup ?? (view.setup ? { scriptId: view.setup.scriptId, playerCount: view.setup.playerCount, aiSeats: view.setup.aiSeats } : null))
  const scripts = catalogs.scripts.filter(script => script.available)
  const script = scripts.find(item => item.id === localSetup?.scriptId) ?? scripts[0]
  useEffect(() => { if (view.setup) setLocalSetup({ scriptId: view.setup.scriptId, playerCount: view.setup.playerCount, aiSeats: view.setup.aiSeats }) }, [view.setup?.scriptId, view.setup?.playerCount, view.setup?.aiSeats.join(',')])
  async function applySetup() {
    if (!script) return
    const setup = localSetup ?? { scriptId: script.id, playerCount: script.availableCounts[0] ?? 8, aiSeats: [] }
    onConfigured(setup)
  }
  function update(patch: Partial<RoomSetup>) {
    if (!script) return
    setLocalSetup({ scriptId: script.id, playerCount: localSetup?.playerCount ?? script.availableCounts[0] ?? 8, aiSeats: localSetup?.aiSeats ?? [], ...patch })
  }
  return <div className="lobby-layer">
    <section className="setup lobby-card" aria-label="等候开局">
      <div className="setup-crest" aria-hidden="true"><svg viewBox="0 0 64 64" fill="none" stroke="#c7a56d" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M32 7l5.5 12.5L50 21l-9.5 8.5L43 43l-11-6.5L21 43l2.5-13.5L14 21l12.5-1.5z"/><circle cx="32" cy="30" r="4.5"/><path d="M16 53h32M22 58h20"/></svg></div>
      <div className="entry-title">{script?.name ?? view.setup?.scriptName ?? view.title}</div>
      <p className="lobby-status">{seat !== null ? `你在 ${seat} 号位` : isHost ? '房主未入席，只管理开桌与席位。' : '旁观中，不占席位。'} · 房间号 {view.roomId}</p>
      {view.phase === 'lobby' && view.members.length > 0 && <div className="lobby-seats">{view.members.map(member => <span className="v4m-mtag" key={member.seat}>{member.seat} 号 {member.name}{member.seat === view.host ? ' · 房主' : ''}{member.controller === 'ai' ? ' · AI' : ''}{member.ready ? ' · 已准备' : ' · 待准备'}</span>)}</div>}
      {isHost && <div className="lobby-config">
        {!catalogs.loading && !catalogs.available && <p className="entry-note">服务端未提供剧本目录，暂时不能调整开桌设置。</p>}
        {script && <>
          <div className="field"><label htmlFor="lobby-script">剧本</label><select id="lobby-script" value={script.id} onChange={event => {
            const next = scripts.find(s => s.id === event.target.value); if (next) update({ scriptId: next.id, playerCount: next.availableCounts[0] ?? 8, aiSeats: [] })
          }}>{scripts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
          <div className="field"><label htmlFor="lobby-count">人数</label><select id="lobby-count" value={localSetup?.playerCount ?? script.availableCounts[0] ?? 8} onChange={event => { const count = Number(event.target.value); update({ playerCount: count, aiSeats: (localSetup?.aiSeats ?? []).filter(seatId => seatId <= count) }) }}>
            {script.availableCounts.map(count => <option key={count} value={count}>{count}</option>)}</select></div>
          <div className="field"><label htmlFor="lobby-ai">AI 人数</label>
            <div className="stepper">
              <button type="button" className="step-btn" aria-label="减少 AI 人数" disabled={(localSetup?.aiSeats.length ?? 0) <= 0} onClick={() => {
                const count = (localSetup?.aiSeats.length ?? 0) - 1
                const seats = Array.from({ length: count }, (_, index) => (localSetup?.playerCount ?? script.availableCounts[0] ?? 8) - index).sort((a, b) => a - b)
                update({ aiSeats: seats })
              }}>−</button>
              <span className="step-val" id="lobby-ai">{localSetup?.aiSeats.length ?? 0}</span>
              <button type="button" className="step-btn" aria-label="增加 AI 人数" disabled={(localSetup?.aiSeats.length ?? 0) >= (localSetup?.playerCount ?? script.availableCounts[0] ?? 8) - (view.setup?.hostSeated ? 1 : 0)} onClick={() => {
                const max = (localSetup?.playerCount ?? script.availableCounts[0] ?? 8) - (view.setup?.hostSeated ? 1 : 0)
                const current = localSetup?.aiSeats ?? []
                if (current.length >= max) return
                const count = current.length + 1
                const seats = Array.from({ length: count }, (_, index) => (localSetup?.playerCount ?? script.availableCounts[0] ?? 8) - index).sort((a, b) => a - b)
                update({ aiSeats: seats })
              }}>+</button>
            </div></div>
          <button type="button" className="np-clear" disabled={busy} onClick={() => void applySetup()}>保存开桌设置</button>
        </>}
      </div>}
      <div className="lobby-actions">
        {canReady && <button type="button" className="start-btn" disabled={busy} onClick={() => void submit({ type: 'room.ready', ready: !ready })}>{ready ? '取消准备' : '准备'}</button>}
        {canStart && <button type="button" className="start-btn" disabled={busy || !view.members.every(member => member.controller === 'ai' || member.ready) || (view.members.length !== (view.setup?.playerCount ?? view.members.length))} onClick={() => void submit({ type: 'room.start' })}>开始对局</button>}
      </div>
      <button type="button" className="np-clear lobby-home" onClick={onHome}>返回大厅</button>
    </section>
  </div>
}

export function App() {
  const [roomId, setRoomId] = useState(() => {
    const match = window.location.pathname.match(/^\/room\/([0-9a-f]{6})\/?$/i)
    return match?.[1]?.toUpperCase() ?? ''
  })
  const [catalogs, setCatalogs] = useState<Catalogs>({ loading: true, available: false, scripts: [], problem: '' })
  const [roomEpoch, setRoomEpoch] = useState(0)
  useEffect(() => {
    let alive = true
    void loadScripts().then(result => { if (alive) setCatalogs({ loading: false, available: result.available, scripts: [...result.scripts], problem: '' }) })
      .catch(error => { if (alive) setCatalogs({ loading: false, available: false, scripts: [], problem: error instanceof Error ? error.message : '剧本目录读取失败。' }) })
    return () => { alive = false }
  }, [])
  useEffect(() => {
    const pop = () => { const match = window.location.pathname.match(/^\/room\/([0-9a-f]{6})\/?$/i); setRoomId(match?.[1]?.toUpperCase() ?? '') }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [])
  function navigate(id: string) {
    const path = id ? `/room/${encodeURIComponent(id)}` : '/'
    if (path !== window.location.pathname) window.history.pushState(null, '', path)
    setRoomId(id)
    if (id) setRoomEpoch(value => value + 1)
  }
  const room = roomId ? <RoomView key={`${roomId}-${roomEpoch}`} roomId={roomId} catalogs={catalogs} navigate={navigate} /> : <Entry roomId="" catalogs={catalogs} onJoin={navigate} onCreated={navigate} />
  return <div id="app">
    <div className="scene" aria-hidden="true" dangerouslySetInnerHTML={{ __html: sceneSvg }} />
    <div className="veil" aria-hidden="true" />
    {!roomId && room}
    {roomId && room}
    <span style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden' }} dangerouslySetInnerHTML={{ __html: defsSvg }} />
  </div>
}

function RoomView({ roomId, catalogs, navigate }: { roomId: string; catalogs: Catalogs; navigate: (id: string) => void }) {
  const { view, link, problem } = useRoom(roomId)
  if (link === 'unavailable') return <Entry roomId={roomId} catalogs={catalogs} onJoin={navigate} onCreated={navigate} />
  if (!view) return <div className="entry-layer"><div className="entry-card"><div className="entry-title">房间 {roomId}</div><p className="entry-note" role="status">{link === 'retrying' ? '暂未连上房间，正在重试。' : '正在连接房间…'}</p><button type="button" className="np-clear" onClick={() => navigate('')}>返回大厅</button>{problem && <p className="error-note">{problem}</p>}</div></div>
  return <TableScreen key={`${view.access ? view.access.seat : view.viewer}:${view.epoch}`} view={view} link={link} problem={problem} catalogs={catalogs} onHome={() => navigate('')} />
}
