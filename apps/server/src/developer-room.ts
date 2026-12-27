import type { DeveloperAgent, DeveloperEvent, DeveloperRoomView } from '../../../packages/contracts/src/developer.ts'
import type { RuleViewer } from '../../../packages/contracts/src/rules.ts'

const agentEventLimit = 180

export interface DeveloperRoom {
  worker: DeveloperRoomView['worker']
  agents: DeveloperAgent[]
}

export function createDeveloperRooms() {
  const rooms = new Map<string, DeveloperRoom>()

  return {
    start(roomId: string, seats: readonly number[]) {
      const actors: RuleViewer[] = ['moderator', ...seats]
      rooms.set(roomId, { worker: 'waiting', agents: actors.map(actor => ({ actor, events: [], discarded: 0 })) })
    },
    status(roomId: string, worker: DeveloperRoom['worker']) {
      const room = rooms.get(roomId)
      if (room) room.worker = worker
    },
    record(roomId: string, message: unknown) {
      // IPC 只来自本进程为指定房间启动的 Worker，房间号由父进程绑定。
      if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'botc-developer' ||
          !('event' in message) || !message.event || typeof message.event !== 'object' || !('actor' in message.event)) return
      const event = message.event as DeveloperEvent
      const agent = rooms.get(roomId)?.agents.find(candidate => candidate.actor === event.actor)
      if (!agent) return
      agent.events.push(event)
      if (agent.events.length > agentEventLimit) {
        agent.events.shift()
        agent.discarded += 1
      }
    },
    get: (roomId: string) => rooms.get(roomId),
    close: () => rooms.clear(),
  }
}

export type DeveloperRooms = ReturnType<typeof createDeveloperRooms>
