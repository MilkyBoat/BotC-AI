import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMechanismModule, readMechanismRules, scriptForRoles } from '../../../packages/engine/src/mechanism-rules.ts'
import type { MechanismRules } from '../../../packages/engine/src/mechanism-schema.ts'
import { RuleMatch } from '../../../packages/engine/src/rule-match.ts'
import { parseScriptJson } from '../../../packages/script-format/src/index.ts'
import { readPublicGameRules, buildTableBook } from '../../../packages/engine/src/table-book.ts'
import type { AdjudicatorStrategy, PlayerStrategy, PublicHostStrategy, TableBook } from '../../../packages/contracts/src/materials.ts'
import { bindStrategyLibrary, selectAdjudicatorStrategy, selectPlayerStrategy, selectPublicHostStrategy } from '../../../packages/agent-player/src/strategy-library.ts'
import type { ScriptDocument } from '../../../packages/script-format/src/index.ts'
import type { TableProfile } from '../../../packages/room/src/table.ts'

export const tableRulesPath = fileURLToPath(new URL('../../../data/rule/table-rules.json', import.meta.url))
export const strategyLibraryPath = fileURLToPath(new URL('../../../data/rule/strategies.json', import.meta.url))

export async function readTableFiles(scriptFile: string, ruleFile: string, publicRulesFile = tableRulesPath, strategyFile = strategyLibraryPath) {
  const [scriptText, ruleText, publicRulesText, strategyText] = await Promise.all([
    readFile(scriptFile, 'utf8'), readFile(ruleFile, 'utf8'), readFile(publicRulesFile, 'utf8'), readFile(strategyFile, 'utf8'),
  ])
  const parsed = parseScriptJson(scriptText)
  if (!parsed.ok) throw new Error(parsed.issues.map(issue => issue.message).join('，'))
  const name = parsed.document.metadata?.name
  const title = typeof name === 'string' && name ? name : basename(scriptFile, extname(scriptFile))
  return { script: parsed.document, input: JSON.parse(ruleText) as unknown,
    publicRules: JSON.parse(publicRulesText) as unknown, strategies: JSON.parse(strategyText) as unknown, title }
}

function tableBookFor(script: ScriptDocument, version: string, publicRules: unknown): TableBook {
  return buildTableBook(script, version, readPublicGameRules(publicRules, version))
}

export function createTableProfile(script: ScriptDocument, rules: MechanismRules,
  lineup: readonly string[] | (() => readonly string[]), title: string, publicRules: unknown, strategyValue?: unknown): TableProfile {
  const strategies = bindStrategyLibrary(strategyValue, rules.game.version)
  const availableRoles = [...new Set(rules.roles.map(role => role.id))]
  const sample = typeof lineup === 'function' ? lineup() : lineup
  const seats = sample.map((_, index) => index + 1)
  const initialModule = createMechanismModule(rules, sample)
  const build = (module: ReturnType<typeof createMechanismModule>, at: number, controllers?: Readonly<Record<number, 'human' | 'ai'>>) =>
    RuleMatch.start({ script, seats, binding: module.binding, module, ...(controllers ? { controllers } : {}) }, at)
  const preflight = build(initialModule, Date.now())
  if (!preflight.ok) throw new Error(preflight.coverage.issues.map(issue => issue.message).join('，'))
  return {
    title,
    seats,
    book: tableBookFor(script, rules.game.version, publicRules),
    roleNames: Object.fromEntries(script.roles.flatMap(({ id, source }) =>
      typeof source === 'object' && typeof source.name === 'string' ? [[id, source.name]] : [])),
    ...(strategies ? {
      playerStrategy: (perceivedRoleId?: string): PlayerStrategy => selectPlayerStrategy(strategies, perceivedRoleId),
      adjudicatorStrategy: selectAdjudicatorStrategy(strategies, availableRoles),
      publicHostStrategy: selectPublicHostStrategy(strategies),
    } : {}),
    start(at, controllers) {
      const module = typeof lineup === 'function' ? createMechanismModule(rules, lineup()) : initialModule
      const result = build(module, at, controllers)
      return result.ok ? result.match : null
    },
  }
}

export function prepareTableProfile(script: ScriptDocument, input: unknown, deal: readonly string[], title: string, publicRules: unknown, strategyValue?: unknown): TableProfile {
  const rules = readMechanismRules(input)
  const roleIds = rules.roles.map(role => role.id)
  const configuredScript = script.roles.length === roleIds.length ? script : scriptForRoles(script, roleIds)
  return createTableProfile(configuredScript, rules, deal, title, publicRules, strategyValue)
}

/** 只接受本机操作员配置的标准剧本、既有规则和阵容。 */
export async function readTableProfile(scriptFile: string, ruleFile: string, deal: readonly string[]): Promise<TableProfile> {
  const { script, input, publicRules, strategies, title } = await readTableFiles(scriptFile, ruleFile)
  return prepareTableProfile(script, input, deal, title, publicRules, strategies)
}
