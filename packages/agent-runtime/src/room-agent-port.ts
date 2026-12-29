import type { Receipt } from '../../contracts/src/index.ts'
import type { RuleCommand, RuleView, RuleViewer } from '../../contracts/src/rules.ts'
import type { AdjudicatorMaterials, SeatMaterials } from '../../contracts/src/materials.ts'
import type { AgentConversationCommand, AgentConversationOpportunity, DayStatus, NoSubmissionCommand, TableEvent, TableView } from '../../contracts/src/table.ts'

export interface AgentRoomSnapshot {
  rule: RuleView
  messages: readonly TableEvent[]
  conversation?: AgentConversationOpportunity
  /** 当前白天的公开进度；只来自服务端公开投影。 */
  day?: DayStatus
  /** 服务端为本职责组装的本桌公开规则、感知身份或当次裁定材料。 */
  materials?: SeatMaterials | AdjudicatorMaterials
}

export interface RoomAgentPort {
  readonly roomId?: string
  readonly viewer: RuleViewer
  read(signal?: AbortSignal): Promise<AgentRoomSnapshot | null>
  submit(command: RuleCommand, signal?: AbortSignal): Promise<Receipt>
  submitConversation?(command: AgentConversationCommand, signal?: AbortSignal): Promise<Receipt>
  /** 模型重试耗尽后报告本窗口未提交，由服务端按窗口规则超时推进；不等于主动跳过。 */
  failDecision?(command: NoSubmissionCommand, signal?: AbortSignal): Promise<Receipt>
}

interface RoomAgentPortOptions {
  baseUrl: string
  roomId: string
  viewer: RuleViewer
  token: string
}

class RoomRequestError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`房间请求失败，HTTP ${status}`)
    this.status = status
  }
}

function localRoomUrl(baseUrl: string): URL {
  const url = new URL(baseUrl)
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('BOTC_ROOM_URL 需为本机房间服务地址')
  }
  return url
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(5000)
  return signal ? AbortSignal.any([timeout, signal]) : timeout
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown
  } catch {
    throw new Error('房间返回的响应无法解析')
  }
}

/** 角色和房间在可信进程初始化时绑定，模型输出不参与授权。 */
export function createRoomAgentPort({ baseUrl, roomId, viewer, token }: RoomAgentPortOptions): RoomAgentPort {
  const base = localRoomUrl(baseUrl)
  if (!/^[0-9A-F]{6}$/.test(roomId)) throw new Error('房间号需为六位大写十六进制字符')
  if (viewer !== 'moderator' && (!Number.isSafeInteger(viewer) || viewer < 1)) throw new Error('玩家席位需为正整数')
  if (!token.trim()) throw new Error('缺少本机房间令牌')
  const role = viewer === 'moderator' ? 'adjudicator' : `player-agents/${viewer}`
  const path = new URL(`/internal/rooms/${roomId}/${role}/`, base)
  const authorization = `Bearer ${token}`

  async function submit(endpoint: string, command: RuleCommand | AgentConversationCommand | NoSubmissionCommand, signal?: AbortSignal) {
    const headers = { Authorization: authorization, 'Content-Type': 'application/json' }
    const body = JSON.stringify(command)
    async function send(): Promise<Receipt> {
      const response = await fetch(new URL(endpoint, path), {
        method: 'POST', headers, body, redirect: 'error', signal: requestSignal(signal),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new RoomRequestError(response.status)
      }
      const receipt = await readJson(response) as Receipt
      if (!receipt || receipt.requestId !== command.requestId ||
          (receipt.ok === true ? typeof receipt.replayed !== 'boolean'
            : receipt.ok !== false || typeof receipt.code !== 'string')) {
        throw new Error('房间没有返回有效回执')
      }
      return receipt
    }
    try {
      return await send()
    } catch (error) {
      if (signal?.aborted || (error instanceof RoomRequestError && error.status < 500)) throw error
      // 连接中断时，原命令可能已经生效。第二次发送保留原请求 ID 和请求体。
      return send()
    }
  }

  return {
    roomId, viewer,
    async read(signal) {
      const response = await fetch(new URL('view', path), {
        headers: { Authorization: authorization },
        redirect: 'error',
        signal: requestSignal(signal),
      })
      if (response.status === 409) {
        const body = await readJson(response) as { code?: string }
        if (body?.code === 'ROOM_NOT_STARTED') return null
        throw new RoomRequestError(response.status)
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new RoomRequestError(response.status)
      }
      const data = await readJson(response) as RuleView | TableView
      if (!data || typeof data !== 'object') throw new Error('房间返回了未经绑定的视图')
      const table = 'rule' in data ? data : undefined
      const rule = table ? table.rule : data as RuleView
      if ((table ? viewer === 'moderator' || table.viewer !== viewer || table.roomId !== roomId : viewer !== 'moderator') ||
          !rule || rule.viewer !== viewer || !Number.isSafeInteger(rule.epoch) ||
          rule.epoch < 0 || !Array.isArray(rule.windows) || !Array.isArray(rule.events) ||
          (viewer !== 'moderator' && Object.hasOwn(rule, 'grimoire'))) {
        throw new Error('房间返回了未经绑定的视图')
      }
      const materials = table ? table.materials : rule.materials
      return {
        rule, messages: table?.events ?? [],
        ...(table?.agentConversation ? { conversation: table.agentConversation } : {}),
        ...(table?.day ? { day: table.day } : {}),
        ...(materials ? { materials } : {}),
      }
    },
    submit: (command, signal) => submit('commands', command, signal),
    ...(viewer !== 'moderator' ? {
      submitConversation: (command: AgentConversationCommand, signal?: AbortSignal) =>
        submit('social-commands', command, signal),
      failDecision: (command, signal) => submit('decision-failed', command, signal),
    } : {}),
  }
}

export function loadRoomAgentPort(env: NodeJS.ProcessEnv, roomId: string, viewer: RuleViewer): RoomAgentPort {
  const key = viewer === 'moderator' ? 'BOTC_ADJUDICATOR_TOKEN' : 'BOTC_PLAYER_AGENT_TOKEN'
  const token = env[key]
  if (!token?.trim()) throw new Error(`缺少 ${key}`)
  return createRoomAgentPort({ baseUrl: env.BOTC_ROOM_URL ?? 'http://127.0.0.1:3000', roomId, viewer, token })
}
