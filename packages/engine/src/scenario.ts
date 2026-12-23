import { seats } from '../../contracts/src/index.ts'
import type { Scenario, Seat } from '../../contracts/src/index.ts'

const factions: Scenario['factions'] = {
  1: 'guard', 2: 'disruptor', 3: 'guard', 4: 'guard', 5: 'disruptor', 6: 'guard',
}
const clues: Scenario['clues'] = {
  relay: '警报时备用继电器已接通。走廊铃记录到经过门口的脚步，无法证明谁曾进门。',
  delivery: '后门维修单上签名只证明领走过工具。可核对同一页的具体日期。',
}

// The order supplied by the room server maps authored roles to actual seats.
export function dealTideStation(order: readonly Seat[]): Scenario {
  if (order.length !== seats.length || !seats.every(seat => order.includes(seat))) {
    throw new Error('潮汐电台发牌需要六个不同席位')
  }
  const at = (role: Seat) => order[role - 1] as Seat
  const name = (role: Seat) => `${at(role)} 号`
  const story: Record<Seat, string> = {
    1: `警报响时，备用继电器已接上。你看见 ${name(2)} 和 ${name(4)} 都走过机房门口。`,
    2: `你和 ${name(5)} 共同换掉了报潮磁带。值班员只瞥见一人进入机房。可让对方把门口记录和进屋记录混在一起。`,
    3: '你整理了旧磁带，柜里少的是浅蓝色的那卷。谁签出过浅蓝磁带要问库房。',
    4: `你把浅蓝磁带借给了 ${name(2)}。你经过机房时没进去，只在走廊接了电话。`,
    5: `你和 ${name(2)} 共同换掉了报潮磁带。你签了一张后门的维修单，对方可能从维修时间查到你。`,
    6: `你见过后门维修单。警报前只有 ${name(5)} 签过名，另两张单是隔天的。`,
  }
  const mapRoles = <T>(values: Record<Seat, T>) =>
    Object.fromEntries(seats.map(role => [at(role), values[role]])) as Record<Seat, T>
  return { id: 'tide-station-v1', factions: mapRoles(factions), briefings: mapRoles(story), clues: { ...clues } }
}

// Deterministic setup for headless integration and QA.
export const tideStation = dealTideStation(seats)
