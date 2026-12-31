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
  const { script, input, publicRules, strategies, title } = await readTableFiles(scriptFile, ruleFile)
  if (typeof input === 'object' && input !== null && 'format' in input && input.format === 'role-library-build-input/1') {
    throw new Error('构建输入不是运行规则库：请使用 role-library/1 主库')
  }
  const isLibrary = typeof input === 'object' && input !== null && 'format' in input && input.format === 'role-library/1'
  const selected = deal?.split(',').map(id => id.trim())
  if (!isLibrary) {
    if (!selected || players !== undefined || seed !== undefined) throw new Error('使用已展开的规则 JSON 时请通过 --deal 指定席位阵容')
    return prepareTableProfile(script, input, selected, title, publicRules, strategies)
  }

  if ((deal === undefined) === (players === undefined) || (seed !== undefined && players === undefined)) {
    throw new Error('使用角色库时，请用 --players 指定人数，或用 --deal 指定阵容。--seed 仅用于随机阵容')
  }
  const library = readRoleLibrary(input)
  const rules = rulesForScript(library, script)
  if (selected) {
    assertLineup(script, selected)
    return createTableProfile(script, rules, selected, title, publicRules, strategies)
  }
  const playerCount = Number(players)
  const seedValue = seed === undefined ? undefined : Number(seed)
  if (!Number.isInteger(playerCount) || (seedValue !== undefined && !Number.isSafeInteger(seedValue))) {
    throw new Error('人数与随机种子需要整数')
  }
  const draw = (value: number) => randomLineup(script, playerCount, seededRandom(value)).deal
  const lineup = seedValue === undefined ? () => draw(randomInt(2 ** 32)) : draw(seedValue)
  return createTableProfile(script, rules, lineup, title, publicRules, strategies)
}
