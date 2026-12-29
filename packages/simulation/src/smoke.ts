import { seats } from '../../contracts/src/index.ts'
import type { Action, Actor, Member, Seat } from '../../contracts/src/index.ts'
import { Room } from '../../engine/src/room.ts'
import { roomProtocolData } from '../test-data/room.ts'

export function runFixture(humanCount: number) {
  if (!Number.isInteger(humanCount) || humanCount < 1 || humanCount > 6) throw new Error('真人席数应为 1–6')
  const members: Member[] = seats.map(seat => ({
    seat,
    name: `${seat} 号`,
    controller: seat <= humanCount ? 'human' : 'ai',
  }))
  const room = new Room({ roomId: 'room-protocol-smoke', owner: 1, members, scenario: roomProtocolData,
    timing: { opening: 30, discussion: 30, decision: 30 } })
  let now = 0
  let counter = 0
  const submit = (actor: Actor, action: Action) => {
    const epoch = actor === 'system' ? 0 : room.view(actor).epoch
    const receipt = room.dispatch(actor, { requestId: 'smoke-' + ++counter, epoch, action }, now)
    if (!receipt.ok) throw new Error(`${action.type} ${receipt.code}`)
  }
  for (const member of members) if (member.controller === 'human') submit(member.seat, { type: 'ready', ready: true })
  submit(1, { type: 'start' })
  for (const seat of seats) {
    submit(seat, seat === 6 ? { type: 'pass' } : { type: 'speech', text: `opening-message-${seat}` })
  }
  submit(1, { type: 'whisper.invite', to: 3 })
  submit(3, { type: 'whisper.reply', from: 1, accept: true })
  submit(3, { type: 'whisper.send', to: 1, text: 'private-message' })
  submit('moderator', { type: 'moderate', clue: 'relay' })
  const discussionDeadline = room.view(1).deadline
  if (discussionDeadline === null) throw new Error('缺少讨论时限')
  now = discussionDeadline
  submit('system', { type: 'tick' })
  const targets = [2, 1, 2, 2, 1, null] as const
  for (const seat of seats) submit(seat, { type: 'vote', target: targets[seat - 1] ?? null })
  return { room, player: (seat: Seat) => room.view(seat), moderator: room.view('moderator') }
}
