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

type Link = 'connecting' | 'online' | 'retrying' | 'unavailable'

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
      stream.onmessage = ({ data }: MessageEvent<string>) => {
        if (controller.signal.aborted) return
        setView(JSON.parse(data) as TableView)
        setLink('online')
      }
      stream.onclose = reconnect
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
