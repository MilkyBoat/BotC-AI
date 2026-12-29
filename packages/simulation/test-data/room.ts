import type { Scenario } from '../../contracts/src/index.ts'

// Transport test data for checking receipts and audience filtering.
export const roomProtocolData: Scenario = {
  id: 'room-protocol',
  factions: { 1: 'guard', 2: 'disruptor', 3: 'guard', 4: 'guard', 5: 'disruptor', 6: 'guard' },
  briefings: {
    1: 'private-seat-1', 2: 'private-seat-2', 3: 'private-seat-3',
    4: 'private-seat-4', 5: 'private-seat-5', 6: 'private-seat-6',
  },
  clues: { relay: 'public-record-1', delivery: 'public-record-2' },
}
