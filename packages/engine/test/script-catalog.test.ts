import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildScriptCatalog } from '../src/script-catalog.ts'

const scriptDir = fileURLToPath(new URL('../../../data/script/', import.meta.url))
const library = JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8'))

test('目录从标准 JSON 读取公开角色与夜序，不可用剧本写明原因且不伪造阵容', async () => {
  const files = (await readdir(scriptDir)).filter(name => name.endsWith('.json'))
  const sources = await Promise.all(files.map(async name => ({ id: name.replace(/\.json$/, ''), text: await readFile(join(scriptDir, name), 'utf8') })))
  const entries = buildScriptCatalog(sources, library)
  const base = entries.find(entry => entry.name === '暗流涌动')!
  assert.equal(base.available, true)
  assert.equal(base.availableCounts.length, 11)
  assert.equal(base.roles.length, base.roleCount)
  const role = base.roles.find(item => item.id === '1_17')!
  assert.equal(role.name, '占卜师')
  assert.equal(role.teamId, 'townsfolk')
  assert.equal(role.team, '镇民')
  assert(base.nightOrder.firstNight.some(item => item.roleId === '1_17'))
  assert(base.nightOrder.otherNight.some(item => item.roleId === '3_50') === false, '另一本剧本角色不混入')
  assert(base.standardCounts.find(item => item.players === 8)?.outsider === 1)
  const unavailable = entries.find(entry => !entry.available)
  assert(unavailable?.issue && unavailable.availableCounts.length === 0)
})
