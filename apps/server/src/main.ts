import { parseArgs } from 'node:util'
import { appendFileSync, writeFileSync } from 'node:fs'
import { createLocalTrial } from './local-trial.ts'
import { createDeveloperRooms } from './developer-room.ts'
import { readLocalTableProfile } from './profile-local.ts'
import { loadScriptRegistry } from './script-registry.ts'
import { dirname } from 'node:path'
import { readFile } from 'node:fs/promises'
import { createTableApi } from './table-api.ts'

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      rules: { type: 'string' }, deal: { type: 'string' }, players: { type: 'string' }, seed: { type: 'string' },
      developer: { type: 'boolean' }, 'all-ai': { type: 'boolean' }, 'model-usage-out': { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '3000' }, help: { type: 'boolean' },
    },
  })
  const [script] = positionals
  if (values.help || !script || positionals.length !== 1 || !values.rules) {
    console.log('用法：node apps/server/src/main.ts <剧本.json> --rules <规则或角色库.json> [--deal 角色ID,角色ID,... | --players 10 [--seed 1]] [--host 127.0.0.1] [--port 3000] [--developer] [--all-ai] [--model-usage-out <文件>]')
    if (!values.help) process.exitCode = 2
  } else {
    const port = Number(values.port)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('端口需要是 1 到 65535 的整数')
    const usagePath = values['model-usage-out']
    if (usagePath !== undefined && !usagePath.trim()) throw new Error('--model-usage-out 需要新的输出文件')
    const developer = values.developer ? createDeveloperRooms() : undefined
    const profile = await readLocalTableProfile(script, values.rules, values)
    const ruleFormat = (JSON.parse(await readFile(values.rules, 'utf8')) as { format?: unknown }).format
    const scripts = ruleFormat === 'role-library/1'
      ? await loadScriptRegistry(dirname(script), values.rules, undefined, profile.seats.length)
      : undefined
    let usageWriteFailed = false
    const trial = createLocalTrial({ host: values.host, port, developer, publicHost: true,
      onModelUsage(roomId, record) {
        if (record.phase !== 'ended' && (!usagePath || usageWriteFailed)) return
        const line = JSON.stringify({ ...record, roomId })
        if (record.phase === 'ended') console.log(`LLM ${line}`)
        if (usagePath && !usageWriteFailed) {
          try { appendFileSync(usagePath, line + '\n') }
          catch { usageWriteFailed = true; console.error('无法继续写入本机模型用量文件；此前记录可能不完整。') }
        }
      },
    })
    if (usagePath) writeFileSync(usagePath, '', { flag: 'wx', mode: 0o600 })
    const { server, close: closeApi, startAllAiRoom } = createTableApi({
      profile, scripts,
      adjudicatorToken: trial.adjudicatorToken,
      playerAgentToken: trial.playerAgentToken,
      publicHostToken: trial.publicHostToken,
      publicHostWriteToken: trial.publicHostWriteToken,
      onRoomStarted: trial.onRoomStarted,
      onRoomEnded: trial.onRoomEnded,
      ...(developer ? { developer } : {}),
    })
    const close = () => {
      trial.close()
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
      if (values['all-ai']) {
        try {
          console.log(`全 AI 房间已开始 ${startAllAiRoom()}`)
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error))
          process.exitCode = 1
          close()
        }
      }
    })
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
