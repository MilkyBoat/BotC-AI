import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runFixture } from '../src/smoke.ts'

for (let humans = 1; humans <= 6; humans++) {
  test(`single room supports ${humans} humans with scripted actors`, () => {
    const { player, moderator } = runFixture(humans)
    const result = moderator.events.at(-1)?.data
    assert.equal(moderator.members.filter(member => member.controller === 'human').length, humans)
    assert.equal(moderator.phase, 'ended')
    assert.ok(result?.type === 'result')
    assert.deepEqual(result.result.counts, { 1: 2, 2: 3, 3: 0, 4: 0, 5: 0, 6: 0 })
    assert.ok(!moderator.events.some(e => e.data.type === 'vote.received' || e.data.type === 'whisper.message'))
    assert.ok(player(1).events.some(e => e.data.type === 'whisper.message'))
    assert.ok(!player(6).events.some(e => e.data.type === 'whisper.message'))
  })
}
