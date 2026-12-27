import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { createMechanismModule, readMechanismRules, scriptForRoles } from '../../../packages/engine/src/mechanism-rules.ts'
import type { MechanismRules } from '../../../packages/engine/src/mechanism-schema.ts'
import { RuleMatch } from '../../../packages/engine/src/rule-match.ts'
import { parseScriptJson } from '../../../packages/script-format/src/index.ts'
import type { ScriptDocument } from '../../../packages/script-format/src/index.ts'
import type { TableProfile } from '../../../packages/room/src/table.ts'

export async function readTableFiles(scriptFile: string, ruleFile: string) {
  const [scriptText, ruleText] = await Promise.all([readFile(scriptFile, 'utf8'), readFile(ruleFile, 'utf8')])
  const parsed = parseScriptJson(scriptText)
  if (!parsed.ok) throw new Error(parsed.issues.map(issue => issue.message).join('，'))
  const name = parsed.document.metadata?.name
  const title = typeof name === 'string' && name ? name : basename(scriptFile, extname(scriptFile))
  return { script: parsed.document, input: JSON.parse(ruleText) as unknown, title }
}

export function createTableProfile(script: ScriptDocument, rules: MechanismRules,
  lineup: readonly string[] | (() => readonly string[]), title: string): TableProfile {
  const sample = typeof lineup === 'function' ? lineup() : lineup
  const seats = sample.map((_, index) => index + 1)
  const initialModule = createMechanismModule(rules, sample)
  const build = (module: ReturnType<typeof createMechanismModule>, at: number) =>
    RuleMatch.start({ script, seats, binding: module.binding, module }, at)
  const preflight = build(initialModule, Date.now())
  if (!preflight.ok) throw new Error(preflight.coverage.issues.map(issue => issue.message).join('，'))
  return {
    title,
    seats,
    roleNames: Object.fromEntries(script.roles.flatMap(({ id, source }) =>
      typeof source === 'object' && typeof source.name === 'string' ? [[id, source.name]] : [])),
    start(at) {
      const module = typeof lineup === 'function' ? createMechanismModule(rules, lineup()) : initialModule
      const result = build(module, at)
      return result.ok ? result.match : null
    },
  }
}

export function prepareTableProfile(script: ScriptDocument, input: unknown, deal: readonly string[], title: string): TableProfile {
  const rules = readMechanismRules(input)
  const roleIds = rules.roles.map(role => role.id)
  const configuredScript = script.roles.length === roleIds.length ? script : scriptForRoles(script, roleIds)
  return createTableProfile(configuredScript, rules, deal, title)
}

/** 只接受本机操作员配置的标准剧本、既有规则和阵容。 */
export async function readTableProfile(scriptFile: string, ruleFile: string, deal: readonly string[]): Promise<TableProfile> {
  const { script, input, title } = await readTableFiles(scriptFile, ruleFile)
  return prepareTableProfile(script, input, deal, title)
}
