import { createHash } from 'node:crypto'

export const discussionLeaderGuidance =
  '你说话可以带一点带动讨论的倾向：公聊明显重复或跑题时，帮大家归纳现在的分歧、还没答的问题和已有结论，请大家补充或表态；平时正常参与，不强行控场。只按本席已知信息发言，不多拿材料或发言机会，不限制别人，也不跳开质疑和推理。'

export interface DiscussionLeaderInput {
  /** 同一局稳定不变的房间标识，用作随机种子。 */
  roomId: string
  /** 本桌游玩席位总数；只有 10 人桌启用讨论引导倾向。 */
  playerCount: number
  /** 本桌由 AI 控制的席位。 */
  aiSeats: readonly number[]
}

/**
 * 每局根据房间标识稳定选出 1～2 个 AI 席位带讨论引导倾向。
 * 不读取角色、阵营或胜负，不依赖随机时钟；换进程重连仍得到同一组席位。
 */
export function selectDiscussionLeaders({ roomId, playerCount, aiSeats }: DiscussionLeaderInput): ReadonlySet<number> {
  if (playerCount !== 10 || !roomId.trim()) return new Set()
  const seats = [...new Set(aiSeats)]
    .filter(seat => Number.isSafeInteger(seat) && seat >= 1 && seat <= playerCount)
    .sort((a, b) => a - b)
  if (!seats.length) return new Set()
  const digest = createHash('sha256').update(`discussion-leaders:${roomId}:${playerCount}`).digest()
  const count = seats.length === 1 ? 1 : 1 + (digest[0]! % 2)
  let byteIndex = 1
  for (let index = seats.length - 1; index > 0; index--) {
    const swap = digest[byteIndex++]! % (index + 1)
    const current = seats[index]!
    seats[index] = seats[swap]!
    seats[swap] = current
  }
  return new Set(seats.slice(0, count))
}
