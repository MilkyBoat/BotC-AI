import type { RoleLibrary } from '../../../../packages/engine/src/role-library.ts'
import { readRoleLibrary } from '../../../../packages/engine/src/role-library.ts'
import type { Expression, Step } from '../../../../packages/engine/src/mechanism-schema.ts'

const reviewedGaps: Record<string, readonly RegExp[]> = {
  '1_20': [
    /^参考角色库没有维齐尔的角色 ID，基础契约也未提供取消其公开宣告的接口，无法执行该相克规则。$/,
  ],
  '1_19': [
    /^基础契约未提供中途获得厨师角色时重新调度进场能力的机制，无法保证中途新产生的厨师当夜收到信息。$/,
  ],
  '1_17': [
    /^缺少阵营变化及角色离场钩子，无法在干扰项变为邪恶的瞬间重选，也无法捕捉两次查验之间先变邪恶再变善良的情况。$/,
  ],
  '1_16': [
    /^本席在处决死亡后才获得送葬者角色时，无法从基础处决记录可靠还原是否实际死于处决。$/,
    /^单日多次处决死亡时仅保留最后一次，不能由主持从全部死亡记录中任选。$/,
    /^夜晚钩子开始执行时引擎已记录醒来，无法保证无处决死亡时不计入醒来次数。$/,
  ],
  '1_15': [
    /^共享保护列表不记录来源，无法区分本席添加保护后其他来源对同一目标追加的跨夜保护。$/,
    /^基础契约没有统一拦截非致死恶魔效果的钩子，无法单靠僧侣步骤阻止其他角色未检查保护的负面效果，亦无法实现利维坦、暴乱扩大保护范围的相克规则。$/,
  ],
  '1_13': [
    /^提名钩子没有同时触发效果的主持排序接口，无法在女巫诅咒等其他提名效果同时发生时由主持决定先后。$/,
  ],
}

export function reviewOfficialLibrary(library: RoleLibrary): RoleLibrary {
  const reviewed = structuredClone(library)
  for (const { mechanism } of reviewed.roles) {
    const patterns = reviewedGaps[mechanism.id] ?? []
    mechanism.gaps = mechanism.gaps.filter(message => {
      if (!patterns.some(pattern => pattern.test(message))) return true
      mechanism.assumptions.push(`仅原版无旅行者范围已复核；跨剧本未覆盖：${message}`)
      return false
    })
  }
  return reviewed
}

export function reviewDreamer(library: RoleLibrary): RoleLibrary {
  const reviewed = structuredClone(library)
  const get = (key: string): Expression => ({ fn: 'get', args: [key] })
  const exits: Expression[] = [
    { fn: 'eq', args: [get('3_71:target'), null] },
    { fn: 'or', args: [
      { fn: 'eq', args: [{ fn: 'count', args: [get('3_71:goodPool')] }, 0] },
      { fn: 'eq', args: [{ fn: 'count', args: [get('3_71:evilPool')] }, 0] },
    ] },
  ]
  const same = (a: Expression, b: Expression) => JSON.stringify(a) === JSON.stringify(b)
  function skipUnavailable(steps: Step[]): Step[] {
    const result: Step[] = []
    for (const [index, step] of steps.entries()) {
      if (step.op === 'if' && step.yes.length === 1 && step.yes[0]?.op === 'stop' && !step.no.length &&
          exits.some(test => same(test, step.test))) {
        result.push({ op: 'if', test: { fn: 'not', args: [step.test] },
          yes: skipUnavailable(steps.slice(index + 1)), no: [] })
        return result
      }
      if (step.op === 'if') { step.yes = skipUnavailable(step.yes); step.no = skipUnavailable(step.no) }
      if (step.op === 'each' || step.op === 'loop') step.steps = skipUnavailable(step.steps)
      result.push(step)
    }
    return result
  }
  const dreamer = reviewed.roles.find(role => role.mechanism.id === '3_71')?.mechanism
  if (dreamer) {
    for (const hook of ['firstNight', 'night'] as const) dreamer.steps[hook] = skipUnavailable(dreamer.steps[hook])
  }
  const seamstress = reviewed.roles.find(role => role.mechanism.id === '3_64')?.mechanism
  if (seamstress) {
    const unused: Expression = { fn: 'not', args: [{ fn: 'get', args: [
      { fn: 'concat', args: ['3_64', ':', { fn: 'actor', args: [] }, ':', 'used'] },
    ] }] }
    for (const hook of ['firstNight', 'night'] as const) {
      for (const step of seamstress.steps[hook]) {
        if (step.op === 'if' && same(step.test, unused) && !step.no.length) {
          step.no = [{ op: 'set', key: 'woke', value: { fn: 'remove', args: [get('woke'), { fn: 'actor', args: [] }] } }]
        }
      }
    }
    const gap = '已使用后不会再次询问或发信息，但基础调度可能仍将该席记入 woke，无法从角色步骤中移除后续夜序。'
    if (seamstress.gaps.includes(gap)) {
      seamstress.gaps = seamstress.gaps.filter(message => message !== gap)
      seamstress.assumptions.push('能力用尽后从本夜 woke 中移除本席，不再发送信息；离场后的次数重置仍未覆盖。')
    }
  }
  return readRoleLibrary(reviewed)
}
