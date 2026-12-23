import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exportScriptJson, parseScriptJson } from '../src/index.ts'

test('round trips reference forms, inline definitions, night order and community extensions', () => {
  const input = [
    'example_one',
    { id: 'example_two' },
    {
      id: '_meta', name: 'Import check', firstNight: ['example_three'], otherNight: [],
      additional: 'extra metadata',
    },
    {
      id: 'example_three', name: 'Role 3', team: 'test', ability: 'Sample text',
      firstNight: 2.5, otherNight: 0, firstNightReminder: 'Example',
      communityData: { untouched: true },
    },
  ]
  const result = parseScriptJson('\uFEFF' + JSON.stringify(input))
  assert.ok(result.ok)
  assert.deepEqual(result.document.roles.map(role => role.kind), ['reference', 'reference', 'definition'])
  assert.deepEqual(result.document.metadata?.firstNight, ['example_three'])
  assert.deepEqual(JSON.parse(exportScriptJson(result.document)), input)
})

test('reports ambiguous IDs and malformed night order at their file locations', () => {
  const input = [
    'duplicate',
    { id: 'duplicate' },
    { id: '_meta', otherNight: 2 },
    { id: 'example', firstNight: 'tomorrow' },
  ]
  const result = parseScriptJson(JSON.stringify(input))
  assert.ok(!result.ok)
  assert.deepEqual(result.issues.map(issue => issue.path), [
    '$[1].id', '$[2].otherNight', '$[3].name', '$[3].team', '$[3].ability', '$[3].firstNight',
  ])
})

test('rejects malformed JSON, empty arrays and duplicate metadata', () => {
  for (const text of ['{', '{}', '[]', '["_meta"]', '[{"id":"_meta"},{"id":"_meta"},"x"]']) {
    assert.ok(!parseScriptJson(text).ok)
  }
})
