import { parseSetupModifiers } from './setup-config.ts'
import type { SetupModifier } from './setup-config.ts'

type Json = null | boolean | number | string | Json[] | JsonObject
type JsonObject = { [name: string]: Json }

export interface RoleEntry {
  id: string
  kind: 'reference' | 'definition'
  source: string | JsonObject
  /** 由导入阶段从技能末尾 [] 人数注记提取的结构化配置。 */
  setupModifiers?: SetupModifier[]
}

export interface ScriptDocument {
  metadata: JsonObject | null
  roles: RoleEntry[]
  source: Json[]
}

export interface Issue {
  path: string
  message: string
}

export type ImportResult =
  | { ok: true; document: ScriptDocument }
  | { ok: false; issues: Issue[] }

const roleId = /^[a-zA-Z0-9_-]+$/
const definitionFields = ['name', 'team', 'ability', 'firstNight', 'otherNight']

function isObject(value: Json): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function nonempty(value: Json | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Read the interchange format without loading assets or interpreting ability text. */
export function parseScriptJson(text: string): ImportResult {
  let source: Json
  try {
    source = JSON.parse(text.replace(/^\uFEFF/, '')) as Json
  } catch {
    return { ok: false, issues: [{ path: '$', message: '无法解析 JSON' }] }
  }
  if (!Array.isArray(source)) {
    return { ok: false, issues: [{ path: '$', message: '剧本应为 JSON 数组' }] }
  }

  const issues: Issue[] = []
  const roles: RoleEntry[] = []
  const seen = new Set<string>()
  let metadata: JsonObject | null = null

  source.forEach((entry, index) => {
    const path = `$[${index}]`
    const data = isObject(entry) ? entry : null
    if (typeof entry !== 'string' && data === null) {
      issues.push({ path, message: '应为角色 ID 字符串或含 id 的对象' })
      return
    }

    const id = typeof entry === 'string' ? entry : data?.id
    if (!nonempty(id) || !roleId.test(id)) {
      issues.push({ path: data ? `${path}.id` : path, message: '角色 ID 格式无效' })
      return
    }

    if (id === '_meta') {
      if (!data) issues.push({ path, message: '元数据应为对象' })
      else if (metadata) issues.push({ path, message: '元数据重复' })
      else {
        metadata = data
        for (const field of ['firstNight', 'otherNight']) {
          const order = data[field]
          if (order !== undefined && (!Array.isArray(order) || !order.every(nonempty))) {
            issues.push({ path: `${path}.${field}`, message: '夜序应为 ID 数组' })
          }
        }
      }
      return
    }

    if (seen.has(id)) {
      issues.push({ path: data ? `${path}.id` : path, message: '角色 ID 重复' })
      return
    }
    seen.add(id)

    const isDefinition = data !== null && definitionFields.some(key => Object.hasOwn(data, key))
    if (isDefinition) {
      for (const field of ['name', 'team', 'ability']) {
        if (!nonempty(data[field])) {
          issues.push({ path: `${path}.${field}`, message: '角色描述缺少有效文本' })
        }
      }
      for (const field of ['firstNight', 'otherNight']) {
        const order = data[field]
        if (order !== undefined && (typeof order !== 'number' || !Number.isFinite(order) || order < 0)) {
          issues.push({ path: `${path}.${field}`, message: '角色夜序应为非负有限数值' })
        }
      }
    }

    let setupModifiers: SetupModifier[] = []
    if (isDefinition) {
      try { setupModifiers = parseSetupModifiers(data?.ability) }
      catch (error) {
        issues.push({ path: `${path}.ability`, message: error instanceof Error ? error.message : String(error) })
        return
      }
    }
    roles.push({ id, kind: isDefinition ? 'definition' : 'reference', source: data ?? id,
      ...(setupModifiers.length ? { setupModifiers } : {}) })
  })

  if (roles.length === 0 && issues.length === 0) issues.push({ path: '$', message: '缺少角色条目' })
  if (issues.length) return { ok: false, issues }
  return { ok: true, document: { metadata, roles, source } }
}

export function exportScriptJson(document: ScriptDocument): string {
  return JSON.stringify(document.source, null, 2) + '\n'
}
