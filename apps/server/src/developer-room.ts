import type {
  DeveloperActor, DeveloperAgent, DeveloperEvent, DeveloperRoomView, ModelUsageRecord,
} from '../../../packages/contracts/src/developer.ts'

export interface DeveloperRoom {
  worker: DeveloperRoomView['worker']
  agents: DeveloperAgent[]
  /** 仅当前本机服务进程内留存的本房间模型用量；不写回房间或玩家视图。 */
  modelUsage: ModelUsageRecord[]
}

export function createDeveloperRooms() {
  const rooms = new Map<string, DeveloperRoom>()
  const ensureAgent = (room: DeveloperRoom, actor: DeveloperActor) => {
    let agent = room.agents.find(candidate => candidate.actor === actor)
    if (!agent) {
      agent = { actor, events: [], discarded: 0 }
      room.agents.push(agent)
    }
    return agent
  }

  return {
    start(roomId: string, seats: readonly number[]) {
      const actors: DeveloperActor[] = ['moderator', ...seats]
      rooms.set(roomId, {
        worker: 'waiting',
        agents: actors.map(actor => ({ actor, events: [], discarded: 0 })),
        modelUsage: [],
      })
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
      const actor = event.actor
      if (actor !== 'moderator' && actor !== 'publicHost' && (typeof actor !== 'number' || !Number.isSafeInteger(actor) || actor < 1)) return
      const room = rooms.get(roomId)
      if (!room) return
      const agent = ensureAgent(room, actor)
      agent.events.push(event)
    },
    recordUsage(roomId: string, record: ModelUsageRecord) {
      const room = rooms.get(roomId)
      if (!room) return
      room.modelUsage.push(record)
    },
    get: (roomId: string) => rooms.get(roomId),
    close: () => rooms.clear(),
  }
}

export type DeveloperRooms = ReturnType<typeof createDeveloperRooms>
