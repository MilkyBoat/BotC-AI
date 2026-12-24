import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { createMechanismModule, readMechanismRules, scriptForRoles } from '../../../packages/engine/src/mechanism-rules.ts'
import { RuleMatch } from '../../../packages/engine/src/rule-match.ts'
import { parseScriptJson } from '../../../packages/script-format/src/index.ts'
import type { TableProfile } from '../../../packages/room/src/table.ts'

/** 只接受本机操作员配置的标准剧本、既有规则和阵容。 */
export async function readTableProfile(scriptFile: string, ruleFile: string, deal: readonly string[]): Promise<TableProfile> {
  const [scriptText, ruleText] = await Promise.all([readFile(scriptFile, 'utf8'), readFile(ruleFile, 'utf8')])
  const parsed = parseScriptJson(scriptText)
  if (!parsed.ok) throw new Error(parsed.issues.map(issue => issue.message).join('，'))
  const rules = readMechanismRules(JSON.parse(ruleText))
  const roleIds = rules.roles.map(role => role.id)
  const script = parsed.document.roles.length === roleIds.length ? parsed.document : scriptForRoles(parsed.document, roleIds)
  const seats = deal.map((_, index) => index + 1)
  const name = parsed.document.metadata?.name
  const title = typeof name === 'string' && name ? name : basename(scriptFile, extname(scriptFile))
  const module = createMechanismModule(rules, deal)
  const build = (at: number) => RuleMatch.start({ script, seats, binding: module.binding, module }, at)
  const preflight = build(Date.now())
  if (!preflight.ok) throw new Error(preflight.coverage.issues.map(issue => issue.message).join('，'))
  return {
    title,
    seats,
    start(at) {
      const result = build(at)
      return result.ok ? result.match : null
    },
  }
}
