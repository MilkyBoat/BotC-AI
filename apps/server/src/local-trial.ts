import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { DeveloperEvent, ModelUsageRecord } from '../../../packages/contracts/src/developer.ts'
import type { DeveloperRooms } from './developer-room.ts'

const dshWorker = fileURLToPath(new URL('../../agent-worker/src/dsh-main.ts', import.meta.url))
const dshPublicHostWorker = fileURLToPath(new URL('../../agent-worker/src/main.ts', import.meta.url))

interface LocalTrialOptions {
  host: string
  port: number
  env?: NodeJS.ProcessEnv
  workerPath?: string
  publicHostWorkerPath?: string
  publicHost?: boolean
  developer?: DeveloperRooms | undefined
  onModelUsage?: (roomId: string, record: ModelUsageRecord) => void
}

/** 归档只接收计量字段，不透传子进程附带的正文或嵌套字段。 */
function usageFields(record: ModelUsageRecord): ModelUsageRecord {
  const { actor, requestId, at, model, source, scene } = record
  const base = { actor, requestId, at, model, source, scene }
  if (record.phase === 'started') return { ...base, phase: 'started' }
  const { status, elapsedMs, firstTokenMs, firstJsonTokenMs, textOutputs, usage } = record
  return { ...base, phase: 'ended', status, elapsedMs,
    ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
    ...(firstJsonTokenMs === undefined ? {} : { firstJsonTokenMs }),
    ...(textOutputs === undefined ? {} : { textOutputs }),
    ...(usage ? { usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
      ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
      ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
    } } : {}),
  }
}

export function createLocalTrial({ host, port, env = process.env, workerPath = dshWorker, publicHostWorkerPath = dshPublicHostWorker, publicHost = false, developer, onModelUsage }: LocalTrialOptions) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('本机试局只支持本机回环地址')
  const model = env.BOTC_MODEL?.trim()
  const modelBaseUrl = env.BOTC_MODEL_BASE_URL?.trim()
  const modelApiKey = env.BOTC_MODEL_API_KEY?.trim()
  if (!model || !modelBaseUrl || !modelApiKey) {
    throw new Error('需要配置 BOTC_MODEL、BOTC_MODEL_BASE_URL 和 BOTC_MODEL_API_KEY')
  }

  const playerAgentToken = env.BOTC_PLAYER_AGENT_TOKEN?.trim() || randomBytes(32).toString('hex')
  const adjudicatorToken = env.BOTC_ADJUDICATOR_TOKEN?.trim() || randomBytes(32).toString('hex')
  const publicHostToken = env.BOTC_PUBLIC_HOST_TOKEN?.trim() || randomBytes(32).toString('hex')
  const publicHostWriteToken = env.BOTC_PUBLIC_HOST_WRITE_TOKEN?.trim() || randomBytes(32).toString('hex')
  if (playerAgentToken === adjudicatorToken) {
    throw new Error('玩家和裁定凭据必须不同')
  }
  if (publicHostToken === playerAgentToken || publicHostToken === adjudicatorToken) {
    throw new Error('公开主持凭据必须独立')
  }
  if (publicHostWriteToken === playerAgentToken || publicHostWriteToken === adjudicatorToken ||
      publicHostWriteToken === publicHostToken) {
    throw new Error('公开主持凭据必须独立')
  }
  const roomUrl = `http://${host === '::1' ? '[::1]' : host}:${port}`
  const modelEnv = {
    BOTC_MODEL: model,
    BOTC_MODEL_BASE_URL: modelBaseUrl,
    BOTC_MODEL_API_KEY: modelApiKey,
    ...(onModelUsage ? { BOTC_RECORD_MODEL_USAGE: '1' } : {}),
    ...(env.BOTC_MODEL_MAX_TOKENS === undefined ? {} : { BOTC_MODEL_MAX_TOKENS: env.BOTC_MODEL_MAX_TOKENS }),
  }
  const workerEnv = {
    BOTC_ROOM_URL: roomUrl,
    BOTC_PLAYER_AGENT_TOKEN: playerAgentToken,
    BOTC_ADJUDICATOR_TOKEN: adjudicatorToken,
    ...modelEnv,
    // 试局推理档位由玩家/裁定共用 worker 按角色应用；独立公开主持不继承。
    ...(env.BOTC_MODEL_REASONING === undefined ? {} : { BOTC_MODEL_REASONING: env.BOTC_MODEL_REASONING }),
    ...(env.BOTC_MODERATOR_MODEL_REASONING === undefined ? {} : { BOTC_MODERATOR_MODEL_REASONING: env.BOTC_MODERATOR_MODEL_REASONING }),
  }
  const publicHostEnv = {
    BOTC_ROOM_URL: roomUrl,
    BOTC_PUBLIC_HOST_TOKEN: publicHostToken,
    BOTC_PUBLIC_HOST_WRITE_TOKEN: publicHostWriteToken,
    ...modelEnv,
  }
  const workers = new Map<string, ChildProcess>()
  const publicHostWorkers = new Map<string, ChildProcess>()
  let closing = false

  function spawnWorker(
    map: Map<string, ChildProcess>, roomId: string, args: string[], workerEnv: NodeJS.ProcessEnv, report: boolean,
  ) {
    const worker = spawn(process.execPath, args, {
      env: workerEnv, stdio: report || onModelUsage || developer ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore',
    })
    map.set(roomId, worker)
    if (developer || onModelUsage) worker.on('message', message => {
      // 房号由启动子进程的父进程绑定，不接受子进程自行指定房号。
      if (message && typeof message === 'object' && 'type' in message && message.type === 'botc-model-usage' &&
          'record' in message) {
        const record = usageFields(message.record as ModelUsageRecord)
        if (developer) developer.recordUsage(roomId, record)
        onModelUsage?.(roomId, record)
      } else if (developer) developer.record(roomId, message)
    })
    if (report && developer) {
      worker.once('spawn', () => {
        if (map.get(roomId) === worker) developer.status(roomId, 'running')
      })
    }
    worker.once('error', () => {
      if (map.delete(roomId)) {
        if (report) developer?.status(roomId, 'failed')
        if (!closing) console.error(`房间 ${roomId} 的 DSH 进程启动失败`)
      }
    })
    worker.once('exit', (code, signal) => {
      if (map.delete(roomId)) {
        if (report) developer?.status(roomId, code === 0 || closing ? 'stopped' : 'failed')
        if (!closing && code !== 0) console.error(`房间 ${roomId} 的 DSH 进程已退出（${code ?? signal}）`)
      }
    })
  }

  function onRoomStarted(roomId: string, aiSeats: readonly number[]) {
    if (closing || workers.has(roomId) || publicHostWorkers.has(roomId)) return
    const args = [workerPath, '--room', roomId, '--adjudicator', ...aiSeats.flatMap(seat => ['--seat', String(seat)])]
    developer?.start(roomId, aiSeats)
    try {
      spawnWorker(workers, roomId, args, workerEnv, true)
      if (publicHost) {
        spawnWorker(publicHostWorkers, roomId, [publicHostWorkerPath, '--room', roomId], publicHostEnv, false)
      }
    } catch {
      developer?.status(roomId, 'failed')
      console.error(`房间 ${roomId} 的 DSH 进程启动失败`)
    }
  }

  function stopWorker(map: Map<string, ChildProcess>, roomId: string) {
    const worker = map.get(roomId)
    if (!worker) return
    map.delete(roomId)
    const timeout = setTimeout(() => worker.kill('SIGKILL'), 1500)
    timeout.unref()
    worker.once('exit', () => clearTimeout(timeout))
    worker.kill('SIGTERM')
  }

  function onRoomEnded(roomId: string) {
    if (workers.has(roomId)) developer?.status(roomId, 'stopped')
    stopWorker(workers, roomId)
    stopWorker(publicHostWorkers, roomId)
  }

  function close() {
    if (closing) return
    closing = true
    for (const roomId of new Set([...workers.keys(), ...publicHostWorkers.keys()])) onRoomEnded(roomId)
  }

  return { playerAgentToken, adjudicatorToken, publicHostToken, publicHostWriteToken, onRoomStarted, onRoomEnded, close }
}
