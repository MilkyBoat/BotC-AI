import type { TableView } from '../../../packages/contracts/src/table.ts'
import type { StoryLine } from './present.ts'
import { seatName } from './present.ts'

export type ChatMessage = { id: string; who: string; text: string; incoming: boolean }
export type ChatHistory = Record<string, ChatMessage[]>
export type ReadMessages = Readonly<Record<string, ReadonlySet<string>>>

/** 房间视图是同一受众的完整追加流；数组位置对应该视角的游标，不按文本或时间去重。 */
export function chatHistory(view: TableView, story: readonly StoryLine[]): ChatHistory {
  const me = view.access ? view.access.seat : view.viewer > 0 ? view.viewer : null
  const history: ChatHistory = { public: [], story: [] }
  for (const [index, event] of view.events.entries()) {
    const id = `room-${index + 1}`
    if (event.kind === 'chat.public') history.public!.push({ id, who: seatName(view, event.from), text: event.text, incoming: event.from !== me })
    else if (event.kind === 'host.speech') history.public!.push({ id, who: '说书人', text: event.text, incoming: true })
    else if (event.kind === 'chat.private' && me !== null && (event.from === me || event.to === me)) {
      const peer = String(event.from === me ? event.to : event.from)
      ;(history[peer] ??= []).push({ id, who: seatName(view, event.from), text: event.text, incoming: event.from !== me })
    }
  }
  if (me !== null) history.story = story.map(line => ({
    id: line.id, who: line.kind === 'action' ? '我' : '说书人', text: line.text, incoming: line.kind !== 'action',
  }))
  return history
}

/** 进房时已存在的消息作为历史基线；之后只把真正到达该会话视区的消息标已读。 */
export function initialReadMessages(history: ChatHistory): ReadMessages {
  return Object.fromEntries(Object.entries(history).map(([channel, messages]) =>
    [channel, new Set(messages.filter(message => message.incoming).map(message => message.id))]))
}

export function unreadMessages(messages: readonly ChatMessage[], read: ReadonlySet<string> | undefined): ChatMessage[] {
  return messages.filter(message => message.incoming && !read?.has(message.id))
}

export function markChatRead(read: ReadMessages, channel: string, messages: readonly ChatMessage[],
  visibility: { open: boolean; foreground: boolean; reachedLatest: boolean }): ReadMessages {
  if (!visibility.open || !visibility.foreground || !visibility.reachedLatest) return read
  const previous = read[channel]
  const fresh = unreadMessages(messages, previous)
  return fresh.length ? { ...read, [channel]: new Set([...previous ?? [], ...fresh.map(message => message.id)]) } : read
}
