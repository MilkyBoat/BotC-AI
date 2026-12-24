import { randomInt } from 'node:crypto'
import { assertLineup, randomLineup, seededRandom } from '../../../packages/engine/src/random-lineup.ts'
import { readRoleLibrary, rulesForScript } from '../../../packages/engine/src/role-library.ts'
import { createTableProfile, prepareTableProfile, readTableFiles } from './profile.ts'

interface LineupOptions {
  deal?: string
  players?: string
  seed?: string
}

export async function readLocalTableProfile(scriptFile: string, ruleFile: string, { deal, players, seed }: LineupOptions) {
  const { script, input, title } = await readTableFiles(scriptFile, ruleFile)
  const isLibrary = typeof input === 'object' && input !== null && 'format' in input && input.format === 'role-library/1'
  const selected = deal?.split(',').map(id => id.trim())
  if (!isLibrary) {
    if (!selected || players !== undefined || seed !== undefined) throw new Error('使用已展开的规则 JSON 时请通过 --deal 指定席位阵容')
    return prepareTableProfile(script, input, selected, title)
  }

  if ((deal === undefined) === (players === undefined) || (seed !== undefined && players === undefined)) {
    throw new Error('使用角色库时，请用 --players 指定人数，或用 --deal 指定阵容。--seed 仅用于随机阵容')
  }
  const library = readRoleLibrary(input)
  const rules = rulesForScript(library, script)
  let lineup: readonly string[]
  if (selected) {
    assertLineup(script, selected)
    lineup = selected
  } else {
    const playerCount = Number(players)
    const seedValue = seed === undefined ? randomInt(2_147_483_647) : Number(seed)
    if (!Number.isInteger(playerCount) || !Number.isSafeInteger(seedValue)) throw new Error('人数与随机种子需要整数')
    lineup = randomLineup(script, playerCount, seededRandom(seedValue)).deal
  }
  return createTableProfile(script, rules, lineup, title)
}
