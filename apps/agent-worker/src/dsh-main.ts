import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import type { RuleViewer } from '../../../packages/contracts/src/rules.ts'
import type { DeveloperEvent } from '../../../packages/contracts/src/developer.ts'
import { loadRoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import { createDshRoomRuntime } from './dsh-runtime.ts'
import { readDshOutputBudget, readWorkerReasoning } from './dsh-model-budget.ts'
import { DshSyntheticAdapter, selectFirstCandidate } from './dsh-stub.ts'
import { reportModelUsage } from './dsh-model-usage.ts'
import { readRoomPlayerCount } from './room-metadata.ts'

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    room: { type: 'string' }, seat: { type: 'string', multiple: true }, adjudicator: { type: 'boolean' },
    stub: { type: 'boolean' }, trace: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('用法：pnpm --filter @evolving/agent-worker dsh --room 房间号 [--seat 席位号 ...] [--adjudicator] [--stub] [--trace]')
    return
  }
  const { room, seat = [], adjudicator, stub, trace } = values
  if (!room || !/^[0-9A-F]{6}$/.test(room) || (!seat.length && !adjudicator)) {
    throw new Error('请指定六位大写房间号和至少一个席位或裁定身份')
  }
  if (seat.some(value => !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)))) {
    throw new Error('席位需为正整数')
  }
  const viewers: RuleViewer[] = [...new Set(seat.map(Number))]
  if (adjudicator) viewers.push('moderator')
  const ports = viewers.map(viewer => loadRoomAgentPort(process.env, room, viewer))
  const model = process.env.BOTC_MODEL?.trim()
  const baseUrl = process.env.BOTC_MODEL_BASE_URL?.trim()
  if (!stub && (!model || !baseUrl || !process.env.BOTC_MODEL_API_KEY?.trim())) {
    throw new Error('真实模型需要 BOTC_MODEL、BOTC_MODEL_BASE_URL 和 BOTC_MODEL_API_KEY')
  }
  if (!stub && baseUrl) {
    const url = new URL(baseUrl)
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
        url.username || url.password || url.search || url.hash || /\/chat\/completions\/?$/.test(url.pathname)) {
      throw new Error('BOTC_MODEL_BASE_URL 需为 HTTPS 或本机 HTTP 的 API 根地址')
    }
  }

  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let runtime: Awaited<ReturnType<typeof createDshRoomRuntime>> | undefined
  try {
    const playerSeats = viewers.filter((viewer): viewer is number => typeof viewer === 'number')
    const playerCount = playerSeats.length
      ? await readRoomPlayerCount(process.env, room, playerSeats[0]!)
      : undefined
    runtime = await createDshRoomRuntime(stub
      ? { model: 'botc-stub', adapter: new DshSyntheticAdapter(selectFirstCandidate) }
      : (() => {
          const { reasoning, moderatorReasoning } = readWorkerReasoning(process.env)
          return { model: model!, baseUrl: baseUrl!, maxTokens: readDshOutputBudget(process.env.BOTC_MODEL_MAX_TOKENS),
            reasoning, moderatorReasoning }
        })(), {
        ...(playerCount === undefined ? {} : { roomId: room, playerCount, aiSeats: playerSeats }),
      })
    const actors = ports.map(port => runtime!.bind({
      port,
      ...(process.env.BOTC_RECORD_MODEL_USAGE === '1' && process.channel ? { onModelUsage: reportModelUsage } : {}),
      ...(process.channel ? { onDeveloperEvent(event: DeveloperEvent) {
        if (process.connected) process.send?.({ type: 'botc-developer', event }, undefined, undefined, () => {})
      } } : {}),
      ...(trace ? { onTrace: event => console.log(JSON.stringify(event)) }
        : { onResult: result => console.log('BotC 窗口结果', port.viewer, result) }),
    }))
    while (!controller.signal.aborted) {
      await Promise.all(actors.map(actor => actor.poll(controller.signal)))
      await sleep(250, undefined, { signal: controller.signal })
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
  // 启动参数、模型、房间与裁定响应都可能含私有数据。
  console.error('BotC worker 未能运行，请检查配置、房间会话和本机服务。可用 --help 查看参数。')
  process.exitCode = 1
})
