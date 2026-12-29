#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WikiError, asWikiError } from './errors.mjs'
import { synchronize } from './sync.mjs'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
export const DEFAULT_OUTPUT = path.join(PROJECT_ROOT, 'data/wiki')

export const usage = `用法：pnpm wiki:sync [选项] [角色名...]

把中文官方 Wiki 的角色页面清洗成 Markdown，默认写入 data/wiki/<角色名>.md。

选项：
  --script <path>   从标准剧本 JSON 列出角色名；可与显式角色名一起使用
  --out <dir>       输出目录，默认 data/wiki
  --missing-only    只下载本地尚缺的角色页，默认刷新全部给定角色页
  --help            显示帮助

示例：
  pnpm wiki:sync 钟表匠 共情者
  pnpm wiki:sync --script './data/script/#黯月初升.json' --missing-only
  pnpm wiki:sync 共情者 --out .runs/wiki-check
`

export const parseArguments = (argv) => {
  const options = { titles: [], script: null, output: DEFAULT_OUTPUT, missingOnly: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--help') {
      options.help = true
      continue
    }
    if (argument === '--missing-only') {
      options.missingOnly = true
      continue
    }
    if (argument === '--script' || argument === '--out') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new WikiError('invalid-arguments', `${argument} 缺少参数`)
      index += 1
      if (argument === '--script') options.script = path.resolve(value)
      else options.output = path.resolve(value)
      continue
    }
    if (argument.startsWith('--')) throw new WikiError('invalid-arguments', `未知参数：${argument}`)
    options.titles.push(argument)
  }
  return options
}

export const readScriptRoles = (scriptPath) => {
  let script
  try {
    script = JSON.parse(fs.readFileSync(scriptPath, 'utf8'))
  } catch (error) {
    throw new WikiError('invalid-script', `无法读取剧本 ${scriptPath}：${error.message}`)
  }
  const names = (Array.isArray(script) ? script : [])
    .filter((role) => role && role.id !== '_meta' && typeof role.name === 'string' && role.name.trim())
    .map((role) => role.name.trim())
  return [...new Set(names)]
}

export const collectTitles = (options) => {
  const titles = [...options.titles]
  if (options.script) titles.push(...readScriptRoles(options.script))
  if (!titles.length) {
    throw new WikiError('missing-titles', '请给出角色名，或用 --script 指定标准剧本 JSON')
  }
  return [...new Set(titles)]
}

const run = async () => {
  const options = parseArguments(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(usage)
    return
  }
  const titles = collectTitles(options)
  const controller = new AbortController()
  const cancel = () => controller.abort(new Error('用户取消：不再抓取剩余页面'))
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    const result = await synchronize({
      titles,
      outputDir: options.output,
      signal: controller.signal,
      missingOnly: options.missingOnly,
      onProgress: ({ title, stage, failure }) => {
        if (stage === 'start') process.stdout.write(`开始：${title}\n`)
        if (stage === 'success') process.stdout.write(`完成：${title}\n`)
        if (stage === 'skip') process.stdout.write(`跳过已有：${title}\n`)
        if (stage === 'failure') process.stderr.write(`失败：${title} [${failure.code}] ${failure.message}\n`)
      },
    })
    process.stdout.write(`输出目录：${result.outputDir}（成功 ${result.pages.length}，跳过 ${result.skipped.length}，失败 ${result.failures.length}）\n`)
    if (!result.ok) process.exitCode = 1
  } finally {
    process.removeListener('SIGINT', cancel)
    process.removeListener('SIGTERM', cancel)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((error) => {
    const normalized = asWikiError(error)
    process.stderr.write(`[${normalized.code}] ${normalized.message}\n`)
    process.exitCode = 1
  })
}
