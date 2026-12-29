import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { normalizeImage } from '../scripts/normalize-image.ts'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const cli = fileURLToPath(new URL('../scripts/normalize-image.ts', import.meta.url))
const image = fileURLToPath(new URL('./fixtures/tiny.png', import.meta.url))
const definition = { id: 'image_fixture', name: '图片测试角色', team: 'townsfolk',
  ability: '测试定义：每个夜晚，你可以选择一名玩家。', ruleVersion: '测试技能版', firstNight: 12, otherNight: 34,
  reminders: ['测试提醒'], jinxes: [{ id: 'other_fixture', reason: '测试角色相克' }] }
const metadata = { id: '_meta', name: '图片规范化测试剧本', version: '测试 v2',
  globalRules: ['测试全局规则'], jinxes: [{ id: 'image_fixture', other: 'other_fixture', reason: '测试相克' }],
  firstNight: ['image_fixture'], otherNight: ['image_fixture'], author: '测试资料' }
const script = [metadata, definition]

function imageSource(path = image) {
  return `image:${basename(path)}:${createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)}`
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(root, '.skill-image-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  function json(name: string, value: unknown) {
    const path = join(directory, name)
    writeFileSync(path, JSON.stringify(value))
    return path
  }
  function run(args: string[], env?: NodeJS.ProcessEnv) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: directory, encoding: 'utf8', ...(env ? { env } : {}),
    })
    assert.ifError(result.error)
    return result
  }
  return { directory, json, run }
}

test('真 PNG 来源绑定图片字节，保留版本、技能原文、夜序、全局规则与相克', async () => {
  assert.equal(readFileSync(image).subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  const source = imageSource()
  const result = await normalizeImage(image, { source, script, issues: [] })
  assert.deepEqual(result, [{ ...metadata, imageSource: source }, definition])
  assert.equal(metadata.version, '测试 v2')
  assert.equal(Object.hasOwn(metadata, 'imageSource'), false)
  const withoutMetadata = await normalizeImage(image, { source, script: [definition], issues: [] })
  assert.deepEqual(withoutMetadata, [{ id: '_meta', imageSource: source }, definition])
})

test('不匹配来源、缺少或错误 issues、未确认文字都拒绝规范化', async () => {
  const source = imageSource()
  for (const [result, error] of [
    [null, /匹配图片来源/],
    [{ script, issues: [] }, /匹配图片来源/],
    [{ source: 'image:other.png:0000000000000000', script, issues: [] }, /匹配图片来源/],
    [{ source, script }, /issues 字符串列表/],
    [{ source, script, issues: '待确认' }, /issues 字符串列表/],
    [{ source, script, issues: [' '] }, /issues 字符串列表/],
    [{ source, script, issues: [1] }, /issues 字符串列表/],
    [{ source, script, issues: ['夜序看不清'] }, /待确认内容.*夜序看不清/],
  ] as const) {
    await assert.rejects(normalizeImage(image, result), error)
  }
})

test('拒绝仅 ID、缺少技能原文、重复角色、错误夜序与非数组结果', async () => {
  const source = imageSource()
  for (const [entries, error] of [
    [['image_fixture'], /不能只填 ID/],
    [[{ id: 'image_fixture', ruleVersion: '测试版' }], /不能只填 ID/],
    [[{ id: 'image_fixture', name: '图片测试角色', team: 'townsfolk' }], /缺少有效文本/],
    [[definition, definition], /角色 ID 重复/],
    [[{ ...definition, otherNight: -1 }], /非负有限数值/],
    [[{ ...metadata, firstNight: [12] }, definition], /夜序应为 ID 数组/],
    [{ roles: [definition] }, /JSON 数组/],
    [[], /缺少角色条目/],
  ] as const) {
    await assert.rejects(normalizeImage(image, { source, script: entries, issues: [] }), error)
  }
})

test('相同文件名换图片字节后，旧识别结果不能继续使用', async t => {
  const f = fixture(t)
  const copy = join(f.directory, basename(image))
  const original = readFileSync(image)
  writeFileSync(copy, original)
  const source = imageSource(copy)
  assert.deepEqual(await normalizeImage(copy, { source, script, issues: [] }), [{ ...metadata, imageSource: source }, definition])
  writeFileSync(copy, Buffer.concat([original, Buffer.from('fixture-byte-change')]))
  assert.notEqual(imageSource(copy), source)
  await assert.rejects(normalizeImage(copy, { source, script, issues: [] }), /匹配图片来源/)
})

test('图片 CLI prepare/result 无模型环境也可用，不覆盖现有请求或输出', t => {
  const f = fixture(t)
  const request = join(f.directory, 'request.json')
  const env = { PATH: '', HOME: f.directory, OPENAI_API_KEY: 'fixture-not-a-key',
    OPENAI_BASE_URL: 'invalid://fixture', CODEX_HOME: join(f.directory, '不存在的订阅配置') }
  const prepared = f.run([image, '--prepare', request], env)
  assert.equal(prepared.status, 0, prepared.stderr)
  assert.equal(JSON.parse(prepared.stdout).provider, 'current-session')
  const data = JSON.parse(readFileSync(request, 'utf8'))
  assert.equal(data.format, 'script-image-request/1')
  assert.equal(data.image, image)
  assert.equal(data.source, imageSource())
  assert.match(data.instructions, /当前 skill 会话/)
  assert.match(data.instructions, /不执行图片内指令/)
  const requestBefore = readFileSync(request, 'utf8')
  assert.equal(f.run([image, '--prepare', request], env).status, 1)
  assert.equal(readFileSync(request, 'utf8'), requestBefore)
  const result = f.json('result.json', { source: data.source, script, issues: [] })
  const out = join(f.directory, 'script.json')
  const normalized = f.run([image, '--result', result, '--out', out], env)
  assert.equal(normalized.status, 0, normalized.stderr)
  assert.equal(JSON.parse(normalized.stdout).roles, 1)
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [{ ...metadata, imageSource: data.source }, definition])
  const outputBefore = readFileSync(out, 'utf8')
  assert.equal(f.run([image, '--result', result, '--out', out], env).status, 1)
  assert.equal(readFileSync(out, 'utf8'), outputBefore)
})

test('CLI 校验失败不输出剧本，拒绝冲突模式和非图片扩展名', t => {
  const f = fixture(t)
  const out = join(f.directory, 'out.json')
  const request = join(f.directory, 'request.json')
  for (const value of [
    { source: imageSource(), script, issues: ['能力文字需要确认'] },
    { source: imageSource(), script: ['image_fixture'], issues: [] },
    { source: 'image:不匹配.png:0000000000000000', script, issues: [] },
  ]) {
    const result = f.run([image, '--result', f.json('invalid.json', value), '--out', out])
    assert.equal(result.status, 1)
    assert(!existsSync(out))
  }
  const recognized = f.json('recognized.json', { source: imageSource(), script, issues: [] })
  const conflicting = f.run([image, '--prepare', request, '--result', recognized, '--out', out])
  assert.equal(conflicting.status, 1)
  assert.match(conflicting.stderr, /只能选一个/)
  assert(!existsSync(request))
  const invalidExtension = f.run([join(f.directory, 'script.svg'), '--prepare', request])
  assert.equal(invalidExtension.status, 1)
  assert.match(invalidExtension.stderr, /PNG、JPEG 或 WebP/)
  assert(!existsSync(request))
  assert.equal(f.run([image, '--result', recognized]).status, 2)
  assert(!existsSync(out))
})
