import { parseArgs } from 'node:util'
import { createSimulatedPlayer } from '../../agent-worker/src/simulated-player.ts'
import { createLocalTrial } from './local-trial.ts'
import { createDeveloperRooms } from './developer-room.ts'
import { readLocalTableProfile } from './profile-local.ts'
import { createTableApi } from './table-api.ts'

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      rules: { type: 'string' }, deal: { type: 'string' }, players: { type: 'string' }, seed: { type: 'string' },
      developer: { type: 'boolean' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '3000' }, dsh: { type: 'boolean' }, help: { type: 'boolean' },
    },
  })
  const [script] = positionals
  if (values.help || !script || positionals.length !== 1 || !values.rules) {
    console.log('用法：node apps/server/src/main.ts <剧本.json> --rules <规则或角色库.json> [--deal 角色ID,角色ID,... | --players 10 --seed 1] [--host 127.0.0.1] [--port 3000] [--dsh [--developer]]')
    if (!values.help) process.exitCode = 2
  } else {
    const port = Number(values.port)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('端口需要是 1 到 65535 的整数')
    const developerToken = values.developer ? process.env.BOTC_DEVELOPER_TOKEN?.trim() : undefined
    if (values.developer && (!values.dsh || !developerToken || developerToken.length < 32 ||
        developerToken === process.env.BOTC_MODEL_API_KEY?.trim())) {
      throw new Error('--developer 需要 --dsh 和单独的 BOTC_DEVELOPER_TOKEN，至少 32 个字符')
    }
    const developer = developerToken ? createDeveloperRooms() : undefined
    const trial = values.dsh ? createLocalTrial({ host: values.host, port, developer }) : undefined
    const profile = await readLocalTableProfile(script, values.rules, values)
    const roomOptions = trial ? {
      adjudicatorToken: trial.adjudicatorToken, playerAgentToken: trial.playerAgentToken,
      onRoomStarted: trial.onRoomStarted,
    } : {
      attachAi: createSimulatedPlayer, adjudicatorToken: process.env.BOTC_ADJUDICATOR_TOKEN,
      playerAgentToken: process.env.BOTC_PLAYER_AGENT_TOKEN,
    }
    const { server, close: closeApi } = createTableApi({
      profile, ...roomOptions, publicHostToken: process.env.BOTC_PUBLIC_HOST_TOKEN,
      ...(developer && developerToken ? { developer: { token: developerToken, rooms: developer } } : {}),
    })
    const close = () => {
      trial?.close()
      closeApi()
      developer?.close()
    }
    process.once('SIGINT', close)
    process.once('SIGTERM', close)
    server.once('error', (error: Error) => {
      console.error(error.message)
      close()
      process.exitCode = 1
    })
    server.listen(port, values.host, () => {
      console.log(`房间服务已监听 http://${values.host}:${port}`)
    })
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
