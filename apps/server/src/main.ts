import { parseArgs } from 'node:util'
import { createSimulatedPlayer } from '../../agent-worker/src/simulated-player.ts'
import { readTableProfile } from './profile.ts'
import { createTableApi } from './table-api.ts'

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      rules: { type: 'string' }, deal: { type: 'string' }, host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '3000' }, help: { type: 'boolean' },
    },
  })
  const [script] = positionals
  if (values.help || !script || positionals.length !== 1 || !values.rules || !values.deal) {
    console.log('用法：node apps/server/src/main.ts <剧本.json> --rules <规则.json> --deal 角色ID,角色ID,... [--host 127.0.0.1] [--port 3000]')
    if (!values.help) process.exitCode = 2
  } else {
    const port = Number(values.port)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('端口需要是 1 到 65535 的整数')
    const profile = await readTableProfile(script, values.rules, values.deal.split(',').map(id => id.trim()))
    const { server, close } = createTableApi({ profile, attachAi: createSimulatedPlayer })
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
