import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

function markdown(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return ['node_modules', 'dist', 'coverage'].includes(entry.name) || entry.name.startsWith('.') ? [] : markdown(path)
    }
    return path.endsWith('.md') ? [path] : []
  })
}
const paths = ['README.md', 'AGENTS.md', ...['docs', 'apps', 'packages', 'tooling', '.claude/skills/role-rules'].flatMap(markdown)]
const errors = []
for (const path of paths) {
  const markdownText = readFileSync(path, 'utf8')
  for (const [, destination] of markdownText.matchAll(/\]\(([^)]+)\)/g)) {
    const target = destination.split('#')[0]
    if (!target || /^[a-z]+:/i.test(target)) continue
    if (!existsSync(resolve(dirname(path), decodeURIComponent(target)))) errors.push(path + ' -> ' + destination)
  }
}
if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
} else {
  console.log(`通过 ${paths.length} 份文档的内部链接检查`)
}
