import { readFile, readdir } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { randomInt } from 'node:crypto'
import { parseScriptJson } from '../../../packages/script-format/src/index.ts'
import type { ScriptDocument } from '../../../packages/script-format/src/index.ts'
import { readRoleLibrary, rulesForScript } from '../../../packages/engine/src/role-library.ts'
import { randomLineup, seededRandom } from '../../../packages/engine/src/random-lineup.ts'
import { buildScriptCatalog } from '../../../packages/engine/src/script-catalog.ts'
import type { ScriptCatalogEntry } from '../../../packages/contracts/src/catalog.ts'
import type { RoomSetupView } from '../../../packages/contracts/src/table.ts'
import { createTableProfile, tableRulesPath, strategyLibraryPath } from './profile.ts'
import type { TableProfile } from '../../../packages/room/src/table.ts'

export interface RoomProfileSelection {
  profile: TableProfile
  setup: RoomSetupView
  hostSeated: boolean
  humanSeats: number[]
  aiSeats: number[]
}

export interface ScriptRegistry {
  entries: readonly ScriptCatalogEntry[]
  defaultScriptId: string
  defaultPlayerCount: number
  profileFor(scriptId: string, playerCount: number, hostSeated: boolean, aiSeats: readonly number[]): Promise<RoomProfileSelection>
}

/** 目录读取 data/script 中已有的标准 JSON（含仅本机存在的文件），不生成任何角色规则。 */
export async function loadScriptRegistry(scriptDir: string, ruleFile: string, defaultScriptId?: string, defaultPlayerCount = 8): Promise<ScriptRegistry> {
  const directory = resolve(scriptDir)
  const files = (await readdir(directory)).filter(name => name.toLowerCase().endsWith('.json'))
  const sources = await Promise.all(files.sort().map(async name => ({
    id: basename(name, extname(name)),
    file: join(directory, name),
    text: await readFile(join(directory, name), 'utf8'),
  })))
  const libraryValue = JSON.parse(await readFile(resolve(ruleFile), 'utf8')) as unknown
  const library = readRoleLibrary(libraryValue)
  const entries = buildScriptCatalog(sources.map(({ id, text }) => ({ id, text })), libraryValue)
  const available = entries.filter(entry => entry.available)
  const preferred = defaultScriptId ?? (sources.find(source => source.id.replace(/^#/, '') === '暗流涌动')?.id)
  const fallback = available[0]?.id ?? entries[0]?.id ?? ''
  const selectedDefault = defaultScriptId && entries.some(entry => entry.id === defaultScriptId)
    ? defaultScriptId
    : (preferred && entries.some(entry => entry.id === preferred && entry.available) ? preferred : fallback)
  const publicRulesValue = JSON.parse(await readFile(tableRulesPath, 'utf8')) as unknown
  const strategiesValue = JSON.parse(await readFile(strategyLibraryPath, 'utf8')) as unknown

  return {
    entries,
    defaultScriptId: selectedDefault,
    defaultPlayerCount,
    async profileFor(scriptId, playerCount, hostSeated, aiSeats) {
      const entry = entries.find(item => item.id === scriptId)
      if (!entry) throw new Error('未找到剧本目录条目')
      const source = sources.find(item => item.id === scriptId)
      if (!source) throw new Error('未找到剧本文件')
      if (!entry.availableCounts.includes(playerCount)) throw new Error(`该剧本不支持 ${playerCount} 人开局`)
      if (aiSeats.some(seat => !Number.isSafeInteger(seat) || seat < 1 || seat > playerCount) ||
          new Set(aiSeats).size !== aiSeats.length) throw new Error('AI 席位配置无效')
      if (hostSeated && aiSeats.includes(1)) throw new Error('房主席位不能同时交给 AI')
      const parsed = parseScriptJson(source.text)
      if (!parsed.ok) throw new Error(parsed.issues.map(issue => issue.message).join('，'))
      const document: ScriptDocument = parsed.document
      const rules = rulesForScript(library, document)
      const title = typeof document.metadata?.name === 'string' && document.metadata.name ? document.metadata.name : entry.name
      const profile = createTableProfile(document, rules,
        () => randomLineup(document, playerCount, seededRandom(randomInt(2 ** 32))).deal,
        title, publicRulesValue, strategiesValue)
      const humanSeats = Array.from({ length: playerCount }, (_, index) => index + 1).filter(seat => !aiSeats.includes(seat))
      const setup: RoomSetupView = {
        scriptId: entry.id, scriptName: entry.name, playerCount, aiSeats: [...aiSeats].sort((a, b) => a - b), hostSeated,
      }
      return { profile, setup, hostSeated, humanSeats, aiSeats: [...aiSeats] }
    },
  }
}
