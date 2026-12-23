import type { Cursor, StoredEvent, Viewer, VisibleEvent } from '../../contracts/src/index.ts'

export function projectEvents(
  log: readonly StoredEvent[],
  viewer: Viewer,
  after: Cursor = 0,
): { events: VisibleEvent[]; cursor: Cursor } {
  let cursor = 0
  const events: VisibleEvent[] = []
  for (const item of log) {
    if (item.audience !== 'public' && (viewer === 'moderator' || !item.audience.includes(viewer))) continue
    cursor++
    if (cursor > after) events.push({ cursor, data: structuredClone(item.data) })
  }
  return { cursor, events }
}
