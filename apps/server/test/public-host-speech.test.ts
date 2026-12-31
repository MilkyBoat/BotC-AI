import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { TableView } from '../../../packages/contracts/src/table.ts'
import { RuleMatch } from '../../../packages/engine/src/rule-match.ts'
import type { RuleModule, RuleTransition } from '../../../packages/engine/src/rule-module.ts'
import { parseScriptJson } from '../../../packages/script-format/src/index.ts'
import { createTableApi } from '../src/table-api.ts'
import { createPublicHostPort } from '../../agent-worker/src/dsh-public-host.ts'
import { publicHostStageFingerprint } from '../../agent-worker/src/dsh-public-host.ts'
import { createFixtureProfile } from './fixture.ts'
import type { TableProfile } from '../../../packages/room/src/table.ts'

const json = { 'Content-Type': 'application/json' }
const parsedScript = parseScriptJson('["_1","_2"]')
if (!parsedScript.ok) throw new Error('测试剧本无效')
const script = parsedScript.document

function dayProfile(): TableProfile {
  const binding = { moduleId: 'fixture.public-host-day', version: '1' }
  const module: RuleModule<null> = {
    binding, roleIds: ['_1', '_2'], assess: () => ({ outcome: 'covered' }),
    initialize(): RuleTransition<null> {
      return {
        state: null, windows: [],
        events: [{ audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: {
          phase: 'day', day: 1, dayStartAt: 0, publicStartsAt: 100_000, discussionEndsAt: 200_000, nominationsEndsAt: 200_000,
        } } }],
      }
    },
    resolve: () => ({ state: null, windows: [], events: [] }),
  }
  return {
    title: '公开主持测试', seats: [1, 2],
    start(now) {
      const result = RuleMatch.start({ script, seats: [1, 2], binding, module }, now)
      assert(result.ok)
      return result.match
    },
  }
}

/** 复用生产 Worker 侧导出的同一份指纹，不再手写期望串。 */
function stageFingerprint(day: NonNullable<TableView['day']>): string {
  const value = publicHostStageFingerprint({ phase: 'playing', day })
  assert(value, '白天阶段必须产出指纹')
  return value
}

async function openRoom(api: ReturnType<typeof createTableApi>, base: string) {
  const created = await fetch(base + '/api/rooms', {
    method: 'POST', headers: json, body: JSON.stringify({ name: '公开主持测试' }),
  })
  assert.equal(created.status, 201)
  const { roomId } = await created.json() as { roomId: string }
  const cookie = created.headers.get('set-cookie')?.split(';', 1)[0]
  assert(cookie)
  const ready = await fetch(`${base}/api/rooms/${roomId}/commands`, {
    method: 'POST', headers: { ...json, Cookie: cookie },
    body: JSON.stringify({ requestId: 'ready', epoch: 0, action: { type: 'room.ready', ready: true } }),
  })
  assert.equal((await ready.json() as Receipt).ok, true)
  const start = await fetch(`${base}/api/rooms/${roomId}/commands`, {
    method: 'POST', headers: { ...json, Cookie: cookie },
    body: JSON.stringify({ requestId: 'start', epoch: 0, action: { type: 'room.start' } }),
  })
  assert.equal((await start.json() as Receipt).ok, true)
  return { roomId, cookie }
}

test('旧公开只读凭据只能读，独立写凭据才能发言；观察者和私密凭据都不能越权', async t => {
  const readToken = 'fixture-public-host-read'
  const writeToken = 'fixture-public-host-write'
  const adjudicatorToken = 'fixture-private-judge'
  const playerAgentToken = 'fixture-private-player'
  assert.throws(() => createTableApi({
    profile: createFixtureProfile(), publicHostToken: readToken, publicHostWriteToken: readToken,
  }), /公开主持凭据必须独立/)
  const api = createTableApi({
    profile: createFixtureProfile(), publicHostToken: readToken, publicHostWriteToken: writeToken,
    adjudicatorToken, playerAgentToken,
  })
  api.server.listen(0, '127.0.0.1')
  t.after(api.close)
  await once(api.server, 'listening')
  const base = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`
  const { roomId, cookie } = await openRoom(api, base)
  const commands = `${base}/internal/rooms/${roomId}/public-host/commands`
  const view = `${base}/internal/rooms/${roomId}/public-host/view`
  const body = { requestId: 'host-1', action: { type: 'host.speak', text: '公开主持提醒' } }

  assert.equal((await fetch(view, { headers: { Authorization: `Bearer ${readToken}` } })).status, 200)
  assert.equal((await fetch(commands, {
    method: 'POST', headers: { Authorization: `Bearer ${readToken}`, ...json }, body: JSON.stringify(body),
  })).status, 401, '旧公开令牌只能读，不能写')
  assert.equal((await fetch(commands, {
    method: 'GET', headers: { Authorization: `Bearer ${writeToken}` },
  })).status, 405)
  for (const headers of [
    { Cookie: cookie },
    { Authorization: `Bearer ${adjudicatorToken}` },
    { Authorization: `Bearer ${playerAgentToken}` },
  ]) {
    const response = await fetch(commands, {
      method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify(body),
    })
    assert.equal(response.status, 401)
  }
  for (const target of [
    `${base}/internal/rooms/${roomId}/adjudicator/view`,
    `${base}/internal/rooms/${roomId}/adjudicator/commands`,
    `${base}/internal/rooms/${roomId}/player-agents/2/view`,
    `${base}/internal/rooms/${roomId}/player-agents/2/commands`,
    `${base}/internal/rooms/${roomId}/player-agents/2/social-commands`,
  ]) {
    for (const token of [readToken, writeToken]) {
      assert.equal((await fetch(target, { headers: { Authorization: `Bearer ${token}` } })).status, 401)
      assert.equal((await fetch(target, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, ...json }, body: JSON.stringify(body),
      })).status, 401)
    }
  }
})

test('公开主持写需要真实公开投影的当前白天阶段指纹，去重同请求，聊天不影响阶段', async t => {
  const readToken = 'fixture-public-host-read'
  const writeToken = 'fixture-public-host-write'
  let time = 10_000
  const api = createTableApi({
    profile: dayProfile(), publicHostToken: readToken, publicHostWriteToken: writeToken,
    now: () => time, schedule: () => () => {},
  })
  api.server.listen(0, '127.0.0.1')
  t.after(api.close)
  await once(api.server, 'listening')
  const base = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`
  const { roomId, cookie } = await openRoom(api, base)
  const view = `${base}/internal/rooms/${roomId}/public-host/view`
  const commands = `${base}/internal/rooms/${roomId}/public-host/commands`
  const headers = { Authorization: `Bearer ${writeToken}`, ...json }
  const readHeaders = { Authorization: `Bearer ${readToken}` }
  async function current() {
    const response = await fetch(view, { headers: readHeaders })
    assert.equal(response.status, 200)
    return await response.json() as { day?: TableView['day']; hostSpeech?: { text: string }[] }
  }
  const first = await current()
  assert(first.day)
  assert.equal(first.day.stage, 'private')
  assert.equal(first.hostSpeech?.length, 0)
  const stage = stageFingerprint(first.day)
  assert.equal((await fetch(commands, {
    method: 'POST', headers, body: JSON.stringify({ requestId: 'no-stage', action: { type: 'host.speak', text: '缺阶段' } }),
  })).status, 400)
  assert.equal((await fetch(commands, {
    method: 'POST', headers, body: JSON.stringify({ requestId: 'stale', stage: '{"day":99}', action: { type: 'host.speak', text: '旧阶段' } }),
  })).status, 409)
  const accepted = await fetch(commands, {
    method: 'POST', headers, body: JSON.stringify({ requestId: 'host-1', stage, action: { type: 'host.speak', text: '公开主持提醒' } }),
  })
  assert.equal(accepted.status, 200)
  assert.deepEqual(await accepted.json() as Receipt, { ok: true, requestId: 'host-1', replayed: false })
  const replay = await fetch(commands, {
    method: 'POST', headers, body: JSON.stringify({ requestId: 'host-1', stage, action: { type: 'host.speak', text: '公开主持提醒' } }),
  })
  assert.equal(replay.status, 200)
  assert.deepEqual(await replay.json() as Receipt, { ok: true, requestId: 'host-1', replayed: true })
  const conflict = await fetch(commands, {
    method: 'POST', headers, body: JSON.stringify({ requestId: 'host-1', stage, action: { type: 'host.speak', text: '改写' } }),
  })
  assert.equal(conflict.status, 409)
  const after = await current()
  assert.equal(after.hostSpeech?.filter(speech => speech.text === '公开主持提醒').length, 1)

  // 时间推进使发言人的轮次变化；旧阶段指纹必须失效，聊天本身不影响阶段指纹。
  time += 90_000
  const nextTurn = await current()
  assert(nextTurn.day)
  assert.equal(nextTurn.day.stage, 'poll')
  assert.notEqual(stageFingerprint(nextTurn.day), stage)
  assert.equal((await fetch(commands, {
    method: 'POST', headers, body: JSON.stringify({ requestId: 'host-turn-old', stage, action: { type: 'host.speak', text: '旧轮次' } }),
  })).status, 409)
  const turnStage = stageFingerprint(nextTurn.day)
  assert.equal((await fetch(commands, {
    method: 'POST', headers, body: JSON.stringify({ requestId: 'host-turn', stage: turnStage, action: { type: 'host.speak', text: '轮到下一位' } }),
  })).status, 200)
  const freeDay = nextTurn.day
  assert(freeDay)
  assert.equal(freeDay.stage, 'poll')
  const freeStage = stageFingerprint(freeDay)
  assert.equal((await fetch(commands, {
    method: 'POST', headers, body: JSON.stringify({ requestId: 'host-poll', stage: freeStage, action: { type: 'host.speak', text: '进入自由讨论' } }),
  })).status, 200)
  assert.equal((await current()).hostSpeech?.filter(speech => speech.text === '进入自由讨论').length, 1)

})

test('本机服务为公开主持单独起进程，子进程环境只有公开凭据不含玩家或裁定令牌', async t => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { setTimeout: delay } = await import('node:timers/promises')
  const { createLocalTrial } = await import('../src/local-trial.ts')
  const dir = await mkdtemp(join(tmpdir(), 'botc-public-host-'))
  const script = join(dir, 'worker.mjs')
  await writeFile(script, `
import { appendFileSync } from 'node:fs'
const isPublic = !process.argv.includes('--adjudicator')
const file = new URL(isPublic ? './public.trace' : './private.trace', import.meta.url)
process.on('SIGTERM', () => { appendFileSync(file, 'stopped\\n'); process.exit(0) })
appendFileSync(file, JSON.stringify({
  args: process.argv.slice(2),
  publicReadToken: typeof process.env.BOTC_PUBLIC_HOST_TOKEN === 'string' && process.env.BOTC_PUBLIC_HOST_TOKEN.length > 0,
  publicWriteToken: typeof process.env.BOTC_PUBLIC_HOST_WRITE_TOKEN === 'string' && process.env.BOTC_PUBLIC_HOST_WRITE_TOKEN.length > 0,
  hasPlayerToken: 'BOTC_PLAYER_AGENT_TOKEN' in process.env,
  hasJudgeToken: 'BOTC_ADJUDICATOR_TOKEN' in process.env,
}) + '\\n')
setInterval(() => {}, 1000)
`)
  const trial = createLocalTrial({
    host: '127.0.0.1', port: 4321, workerPath: script, publicHostWorkerPath: script, publicHost: true,
    env: { BOTC_MODEL: 'm', BOTC_MODEL_BASE_URL: 'http://127.0.0.1:1/v1', BOTC_MODEL_API_KEY: 'k' },
  })
  t.after(async () => { trial.close(); await rm(dir, { recursive: true, force: true }) })
  const readTrace = async (name: string) => readFile(join(dir, name), 'utf8').catch(() => '')
  async function waitFor(predicate: (value: string) => boolean) {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (predicate(await readTrace('public.trace'))) return
      await delay(25)
    }
    assert.fail('未等到公开主持子进程记录')
  }
  trial.onRoomStarted('0ABC12', [2])
  await waitFor(text => text.includes('\n'))
  const publicRecord = JSON.parse((await readTrace('public.trace')).split('\n')[0]!)
  assert.deepEqual(publicRecord.args, ['--room', '0ABC12'])
  assert.equal(publicRecord.publicReadToken, true)
  assert.equal(publicRecord.publicWriteToken, true)
  assert.notEqual(trial.publicHostToken, trial.publicHostWriteToken)
  assert.equal(publicRecord.hasPlayerToken, false)
  assert.equal(publicRecord.hasJudgeToken, false, '公开主持进程不继承私密裁定令牌')
  for (let attempt = 0; attempt < 80 && !(await readTrace('private.trace')); attempt++) await delay(25)
  const privateRecord = JSON.parse((await readTrace('private.trace')).split('\n')[0]!)
  assert.equal(privateRecord.hasPlayerToken, true)
  assert.equal(privateRecord.hasJudgeToken, true)
  trial.onRoomEnded('0ABC12')
  await waitFor(text => text.includes('stopped'))
})

test('生产 Worker 的公开主持端口对真实房间路由发言成功：Worker 从路由读回公开视图算出的指纹必须被服务端接受', async t => {
  const readToken = 'fixture-real-worker-read'
  const writeToken = 'fixture-real-worker-write'
  let time = 10_000
  const api = createTableApi({
    profile: dayProfile(), publicHostToken: readToken, publicHostWriteToken: writeToken,
    now: () => time, schedule: () => () => {},
  })
  api.server.listen(0, '127.0.0.1')
  t.after(api.close)
  await once(api.server, 'listening')
  const base = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`
  const { roomId } = await openRoom(api, base)
  // 走生产 Worker 的端口与公开视图清洗，不手写期望字符串。
  const hostPort = createPublicHostPort({ baseUrl: base, roomId, readToken, writeToken })
  const view = await hostPort.read()
  assert(view)
  assert.equal('grimoire' in view, false, '从真实路由读回的公开视图不带魔典')
  const stage = publicHostStageFingerprint(view)
  assert(stage, '真实白天阶段必须可生成指纹')
  const receipt = await hostPort.speak('请各位按顺序发言。', stage)
  assert.equal(receipt.ok, true, 'Worker 指纹必须被真实服务端路由接受；漂移不能再表现为静默 STALE_STAGE')
  const accepted = await hostPort.read()
  assert(accepted)
  assert.equal(accepted.hostSpeech?.filter(speech => speech.text === '请各位按顺序发言。').length, 1, '接受后必须真的进入公开投影')
  // 阶段推进后旧指纹仍须被拒，证明接受不是因为放宽或关闭了校验。
  time += 90_000
  const next = await hostPort.read()
  assert(next)
  assert.notEqual(publicHostStageFingerprint(next), stage, '阶段字段变化必须改变指纹')
  // Worker 端口把 409 视为失败并抛错；这里确认旧指纹确实被拒而不是被接受。
  await assert.rejects(() => hostPort.speak('旧阶段的播报。', stage), /HTTP 409/)
  const nextStage = publicHostStageFingerprint(next)
  assert(nextStage)
  assert.equal((await hostPort.speak('新阶段可以发言。', nextStage)).ok, true, '新阶段指纹必须可用')
})
