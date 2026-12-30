import { useEffect, useState } from 'react'
import type { TableView } from '../../../packages/contracts/src/table.ts'

export class RoomApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function roomPath(roomId: string) {
  return `/api/rooms/${encodeURIComponent(roomId)}`
}

export async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const options: RequestInit = {}
  if (signal) options.signal = signal
  if (body !== undefined) {
    options.method = 'POST'
    options.headers = { 'Content-Type': 'application/json' }
    options.body = JSON.stringify(body)
  }
  const response = await fetch(path, options)
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { message?: string } | null
    throw new RoomApiError(response.status, error?.message ?? '房间暂时无法响应，请稍后重试。')
  }
  return await response.json() as T
}

export type Link = 'connecting' | 'online' | 'retrying' | 'unavailable'

export function useRoom(roomId: string) {
  const [view, setView] = useState<TableView | null>(null)
  const [link, setLink] = useState<Link>('connecting')
  const [problem, setProblem] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    let stream: WebSocket | undefined
    let retry: number | undefined
    const path = roomPath(roomId)

    function reconnect() {
      if (controller.signal.aborted) return
      setLink('retrying')
      retry = window.setTimeout(() => void connect(), 1000)
    }

    async function connect() {
      try {
        const latest = await request<TableView>(`${path}/view`, undefined, controller.signal)
        if (controller.signal.aborted) return
        setView(latest)
        setProblem('')
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof RoomApiError && error.status < 500) {
          setLink('unavailable')
          setProblem(error.message)
          return
        }
        reconnect()
        return
      }

      const url = new URL(`${path}/stream`, window.location.href)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      stream = new WebSocket(url)
      stream.onopen = () => { if (!controller.signal.aborted) setLink('online') }
      stream.onmessage = ({ data }: MessageEvent<string>) => {
        if (controller.signal.aborted) return
        setView(JSON.parse(data) as TableView)
        setLink('online')
      }
      stream.onclose = reconnect
      stream.onerror = () => { stream?.close() }
    }

    void connect()
    return () => {
      controller.abort()
      window.clearTimeout(retry)
      stream?.close()
    }
  }, [roomId])

  return { view, link, problem }
}

/** 服务端若尚未提供剧本清单接口，返回不可用标志，由界面显示真实状态，不填充演示剧本。 */
export async function loadScripts(): Promise<{ available: boolean; scripts: import('../../../packages/contracts/src/catalog.ts').ScriptCatalogEntry[] }> {
  try {
    const result = await request<{ scripts?: import('../../../packages/contracts/src/catalog.ts').ScriptCatalogEntry[] }>('/api/scripts')
    return { available: true, scripts: result.scripts ?? [] }
  } catch (error) {
    if (error instanceof RoomApiError && error.status === 404) return { available: false, scripts: [] }
    throw error
  }
}

export async function createRoom(options: import('../../../packages/contracts/src/table.ts').CreateRoomRequest) {
  return await request<{ roomId: string }>('/api/rooms', options)
}

export async function joinRoom(roomId: string, requestBody: import('../../../packages/contracts/src/table.ts').JoinRoomRequest) {
  // 旧模式服务只接受 name；玩家是默认角色，省略它不影响目录模式。
  const body = requestBody.role === 'spectator' ? requestBody : { name: requestBody.name }
  return await request<{ roomId: string }>(`${roomPath(roomId)}/join`, body)
}
