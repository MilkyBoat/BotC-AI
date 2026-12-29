import { setTimeout } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { loadDemoModel } from '../../../packages/agent-runtime/src/chat-completion.ts'
import { createDemoDecisionLoop } from '../../../packages/agent-runtime/src/demo-decision.ts'
import { loadRoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'

const help = [
  '用法  node apps/agent-worker/src/demo-main.ts <房间号> <正整数席位|adjudicator> [--steps <n>]',
  '--steps 默认为 1，每轮间隔 500 毫秒。每次只运行一个已绑定的身份。',
  '模型配置  BOTC_MODEL_BASE_URL、BOTC_MODEL、BOTC_MODEL_API_KEY',
  '房间配置  BOTC_ROOM_URL、BOTC_PLAYER_AGENT_TOKEN 或 BOTC_ADJUDICATOR_TOKEN',
].join('\n')

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { help: { type: 'boolean' }, steps: { type: 'string', default: '1' } },
  })
  if (values.help) {
    console.log(help)
    return
  }
  const [roomId, role] = positionals
  const steps = Number(values.steps)
  if (positionals.length !== 2 || !roomId || !role ||
      (role !== 'adjudicator' && !/^[1-9][0-9]*$/.test(role)) ||
      !Number.isSafeInteger(steps) || steps < 1) throw new Error(help)
  const viewer = role === 'adjudicator' ? 'moderator' : Number(role)
  const room = loadRoomAgentPort(process.env, roomId, viewer)
  const invoke = loadDemoModel(process.env)
  const step = createDemoDecisionLoop({ room, invoke })
  const stop = new AbortController()
  const close = () => stop.abort()
  process.once('SIGINT', close)
  process.once('SIGTERM', close)

  try {
    for (let index = 0; index < steps; ++index) {
      console.log(JSON.stringify(await step(stop.signal)))
      if (index + 1 < steps) await setTimeout(500, undefined, { signal: stop.signal })
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error
  } finally {
    process.off('SIGINT', close)
    process.off('SIGTERM', close)
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Demo 运行失败')
  process.exitCode = 1
}
