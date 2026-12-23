import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seats } from '../../contracts/src/index.ts'
import type { Action, Actor, Ballot, Seat } from '../../contracts/src/index.ts'
import { Room, tally } from '../src/room.ts'
import { dealTideStation, tideStation } from '../src/scenario.ts'

function setup() {
  const room = new Room({
    roomId: 'test', owner: 1, scenario: tideStation,
    members: seats.map(seat => ({ seat, name: String(seat), controller: seat === 1 ? 'human' : 'ai' })),
    timing: { opening: 10, discussion: 20, decision: 10 },
  })
  let id = 0
  const send = (actor: Actor, action: Action, now = 0, epoch = 0) =>
    room.dispatch(actor, { requestId: 'cmd-' + ++id, action, epoch }, now)
  const done = (...args: Parameters<typeof send>) => assert.equal(send(...args).ok, true)
  const start = () => {
    done(1, { type: 'ready', ready: true })
    done(1, { type: 'start' })
  }
  const discuss = () => {
    start()
    for (const seat of seats) done(seat, { type: 'pass' })
  }
  const types = (actor: Seat | 'moderator') => room.view(actor).events.map(e => e.data.type)
  return { room, send, done, start, discuss, types }
}

test('owner powers start the game without increasing information access', () => {
  const { room, send, start, types } = setup()
  assert.equal(send(2, { type: 'start' }).ok, false)
  assert.equal(send(1, { type: 'start' }).ok, false)
  start()
  assert.equal(room.view(1).phase, 'opening')
  assert.equal(types(1).filter(type => type === 'briefing').length, 1)
  assert.ok(!JSON.stringify(room.view(1)).includes(tideStation.briefings[2]))
  assert.ok(!JSON.stringify(room.view('moderator')).includes(tideStation.briefings[1]))
  assert.deepEqual(room.view(2).affordances.actions, [])
  assert.equal(send(2, { type: 'pass' }).ok, false)
})

test('whispers require agreement, remain visible to their endpoints and never advance outsider cursors', () => {
  const { room, discuss, send, done } = setup()
  discuss()
  const spectator = room.view(2)
  assert.equal(send(1, { type: 'whisper.send', to: 3, text: 'too soon' }).ok, false)
  done(1, { type: 'whisper.invite', to: 3 })
  assert.equal(send(2, { type: 'whisper.reply', from: 1, accept: true }).ok, false)
  done(3, { type: 'whisper.reply', from: 1, accept: true })
  done(1, { type: 'whisper.send', to: 3, text: 'secret-origin' })
  assert.deepEqual(room.view(2), spectator)
  assert.equal(room.view(3).events.at(-1)?.data.type, 'whisper.message')
  assert.ok(!JSON.stringify(room.view('moderator')).includes('secret-origin'))
  done(3, { type: 'whisper.leave', peer: 1 })
  assert.equal(send(1, { type: 'whisper.send', to: 3, text: 'closed' }).ok, false)
  done(1, { type: 'speech', text: 'public' })
  const view = room.view(2, spectator.cursor)
  assert.equal(view.events.length, 1)
  assert.equal(view.events[0]?.cursor, spectator.cursor + 1)
  assert.equal(room.view(2, 900).events.length, room.view(2).events.length)
})

test('opening timeout passes once, discussion and decision close at the exact deadline', () => {
  const { room, start, send, done, types } = setup()
  start()
  assert.equal(send('system', { type: 'tick' }, 9).ok, false)
  assert.equal(send(1, { type: 'pass' }, 10).ok, false)
  done('system', { type: 'tick' }, 10)
  assert.equal(room.view(2).turn, 2)
  for (const seat of seats.slice(1)) done(seat, { type: 'pass' }, 10)
  assert.equal(room.view(1).deadline, 30)
  assert.equal(send(1, { type: 'speech', text: 'late' }, 30).ok, false)
  done('system', { type: 'tick' }, 30)
  assert.equal(send(2, { type: 'vote', target: 2 }, 30).ok, false)
  done(2, { type: 'vote', target: 5 }, 30)
  assert.equal(types(1).includes('vote.received'), false)
  assert.equal(types('moderator').includes('vote.received'), false)
  done('system', { type: 'tick' }, 40)
  const end = room.view(1).events.at(-1)?.data
  assert.ok(end?.type === 'result')
  assert.equal(end.result.abstentions, 5)
  assert.equal(end.result.winner, 'guard')
  assert.equal(types(1).includes('vote.received'), false)
})

test('only moderator sees candidates, defer consumes the opportunity and clue text comes from the scenario', () => {
  const { room, discuss, send, done, types } = setup()
  discuss()
  assert.equal(room.view('moderator').affordances.clues.length, 2)
  assert.deepEqual(room.view(1).affordances.clues, [])
  assert.equal(send(1, { type: 'moderate', clue: 'relay' }).ok, false)
  done('moderator', { type: 'moderate', clue: null })
  assert.equal(send('moderator', { type: 'moderate', clue: 'relay' }).ok, false)
  assert.equal(types(1).includes('clue'), false)
  const reveal = setup()
  reveal.discuss()
  reveal.done('moderator', { type: 'moderate', clue: 'relay' })
  assert.deepEqual(reveal.room.view(1).events.at(-1)?.data, { type: 'clue', id: 'relay', text: tideStation.clues.relay })
})

test('same request is idempotent, payload changes and old epochs are rejected', () => {
  const { room, start } = setup()
  start()
  const command = { requestId: 'once', epoch: 0, action: { type: 'pass' } }
  assert.deepEqual(room.dispatch(1, command, 0), { ok: true, requestId: 'once', replayed: false })
  assert.deepEqual(room.dispatch(1, command, 11), { ok: true, requestId: 'once', replayed: true })
  assert.deepEqual(room.dispatch(1, { ...command, action: { type: 'speech', text: 'changed' } }, 0),
    { ok: false, requestId: 'once', code: 'REQUEST_CONFLICT' })
  assert.equal(room.replaceControl(2, 'human'), 1)
  assert.deepEqual(room.dispatch(2, command, 0), { ok: false, requestId: 'once', code: 'STALE_CONTROL' })
  assert.equal(room.dispatch(2, { ...command, epoch: 1 }, 0).ok, true)
  assert.equal(room.view(1).turn, 3)
  assert.equal(room.dispatch(3, { ...command, actor: 1 }, 0).ok, false)
})

test('ballot outcomes handle ties, all abstention and a wrongly suspected guard', () => {
  const vote = (...pairs: [Seat, Ballot][]) => tally(tideStation, new Map(pairs))
  assert.equal(vote().winner, 'disruptor')
  assert.equal(vote([1, 2], [3, 4]).selected, null)
  assert.equal(vote([1, 3], [2, 3], [3, null]).winner, 'disruptor')
  assert.equal(vote([1, 2], [2, 2], [3, 2]).counts[2], 2)
})

test('dealing changes the seat assignments and their linked testimony together', () => {
  const shuffled = dealTideStation([1, 3, 4, 5, 6, 2])
  assert.equal(shuffled.factions[3], 'disruptor')
  assert.equal(shuffled.factions[2], 'guard')
  assert.match(shuffled.briefings[3], /6 号/)
  assert.match(shuffled.briefings[2], /6 号/)
  assert.match(shuffled.briefings[1], /3 号和|3 号 和/)
  assert.throws(() => dealTideStation([1, 2, 3, 4, 5, 5]))
})
