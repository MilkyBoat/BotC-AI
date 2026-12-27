import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { DeveloperRooms } from './developer-room.ts'

const dshWorker = fileURLToPath(new URL('../../agent-worker/src/dsh-main.ts', import.meta.url))

interface LocalTrialOptions {
  host: string
  port: number
  env?: NodeJS.ProcessEnv
  workerPath?: string
  developer?: DeveloperRooms | undefined
}

export function createLocalTrial({ host, port, env = process.env, workerPath = dshWorker, developer }: LocalTrialOptions) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('--dsh 只支持本机回环地址')
  const model = env.BOTC_MODEL?.trim()
  const modelBaseUrl = env.BOTC_MODEL_BASE_URL?.trim()
  const modelApiKey = env.BOTC_MODEL_API_KEY?.trim()
  if (!model || !modelBaseUrl || !modelApiKey) {
    throw new Error('--dsh 需要 BOTC_MODEL、BOTC_MODEL_BASE_URL 和 BOTC_MODEL_API_KEY')
  }

  const playerAgentToken = env.BOTC_PLAYER_AGENT_TOKEN?.trim() || randomBytes(32).toString('hex')
  const adjudicatorToken = env.BOTC_ADJUDICATOR_TOKEN?.trim() || randomBytes(32).toString('hex')
  const workerEnv = {
    BOTC_ROOM_URL: `http://${host === '::1' ? '[::1]' : host}:${port}`,
    BOTC_PLAYER_AGENT_TOKEN: playerAgentToken,
    BOTC_ADJUDICATOR_TOKEN: adjudicatorToken,
    BOTC_MODEL: model,
    BOTC_MODEL_BASE_URL: modelBaseUrl,
    BOTC_MODEL_API_KEY: modelApiKey,
    ...(env.BOTC_MODEL_MAX_TOKENS === undefined ? {} : { BOTC_MODEL_MAX_TOKENS: env.BOTC_MODEL_MAX_TOKENS }),
  }
  const workers = new Map<string, ChildProcess>()
  let closing = false

  function onRoomStarted(roomId: string, aiSeats: readonly number[]) {
    if (closing || workers.has(roomId)) return
    const args = [workerPath, '--room', roomId, '--adjudicator', ...aiSeats.flatMap(seat => ['--seat', String(seat)])]
    developer?.start(roomId, aiSeats)
    try {
      const worker = spawn(process.execPath, args, {
        env: workerEnv, stdio: developer ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore',
      })
      workers.set(roomId, worker)
      if (developer) {
        worker.on('message', message => developer.record(roomId, message))
        worker.once('spawn', () => {
          if (workers.get(roomId) === worker) developer.status(roomId, 'running')
        })
      }
      worker.once('error', () => {
        if (workers.delete(roomId)) {
          developer?.status(roomId, 'failed')
          if (!closing) console.error(`房间 ${roomId} 的 DSH 进程启动失败`)
        }
      })
      worker.once('exit', (code, signal) => {
        if (workers.delete(roomId)) {
          developer?.status(roomId, code === 0 || closing ? 'stopped' : 'failed')
          if (!closing && code !== 0) console.error(`房间 ${roomId} 的 DSH 进程已退出（${code ?? signal}）`)
        }
      })
    } catch {
      developer?.status(roomId, 'failed')
      console.error(`房间 ${roomId} 的 DSH 进程启动失败`)
    }
  }

  function onRoomEnded(roomId: string) {
    const worker = workers.get(roomId)
    if (!worker) return
    workers.delete(roomId)
    developer?.status(roomId, 'stopped')
    const timeout = setTimeout(() => worker.kill('SIGKILL'), 1500)
    timeout.unref()
    worker.once('exit', () => clearTimeout(timeout))
    worker.kill('SIGTERM')
  }

  function close() {
    if (closing) return
    closing = true
    for (const roomId of workers.keys()) onRoomEnded(roomId)
  }

  return { playerAgentToken, adjudicatorToken, onRoomStarted, onRoomEnded, close }
}
