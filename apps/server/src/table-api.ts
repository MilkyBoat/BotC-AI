import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { RuleCommand, RuleView } from '../../../packages/contracts/src/rules.ts'
import type { ConfigureTableCommand, PublicHostCommand, PublicHostView, TableView } from '../../../packages/contracts/src/table.ts'
import { parsePublicHostCommand, parseTableCommand } from '../../../packages/contracts/src/table.ts'
import { publicHostStageFingerprint } from '../../../packages/contracts/src/public-host-stage.ts'
import { TableRoom } from '../../../packages/room/src/table.ts'
import type { TableProfile } from '../../../packages/room/src/table.ts'
import { parseCreateRoomRequest, parseJoinRoomRequest } from '../../../packages/contracts/src/table.ts'
import type { ScriptRegistry } from './script-registry.ts'
import type { DeveloperRoomView } from '../../../packages/contracts/src/developer.ts'
import { writeDeveloperExport } from './developer-export.ts'
import type { DeveloperRooms } from './developer-room.ts'

interface AiSeat {
  wake(): void
  stop(): void
}

interface AiSeatInput {
  roomId: string
  seat: number
  now(): number
  view(): RuleView | null
  tableView(): TableView | null
  submit(command: RuleCommand): Receipt
}

interface ApiOptions {
  profile: TableProfile
  /** 可选剧本目录：配置后允许建房时选择剧本和人数、按需重建每桌 profile。 */
  scripts?: ScriptRegistry | undefined
  adjudicatorToken?: string | undefined
  playerAgentToken?: string | undefined
  publicHostToken?: string | undefined
  publicHostWriteToken?: string | undefined
  developer?: DeveloperRooms
  /** 仅本机测试/显式配置：开发者归档目录；默认 ~/code/.botc-archive。 */
  developerArchiveRoot?: string
  now?(): number
  schedule?(run: () => void, delay: number): () => void
  attachAi?(seat: AiSeatInput): AiSeat
  onRoomStarted?(roomId: string, aiSeats: readonly number[]): void
  onRoomEnded?(roomId: string): void
}

type SessionTarget = { kind: 'seat'; seat: number } | { kind: 'host' } | { kind: 'spectator'; spectatorId: string }
interface RoomEntry {
  room: TableRoom
  sessions: Map<string, SessionTarget>
  hostAccepted: Map<string, string>
  sockets: Map<WebSocket, { target: SessionTarget; last: string | null }>
  ai: AiSeat[]
  cancelTick: (() => void) | null
  alarmAt: number | null
  changed: boolean
  endedReported: boolean
  awaitingTerminalReceipt?: true
}

class RequestFailure extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const bodyLimit = 16_384
const cookieName = 'table_session'

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(body))
}

function pathOf(request: IncomingMessage) {
  return new URL(request.url ?? '/', 'http://localhost').pathname
}

function sameOrigin(request: IncomingMessage): boolean {
  if (request.headers.origin === undefined) return true
  return request.headers.origin === `http://${request.headers.host}` ||
    request.headers.origin === `https://${request.headers.host}`
}

function isLoopback(request: IncomingMessage) {
  const address = request.socket.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function requireLocalAgent(request: IncomingMessage, expected: Buffer | null, missing: RequestFailure) {
  if (!expected || !isLoopback(request)) {
    throw new RequestFailure(404, 'NOT_FOUND', '未找到接口')
  }
  const authorization = Buffer.from(request.headers.authorization ?? '')
  if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) throw missing
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
    throw new RequestFailure(415, 'JSON_REQUIRED', '请使用 JSON 提交')
  }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length
    if (bytes > bodyLimit) {
      request.resume()
      throw new RequestFailure(413, 'BODY_TOO_LARGE', '提交内容太大')
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new RequestFailure(400, 'INVALID_JSON', '无法读取提交的 JSON')
  }
}

function readName(value: unknown): string {
  if (typeof value === 'object' && value !== null && Object.keys(value).length === 1 && 'name' in value &&
      typeof value.name === 'string' && value.name.trim() && value.name.length <= 24) return value.name.trim()
  throw new RequestFailure(400, 'INVALID_NAME', '昵称需要 1 到 24 个字符')
}

function defaultSchedule(run: () => void, delay: number) {
  const timer = setTimeout(run, delay)
  return () => clearTimeout(timer)
}

function isRecordRequest(value: unknown): value is { requestId: string } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'requestId' in value && typeof value.requestId === 'string'
}

function isConfigureAction(value: unknown): boolean {
  return isRecordRequest(value) && 'action' in value && typeof value.action === 'object' && value.action !== null && (value.action as { type?: unknown }).type === 'room.configure'
}

function invalidate(requestId: string): Receipt {
  return { ok: false, code: 'INVALID_ACTOR', requestId }
}

function sameAuthorization(request: IncomingMessage, expected: Buffer): boolean {
  const authorization = Buffer.from(request.headers.authorization ?? '')
  return authorization.length === expected.length && timingSafeEqual(authorization, expected)
}

function requireLocalAgentAny(request: IncomingMessage, expected: readonly Buffer[], missing: RequestFailure) {
  if (!expected.length || !isLoopback(request)) throw new RequestFailure(404, 'NOT_FOUND', '未找到接口')
  if (!expected.some(token => sameAuthorization(request, token))) throw missing
}

type LocalPublicHostCommand = PublicHostCommand & { stage: string }

function parseLocalPublicHostCommand(value: unknown): LocalPublicHostCommand | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (Object.keys(record).some(key => !['requestId', 'action', 'stage'].includes(key))) return null
  if (typeof record.stage !== 'string' || !record.stage.trim() || record.stage.length > 1024) return null
  const command = parsePublicHostCommand({ requestId: record.requestId, action: record.action })
  return command ? { ...command, stage: record.stage } : null
}

export function createTableApi({
  profile, scripts, adjudicatorToken, playerAgentToken, publicHostToken, publicHostWriteToken, developer, developerArchiveRoot,
  now = Date.now, schedule = defaultSchedule, attachAi, onRoomStarted, onRoomEnded,
}: ApiOptions) {
  if (playerAgentToken && playerAgentToken === adjudicatorToken) throw new Error('玩家和裁定凭据必须不同')
  if (publicHostToken && (publicHostToken === playerAgentToken || publicHostToken === adjudicatorToken)) {
    throw new Error('公开主持凭据必须独立')
  }
  if (publicHostWriteToken && (publicHostWriteToken === playerAgentToken || publicHostWriteToken === adjudicatorToken ||
      publicHostWriteToken === publicHostToken)) {
    throw new Error('公开主持凭据必须独立')
  }
  const rooms = new Map<string, RoomEntry>()
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 1024 })
  const adjudicatorAuthorization = adjudicatorToken ? Buffer.from(`Bearer ${adjudicatorToken}`) : null
  const playerAgentAuthorization = playerAgentToken ? Buffer.from(`Bearer ${playerAgentToken}`) : null
  const publicHostAuthorization = publicHostToken ? Buffer.from(`Bearer ${publicHostToken}`) : null
  const publicHostWriteAuthorization = publicHostWriteToken ? Buffer.from(`Bearer ${publicHostWriteToken}`) : null
  const publicHostReadAuthorizations: Buffer[] = []
  if (publicHostAuthorization) publicHostReadAuthorizations.push(publicHostAuthorization)
  if (publicHostWriteAuthorization) publicHostReadAuthorizations.push(publicHostWriteAuthorization)
  let closing = false

  function settle(entry: RoomEntry) {
    if (entry.awaitingTerminalReceipt || entry.endedReported || entry.room.phase !== 'ended') return
    entry.endedReported = true
    entry.cancelTick?.()
    entry.cancelTick = null
    entry.alarmAt = null
    for (const ai of entry.ai) ai.stop()
    entry.ai = []
    onRoomEnded?.(entry.room.id)
  }

  function viewFor(entry: RoomEntry, target: SessionTarget, time: number): TableView {
    return target.kind === 'seat' ? entry.room.view(target.seat, time)
      : target.kind === 'host' ? entry.room.hostView(time) : entry.room.spectatorView(target.spectatorId, time)
  }

  function roomActor(target: SessionTarget): import('../../../packages/contracts/src/table.ts').TableSessionActor {
    return target.kind === 'seat' ? { kind: 'seat', seat: target.seat } : { kind: target.kind }
  }

  function flush(entry: RoomEntry) {
    entry.changed = false
    if (closing) return
    const time = now()
    if (entry.room.tick(time)) {
      arm(entry)
      settle(entry)
    }
    for (const [socket, client] of entry.sockets) {
      if (socket.readyState !== WebSocket.OPEN) continue
      const payload = JSON.stringify(viewFor(entry, client.target, time))
      if (payload !== client.last) {
        client.last = payload
        socket.send(payload)
      }
    }
    for (const ai of entry.ai) ai.wake()
  }

  function publish(entry: RoomEntry) {
    if (entry.changed || closing) return
    entry.changed = true
    queueMicrotask(() => flush(entry))
  }

  function arm(entry: RoomEntry) {
    const deadline = entry.room.deadline
    if (deadline === entry.alarmAt) return
    entry.cancelTick?.()
    entry.alarmAt = deadline
    entry.cancelTick = deadline === null ? null : schedule(() => {
      entry.alarmAt = null
      entry.cancelTick = null
      advance(entry)
    }, Math.min(Math.max(0, deadline - now()), 2_147_483_647))
  }

  function advance(entry: RoomEntry, at = now()) {
    if (entry.room.tick(at)) publish(entry)
    settle(entry)
    arm(entry)
  }

  function attachPlayers(entry: RoomEntry) {
    if (!attachAi || playerAgentAuthorization) return
    const roomId = entry.room.id
    entry.ai = entry.room.aiSeats.map(seat => {
      const tableView = () => {
        if (closing) return null
        const at = now()
        advance(entry, at)
        return entry.room.view(seat, at)
      }
      return attachAi({
        roomId, seat, now, tableView,
        view: () => tableView()?.rule ?? null,
        submit(command) {
          if (closing) return invalidate(command.requestId)
          const at = now()
          advance(entry, at)
          const receipt = entry.room.aiCommand(seat, command, at)
          if (receipt.ok && !receipt.replayed) publish(entry)
          arm(entry)
          return receipt
        },
      })
    })
  }

  function session(entry: RoomEntry, request: IncomingMessage): SessionTarget | undefined {
    const match = /(?:^|;\s*)table_session=([0-9a-f]{64})(?=;|$)/.exec(request.headers.cookie ?? '')
    return match?.[1] ? entry.sessions.get(match[1]) : undefined
  }

  function createSession(response: ServerResponse, entry: RoomEntry, target: SessionTarget) {
    const token = randomBytes(32).toString('hex')
    entry.sessions.set(token, target)
    response.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/api/rooms/${entry.room.id}; HttpOnly; SameSite=Strict`)
    send(response, 201, { roomId: entry.room.id, ...(target.kind === 'spectator' ? { spectatorId: target.spectatorId } : {}), ...(target.kind === 'seat' ? { seat: target.seat } : {}) })
  }

  function createRoom(name: string, profileForRoom = profile, roomOptions: { hostName?: string; hostSeated?: boolean; humanSeats?: readonly number[]; aiSeats?: readonly number[]; setup?: import('../../../packages/contracts/src/table.ts').RoomSetupView } = {}) {
    let id: string
    do id = randomBytes(3).toString('hex').toUpperCase()
    while (rooms.has(id))
    const hostSeated = roomOptions.hostSeated ?? true
    const entry: RoomEntry = {
      room: new TableRoom(id, name, profileForRoom, Boolean(playerAgentAuthorization), { ...roomOptions, hostName: roomOptions.hostName ?? name, hostSeated }),
      sessions: new Map(), hostAccepted: new Map(),
      sockets: new Map(), ai: [], cancelTick: null, alarmAt: null, changed: false, endedReported: false,
    }
    rooms.set(id, entry)
    return entry
  }

  async function handleLocalAgent(
    request: IncomingMessage, response: ServerResponse, roomId: string, action: string, seat: number | null,
  ) {
    if (seat === null) {
      requireLocalAgent(request, adjudicatorAuthorization, new RequestFailure(401, 'ADJUDICATOR_REQUIRED', '需要本机裁定凭据'))
    } else {
      requireLocalAgent(request, playerAgentAuthorization, new RequestFailure(401, 'PLAYER_AGENT_REQUIRED', '需要本机玩家凭据'))
    }
    const entry = rooms.get(roomId)
    if (!entry) throw new RequestFailure(404, 'ROOM_NOT_FOUND', '未找到房间，请检查房号')
    if (seat !== null) {
      if (!entry.room.playing) throw new RequestFailure(409, 'ROOM_NOT_STARTED', '对局尚未开始')
      if (!entry.room.isAiSeat(seat)) throw new RequestFailure(403, 'AI_SEAT_REQUIRED', '只能访问 AI 席位')
    }
    if (action === 'view' && request.method === 'GET') {
      const at = now()
      advance(entry, at)
      const view = seat === null ? entry.room.adjudicatorView(at) : entry.room.aiView(seat, at)
      if (!view) throw new RequestFailure(409, 'ROOM_NOT_STARTED', '对局尚未开始')
      send(response, 200, view)
      return
    }
    if ((action === 'commands' || action === 'social-commands' || action === 'decision-failed') && request.method === 'POST') {
      if (action === 'social-commands' && seat === null) {
        throw new RequestFailure(404, 'NOT_FOUND', '未找到接口')
      }
      const input = await readJson(request)
      const at = now()
      advance(entry, at)
      const receipt = seat === null
        ? action === 'decision-failed' ? entry.room.adjudicatorDecisionFailed(input, at) : entry.room.adjudicatorCommand(input, at)
        : action === 'social-commands' ? entry.room.aiConversationCommand(seat, input, at)
        : action === 'decision-failed' ? entry.room.decisionFailed(seat, input, at)
        : entry.room.aiCommand(seat, input, at)
      if (receipt.ok && !receipt.replayed && entry.room.phase === 'ended' && !entry.endedReported && !entry.awaitingTerminalReceipt) {
        // 终局先写出本机回执，再回收 Worker；提前断线也必须收尾。
        entry.awaitingTerminalReceipt = true
        const retire = () => {
          response.off('finish', retire)
          response.off('close', retire)
          delete entry.awaitingTerminalReceipt
          settle(entry)
        }
        response.once('finish', retire)
        response.once('close', retire)
      }
      if (receipt.ok && !receipt.replayed) publish(entry)
      settle(entry)
      arm(entry)
      send(response, 200, receipt)
      return
    }
    throw new RequestFailure(405, 'METHOD_NOT_ALLOWED', '此操作不支持请求方法')
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (!sameOrigin(request)) throw new RequestFailure(403, 'CROSS_ORIGIN', '请从房间页面提交')
    const path = pathOf(request)
    const developerRoute = /^\/api\/developer\/rooms\/([0-9A-F]{6})(\/end|\/export)?$/.exec(path)
    if (developerRoute) {
      if (!developer || !isLoopback(request) || !/^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(request.headers.host ?? '')) {
        throw new RequestFailure(404, 'NOT_FOUND', '本机服务未开放开发者接口')
      }
      const end = developerRoute[2] === '/end'
      const exporting = developerRoute[2] === '/export'
      if (request.method !== (end || exporting ? 'POST' : 'GET')) throw new RequestFailure(405, 'METHOD_NOT_ALLOWED', '此操作不支持请求方法')
      const roomId = developerRoute[1]!
      const entry = rooms.get(roomId)
      if (!entry) throw new RequestFailure(404, 'ROOM_NOT_FOUND', '未找到房间，请检查房号')
      if (exporting) {
        const observation = developer.get(roomId)
        const exported = await writeDeveloperExport({
          roomId, title: entry.room.title, phase: entry.room.phase, capturedAt: now(),
          roleNames: entry.room.roleNames ?? {}, members: entry.room.developerMembers(),
          worker: observation?.worker ?? 'waiting', agents: observation?.agents ?? [],
          grimoire: entry.room.developerGrimoire(), roomEvents: entry.room.developerEvents(),
          ruleEvents: entry.room.developerRuleEvents(), modelUsage: observation?.modelUsage ?? [],
          ...(developerArchiveRoot ? { archiveRoot: developerArchiveRoot } : {}),
        })
        send(response, 200, exported)
        return
      }
      if (end) {
        const alreadyEnded = entry.room.phase === 'ended'
        if (!entry.room.forceEnd(now())) throw new RequestFailure(409, 'ROOM_NOT_ACTIVE', '只能结束正在进行的对局')
        if (!alreadyEnded) {
          arm(entry)
          for (const ai of entry.ai) ai.stop()
          entry.ai = []
          onRoomEnded?.(roomId)
          publish(entry)
        }
        send(response, 200, { phase: 'ended' })
        return
      }
      const observation = developer.get(roomId)
      const actor = new URL(request.url ?? '/', 'http://localhost').searchParams.get('actor') ?? 'moderator'
      send(response, 200, {
        roomId, title: entry.room.title, capturedAt: now(), worker: observation?.worker ?? 'waiting',
        // 是否结束只看房间/引擎的权威终局，不把“暂无截止”当成已结束：等待 AI、裁定或提名交接都可能是暂时没有截止。
        phase: entry.room.phase,
        ...(entry.room.roleNames ? { roleNames: entry.room.roleNames } : {}),
        agents: observation?.agents.map(agent => ({
          ...agent, events: String(agent.actor) === actor ? agent.events : [],
          active: agent.events.findLast(event => event.event === 'decision_started' || event.event === 'decision_ended')?.event === 'decision_started',
        })) ?? [],
        members: entry.room.developerMembers(),
        grimoire: entry.room.developerGrimoire(),
        roomEvents: entry.room.developerEvents(),
        ruleEvents: entry.room.developerRuleEvents(),
      } satisfies DeveloperRoomView)
      return
    }
    const publicHostRoute = /^\/internal\/rooms\/([0-9A-F]{6})\/public-host\/(view|commands)$/.exec(path)
    if (publicHostRoute) {
      if (publicHostRoute[2] === 'view') {
        requireLocalAgentAny(request, publicHostReadAuthorizations,
          new RequestFailure(401, 'PUBLIC_HOST_REQUIRED', '需要本机公开主持凭据'))
      } else {
        requireLocalAgent(request, publicHostWriteAuthorization,
          new RequestFailure(401, 'PUBLIC_HOST_WRITE_REQUIRED', '需要本机公开主持写凭据'))
      }
      const entry = rooms.get(publicHostRoute[1]!)
      if (!entry) throw new RequestFailure(404, 'ROOM_NOT_FOUND', '未找到房间，请检查房号')
      if (publicHostRoute[2] === 'view') {
        if (request.method !== 'GET') throw new RequestFailure(405, 'METHOD_NOT_ALLOWED', '公开视图只允许读取')
        const at = now()
        advance(entry, at)
        send(response, 200, entry.room.publicHostView(at))
        return
      }
      if (request.method !== 'POST') throw new RequestFailure(405, 'METHOD_NOT_ALLOWED', '公开发言需要使用 POST')
      const input = await readJson(request)
      const command = parseLocalPublicHostCommand(input)
      if (!command) throw new RequestFailure(400, 'INVALID_COMMAND', '公开发言命令无效')
      const at = now()
      advance(entry, at)
      const payload = JSON.stringify({ stage: command.stage, action: command.action })
      const previous = entry.hostAccepted.get(command.requestId)
      if (previous !== undefined) {
        if (previous !== payload) throw new RequestFailure(409, 'REQUEST_CONFLICT', '同一发言请求标识不能改写内容')
        send(response, 200, { ok: true, requestId: command.requestId, replayed: true })
        return
      }
      const current = entry.room.publicHostView(at)
      const fingerprint = publicHostStageFingerprint(current)
      if (!fingerprint) {
        send(response, 409, { ok: false, requestId: command.requestId, code: 'NOT_ALLOWED' })
        return
      }
      if (command.stage !== fingerprint) {
        send(response, 409, { ok: false, requestId: command.requestId, code: 'STALE_STAGE' })
        return
      }
      const accepted = entry.room.publishHostSpeech(command.action.text, at)
      if (accepted) {
        entry.hostAccepted.set(command.requestId, payload)
        publish(entry)
      }
      send(response, accepted ? 200 : 409, accepted
        ? { ok: true, requestId: command.requestId, replayed: false }
        : { ok: false, requestId: command.requestId, code: 'NOT_ALLOWED' })
      return
    }
    const adjudicatorRoute = /^\/internal\/rooms\/([0-9A-F]{6})\/adjudicator\/(view|commands|decision-failed)$/.exec(path)
    if (adjudicatorRoute) {
      await handleLocalAgent(request, response, adjudicatorRoute[1]!, adjudicatorRoute[2]!, null)
      return
    }
    const playerAgentRoute = /^\/internal\/rooms\/([0-9A-F]{6})\/player-agents\/([1-9][0-9]*)\/(view|commands|social-commands|decision-failed)$/.exec(path)
    if (playerAgentRoute) {
      await handleLocalAgent(request, response, playerAgentRoute[1]!, playerAgentRoute[3]!, Number(playerAgentRoute[2]))
      return
    }
    if (request.method === 'GET' && path === '/api/scripts') {
      if (!scripts) throw new RequestFailure(404, 'NOT_FOUND', '当前服务未配置剧本目录')
      send(response, 200, { scripts: scripts.entries })
      return
    }
    if (request.method === 'POST' && path === '/api/rooms') {
      const raw = await readJson(request)
      if (!scripts) {
        if (Object.keys(raw as object).some(key => !['name'].includes(key))) throw new RequestFailure(400, 'INVALID_COMMAND', '当前服务未配置剧本目录')
        const entry = createRoom(readName(raw))
        createSession(response, entry, { kind: 'seat', seat: entry.room.host })
        return
      }
      const parsed = parseCreateRoomRequest(raw)
      if (!parsed) throw new RequestFailure(400, 'INVALID_COMMAND', '创建房间参数无效')
      const hostSeated = parsed.hostSeated ?? true
      // 保持现有本机启动方式：只填昵称时沿用启动时绑定的剧本、人数与抽签 profile。
      if (parsed.setup === undefined && hostSeated) {
        const entry = createRoom(parsed.name)
        createSession(response, entry, { kind: 'seat', seat: entry.room.host })
        return
      }
      const setup = parsed.setup ?? {
        scriptId: scripts.defaultScriptId, playerCount: scripts.defaultPlayerCount,
        aiSeats: Array.from({ length: Math.max(0, scripts.defaultPlayerCount - (hostSeated ? 1 : 0)) },
          (_, index) => index + (hostSeated ? 2 : 1)),
      }
      let selection
      try { selection = await scripts.profileFor(setup.scriptId, setup.playerCount, hostSeated, setup.aiSeats) }
      catch (error) { throw new RequestFailure(400, 'INVALID_SETUP', error instanceof Error ? error.message : String(error)) }
      const entry = createRoom(parsed.name, selection.profile, {
        hostName: parsed.name, hostSeated, humanSeats: selection.humanSeats,
        aiSeats: selection.aiSeats, setup: selection.setup,
      })
      createSession(response, entry, hostSeated ? { kind: 'seat', seat: 1 } : { kind: 'host' })
      return
    }

    const route = /^\/api\/rooms\/([0-9A-F]{6})\/(view|join|commands)$/.exec(path)
    const entry = route?.[1] ? rooms.get(route[1]) : undefined
    if (!entry) throw new RequestFailure(404, 'ROOM_NOT_FOUND', '未找到房间，请检查房号')
    const action = route?.[2]
    if (action === 'join' && request.method === 'POST') {
      const raw = await readJson(request)
      const parsed = scripts ? parseJoinRoomRequest(raw) : readName(raw) ? { name: readName(raw) } : null
      if (!parsed) throw new RequestFailure(400, 'INVALID_NAME', '昵称需要 1 到 24 个字符')
      if (session(entry, request) !== undefined) {
        send(response, 200, { roomId: entry.room.id })
        return
      }
      if (parsed.role === 'spectator') {
        const spectatorId = entry.room.joinSpectator(parsed.name)
        if (!spectatorId) throw new RequestFailure(400, 'INVALID_NAME', '昵称需要 1 到 24 个字符')
        createSession(response, entry, { kind: 'spectator', spectatorId })
        publish(entry)
        return
      }
      if (entry.room.playing) throw new RequestFailure(409, 'ROOM_STARTED', '对局已经开始')
      const seat = entry.room.join(parsed.name)
      if (seat === null) throw new RequestFailure(409, 'ROOM_FULL', '房间已满')
      createSession(response, entry, { kind: 'seat', seat })
      publish(entry)
      return
    }

    const target = session(entry, request)
    if (target === undefined) throw new RequestFailure(401, 'SESSION_REQUIRED', '请先加入此房间')
    if (action === 'view' && request.method === 'GET') {
      const at = now()
      advance(entry, at)
      send(response, 200, viewFor(entry, target, at))
      return
    }
    if (action === 'commands' && request.method === 'POST') {
      const input = await readJson(request)
      const at = now()
      advance(entry, at)
      const playing = entry.room.playing
      let receipt: Receipt = { ok: false, code: 'INVALID_COMMAND', requestId: isRecordRequest(input) ? input.requestId : '' }
      const configureLike = isConfigureAction(input)
      const parsed = parseTableCommand(input)
      if (configureLike) {
        if (!parsed || parsed.action.type !== 'room.configure') receipt = { ok: false, code: 'INVALID_COMMAND', requestId: parsed?.requestId ?? (isRecordRequest(input) ? input.requestId : '') }
        else if (!scripts) receipt = { ok: false, code: 'INVALID_COMMAND', requestId: parsed.requestId }
        else {
          receipt = await entry.room.configure(roomActor(target), parsed as ConfigureTableCommand, async setup => {
            try {
              const selection = await scripts.profileFor(setup.scriptId, setup.playerCount,
                entry.room.hostSeated, setup.aiSeats)
              return { profile: selection.profile, setup: selection.setup, hostSeated: selection.hostSeated,
                humanSeats: selection.humanSeats, aiSeats: selection.aiSeats }
            } catch {
              return null
            }
          }, at)
        }
      } else receipt = entry.room.dispatch(roomActor(target), input, at)
      if (!playing && entry.room.playing) {
        attachPlayers(entry)
        onRoomStarted?.(entry.room.id, entry.room.aiSeats)
      }
      if (receipt.ok && !receipt.replayed) publish(entry)
      settle(entry)
      arm(entry)
      send(response, 200, receipt)
      return
    }
    throw new RequestFailure(405, 'METHOD_NOT_ALLOWED', '此操作不支持请求方法')
  }

  /** 本机试局入口：由服务端创建房间并把全部席位交给已配置的外部 AI。 */
  function startAllAiRoom(name = '全 AI 试局'): string {
    const entry = createRoom(name)
    if (!entry.room.startAllAi(now())) throw new Error('规则未允许全 AI 开局')
    arm(entry)
    onRoomStarted?.(entry.room.id, entry.room.aiSeats)
    publish(entry)
    return entry.room.id
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.writableEnded) return
      if (error instanceof RequestFailure) send(response, error.status, { code: error.code, message: error.message })
      else send(response, 500, { code: 'INTERNAL_ERROR', message: '房间暂时无法完成操作' })
    })
  })

  server.on('upgrade', (request, socket, head) => {
    const id = /^\/api\/rooms\/([0-9A-F]{6})\/stream$/.exec(pathOf(request))?.[1]
    const entry = id ? rooms.get(id) : undefined
    const target = entry ? session(entry, request) : undefined
    if (!entry || target === undefined || !sameOrigin(request) || closing) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    websocket.handleUpgrade(request, socket, head, client => {
      const at = now()
      advance(entry, at)
      const initial = JSON.stringify(viewFor(entry, target, at))
      entry.sockets.set(client, { target, last: initial })
      client.on('close', () => { entry.sockets.delete(client) })
      client.on('error', () => { client.terminate() })
      client.send(initial)
    })
  })

  function close() {
    if (closing) return
    closing = true
    for (const entry of rooms.values()) {
      entry.cancelTick?.()
      for (const ai of entry.ai) ai.stop()
      for (const socket of entry.sockets.keys()) socket.terminate()
    }
    websocket.close()
    server.close()
  }

  return { server, close, startAllAiRoom }
}
