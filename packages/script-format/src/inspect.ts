import { readFile } from 'node:fs/promises'
import { exportScriptJson, parseScriptJson } from './index.ts'

const path = process.argv[2]
if (process.argv.length !== 3 || !path) {
  console.error('用法：pnpm script:check <剧本.json>')
  process.exitCode = 2
} else {
  try {
    const text = await readFile(path, 'utf8')
    const result = parseScriptJson(text)
    if (!result.ok) {
      console.error(JSON.stringify(result.issues, null, 2))
      process.exitCode = 1
    } else {
      const { document } = result
      const references = document.roles.filter(role => role.kind === 'reference').length
      const exported = exportScriptJson(document)
      const preserved = JSON.stringify(JSON.parse(exported)) === JSON.stringify(document.source)
      console.log(JSON.stringify({
        imported: true,
        metadata: document.metadata !== null,
        roles: document.roles.length,
        references,
        definitions: document.roles.length - references,
        roundTrip: preserved,
        automation: 'not-checked',
      }, null, 2))
      if (!preserved) process.exitCode = 1
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
