import assert from 'node:assert/strict'
import test from 'node:test'
import { ballotNeedleAngle } from './ballot-needle.ts'

const seats = Array.from({ length: 10 }, (_, i) => i + 1)

test('指针跨零连续顺时针；服务端跳过席位时没有客户端补出的中间进度', () => {
  assert.deepEqual([9, 10, 1, 2, 3].map(seat => ballotNeedleAngle(seats, seat, 3)), [288, 324, 360, 396, 432])
  assert.deepEqual([8, 2, 3].map(seat => ballotNeedleAngle(seats, seat, 3)), [252, 396, 432])
  assert.deepEqual([2, 3, 10, 1].map(seat => ballotNeedleAngle(seats, seat, 1)), [36, 72, 324, 360])
  assert.deepEqual([1, 2, 10].map(seat => ballotNeedleAngle(seats, seat, 10)), [360, 396, 684])
  assert.equal(ballotNeedleAngle(seats, 11, 10), null)
})
