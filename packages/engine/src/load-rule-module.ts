import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isRuleId } from '../../contracts/src/rules.ts'
import type { RuleCoverageIssue, RuleModule } from './rule-module.ts'

type LoadResult =
  | { ok: true; module: RuleModule<unknown> }
  | { ok: false; issue: RuleCoverageIssue }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRuleModule(value: unknown): value is RuleModule<unknown> {
  if (!isRecord(value)) return false
  const { binding, roleIds, assess, initialize, resolve } = value
  return isRecord(binding) && isRuleId(binding.moduleId) && isRuleId(binding.version) &&
    Array.isArray(roleIds) && [...roleIds].every(isRuleId) &&
    typeof assess === 'function' && typeof initialize === 'function' && typeof resolve === 'function'
}

/** Loads executable code. The path is supplied by a trusted server operator, never by a script document. */
export async function loadTrustedRuleModule(file: string): Promise<LoadResult> {
  let exported: unknown
  try {
    const namespace = await import(pathToFileURL(resolve(file)).href)
    exported = namespace.default
  } catch {
    return {
      ok: false,
      issue: { code: 'MODULE_IMPORT_FAILED', roleIds: [], message: '无法加载指定的规则模块文件或其依赖' },
    }
  }
  try {
    if (isRuleModule(exported)) return { ok: true, module: exported }
  } catch {
    // A module export can throw while exposing its contract properties.
  }
  return {
    ok: false,
    issue: { code: 'MODULE_CONTRACT_INVALID', roleIds: [], message: '模块默认导出缺少有效的规则模块身份、角色清单或生命周期方法' },
  }
}
