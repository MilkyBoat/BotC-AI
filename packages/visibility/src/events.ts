import type { Cursor } from '../../contracts/src/index.ts'

export function projectEvents<Viewer, Data>(
  log: readonly { audience: 'public' | readonly Viewer[]; data: Data }[],
  viewer: Viewer,
  after: Cursor = 0,
): { events: { cursor: Cursor; data: Data }[]; cursor: Cursor } {
  let cursor = 0
  const events: { cursor: Cursor; data: Data }[] = []
  for (const item of log) {
    if (item.audience !== 'public' && !item.audience.includes(viewer)) continue
    cursor++
    if (cursor > after) events.push({ cursor, data: structuredClone(item.data) })
  }
  return { cursor, events }
}
