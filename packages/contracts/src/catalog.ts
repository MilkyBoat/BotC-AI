import type { PublicRoleCard } from './materials.ts'

/** 公开夜序条目：只包含公开角色定义中的夜序，不含真实阵容。 */
export interface ScriptNightOrderEntry {
  roleId: string
  name: string
  order: number
}

/** 剧本目录中的公开角色资料；来源是用户提供的标准剧本 JSON。 */
export interface ScriptRoleInfo extends PublicRoleCard {
  /** 原始阵营 ID（townsfolk / outsider / minion / demon / traveler 等）。 */
  teamId: string
  image?: string
  reminders: readonly string[]
  remindersGlobal: readonly string[]
  firstNight: number
  otherNight: number
}

/** 标准人数构成；只按人数查表，不代表本局真实阵容。 */
export interface StandardComposition {
  players: number
  townsfolk: number
  outsider: number
  minion: number
  demon: number
}

export interface ScriptCatalogEntry {
  /** 目录内稳定标识（当前为剧本文件名去掉扩展名）。 */
  id: string
  name: string
  description?: string
  logo?: string
  roleCount: number
  roles: readonly ScriptRoleInfo[]
  nightOrder: {
    firstNight: readonly ScriptNightOrderEntry[]
    otherNight: readonly ScriptNightOrderEntry[]
  }
  standardCounts: readonly StandardComposition[]
  /** 当前规则库可开局的 5～15 人人数。 */
  availableCounts: readonly number[]
  /** 与 availableCounts 相同，供开桌接口直接读取。 */
  seats: readonly number[]
  available: boolean
  /** 不可用或部分人数不可用时的原因。 */
  issue?: string
}

export interface ScriptCatalogResponse {
  scripts: readonly ScriptCatalogEntry[]
}
