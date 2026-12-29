import type { RuleWindow } from '../../../packages/contracts/src/rules.ts'
import { RuleMatch } from '../../../packages/engine/src/rule-match.ts'
import type { RuleModule, RuleTransition } from '../../../packages/engine/src/rule-module.ts'
import { parseScriptJson } from '../../../packages/script-format/src/index.ts'
import type { TableProfile } from '../../../packages/room/src/table.ts'

const seats = [1, 2, 3]
const binding = { moduleId: 'fixture.table', version: '1' }
const script = parseScriptJson('["_1", "_2", "_3"]')

function window(id: string, actor: number, now: number): RuleWindow {
  return { id, actor, expiresAt: now + 30_000, candidates: [{ id: 'confirm', label: '确认线索' }] }
}

type State = { windows: RuleWindow[] }

function openTable(now: number): RuleTransition<State> {
  const windows = [window('opening-1', 1, now), window('opening-3', 3, now)]
  return {
    state: { windows }, windows,
    events: [
      ...seats.map(actor => ({
        audience: [actor],
        data: { type: 'rule.effect' as const, kind: 'identity', data: { player: actor, alignment: 'good', roleId: `seat-${actor}`, name: `测试身份 ${actor}` } },
      })),
      { audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: { phase: 'opening' } } },
    ],
  }
}

const module: RuleModule<State> = {
  binding,
  roleIds: ['_1', '_2', '_3'],
  assess: () => ({ outcome: 'covered' }),
  initialize(_, now) {
    return openTable(now)
  },
  resolve(state, resolution, now) {
    let windows = state.windows.filter(item => item.id !== resolution.window.id)
    const events: RuleTransition<State>['events'][number][] = [{
      audience: [resolution.window.actor],
      data: { type: 'rule.effect', kind: 'choice.recorded', data: { resolved: resolution.type } },
    }]
    if (windows.length === 0) {
      if (resolution.window.id === 'discussion-2') {
        events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: { phase: 'ended' } } })
      } else {
        windows = [window('discussion-2', 2, now)]
        events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'phase', data: { phase: 'discussion' } } })
      }
    }
    return { state: { windows }, windows, events }
  },
}

const adjudicatedModule: RuleModule<State> = {
  ...module,
  execution: 'adjudicated',
  initialize(_, now) {
    const windows: RuleWindow[] = [{
      id: 'setup', actor: 'moderator', expiresAt: now + 30_000, candidates: [],
      adjudication: { seat: 1, roleId: '_1', hook: 'setup', rules: '确认本桌测试配置', reminders: [], sources: ['_1'] },
    }]
    return { state: { windows }, windows, events: [] }
  },
  adjudicate(_, active, ruling, now) {
    return active.id === 'setup' && ruling.sources.includes('_1') ? openTable(now) : null
  },
  grimoire: () => ({ memo: '裁定专属测试材料' }),
}

export function createFixtureProfile(requireAdjudication = false): TableProfile {
  return {
    title: '三席联机测试', seats,
    start(now) {
      if (!script.ok) throw new Error('测试剧本无效')
      const result = RuleMatch.start({
        module: requireAdjudication ? adjudicatedModule : module, seats, binding, script: script.document,
      }, now)
      return result.ok ? result.match : null
    },
  }
}
