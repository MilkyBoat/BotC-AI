import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = fileURLToPath(new URL('../src/compile-script.ts', import.meta.url))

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
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'login') {
  console.log('Logged in using ChatGPT')
} else {
  const input = readFileSync(0, 'utf8')
  const request = JSON.parse(input.slice(input.indexOf('\n\n') + 2))
  appendFileSync(process.env.BOTC_RULE_TEST_TRACE, JSON.stringify(request) + '\n')
  writeFileSync(args[args.indexOf('--output-last-message') + 1],
    JSON.stringify({ candidates: [], gaps: [], privateOpeningChoice: null }))
}
`, { mode: 0o755 })

  for (const [file, out] of [[notes, 'folder.json'], [single, 'single.json']] as const) {
    const result = spawnSync(process.execPath, [cli, script, '--text', file, '--out', out], {
      cwd: directory, encoding: 'utf8',
      env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH ?? ''}`, BOTC_RULE_TEST_TRACE: trace },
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
})
