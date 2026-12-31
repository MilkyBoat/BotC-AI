import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { RuleCommand } from '../../../packages/contracts/src/rules.ts'
import { RuleMatch } from '../../../packages/engine/src/rule-match.ts'
import type { RuleModule, RuleTransition } from '../../../packages/engine/src/rule-module.ts'
import { parseScriptJson } from '../../../packages/script-format/src/index.ts'
import { createTableApi } from '../src/table-api.ts'

const script = parseScriptJson('["_1","_2","_3"]')
assert(script.ok)
const seats = [1, 2, 3]
const binding = { moduleId: 'fixture.natural-end', version: '1' }
type State = { open: boolean }
const module: RuleModule<State> = {
  binding,
  roleIds: ['_1', '_2', '_3'],
  assess: () => ({ outcome: 'covered' }),
  initialize(): RuleTransition<State> {
    return {
      state: { open: true },
      windows: [{ id: 'last-decision', actor: 1, expiresAt: Date.now() + 60_000, candidates: [{ id: 'confirm', label: '确认' }] }],
      events: [
        { audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: { phase: 'day', day: 1 } } },
        ...seats.map(seat => ({ audience: [seat] as number[], data: { type: 'rule.effect' as const, kind: 'identity',
          data: { player: seat, roleId: `seat-${seat}`, name: `席位 ${seat}`, alignment: 'good' } } })),
      ],
    }
  },
  resolve(_state, resolution): RuleTransition<State> {
    if (resolution.type !== 'choice') return { state: { open: true }, windows: [], events: [] }
    return {
      state: { open: false }, windows: [],
      events: [
        { audience: 'public', data: { type: 'rule.effect', kind: 'game-over', data: { winner: 'good' } } },
      ],
    }
  },
}

test('引擎自然终局后房间收尾：不再收动作，保留终局事件，不记强制结束', async t => {
  const started: string[] = []
  const ended: string[] = []
  const api = createTableApi({
    profile: {
      title: '自然终局测试', seats,
      start(now) {
        const result = RuleMatch.start({ script: script.document, seats, binding, module }, now)
        assert(result.ok)
        return result.match
      },
    },
    playerAgentToken: 'natural-end-player',
    adjudicatorToken: 'natural-end-judge',
    onRoomStarted: roomId => started.push(roomId),
    onRoomEnded: roomId => ended.push(roomId),
  })
  api.server.listen(0, '127.0.0.1')
  t.after(api.close)
  await once(api.server, 'listening')
  const port = (api.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`
  const roomId = api.startAllAiRoom('自然终局')
  assert.deepEqual(started, [roomId])
  assert.deepEqual(ended, [])

  const headers = { Authorization: 'Bearer natural-end-player', 'Content-Type': 'application/json' }
  const judgeHeaders = { Authorization: 'Bearer natural-end-judge', 'Content-Type': 'application/json' }
  const submit = async (seat: number, command: Omit<RuleCommand, 'epoch'>): Promise<Receipt> =>
    await (await fetch(`${base}/internal/rooms/${roomId}/player-agents/${seat}/commands`, {
      method: 'POST', headers, body: JSON.stringify({ ...command, epoch: 0 }),
    })).json() as Receipt
  const chat = async (seat: number, body: unknown) =>
    await (await fetch(`${base}/internal/rooms/${roomId}/player-agents/${seat}/social-commands`, {
      method: 'POST', headers, body: JSON.stringify(body),
    })).json() as Receipt
  const view = async (seat: number) => await (await fetch(`${base}/internal/rooms/${roomId}/player-agents/${seat}/view`, {
    headers,
  })).json() as { phase: string; rule: { events: { data: { kind?: string } }[]; windows: unknown[] }; agentConversation?: unknown }
  const judge = async () => await (await fetch(`${base}/internal/rooms/${roomId}/adjudicator/view`, { headers: judgeHeaders })).json() as
    { events: { data: { kind?: string } }[]; windows: unknown[]; grimoire?: unknown }

  assert.equal((await view(1)).phase, 'playing')
  const done = await submit(1, { requestId: 'final', action: { type: 'rule.choose', windowId: 'last-decision', candidateId: 'confirm' } })
  assert.equal(done.ok, true)
  assert.deepEqual(ended, [roomId], '自然终局应通知房间已结束一次')

  const after = await view(1)
  assert.equal(after.phase, 'ended')
  assert.deepEqual(after.rule.windows, [], '终局后不再提供行动窗口')
  assert(after.rule.events.some(({ data }) => data.kind === 'game-over'), '保留引擎给出的胜负')
  assert(!after.rule.events.some(({ data }) => data.kind === 'game-stopped'), '不得伪造强制结束')
  const judgeView = await judge()
  assert.deepEqual(judgeView.windows, [], '终局后主持人也没有待处理窗口')
  assert(judgeView.events.some(({ data }) => data.kind === 'game-over'))
  assert.equal(judgeView.grimoire, undefined, '终局后不再下发魔典')
  const afterEnd = await fetch(`${base}/internal/rooms/${roomId}/adjudicator/commands`, {
    method: 'POST', headers: judgeHeaders, body: JSON.stringify({ requestId: 'late-judge', epoch: 0,
      action: { type: 'rule.adjudicate', windowId: 'last-decision', ruling: { mode: 'normal', reason: '终局后', sources: ['x'], tools: [] } } }),
  })
  const lateJudge = await afterEnd.json() as Receipt
  assert.equal(lateJudge.ok, false)
  assert.equal(lateJudge.code, 'WRONG_PHASE')
  assert.equal(after.agentConversation, undefined)

  const late = await submit(2, { requestId: 'late', action: { type: 'rule.choose', windowId: 'last-decision', candidateId: 'confirm' } })
  assert.deepEqual(late, { ok: false, requestId: 'late', code: 'WRONG_PHASE' })
  const lateChat = await chat(2, { requestId: 'late-chat', epoch: 0, opportunityId: 'any', action: { type: 'chat.public', text: '结束后说话' } })
  assert.equal(lateChat.ok, false)
  assert.equal(lateChat.code, 'WRONG_PHASE')

  const forced = await fetch(`${base}/api/developer/rooms/${roomId}/end`, { method: 'POST' })
  assert.equal(forced.status, 404, '默认不开放开发者入口')
  assert.deepEqual(ended, [roomId])
  const again = await submit(1, { requestId: 'final', action: { type: 'rule.choose', windowId: 'last-decision', candidateId: 'confirm' } })
  assert.equal(again.ok && again.replayed, true, '已接受的回执仍可幂等重放')
})

test('明确定终局裁定：回执可幂等重放，新裁定与新动作仍被拒', async t => {
  const seats = [1, 2]
  const twoRoles = parseScriptJson('["_1","_2"]')
  assert(twoRoles.ok)
  const binding = { moduleId: 'fixture.end-by-ruling', version: '1' }
  const module: RuleModule<null> = {
    binding, roleIds: ['_1', '_2'], assess: () => ({ outcome: 'covered' }),
    initialize(_: unknown, now: number): RuleTransition<null> {
      return {
        state: null,
        windows: [{ id: 'judge-final', actor: 'moderator', expiresAt: now + 60_000, candidates: [],
          adjudication: { seat: 1, roleId: '_1', hook: 'day', rules: '测试裁定', reminders: [], sources: ['s'] } }],
        events: [],
      }
    },
    resolve: () => ({ state: null, windows: [], events: [] }),
    adjudicate: () => ({
      state: null, windows: [],
      events: [{ audience: 'public', data: { type: 'rule.effect', kind: 'game-over', data: { winner: 'evil' } } }],
    }),
  }
  const started: string[] = []
  const ended: string[] = []
  const api = createTableApi({
    profile: {
      title: '裁定终局', seats,
      start(now) {
        const created = RuleMatch.start({ script: twoRoles.document, seats, binding, module }, now)
        assert(created.ok)
        return created.match
      },
    },
    adjudicatorToken: 'end-judge', playerAgentToken: 'end-player',
    onRoomStarted: roomId => started.push(roomId), onRoomEnded: roomId => ended.push(roomId),
  })
  api.server.listen(0, '127.0.0.1')
  t.after(api.close)
  await once(api.server, 'listening')
  const port = (api.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`
  const roomId = api.startAllAiRoom('裁定终局')
  const headers = { Authorization: 'Bearer end-judge', 'Content-Type': 'application/json' }
  const body = { requestId: 'final-ruling', epoch: 0, action: { type: 'rule.adjudicate', windowId: 'judge-final',
    ruling: { mode: 'normal', reason: '按规则结束', sources: ['s'], tools: [] } } }
  const judge = async (payload: unknown) => await (await fetch(`${base}/internal/rooms/${roomId}/adjudicator/commands`, {
    method: 'POST', headers, body: JSON.stringify(payload),
  })).json() as Receipt
  assert.equal((await judge(body)).ok, true)
  assert.deepEqual(ended, [roomId])
  assert.deepEqual(await judge(body), { ok: true, requestId: 'final-ruling', replayed: true }, '原裁定回执可重放')
  assert.equal((await judge({ ...body, requestId: 'later-ruling' })).ok, false, '终局后不接受新裁定')
  assert.equal((await judge({ ...body, action: { ...body.action, ruling: { ...body.action.ruling, reason: '改写原包' } } })).ok, false,
    '同请求标识改内容不能冒充重放')
})

test('终局型裁定未提交先写出回执再回收 Worker，同请求重放不重复结束', async t => {
  const binding = { moduleId: 'fixture.blocked-adjudication', version: '1' }
  let resolutions = 0
  const module: RuleModule<null> = {
    binding, roleIds: ['_1', '_2', '_3'], assess: () => ({ outcome: 'covered' }),
    initialize(_, now) {
      return { state: null, events: [], windows: [{ id: 'required-ruling', actor: 'moderator', expiresAt: now + 60_000,
        candidates: [], adjudication: { seat: 1, roleId: '_1', hook: 'nomination', rules: '测试裁定', reminders: [] } }] }
    },
    resolve(_, resolution) {
      assert(resolution.type === 'timeout' && resolution.unsubmitted)
      resolutions++
      return { state: null, windows: [], events: [
        { audience: ['moderator'], data: { type: 'rule.effect', kind: 'adjudication-blocked', data: { windowId: resolution.window.id, unsubmitted: true } } },
        { audience: 'public', data: { type: 'rule.effect', kind: 'game-stopped', data: { reason: 'adjudication-blocked' } } },
      ] }
    },
  }
  let captured: import('node:http').ServerResponse | undefined
  let disconnect = false
  const retired: (boolean | undefined)[] = []
  const api = createTableApi({ adjudicatorToken: 'blocked-ruling-test', now: () => 10_000, schedule: () => () => {},
    profile: { title: '裁定阻塞回执', seats, start(now) {
      const result = RuleMatch.start({ script: script.document, seats, binding, module }, now)
      assert(result.ok)
      return result.match
    } },
    onRoomEnded() { retired.push(captured?.writableFinished) },
  })
  api.server.prependListener('request', (request, response) => {
    if (!request.url?.endsWith('/decision-failed') || captured) return
    captured = response
    if (disconnect) t.mock.method(response, 'end', () => {
      response.destroy()
      return response
    })
  })
  api.server.listen(0, '127.0.0.1')
  t.after(api.close)
  await once(api.server, 'listening')
  const port = (api.server.address() as { port: number }).port
  const roomId = api.startAllAiRoom('裁定阻塞')
  const url = `http://127.0.0.1:${port}/internal/rooms/${roomId}/adjudicator`
  const headers = { Authorization: 'Bearer blocked-ruling-test', 'Content-Type': 'application/json' }
  const body = { requestId: 'failed-ruling', windowId: 'required-ruling', epoch: 0 }
  const post = async () => (await fetch(`${url}/decision-failed`, { method: 'POST', headers, body: JSON.stringify(body) })).json() as Promise<Receipt>
  assert.deepEqual(await post(), { ok: true, requestId: body.requestId, replayed: false })
  assert.deepEqual(retired, [true], '只有在响应已写完后才回收')
  assert.deepEqual(await post(), { ok: true, requestId: body.requestId, replayed: true })
  assert.equal(resolutions, 1)
  assert.deepEqual(retired, [true])
  const view = await (await fetch(`${url}/view`, { headers })).json() as import('../../../packages/contracts/src/rules.ts').RuleView
  assert.equal(view.events.filter(({ data }) => data.type === 'rule.effect' && data.kind === 'game-stopped').length, 1)
  assert(!view.events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'adjudication-applied'))

  // 在规则已结束、响应尚未写完时确定性断线，让 close 先于 finish。
  const disconnectedRoom = api.startAllAiRoom('裁定回执中途断线')
  const disconnectedUrl = `http://127.0.0.1:${port}/internal/rooms/${disconnectedRoom}/adjudicator/decision-failed`
  const postDisconnected = () => fetch(disconnectedUrl, { method: 'POST', headers, body: JSON.stringify(body) })
  captured = undefined
  disconnect = true
  await assert.rejects(postDisconnected())
  assert.deepEqual(retired, [true, false], '提前断线也回收，且不声称回执已写完')
  disconnect = false
  assert.deepEqual(await (await postDisconnected()).json(), { ok: true, requestId: body.requestId, replayed: true })
  assert.equal(resolutions, 2)
  assert.deepEqual(retired, [true, false], '不因断线或重放重复回收')
})
