import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { readDshOutputBudget, readPublicHostReasoning } from './dsh-model-budget.ts'
import { createDshPublicHostRuntime, loadPublicHostPort } from './dsh-public-host.ts'
import { reportModelUsage } from './dsh-model-usage.ts'
import type { DeveloperEvent } from '../../../packages/contracts/src/developer.ts'

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    room: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('用法：node apps/agent-worker/src/main.ts --room 房间号\n需要 BOTC_PUBLIC_HOST_WRITE_TOKEN、BOTC_MODEL、BOTC_MODEL_BASE_URL 和 BOTC_MODEL_API_KEY')
    return
  }
  const { room } = values
  if (!room || !/^[0-9A-F]{6}$/.test(room)) throw new Error('请指定六位大写房间号')
  const model = process.env.BOTC_MODEL?.trim()
  const baseUrl = process.env.BOTC_MODEL_BASE_URL?.trim()
  if (!model || !baseUrl || !process.env.BOTC_MODEL_API_KEY?.trim()) {
    throw new Error('公开主持需要 BOTC_MODEL、BOTC_MODEL_BASE_URL 和 BOTC_MODEL_API_KEY')
  }
  const url = new URL(baseUrl)
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
      url.username || url.password || url.search || url.hash || /\/chat\/completions\/?$/.test(url.pathname)) {
    throw new Error('BOTC_MODEL_BASE_URL 需为 HTTPS 或本机 HTTP 的 API 根地址')
  }

  const port = loadPublicHostPort(process.env, room)
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let runtime: Awaited<ReturnType<typeof createDshPublicHostRuntime>> | undefined
  try {
    runtime = await createDshPublicHostRuntime({
      model, baseUrl, maxTokens: readDshOutputBudget(process.env.BOTC_MODEL_MAX_TOKENS),
      reasoning: readPublicHostReasoning(process.env),
    })
    const actor = runtime.bind({ port,
      ...(process.env.BOTC_RECORD_MODEL_USAGE === '1' && process.channel ? { onModelUsage: reportModelUsage } : {}),
      ...(process.channel ? { onDeveloperEvent(event: DeveloperEvent) {
        if (process.connected) process.send?.({ type: 'botc-developer', event }, undefined, undefined, () => {})
      } } : {}),
    })
    while (!controller.signal.aborted && !actor.finished) {
      await actor.poll(controller.signal)
      if (!actor.finished) await sleep(1000, undefined, { signal: controller.signal })
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    await runtime?.close()
  }
}

void main().catch(() => {
  console.error('BotC 公开主持未能运行，请检查配置、房间会话和本机服务。')
  process.exitCode = 1
})
