import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = fileURLToPath(new URL('../src/inspect-script.ts', import.meta.url))

test('script check uses only the operator-selected rules and preserves the format-only entry', t => {
  const directory = mkdtempSync(join(root, '.rule-check-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'input.json')
  const module = join(directory, 'rule module.mjs')
  const invalidModule = join(directory, 'invalid.mjs')
  const seats = ['--seats', '1,7']
  const binding = ['--module-id', 'preflight-example', '--version', '1']

  writeFileSync(file, JSON.stringify([
    { id: '_meta', module, version: '1' },
    { id: 'example-role' },
  ]))
  writeFileSync(module, `
    export default {
      binding: { moduleId: 'preflight-example', version: '1' },
      roleIds: ['example-role'],
      assess({ seats }) {
        if (seats.includes(13)) return { outcome: 'incomplete', issues: [null] };
        if (seats.includes(14)) return { outcome: 'covered', issues: [null] };
        return seats.length === 2
          ? { outcome: 'covered' }
          : { outcome: 'incomplete', issues: [{
              code: 'INTERACTION_UNVERIFIED', roleIds: ['example-role'], message: 'Unsupported seat configuration'
            }] };
      },
      initialize() { throw new Error('preflight must not start a game'); },
      resolve() { throw new Error('preflight must not play a game'); },
    };
  `)
  writeFileSync(invalidModule, 'export default {}')

  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, file, ...args], { encoding: 'utf8' })
    assert.ifError(result.error)
    return { status: result.status, data: result.stdout ? JSON.parse(result.stdout) : null }
  }
  assert.deepEqual(run(), {
    status: 0,
    data: { imported: true, metadata: true, roles: 1, references: 1, definitions: 0, roundTrip: true, automation: 'not-checked' },
  })

  const unbound = run(...seats)
  assert.equal(unbound.status, 1)
  assert.equal(unbound.data.automation, 'blocked')
  assert.deepEqual(unbound.data.coverage.issues.map((issue: { code: string }) => issue.code),
    ['MODULE_REQUIRED', 'ROLE_UNBOUND', 'INTERACTION_UNVERIFIED'])
  assert.deepEqual(unbound.data.coverage.issues[1].roleIds, ['example-role'])

  const uninstalled = run(...seats, ...binding)
  assert.equal(uninstalled.status, 1)
  assert.equal(uninstalled.data.coverage.issues[0].code, 'MODULE_UNAVAILABLE')

  const covered = run(...seats, ...binding, '--module', module)
  assert.equal(covered.status, 0)
  assert.equal(covered.data.automation, 'covered')
  assert.deepEqual(covered.data.coverage, { binding: { moduleId: 'preflight-example', version: '1' }, automatic: true, issues: [] })

  const interaction = run('--seats', '1', ...binding, '--module', module)
  assert.equal(interaction.status, 1)
  assert.equal(interaction.data.coverage.issues[0].message, 'Unsupported seat configuration')

  for (const seat of ['13', '14']) {
    const malformed = run('--seats', seat, ...binding, '--module', module)
    assert.equal(malformed.status, 1)
    assert.equal(malformed.data.automation, 'blocked')
    assert.deepEqual(malformed.data.coverage.issues.map((issue: { code: string }) => issue.code),
      ['MODULE_ASSESSMENT_FAILED', 'INTERACTION_UNVERIFIED'])
  }

  const wrongVersion = run(...seats, '--module-id', 'preflight-example', '--version', '2', '--module', module)
  assert.equal(wrongVersion.status, 1)
  assert.equal(wrongVersion.data.coverage.issues[0].code, 'MODULE_UNAVAILABLE')
  assert.deepEqual(wrongVersion.data.coverage.binding, { moduleId: 'preflight-example', version: '2' })

  const absent = run(...seats, ...binding, '--module', join(directory, 'no-module.mjs'))
  assert.equal(absent.status, 1)
  assert.equal(absent.data.coverage.issues[0].code, 'MODULE_IMPORT_FAILED')
  const invalid = run(...seats, ...binding, '--module', invalidModule)
  assert.equal(invalid.status, 1)
  assert.equal(invalid.data.coverage.issues[0].code, 'MODULE_CONTRACT_INVALID')
  writeFileSync(invalidModule, 'export default { get binding() { throw new Error("invalid binding") } }')
  const unreadable = run(...seats, ...binding, '--module', invalidModule)
  assert.equal(unreadable.status, 1)
  assert.equal(unreadable.data.coverage.issues[0].code, 'MODULE_CONTRACT_INVALID')
  assert.deepEqual(run(...seats, '--module', module), { status: 2, data: null })
})
