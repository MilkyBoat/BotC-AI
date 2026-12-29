import { parseArgs } from 'node:util'
import { appendFileSync, writeFileSync } from 'node:fs'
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
      developer: { type: 'boolean' }, 'all-ai': { type: 'boolean' }, 'model-usage-out': { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '3000' }, dsh: { type: 'boolean' }, help: { type: 'boolean' },
    },
  })
  const [script] = positionals
  if (values.help || !script || positionals.length !== 1 || !values.rules) {
    console.log('用法：node apps/server/src/main.ts <剧本.json> --rules <规则或角色库.json> [--deal 角色ID,角色ID,... | --players 10 [--seed 1]] [--host 127.0.0.1] [--port 3000] [--dsh [--developer] [--all-ai] [--model-usage-out <文件>]]')
    if (!values.help) process.exitCode = 2
  } else {
    const port = Number(values.port)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('端口需要是 1 到 65535 的整数')
    if (values.developer && !values.dsh) throw new Error('--developer 需要本机 --dsh 模式')
    if (values['all-ai'] && !values.dsh) throw new Error('--all-ai 需要本机 --dsh 模式')
    const usagePath = values['model-usage-out']
    if (usagePath !== undefined && (!usagePath.trim() || !values.dsh)) throw new Error('--model-usage-out 需要本机 --dsh 模式和新的输出文件')
    const developer = values.developer ? createDeveloperRooms() : undefined
    if (!values.dsh && !process.env.BOTC_ADJUDICATOR_TOKEN) {
      const count = values.deal ? values.deal.split(',').filter(Boolean).length : Number(values.players)
      if (Number.isInteger(count) && count >= 7) {
        throw new Error('七人及以上对局需要私密主持选择恶魔伪装，请使用 --dsh 或配置 BOTC_ADJUDICATOR_TOKEN；不会在没有私密主持时静默等待超时')
      }
    }
    const profile = await readLocalTableProfile(script, values.rules, values)
    let usageWriteFailed = false
    const trial = values.dsh ? createLocalTrial({ host: values.host, port, developer, publicHost: true,
      ...(usagePath ? { onModelUsage(roomId, record) {
        if (usageWriteFailed) return
        try { appendFileSync(usagePath, JSON.stringify({ ...record, roomId }) + '\n') }
        catch { usageWriteFailed = true; console.error('无法继续写入本机模型用量文件；此前记录可能不完整。') }
      } } : {}),
    }) : undefined
    if (usagePath) writeFileSync(usagePath, '', { flag: 'wx', mode: 0o600 })
    const roomOptions = trial ? {
      adjudicatorToken: trial.adjudicatorToken, playerAgentToken: trial.playerAgentToken,
      onRoomStarted: trial.onRoomStarted, onRoomEnded: trial.onRoomEnded,
    } : {
      attachAi: createSimulatedPlayer, adjudicatorToken: process.env.BOTC_ADJUDICATOR_TOKEN,
      playerAgentToken: process.env.BOTC_PLAYER_AGENT_TOKEN,
    }
    const { server, close: closeApi, startAllAiRoom } = createTableApi({
      profile, ...roomOptions, publicHostToken: trial?.publicHostToken ?? process.env.BOTC_PUBLIC_HOST_TOKEN,
      publicHostWriteToken: trial?.publicHostWriteToken ?? process.env.BOTC_PUBLIC_HOST_WRITE_TOKEN,
      ...(developer ? { developer } : {}),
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
