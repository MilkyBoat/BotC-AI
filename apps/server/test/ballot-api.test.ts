import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { TableAction, TableView } from '../../../packages/contracts/src/table.ts'
import { createMechanismModule, mechanismScriptDigest, readBaseMechanisms } from '../../../packages/engine/src/mechanism-rules.ts'
import type { MechanismRules, RoleMechanism } from '../../../packages/engine/src/mechanism-schema.ts'
import { RuleMatch } from '../../../packages/engine/src/rule-match.ts'
import type { TableProfile } from '../../../packages/room/src/table.ts'
import { parseScriptJson } from '../../../packages/script-format/src/index.ts'
import { createTableApi } from '../src/table-api.ts'

const json = { 'Content-Type': 'application/json' }
const base = readBaseMechanisms(JSON.parse(await readFile(
  new URL('../../../data/rule/roles.json', import.meta.url), 'utf8',
)).game)
const parsed = parseScriptJson(JSON.stringify([
  { id: 'a', name: '甲', team: 'townsfolk', ability: '无' },
  { id: 'b', name: '乙', team: 'townsfolk', ability: '无' },
  { id: 'demon', name: '恶魔', team: 'demon', ability: '无' },
]))
assert(parsed.ok)
const script = parsed.document
const seats = [1, 2, 3]
const game = structuredClone(base)
const startFlow = game.flows.find(flow => flow.id === 'start')!
startFlow.steps = [
  { op: 'set', key: 'dayNumber', value: 1 },
  { op: 'set', key: 'phase', value: 'day' },
  { op: 'call', flow: 'day' },
]
const role = (id: string): RoleMechanism => ({
  id, sources: ['fixture'], assumptions: [], gaps: [],
  steps: { setup: [], firstNight: [], night: [], day: [], dawn: [], death: [], dayEnd: [],
    beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [] },
})
const rules: MechanismRules = {
  format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script), inputs: ['fixture'], game,
  roles: seats.map((_, index) => role(['a', 'b', 'demon'][index]!)),
}
const module = createMechanismModule(rules, ['a', 'b', 'demon'])

const profile: TableProfile = {
  title: '混合席位投票边界测试',
  seats,
  start(now, controllers) {
    const result = RuleMatch.start({ script, seats, binding: module.binding, module,
      ...(controllers ? { controllers } : {}) }, now)
    assert(result.ok, JSON.stringify(result))
    return result.match
  },
}

function effectData(view: TableView, kind: string): Record<string, unknown>[] {
  return view.rule?.events.flatMap(({ data }) =>
    data.type === 'rule.effect' && data.kind === kind && data.data !== null &&
    typeof data.data === 'object' && !Array.isArray(data.data)
      ? [data.data as Record<string, unknown>] : []) ?? []
}

test('本机 HTTP 真人/AI 共用权威投票窗口：权限隔离、改票、5 秒缓冲与逐席 2 秒时序', async t => {
  let time = 10_000
  let alarm: (() => void) | null = null
  const playerAgentToken = 'ballot-player-token'
  const api = createTableApi({
    profile,
    playerAgentToken,
    now: () => time,
    schedule(run) {
      alarm = run
      return () => { if (alarm === run) alarm = null }
    },
  })
  api.server.listen(0, '127.0.0.1')
  await once(api.server, 'listening')
  t.after(api.close)
  const baseUrl = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`

  async function post(path: string, body: unknown, cookie = '', headers: Record<string, string> = {}) {
    return fetch(baseUrl + path, {
      method: 'POST', headers: { ...json, ...headers, ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    })
  }
  const created = await post('/api/rooms', { name: '甲' })
  assert.equal(created.status, 201)
  const cookie1 = created.headers.get('set-cookie')!.split(';', 1)[0]!
  const { roomId } = await created.json() as { roomId: string }
  const joined = await post(`/api/rooms/${roomId}/join`, { name: '乙' })
  assert.equal(joined.status, 201)
  const cookie2 = joined.headers.get('set-cookie')!.split(';', 1)[0]!

  async function view(seat: 1 | 2): Promise<TableView> {
    const response = await fetch(`${baseUrl}/api/rooms/${roomId}/view`, {
      headers: { Cookie: seat === 1 ? cookie1 : cookie2 },
    })
    assert.equal(response.status, 200)
    return await response.json() as TableView
  }
  async function command(seat: 1 | 2, requestId: string, action: TableAction, epoch = 0): Promise<Receipt> {
    const response = await post(`/api/rooms/${roomId}/commands`, { requestId, epoch, action },
      seat === 1 ? cookie1 : cookie2)
    assert.equal(response.status, 200)
    return await response.json() as Receipt
  }
  const aiHeaders = { Authorization: `Bearer ${playerAgentToken}` }
  const aiPath = `${baseUrl}/internal/rooms/${roomId}/player-agents/3`
  async function aiView(): Promise<TableView> {
    const response = await fetch(`${aiPath}/view`, { headers: aiHeaders })
    assert.equal(response.status, 200)
    return await response.json() as TableView
  }
  async function aiCommand(action: TableAction, requestId: string, epoch: number): Promise<Receipt> {
    const response = await post(`/internal/rooms/${roomId}/player-agents/3/commands`,
      { requestId, epoch, action }, '', aiHeaders)
    assert.equal(response.status, 200)
    return await response.json() as Receipt
  }

  for (const cookie of [cookie1, cookie2]) {
    const receipt = await post(`/api/rooms/${roomId}/commands`,
      { requestId: `ready-${cookie.slice(-6)}`, epoch: 0, action: { type: 'room.ready', ready: true } }, cookie)
    assert.equal((await receipt.json() as Receipt).ok, true)
  }
  assert.equal((await command(1, 'start', { type: 'room.start' })).ok, true)

  // 跳到讨论截止进入提名，避免真实等待。
  let view1 = await view(1)
  assert.equal(view1.phase, 'playing')
  assert.equal(view1.day?.stage, 'private')
  time = view1.day!.discussionEndsAt
  view1 = await view(1)
  assert.equal(view1.day?.stage, 'nomination')
  const turn = view1.rule!.windows.find(window => window.intent === 'nomination-turn')
  assert(turn, '一号真人拿到提名窗口')
  assert.equal((await command(1, 'nominate', {
    type: 'rule.choose', windowId: turn.id, candidateId: '2',
  })).ok, true)

  view1 = await view(1)
  const view2 = await view(2)
  const humanBallot = view1.rule!.windows.find(window => window.intent === 'ballot-intent')
  const human2Ballot = view2.rule!.windows.find(window => window.intent === 'ballot-intent')
  assert(humanBallot && human2Ballot, '正式提名后合格真人立即有投票窗口')
  assert.equal(humanBallot.ballot?.state, 'statements')
  assert.equal(humanBallot.ballot?.samplingStartsAt, null)
  assert.equal(humanBallot.ballot?.currentSeat, null)
  assert.equal(humanBallot.ballot?.currentDeadline, null)
  const aiBeforeResponse = await aiView()
  assert.equal(aiBeforeResponse.rule!.windows.some(window => window.intent === 'ballot-intent'), false,
    '被提名方回应结束前，AI 不获得投票窗口')

  // AI 只能操作自己的 AI 席位，且不能借它人的窗口提交。
  assert.equal((await fetch(`${baseUrl}/internal/rooms/${roomId}/player-agents/1/view`, { headers: aiHeaders })).status, 403)
  assert.equal((await fetch(`${baseUrl}/internal/rooms/${roomId}/player-agents/3/view`, {
    headers: { Authorization: 'Bearer wrong-token' },
  })).status, 401, '错误玩家凭据被拒绝')
  assert.equal((await post(`/internal/rooms/${roomId}/player-agents/3/commands`, {
    requestId: 'ai-before-response', epoch: aiBeforeResponse.epoch,
    action: { type: 'rule.choose', windowId: humanBallot.id, candidateId: '赞成' },
  }, '', {})).status, 401, '无玩家凭据被拒绝')
  const earlyAi = await aiCommand({
    type: 'rule.choose', windowId: humanBallot.id, candidateId: '赞成',
  }, 'ai-before-response', aiBeforeResponse.epoch)
  assert.equal(earlyAi.ok, false, 'AI 不能在回应前或借真人窗口提交')
  const crossSeat = await command(2, 'h2-other-window', {
    type: 'rule.choose', windowId: humanBallot.id, candidateId: '赞成',
  })
  assert.equal(crossSeat.ok, false, '真人只能提交自己的投票窗口')

  // 真人可在陈述阶段投票、改票；同一窗口 ID 保持。
  assert.equal((await command(1, 'h1-yes', {
    type: 'rule.choose', windowId: humanBallot.id, candidateId: '赞成',
  })).ok, true)
  const replay = await command(1, 'h1-yes', {
    type: 'rule.choose', windowId: humanBallot.id, candidateId: '赞成',
  })
  assert.equal(replay.ok, true)
  if (replay.ok) assert.equal(replay.replayed, true)
  const conflict = await command(1, 'h1-yes', {
    type: 'rule.choose', windowId: humanBallot.id, candidateId: '反对',
  })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'REQUEST_CONFLICT')
  assert.equal((await command(1, 'h1-no', {
    type: 'rule.choose', windowId: humanBallot.id, candidateId: '反对',
  })).ok, true)
  view1 = await view(1)
  const changed = view1.rule!.windows.find(window => window.id === humanBallot.id)
  assert(changed, '改票后同一窗口仍保留')
  assert.deepEqual(changed.ballot?.intents, [{ seat: 1, choice: '反对' }])
  const intents = effectData(view1, 'ballot-intent').filter(item => item.ballotId === humanBallot.ballotId)
  assert.deepEqual(intents.map(item => [item.seat, item.choice]), [[1, '赞成'], [1, '反对']])

  const reason = view1.rule!.windows.find(window => window.intent === 'nomination-reason')
  assert(reason)
  assert.equal((await command(1, 'reason', {
    type: 'rule.speak', windowId: reason.id, text: '提名理由',
  })).ok, true)
  const response = (await view(2)).rule!.windows.find(window => window.intent === 'nomination-response')
  assert(response)
  const responseAt = time
  assert.equal((await command(2, 'response', {
    type: 'rule.speak', windowId: response.id, text: '回应',
  })).ok, true)

  // 回应结束后才给 AI 发投票窗口；缓冲固定 5 秒，之后按 order 每席 2 秒采样。
  const aiBuffer = await aiView()
  const aiBallot = aiBuffer.rule!.windows.find(window => window.intent === 'ballot-intent')
  assert(aiBallot)
  assert.equal(aiBallot.actor, 3)
  assert.deepEqual(aiBuffer.rule!.windows.filter(window => window.intent === 'ballot-intent').map(window => window.actor), [3],
    'AI 视图只拿到本席投票窗口')
  assert.equal((await view(1)).rule!.windows.some(window => window.intent === 'ballot-intent' && window.actor === 3), false,
    '真人视图不会拿到 AI 席位的投票窗口')
  assert.equal(aiBallot.ballot?.state, 'buffer')
  assert.equal(aiBallot.ballot?.samplingStartsAt, responseAt + 5_000)
  assert.equal(aiBallot.ballot?.currentSeat, null)
  assert.equal(aiBallot.ballot?.currentDeadline, null)
  assert.deepEqual(aiBallot.ballot?.order, [3, 1, 2])
  assert.deepEqual(aiBallot.ballot?.skipped, [])
  assert.equal((await aiCommand({
    type: 'rule.choose', windowId: aiBallot.id, candidateId: '赞成',
  }, 'ai-yes', aiBuffer.epoch)).ok, true)
  const wrongAiWindow = await aiCommand({
    type: 'rule.choose', windowId: humanBallot.id, candidateId: '赞成',
  }, 'ai-wrong-window', aiBuffer.epoch)
  assert.equal(wrongAiWindow.ok, false)
  const wrongHumanWindow = await command(1, 'h1-wrong-window', {
    type: 'rule.choose', windowId: aiBallot.id, candidateId: '赞成',
  })
  assert.equal(wrongHumanWindow.ok, false)

  const samplingStartsAt = responseAt + 5_000
  time = samplingStartsAt
  const aiSampling = await aiView()
  const samplingBallot = aiSampling.rule!.windows.find(window => window.intent === 'ballot-intent')
  assert(samplingBallot, '首席尚未采样，AI 窗口仍在')
  assert.equal(samplingBallot.ballot?.state, 'sampling')
  assert.equal(samplingBallot.ballot?.currentSeat, 3)
  assert.equal(samplingBallot.ballot?.currentDeadline, samplingStartsAt + 2_000)

  // 7 秒时 3 号 AI 先采样锁定，窗口关闭；迟到提交被拒绝。
  time = samplingStartsAt + 2_000
  const aiAfterLock = await aiView()
  assert.equal(aiAfterLock.rule!.windows.some(window => window.intent === 'ballot-intent'), false,
    '采样锁定后本席旧窗口关闭')
  const lateAi = await aiCommand({
    type: 'rule.choose', windowId: aiBallot.id, candidateId: '反对',
  }, 'ai-late', aiAfterLock.epoch)
  assert.equal(lateAi.ok, false, '采样后的迟到投票被拒绝')
  if (!lateAi.ok) assert.equal(lateAi.code, 'NOT_ALLOWED')
  const lockedConfirm = effectData(aiAfterLock, 'ballot-confirm').find(item => item.seat === 3)
  assert.equal(lockedConfirm?.choice, '赞成')
  assert.equal(lockedConfirm?.status, 'chosen')
  assert.equal(lockedConfirm?.sampledAt, samplingStartsAt + 2_000)

  // 3 席全部采样：回应结束 + 5 秒 + 3×2 秒，一次性追赶仍按计划时刻记录。
  time = responseAt + 5_000 + 3 * 2_000
  const finalView = await view(1)
  assert.equal(finalView.rule!.windows.some(window => window.intent === 'ballot-intent'), false)
  const confirms = effectData(finalView, 'ballot-confirm')
    .filter(item => item.ballotId === aiBallot.ballotId)
    .map(item => item.sampledAt)
  assert.deepEqual(confirms, [responseAt + 7_000, responseAt + 9_000, responseAt + 11_000])
  const opened = effectData(finalView, 'ballot-opened').find(item => item.ballotId === aiBallot.ballotId)
  assert(opened)
  assert.equal(opened.state, 'statements')
  assert.deepEqual(opened.order, [3, 1, 2])
  assert.deepEqual(opened.skipped, [])
  const sampling = effectData(finalView, 'ballot-sampling')
    .filter(item => item.ballotId === aiBallot.ballotId)
  assert.equal(sampling[0]?.phase, 'buffer')
  assert.equal(sampling[0]?.startsAt, samplingStartsAt)
  assert.equal(sampling.at(-1)?.phase, 'finished')
  assert.equal(sampling.at(-1)?.currentSeat, null)
  assert.equal(sampling.at(-1)?.currentDeadline, null)
  assert.equal(effectData(finalView, 'ballot-result').filter(item => item.ballotId === aiBallot.ballotId).length, 1)
})
