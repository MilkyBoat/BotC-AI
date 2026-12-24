import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = fileURLToPath(new URL('../../../tooling/rules/compile-script.ts', import.meta.url))

test('script compile filters directory Markdown by role name or ID and accepts a single file', {
  skip: process.platform === 'win32',
}, t => {
  const directory = mkdtempSync(join(root, '.rule-compile-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const notes = join(directory, '角色 说明')
  const trace = join(directory, 'requests.jsonl')
  const script = join(directory, 'script.json')
  const single = join(directory, 'single.txt')
  const entries = [
    { id: '_meta', name: '剧本名称' },
    { id: 'custom', name: '角色甲', team: 'townsfolk', ability: '角色简介' },
    { id: 'zeta' },
    'alpha',
    'missing',
  ]
  mkdirSync(join(notes, 'nested'), { recursive: true })
  writeFileSync(join(notes, 'zeta.md'), '后读角色')
  writeFileSync(join(notes, 'alpha.md'), '先读角色')
  writeFileSync(join(notes, '角色甲.md'), '按中文名匹配的角色')
  writeFileSync(join(notes, '角色甲补充.md'), '忽略仅名称前缀匹配的文件')
  writeFileSync(join(notes, '剧本名称.md'), '忽略剧本元数据')
  writeFileSync(join(notes, 'alpha.txt'), '目录中忽略非 Markdown 文件')
  writeFileSync(join(notes, 'nested', 'missing.md'), '目录中忽略子目录')
  writeFileSync(script, JSON.stringify(entries))
  writeFileSync(single, '整份独立文本')
  writeFileSync(join(directory, 'codex'), String.raw`#!/usr/bin/env node
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'login') {
  console.log('Logged in using ChatGPT')
} else {
  const input = readFileSync(0, 'utf8')
  const request = JSON.parse(input.slice(input.lastIndexOf('\n\n') + 2))
  const schema = JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'))
  const output = args[args.indexOf('--output-last-message') + 1]
  if (request.gameContract) {
    assert.deepEqual(request.script.entries.filter(entry => entry.id !== '_meta').map(entry => entry.id ?? entry),
      ['custom', 'alpha'])
    assert.deepEqual(request.roleTexts.map(item => item.source), ['text:1:alpha.md', 'text:2:角色甲.md'])
    const roleIds = schema.properties.roles.items.properties.id.enum
    assert.deepEqual(roleIds, ['custom', 'alpha'])
    const hooks = schema.properties.roles.items.properties.steps.required
    const roles = roleIds.map(id => ({
      id, steps: Object.fromEntries(hooks.map(hook => [hook, []])), sources: [request.script.source], assumptions: [], gaps: [],
    }))
    roles[0].steps.firstNight.push({ op: 'set', key: 'visited', value: true })
    writeFileSync(output, JSON.stringify({ roles }))
    process.exit()
  }
  if (request.gaps) {
    assert.match(input, /你是本桌的说书人/)
    assert.deepEqual(schema.properties.reviews.required, request.gaps.map(gap => gap.id))
    const reviews = Object.fromEntries(request.gaps.map(gap => [gap.id, gap.roleId === 'zeta'
      ? { ruling: '沿用上一次选择', reason: '维持当前状态', sources: ['text:2:zeta.md'] }
      : { ruling: null, reason: '允许跳过本轮吗？', sources: [] }]))
    writeFileSync(output, JSON.stringify({ reviews }))
    process.exit()
  }
  const roleIds = schema.properties.roles.required
  assert.deepEqual(roleIds, ['custom', 'zeta', 'alpha', 'missing'])
  const candidateSchema = schema.properties.roles.properties.custom.properties.candidate.anyOf[0]
  const allowedSources = [request.script.source, ...request.roleTexts.map(item => item.source)]
  assert.deepEqual(candidateSchema.properties.sources.items.enum, allowedSources)
  const roles = Object.fromEntries(roleIds.map(id => [id, { candidate: null, gaps: [] }]))
  roles.custom.candidate = {
    sources: [process.env.BOTC_RULE_TEST_INVALID_SOURCE ?? allowedSources.at(-1)], trigger: '开场',
    conditions: [], target: null, effects: ['查看提示'], audience: null,
  }
  roles.missing.gaps = ['材料未说明触发条件']
  appendFileSync(process.env.BOTC_RULE_TEST_TRACE, JSON.stringify(request) + '\n')
  writeFileSync(output, JSON.stringify({ roles, privateOpeningChoice: null }))
}
`, { mode: 0o755 })
  const env = { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH ?? ''}`, BOTC_RULE_TEST_TRACE: trace }

  for (const [file, out] of [[notes, 'folder.json'], [single, 'single.json']] as const) {
    const result = spawnSync(process.execPath, [cli, script, '--text', file, '--out', out], {
      cwd: directory, encoding: 'utf8', env,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
  }
  const requests = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(requests, [
    { script: { source: 'script:script.json', entries }, roleTexts: [
      { source: 'text:1:alpha.md', text: '先读角色' },
      { source: 'text:2:zeta.md', text: '后读角色' },
      { source: 'text:3:角色甲.md', text: '按中文名匹配的角色' },
    ] },
    { script: { source: 'script:script.json', entries }, roleTexts: [
      { source: 'text:1:single.txt', text: '整份独立文本' },
    ] },
  ])
  const draft = JSON.parse(readFileSync(join(directory, 'folder.json'), 'utf8'))
  assert.deepEqual(draft.inputs, ['script:script.json', 'text:1:alpha.md', 'text:2:zeta.md', 'text:3:角色甲.md'])
  assert.deepEqual(draft.candidates.map(({ roleId, sources }: { roleId: string; sources: string[] }) => ({ roleId, sources })),
    [{ roleId: 'custom', sources: ['text:3:角色甲.md'] }])
  assert(draft.gaps.some((gap: { roleId: string; message: string }) =>
    gap.roleId === 'missing' && gap.message === '材料未说明触发条件'))

  const review = spawnSync(process.execPath,
    [cli, script, '--text', notes, '--review-gaps', 'folder.json', '--out', 'review.json'],
    { cwd: directory, encoding: 'utf8', env })
  assert.ifError(review.error)
  assert.equal(review.status, 0, review.stderr)
  const report = JSON.parse(readFileSync(join(directory, 'review.json'), 'utf8'))
  assert.deepEqual(report.draftBinding, draft.binding)
  assert.deepEqual(report.rulings.map(({ roleId, ruling }: { roleId: string; ruling: string }) => ({ roleId, ruling })),
    [{ roleId: 'zeta', ruling: '沿用上一次选择' }])
  assert(report.unresolved.some((gap: { roleId: string; question: string }) =>
    gap.roleId === 'missing' && gap.question === '允许跳过本轮吗？'))
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'folder.json'), 'utf8')), draft)

  const mechanisms = join(directory, 'mechanisms.json')
  writeFileSync(mechanisms, JSON.stringify({ version: 'fixture/1', contract: '执行角色的夜间步骤。', flows: [{
    id: 'start', steps: [{ op: 'hook', hook: 'firstNight', players: { fn: 'players', args: [] }, track: null }],
  }] }))
  const executable = spawnSync(process.execPath, [cli, script, '--text', notes,
    '--mechanisms', mechanisms, '--lineup', '角色甲,alpha', '--out', 'executable.json'], {
    cwd: directory, encoding: 'utf8', env,
  })
  assert.ifError(executable.error)
  assert.equal(executable.status, 0, executable.stderr)
  const executableRules = JSON.parse(readFileSync(join(directory, 'executable.json'), 'utf8'))
  assert.equal(executableRules.format, 'mechanism-rules/1')
  assert.deepEqual(executableRules.roles[0].steps.firstNight, [{ op: 'set', key: 'visited', value: true }])

  const invalid = spawnSync(process.execPath, [cli, script, '--text', notes, '--out', 'invalid.json'], {
    cwd: directory, encoding: 'utf8', env: { ...env, BOTC_RULE_TEST_INVALID_SOURCE: '角色甲.md' },
  })
  assert.ifError(invalid.error)
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /角色 custom 引用了本次未提供的来源/)
  assert(!existsSync(join(directory, 'invalid.json')))
  const runs = join(directory, '.runs')
  const [failed] = readdirSync(runs)
  assert(failed)
  const raw = JSON.parse(readFileSync(join(runs, failed, 'result.json'), 'utf8'))
  assert.deepEqual(raw.roles.custom.candidate.sources, ['角色甲.md'])
})
