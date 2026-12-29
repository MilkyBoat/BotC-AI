import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import type { Receipt } from '../../../packages/contracts/src/index.ts'
import type { ModelUsageRecord } from '../../../packages/contracts/src/developer.ts'
import type { TableAction } from '../../../packages/contracts/src/table.ts'
import { createLocalTrial } from '../src/local-trial.ts'
import { createTableApi } from '../src/table-api.ts'
import { createFixtureProfile } from './fixture.ts'

const env = {
  BOTC_MODEL: '本机测试模型',
  BOTC_MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
  BOTC_MODEL_API_KEY: 'mock-only',
  BOTC_MODEL_MAX_TOKENS: '6144',
  BOTC_MODEL_REASONING: 'low',
  BOTC_MODERATOR_MODEL_REASONING: 'off',
  BOTC_DSH_TEST_PARENT_ONLY: 'not-for-worker',
}

test('本机试局在开局时绑定空席和裁定身份，关闭时回收子进程', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'botc-local-trial-'))
  const workerPath = join(directory, 'worker.mjs')
  const tracePath = join(directory, 'trace')
  await writeFile(workerPath, `
import { appendFileSync } from 'node:fs'
const trace = new URL('./trace', import.meta.url)
process.on('SIGTERM', () => {
  appendFileSync(trace, 'stopped\\n')
  process.exit(0)
})
setInterval(() => {}, 1000)
appendFileSync(trace, JSON.stringify({
  args: process.argv.slice(2),
  roomUrl: process.env.BOTC_ROOM_URL,
  hasModel: process.env.BOTC_MODEL_API_KEY === 'mock-only',
  maxTokens: process.env.BOTC_MODEL_MAX_TOKENS,
  reasoning: process.env.BOTC_MODEL_REASONING,
  moderatorReasoning: process.env.BOTC_MODERATOR_MODEL_REASONING,
  separateTokens: !!process.env.BOTC_PLAYER_AGENT_TOKEN && !!process.env.BOTC_ADJUDICATOR_TOKEN &&
    process.env.BOTC_PLAYER_AGENT_TOKEN !== process.env.BOTC_ADJUDICATOR_TOKEN,
  hasOtherEnv: 'BOTC_DSH_TEST_PARENT_ONLY' in process.env,
}) + '\\n')
`)
  const trial = createLocalTrial({ host: '127.0.0.1', port: 1234, env, workerPath })
  assert.notEqual(trial.playerAgentToken, trial.adjudicatorToken)
  const starts: string[] = []
  const api = createTableApi({
    profile: createFixtureProfile(), playerAgentToken: trial.playerAgentToken, adjudicatorToken: trial.adjudicatorToken,
    onRoomStarted(roomId, seats) {
      starts.push(roomId)
      trial.onRoomStarted(roomId, seats)
    },
  })
  api.server.listen(0, '127.0.0.1')
  t.after(async () => {
    trial.close()
    api.close()
    await rm(directory, { recursive: true, force: true })
  })
  await once(api.server, 'listening')
  const address = api.server.address()
  assert(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const created = await fetch(base + '/api/rooms', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '本机试局' }),
  })
  assert.equal(created.status, 201)
  const { roomId } = await created.json() as { roomId: string }
  const cookie = created.headers.get('set-cookie')?.split(';', 1)[0]
  assert(cookie)
  async function command(requestId: string, action: TableAction): Promise<Receipt> {
    const response = await fetch(`${base}/api/rooms/${roomId}/commands`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie! },
      body: JSON.stringify({ requestId, epoch: 0, action }),
    })
    assert.equal(response.status, 200)
    return await response.json() as Receipt
  }

  assert.equal((await command('premature', { type: 'room.start' })).ok, false)
  assert.equal((await command('ready', { type: 'room.ready', ready: true })).ok, true)
  assert.deepEqual(starts, [])
  assert.deepEqual(await command('start', { type: 'room.start' }), { ok: true, requestId: 'start', replayed: false })
  assert.deepEqual(await command('start', { type: 'room.start' }), { ok: true, requestId: 'start', replayed: true })
  assert.deepEqual(starts, [roomId])

  async function waitForTrace(predicate: (trace: string) => boolean) {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const trace = await readFile(tracePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      if (predicate(trace)) return trace
      await delay(25)
    }
    assert.fail('未收到预期的本机子进程记录')
  }

  const started = await waitForTrace(trace => trace.endsWith('\n'))
  assert.deepEqual(JSON.parse(started), {
    args: ['--room', roomId, '--adjudicator', '--seat', '2', '--seat', '3'],
    roomUrl: 'http://127.0.0.1:1234', hasModel: true, maxTokens: '6144', reasoning: 'low', moderatorReasoning: 'off', separateTokens: true, hasOtherEnv: false,
  })
  trial.close()
  assert.equal(await waitForTrace(trace => trace.endsWith('stopped\n')), started + 'stopped\n')
})

test('真实本机模式把推理档位只传给玩家与裁定共用的 worker，独立公开主持不继承', async t => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { setTimeout: delay } = await import('node:timers/promises')
  const directory = await mkdtemp(join(tmpdir(), 'botc-reasoning-'))
  const trace = join(directory, 'trace')
  const worker = join(directory, 'worker.mjs')
  await writeFile(worker, `
import { appendFileSync } from 'node:fs'
const role = process.argv.includes('--adjudicator') ? 'private' : 'public'
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ role, reasoning: process.env.BOTC_MODEL_REASONING ?? null, moderatorReasoning: process.env.BOTC_MODERATOR_MODEL_REASONING ?? null }) + String.fromCharCode(10))
setInterval(() => {}, 1000)
`)
  const trial = createLocalTrial({
    host: '127.0.0.1', port: 4321, workerPath: worker, publicHostWorkerPath: worker,
    publicHost: true, env, developer: undefined,
  })
  t.after(async () => { trial.close(); await rm(directory, { recursive: true, force: true }) })
  trial.onRoomStarted('0ABC12', [2])
  let records: { role: string; reasoning: string | null; moderatorReasoning: string | null }[] = []
  for (let attempt = 0; attempt < 80; attempt++) {
    const text = await readFile(trace, 'utf8').catch(() => '')
    records = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as { role: string; reasoning: string | null; moderatorReasoning: string | null })
    if (records.length >= 2) break
    await delay(25)
  }
  const byRole = Object.fromEntries(records.map(record => [record.role, record.reasoning]))
  assert.equal(byRole.private, 'low')
  assert.equal(byRole.public, null)
  assert.equal(records.find(record => record.role === 'public')?.moderatorReasoning, null)
  assert.equal(records.find(record => record.role === 'private')?.moderatorReasoning, 'off')
})

test('未设置 BOTC_MODERATOR_MODEL_REASONING 时不额外注入，仍沿用玩家档', async t => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { setTimeout: delay } = await import('node:timers/promises')
  const directory = await mkdtemp(join(tmpdir(), 'botc-reasoning-default-'))
  const trace = join(directory, 'trace')
  const worker = join(directory, 'worker.mjs')
  await writeFile(worker, `
import { appendFileSync } from 'node:fs'
const role = process.argv.includes('--adjudicator') ? 'private' : 'public'
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({
  role,
  hasModeratorReasoning: 'BOTC_MODERATOR_MODEL_REASONING' in process.env,
  reasoning: process.env.BOTC_MODEL_REASONING ?? null,
}) + String.fromCharCode(10))
setInterval(() => {}, 1000)
`)
  const { BOTC_MODERATOR_MODEL_REASONING: _, ...envWithoutModerator } = env
  const trial = createLocalTrial({
    host: '127.0.0.1', port: 4322, workerPath: worker, publicHostWorkerPath: worker,
    publicHost: true, env: envWithoutModerator, developer: undefined,
  })
  t.after(async () => { trial.close(); await rm(directory, { recursive: true, force: true }) })
  trial.onRoomStarted('0ABC13', [2])
  let records: { role: string; reasoning: string | null; hasModeratorReasoning: boolean }[] = []
  for (let attempt = 0; attempt < 80; attempt++) {
    const text = await readFile(trace, 'utf8').catch(() => '')
    records = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as { role: string; reasoning: string | null; hasModeratorReasoning: boolean })
    if (records.length >= 2) break
    await delay(25)
  }
  assert.equal(records.find(record => record.role === 'private')?.reasoning, 'low')
  assert.equal(records.find(record => record.role === 'private')?.hasModeratorReasoning, false)
  assert.equal(records.find(record => record.role === 'public')?.hasModeratorReasoning, false)
})

test('真实本机模式要求模型配置且不监听外部地址', () => {
  assert.throws(() => createLocalTrial({ host: '0.0.0.0', port: 3000, env }), /本机回环/)
  assert.throws(() => createLocalTrial({ host: '127.0.0.1', port: 3000, env: {} }), /BOTC_MODEL_API_KEY/)
})

test('模型用量经两个子进程共用的本机通道记录，房号由父进程确定', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'botc-model-usage-'))
  const worker = join(directory, 'worker.mjs')
  await writeFile(worker, `
if (process.env.BOTC_RECORD_MODEL_USAGE !== '1' || !process.send) process.exit(1)
const actor = process.argv.includes('--adjudicator') ? 'moderator' : 'publicHost'
process.send({ type: 'botc-model-usage', roomId: 'WRONG', record: {
  actor, requestId: actor, at: new Date().toISOString(), model: 'fixture', source: 'decision', phase: 'ended',
  status: 'completed', elapsedMs: 1, prompt: '不应记录',
  usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 5, text: '不应记录' },
} })
setInterval(() => {}, 1000)
`)
  const records: { roomId: string; record: ModelUsageRecord }[] = []
  const trial = createLocalTrial({ host: '127.0.0.1', port: 4321, workerPath: worker, publicHostWorkerPath: worker,
    publicHost: true, env, onModelUsage: (roomId, record) => records.push({ roomId, record }),
  })
  t.after(async () => { trial.close(); await rm(directory, { recursive: true, force: true }) })
  trial.onRoomStarted('0ABC12', [])
  for (let i = 0; i < 80 && records.length < 2; i++) await delay(25)
  assert.deepEqual(records.map(item => item.record.actor).sort(), ['moderator', 'publicHost'])
  assert.ok(!JSON.stringify(records).includes('不应记录'))
  assert.ok(records.every(item => item.roomId === '0ABC12' && item.record.phase === 'ended' && item.record.usage?.cacheReadTokens === 5))
})
