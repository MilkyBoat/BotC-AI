import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { isRuleId } from '../../contracts/src/rules.ts'
import { exportScriptJson, parseScriptJson } from '../../script-format/src/index.ts'
import { loadTrustedRuleModule } from './load-rule-module.ts'
import { ruleModuleFromDraft } from './rule-draft.ts'
import { assessRuleCoverage } from './rule-module.ts'

async function loadDraft(file: string) {
  try {
    return { ok: true, module: ruleModuleFromDraft(JSON.parse(await readFile(file, 'utf8'))) } as const
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, issue: {
      code: 'MODULE_CONTRACT_INVALID', roleIds: [], message: `无法读取或校验规则草稿：${detail}`,
    } } as const
  }
}

function options(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      seats: { type: 'string' },
      module: { type: 'string' },
      draft: { type: 'string' },
      'module-id': { type: 'string' },
      version: { type: 'string' },
    },
  })
  const [script] = positionals
  const { seats, module, draft, 'module-id': moduleId, version } = values
  if (positionals.length !== 1 || !script) throw new Error('需要一个剧本文件路径')
  if (seats === undefined && (module !== undefined || draft !== undefined || moduleId !== undefined || version !== undefined)) {
    throw new Error('规则覆盖检查需要提供 --seats')
  }
  const seatList = seats?.split(',').map(seat => seat.trim())
  if (seatList?.some(seat => !/^[1-9][0-9]*$/.test(seat) || !Number.isSafeInteger(Number(seat)))) {
    throw new Error('--seats 需要以逗号分隔的有效正整数席位')
  }
  let binding = null
  if (module !== undefined && draft !== undefined) throw new Error('--module 与 --draft 只能选一个')
  if (module !== undefined || draft !== undefined || moduleId !== undefined || version !== undefined) {
    if (!isRuleId(moduleId) || !isRuleId(version) || (module !== undefined && !module.trim()) || (draft !== undefined && !draft.trim())) {
      throw new Error('选择规则模块需要提供 --module-id 和 --version，以及有效的可选模块或规则草稿文件路径')
    }
    binding = { moduleId, version }
  }
  return { script, seats: seatList?.map(Number), module, draft, binding }
}

async function main(args: string[]): Promise<number> {
  let config
  try {
    config = options(args)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error('用法：pnpm script:check <剧本.json> [--seats 1,2,3,4,5 [--module-id ID --version VERSION [--module FILE | --draft FILE]]]')
    return 2
  }

  try {
    const result = parseScriptJson(await readFile(config.script, 'utf8'))
    if (!result.ok) {
      console.error(JSON.stringify(result.issues, null, 2))
      return 1
    }

    const { document } = result
    const references = document.roles.filter(role => role.kind === 'reference').length
    const exported = exportScriptJson(document)
    const preserved = JSON.stringify(JSON.parse(exported)) === JSON.stringify(document.source)
    const formatReport = {
      imported: true,
      metadata: document.metadata !== null,
      roles: document.roles.length,
      references,
      definitions: document.roles.length - references,
      roundTrip: preserved,
    }
    if (!config.seats) {
      console.log(JSON.stringify({ ...formatReport, automation: 'not-checked' }, null, 2))
      return preserved ? 0 : 1
    }

    const loaded = config.draft ? await loadDraft(config.draft) : config.module ? await loadTrustedRuleModule(config.module) : null
    const coverage = assessRuleCoverage({
      script: document,
      seats: config.seats,
      binding: config.binding,
      module: loaded?.ok ? loaded.module : null,
    })
    const issues = loaded?.ok === false ? [loaded.issue, ...coverage.issues] : coverage.issues
    console.log(JSON.stringify({
      ...formatReport,
      automation: coverage.automatic ? 'covered' : coverage.playable ? 'adjudicated' : 'blocked',
      coverage: { ...coverage, issues },
    }, null, 2))
    return preserved && (coverage.automatic || coverage.playable) ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

process.exitCode = await main(process.argv.slice(2))
