import { createHash } from 'node:crypto'
import { readFile, writeFile, rename, readdir, stat } from 'node:fs/promises'
import { basename, join, parse, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { parseScriptJson } from '../../../../packages/script-format/src/index.ts'
import type { ScriptDocument } from '../../../../packages/script-format/src/index.ts'
import { readRoleTiming } from '../../../../packages/script-format/src/role-timing.ts'
import { mechanismExtractionSchema } from '../../../../packages/engine/src/mechanism-schema.ts'
import { mechanismScriptDigest, readBaseMechanisms, readMechanismRules, scriptForRoles } from '../../../../packages/engine/src/mechanism-rules.ts'
import { mergeRoleLibrary, readRoleLibrary, roleVersion } from '../../../../packages/engine/src/role-library.ts'
import type { RoleLibrary } from '../../../../packages/engine/src/role-library.ts'
import { mechanismInstructions } from './mechanism-prompt.ts'

export async function saveLibrary(path: string, library: RoleLibrary) {
  const temporary = `${path}.tmp`
  await writeFile(temporary, JSON.stringify(library, null, 2) + '\n', { flag: 'wx' })
  await rename(temporary, path)
}

export async function roleTextFiles(path: string, roleNames: ReadonlySet<string>): Promise<string[]> {
  if (!(await stat(path)).isDirectory()) return [path]
  const entries = await readdir(path, { withFileTypes: true })
  return entries.filter(entry => entry.isFile() && parse(entry.name).ext.toLowerCase() === '.md' && roleNames.has(parse(entry.name).name))
    .map(entry => entry.name).sort().map(name => join(path, name))
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    library: { type: 'string' }, mechanisms: { type: 'string' },
    text: { type: 'string', multiple: true }, replace: { type: 'boolean' }, resume: { type: 'boolean' },
    import: { type: 'boolean' }, lineup: { type: 'string' }, prepare: { type: 'string' }, result: { type: 'string' }, help: { type: 'boolean' },
  } })
  if (values.help || !positionals.length || !values.library) {
    console.log('用法：node .agents/skills/role-rules/scripts/compile-library.ts <剧本.json>… --library <规则库.json> [--text <资料>] [--resume|--replace] (--prepare <请求.json>|--result <结果.json>)')
    console.log('合并已有规则库：使用 --import。脚本不调用模型，由当前 skill 会话生成结果。')
    process.exitCode = values.help ? 0 : 2
    return
  }
  if (values.import ? !!(values.prepare || values.result || values.resume || values.lineup || values.text)
    : [values.prepare, values.result].filter(Boolean).length !== 1) throw new Error('选择准备材料、导入生成结果或合并规则库之一')
  if (values.resume && values.replace) throw new Error('--resume 与 --replace 不能同时使用')
  let library: RoleLibrary | null = null
  try { library = readRoleLibrary(JSON.parse(await readFile(values.library, 'utf8'))) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (values.import) {
    for (const path of positionals) {
      const addition = readRoleLibrary(JSON.parse(await readFile(path, 'utf8')))
      for (const role of addition.roles) {
        const parsed = parseScriptJson(JSON.stringify([role.definition]))
        if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
        const rules = readMechanismRules({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document),
          inputs: addition.inputs, game: addition.game, roles: [role.mechanism] })
        library = mergeRoleLibrary(library, parsed.document, rules, values.replace)
        const saved = library.roles.find(saved => saved.mechanism.id === role.mechanism.id && roleVersion(saved.definition) === roleVersion(role.definition))!
        if (role.scope) saved.scope = role.scope
      }
    }
    await saveLibrary(values.library, library!)
    console.log(JSON.stringify({ output: values.library, roles: library!.roles.length }))
    return
  }
  const documents: { document: ScriptDocument; source: string; path: string }[] = []
  for (const file of positionals) {
    const parsed = parseScriptJson(await readFile(file, 'utf8'))
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
    documents.push({ document: parsed.document, source: `script:${basename(file)}:${mechanismScriptDigest(parsed.document).slice(0, 16)}`, path: file })
  }
  const definitions = new Map<string, ScriptDocument['roles'][number]>()
  for (const { document } of documents) for (const role of document.roles) {
    if (role.kind !== 'definition') throw new Error(`角色 ${role.id} 只有 ID；先由 skill 根据已确认版本补齐定义`)
    const prior = definitions.get(role.id)
    if (prior && JSON.stringify(prior.source) !== JSON.stringify(role.source)) throw new Error(`角色 ${role.id} 有不同版本，请分别提取后合并规则库`)
    definitions.set(role.id, role)
  }
  const document: ScriptDocument = { metadata: null, roles: [...definitions.values()], source: [...definitions.values()].map(role => role.source) }
  let selected = document.roles
  if (values.lineup) {
    const ids = values.lineup.split(',').map(name => {
      const matches = document.roles.filter(role => role.id === name.trim() || typeof role.source === 'object' && role.source.name === name.trim())
      if (matches.length !== 1) throw new Error(`无法唯一找到角色 ${name}`)
      return matches[0]!.id
    })
    selected = scriptForRoles(document, ids).roles
  }
  const saved = (role: ScriptDocument['roles'][number]) => library?.roles.some(item => item.mechanism.id === role.id &&
    typeof role.source === 'object' && roleVersion(item.definition) === roleVersion(role.source))
  if (values.resume) selected = selected.filter(role => !saved(role))
  if (!values.replace && selected.some(saved)) throw new Error('角色此版本已在规则库中；继续用 --resume，更新同版规则用 --replace')
  const game = readBaseMechanisms(values.mechanisms
    ? JSON.parse(await readFile(values.mechanisms, 'utf8'))
    : library
      ? library.game
      : JSON.parse(await readFile(fileURLToPath(new URL('../../../../data/rule/roles.json', import.meta.url)), 'utf8')).game)
  if (library && JSON.stringify(library.game) !== JSON.stringify(game)) throw new Error('追加规则需要使用规则库相同版本的基础流程')
  const names = new Set(selected.flatMap(role => [role.id, ...(typeof role.source === 'object' && typeof role.source.name === 'string' ? [role.source.name] : [])]))
  const paths = [...new Set((await Promise.all((values.text ?? []).map(path => roleTextFiles(path, names)))).flat())]
  const roleTexts = await Promise.all(paths.map(async path => {
    const text = await readFile(path, 'utf8')
    return { source: `text:${basename(path)}:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`, text }
  }))
  const inputs = [...new Set([...documents.map(item => item.source), ...roleTexts.map(text => text.source)])]
  const ids = selected.map(role => role.id)
  if (values.prepare) {
    await writeFile(values.prepare, JSON.stringify({ format: 'role-generation-request/1', instructions: mechanismInstructions,
      context: { script: { entries: selected.map(role => role.source) }, scripts: documents.map(item => ({ source: item.source, path: item.path,
        metadata: item.document.metadata, scriptDigest: mechanismScriptDigest(item.document) })), referenceRoles: document.source, roleTexts,
        versions: selected.map(role => {
          const definition = role.source as Exclude<typeof role.source, string>
          return { id: role.id, version: roleVersion(definition), timing: readRoleTiming(definition.ability) }
        }),
        gameContract: game.contract, flows: game.flows.map(flow => flow.id) },
      schema: mechanismExtractionSchema(ids, inputs), scriptDigest: mechanismScriptDigest(document), game }, null, 2) + '\n', { flag: 'wx' })
    console.log(JSON.stringify({ output: values.prepare, roles: selected.length, provider: 'current-session' }))
    return
  }
  const result = JSON.parse(await readFile(values.result!, 'utf8'))
  if (!selected.length) {
    if (!Array.isArray(result.roles) || result.roles.length) throw new Error('没有待生成角色，结果应为空 roles')
    console.log(JSON.stringify({ output: values.library, roles: library?.roles.length ?? 0, unchanged: true }))
    return
  }
  const rules = readMechanismRules({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(document), inputs, game, roles: result.roles })
  if (rules.roles.length !== ids.length || rules.roles.some(role => !ids.includes(role.id))) throw new Error('生成角色与本批次不一致')
  library = mergeRoleLibrary(library, document, rules, values.replace)
  await saveLibrary(values.library, library)
  console.log(JSON.stringify({ output: values.library, roles: library.roles.length,
    gaps: rules.roles.flatMap(role => role.gaps.map(message => ({ roleId: role.id, message }))) }))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main() }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
