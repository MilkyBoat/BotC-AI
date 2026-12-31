/** 只读取房间已授权给玩家席位的公开元数据，用于按人数选择讨论引导倾向。 */

function localRoomUrl(baseUrl: string | undefined): URL {
  const url = new URL(baseUrl?.trim() || 'http://127.0.0.1:3000')
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('BOTC_ROOM_URL 需为本机房间服务地址')
  }
  return url
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function playerCountOf(value: Record<string, unknown>): number | undefined {
  const setup = isRecord(value.setup) ? value.setup : undefined
  const count = setup?.playerCount ?? value.seatLimit
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 5 && count <= 15 ? count : undefined
}

/** 从本机玩家代理视图读取公开的座位总数；读取失败或瞬态未启动时返回 undefined，不阻塞 Worker 启动。 */
export async function readRoomPlayerCount(env: NodeJS.ProcessEnv, roomId: string, seat: number): Promise<number | undefined> {
  if (!/^[0-9A-F]{6}$/.test(roomId) || !Number.isSafeInteger(seat) || seat < 1) return undefined
  const base = localRoomUrl(env.BOTC_ROOM_URL)
  const token = env.BOTC_PLAYER_AGENT_TOKEN?.trim()
  if (!token) throw new Error('缺少 BOTC_PLAYER_AGENT_TOKEN')
  const endpoint = new URL(`/internal/rooms/${roomId}/player-agents/${seat}/view`, base)
  try {
    const response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return undefined
    }
    const value = await response.json() as unknown
    if (!isRecord(value) || value.roomId !== roomId) return undefined
    return playerCountOf(value)
  } catch {
    // 房间可能刚好在切换或不可达；讨论引导是可选表达，不阻断正式 Worker 启动。
    return undefined
  }
}
