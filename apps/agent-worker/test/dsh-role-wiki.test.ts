import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { RoomAgentPort } from '../../../packages/agent-runtime/src/room-agent-port.ts'
import type { SeatMaterials, TableBook } from '../../../packages/contracts/src/materials.ts'
import type { RuleWindow } from '../../../packages/contracts/src/rules.ts'
import type { AgentConversationOpportunity, DayStatus } from '../../../packages/contracts/src/table.ts'
import { RoleWikiStore, roleWikiInitialPayload, roleWikiLimits, roleWikiReference } from '../src/dsh-role-wiki.ts'
import { createDshRoomRuntime } from '../src/dsh-runtime.ts'
import { DshSyntheticAdapter } from '../src/dsh-stub.ts'

const book: TableBook = {
  format: 'table-book/1', scriptName: '合成剧本', rulesVersion: 'fixture/1',
  publicRules: ['公开规则'], winConditions: ['公开胜负'],
  roleCards: [
    { id: 'role-a', name: '甲角色', team: '镇民', ability: '甲的能力' },
    { id: 'role-b', name: '乙角色', team: '爪牙', ability: '乙的能力' },
    { id: 'role-unknown', name: '无资料角色', team: '外来者', ability: '无资料能力' },
  ],
}

interface SeatPayload {
  perceivedIdentity?: { roleId: string }
  roleWiki?: {
    roleId: string
    roleName: string
    note: string
    rulesExplanation?: { text: string; truncated: boolean; totalChars: number }
    strategyTips?: { text: string; truncated: boolean; totalChars: number }
    more?: string
  }
}

function identity(roleId: string, name: string, alignment?: 'good' | 'evil'): SeatMaterials {
  return { book, identity: { roleId, name, ability: '测试' }, ...(alignment ? { perceivedAlignment: alignment } : {}) }
}

function window(id = 'w1'): RuleWindow {
  return { id, actor: 2, expiresAt: Date.now() + 30_000, candidates: [{ id: 'ok', label: '确定' }] }
}

function userTexts(options: GenerateOptions): string[] {
  return options.messages.filter(message => message.role === 'user')
    .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
}

function payloadOf(text: string): SeatPayload {
  return JSON.parse(text.slice(text.indexOf('\n') + 1)) as SeatPayload
}

function toolTexts(options: GenerateOptions): string[] {
  return options.messages.filter(message => message.role === 'tool')
    .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
}

function tempWiki(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'botc-wiki-'))
  for (const [name, contents] of Object.entries(files)) writeFileSync(path.join(dir, name), contents)
  return dir
}

test('本地 Wiki 只读普通角色页；首注分规则/阵营技巧，分页保留完整原文供按需查询', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'botc-wiki-store-'))
  try {
    writeFileSync(path.join(dir, '甲角色.md'), [
      '[![](https://example.test/a.png)](https://example.test/a)',
      '## 目录', '- [角色简介](https://example.test/#intro)',
      '## 背景故事', '不应进入模型的背景故事。',
      '## 角色能力', '每个夜晚，你查看一名玩家。',
      '## 角色简介', '保留简介：当剩余人数 <3 时仍然有效。',
      '## 规则细节', '- 规则细节正文，参见[女巫](https://example.test/witch)与 https://example.test/page 。',
      '## 范例', '范例参考。',
      '## 提示与技巧', '- 通用技巧。',
      '## 提示与技巧（作为善良）', '- 善良技巧，尾部哨兵善终。',
      '## 提示与技巧（作为邪恶）', '- 邪恶技巧，尾部哨兵恶终。'.repeat(120),
      '## 伪装成甲角色', '- 伪装参考内容。',
      '## 对抗甲角色', '- 对抗参考内容。',
      '## 角色信息', '英文名：Fake',
    ].join('\n'))
    writeFileSync(path.join(dir, '乙角色.md'), [
      '# 乙角色',
      '## 角色简介', '简介很长的角色。' + '规则说明。'.repeat(400),
      '## 规则细节', '细节正文，必须在截断后仍保留。',
      '## 提示与技巧', '- 技巧正文。' + '补充技巧。'.repeat(300) + '技巧尾部哨兵。',
    ].join('\n'))
    writeFileSync(path.join(dir, '丙角色.md'), '## 运作方式\n没有简介和细节时的解释回退。\n## 提示标记\n不进入参考。\n')
    writeFileSync(path.join(dir, '丁角色.md'), '## 背景故事\n只有背景没有可用参考。\n')
    mkdirSync(path.join(dir, '目录角色.md'))
    symlinkSync(path.join(dir, '甲角色.md'), path.join(dir, '链接角色.md'))
    writeFileSync(path.join(dir, '秘密.md'), '## 角色简介\n不应被越界或链接读取的秘密。\n')
    symlinkSync(path.join(dir, '秘密.md'), path.join(dir, '外部角色.md'))

    const store = new RoleWikiStore({ dir })
    const first = store.get('甲角色')!
    const good = roleWikiInitialPayload(first, 'role-a', '甲角色', 'good')!
    const evil = roleWikiInitialPayload(first, 'role-a', '甲角色', 'evil')!
    assert.match(good.rulesExplanation!.text, /保留简介：当剩余人数 <3 时仍然有效。/)
    assert.match(good.rulesExplanation!.text, /规则细节正文，参见女巫与/)
    assert.doesNotMatch(good.rulesExplanation!.text, /https?:\/\/|!\[|背景故事|角色能力|英文名/)
    assert.match(good.strategyTips!.text, /通用技巧/)
    assert.match(good.strategyTips!.text, /善良技巧，尾部哨兵善终/)
    assert.doesNotMatch(good.strategyTips!.text, /邪恶技巧/)
    assert.match(evil.strategyTips!.text, /通用技巧/)
    assert.match(evil.strategyTips!.text, /邪恶技巧/)
    assert.doesNotMatch(evil.strategyTips!.text, /善良技巧/)
    assert.equal(good.note, roleWikiReference)
    assert.match(good.more ?? '', /botc_role_wiki/)
    const pages = first.pages.join('\n')
    assert.match(pages, /尾部哨兵恶终/)
    assert.match(pages, /伪装参考内容/)
    assert.match(pages, /对抗参考内容/)
    assert.match(pages, /范例参考/)
    assert.ok(first.pages.every(page => page.length <= roleWikiLimits.toolPage))

    const second = store.get('乙角色')!
    const secondInitial = roleWikiInitialPayload(second, 'role-b', '乙角色', 'good')!
    assert.ok(secondInitial.rulesExplanation!.truncated)
    assert.ok(secondInitial.rulesExplanation!.text.length <= roleWikiLimits.initialRules)
    assert.match(secondInitial.rulesExplanation!.text, /细节正文，必须在截断后仍保留/)
    assert.ok(secondInitial.strategyTips!.truncated)
    assert.ok(secondInitial.strategyTips!.text.length <= roleWikiLimits.initialTips)
    assert.ok(second.pages.length >= 2)
    assert.match(second.pages.join('\n'), /技巧尾部哨兵/)
    assert.match(store.get('丙角色')!.rulesExplanation!.text, /没有简介和细节时的解释回退/)
    assert.doesNotMatch(store.get('丙角色')!.rulesExplanation!.text, /提示标记/)
    for (const name of ['丁角色', '目录角色', '链接角色', '外部角色', '../秘密', '不存在']) {
      assert.equal(store.get(name), undefined, `应拒绝或忽略 ${name}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('无 Wiki 目录时玩家工具与上下文保持不变，不提醒本地资料', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'botc-wiki-empty-'))
  try {
    const requests: GenerateOptions[] = []
    const runtime = await createDshRoomRuntime({
      model: 'fixture',
      adapter: new DshSyntheticAdapter(options => {
        requests.push(options)
        return { name: 'botc_choose', args: { candidateId: 'ok' } }
      }),
    }, { roleWikiDir: dir })
    try {
      const port: RoomAgentPort = {
        viewer: 2,
        async read() { return { rule: { viewer: 2, epoch: 1, cursor: 0, events: [], windows: [window()] }, messages: [], materials: identity('role-a', '甲角色') } },
        async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
      }
      const actor = runtime.bind({ port })
      await actor.poll(); await actor.whenIdle()
      assert.deepEqual(requests[0]?.tools?.map(tool => tool.name).sort(), ['botc_choose', 'botc_view'])
      assert.doesNotMatch(JSON.stringify(requests[0]?.messages), /roleWiki|role_wiki|本地 Wiki/)
    } finally {
      await runtime.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('首注按感知角色发放并去重；A→B→A 只补 B 且当前身份为 A，无资料身份不阻塞', async () => {
  const dir = tempWiki({
    '甲角色.md': '## 角色简介\n甲简介。\n## 规则细节\n甲规则细节。\n## 提示与技巧\n甲技巧。\n## 伪装成甲角色\n甲伪装。\n',
    '乙角色.md': '## 角色简介\n乙简介。\n## 规则细节\n乙规则细节。\n## 提示与技巧\n乙技巧。\n',
  })
  const requests: GenerateOptions[] = []
  let current = identity('role-a', '甲角色')
  let currentWindow = window()
  const port: RoomAgentPort = {
    viewer: 2,
    async read() { return { rule: { viewer: 2, epoch: 1, cursor: 0, events: [], windows: [currentWindow] }, messages: [], materials: current } },
    async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
  }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      return { name: 'botc_choose', args: { candidateId: 'ok' } }
    }),
  }, { roleWikiDir: dir })
  try {
    const actor = runtime.bind({ port })
    const sessionId = actor.sessionId
    const runWindow = async () => {
      await actor.poll(); await actor.whenIdle()
      return payloadOf(userTexts(requests.at(-1)!).at(-1)!)
    }
    await actor.poll(); await actor.whenIdle()
    assert.ok(requests[0]?.tools?.some(tool => tool.name === 'botc_role_wiki'))
    const first = payloadOf(userTexts(requests[0]!)[0]!)
    assert.equal(first.roleWiki?.roleName, '甲角色')
    assert.equal(first.roleWiki?.note, roleWikiReference)
    assert.match(first.roleWiki!.rulesExplanation!.text, /甲规则细节/)
    assert.match(first.roleWiki!.strategyTips!.text, /甲技巧/)
    assert.doesNotMatch(JSON.stringify(first), /乙规则细节|甲伪装/)

    currentWindow = window('w2')
    assert.equal((await runWindow()).roleWiki, undefined)
    assert.equal((JSON.stringify(requests.at(-1)!.messages).match(/甲规则细节/g) ?? []).length, 1)

    current = identity('role-b', '乙角色'); currentWindow = window('w3')
    const third = await runWindow()
    assert.equal(third.roleWiki?.roleName, '乙角色')
    assert.match(third.roleWiki!.rulesExplanation!.text, /乙规则细节/)
    assert.equal(third.perceivedIdentity?.roleId, 'role-b')

    current = identity('role-a', '甲角色'); currentWindow = window('w4')
    const fourth = await runWindow()
    assert.equal(fourth.roleWiki, undefined)
    assert.equal(fourth.perceivedIdentity?.roleId, 'role-a')
    assert.equal(actor.sessionId, sessionId)

    current = identity('role-unknown', '无资料角色'); currentWindow = window('w5')
    assert.equal((await runWindow()).roleWiki, undefined)
    assert.ok(requests.at(-1)?.tools?.some(tool => tool.name === 'botc_role_wiki'))
  } finally {
    await runtime.close(); rmSync(dir, { recursive: true, force: true })
  }
})

test('botc_role_wiki 只查公开角色卡并支持续页，未知/越界/坏页码正常返回，主持无此工具', async () => {
  const dir = tempWiki({
    '乙角色.md': '## 角色简介\n乙简介。\n## 提示与技巧\n' + '按需全文。'.repeat(500) + '全文尾部哨兵。\n## 伪装成乙角色\n伪装正文。',
    '剧本外角色.md': '## 角色简介\n剧本外机密页面不应被读取。\n',
  })
  const requests: GenerateOptions[] = []
  let page = 1
  const port: RoomAgentPort = {
    viewer: 2,
    async read() { return { rule: { viewer: 2, epoch: 1, cursor: 0, events: [], windows: [window()] }, messages: [], materials: identity('role-a', '甲角色') } },
    async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
  }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      requests.push(options)
      if (options.messages.at(-1)?.role !== 'user') return undefined
      if (page === 1) {
        page += 1
        return [
          { name: 'botc_role_wiki', args: { roleId: 'role-b' } },
          { name: 'botc_role_wiki', args: { roleId: 'role-unknown' } },
          { name: 'botc_role_wiki', args: { roleId: 'outside-script' } },
          { name: 'botc_role_wiki', args: { roleId: 'role-b', page: 0 } },
        ]
      }
      if (page === 2) {
        page += 1
        return { name: 'botc_role_wiki', args: { roleId: 'role-b', page: 2 } }
      }
      return { name: 'botc_choose', args: { candidateId: 'ok' } }
    }),
  }, { roleWikiDir: dir })
  try {
    const actor = runtime.bind({ port })
    await actor.poll(); await actor.whenIdle()
    const results = requests.flatMap(toolTexts).join('\n')
    assert.match(results, /"page":1/)
    assert.match(results, /nextPage/)
    assert.match(results, /没有本地 Wiki 资料/)
    assert.match(results, /不在本桌公开剧本中/)
    assert.match(results, /页码无效/)
    assert.match(results, /"page":2/)
    assert.doesNotMatch(JSON.stringify(requests.map(request => request.messages)), /剧本外机密页面/)
    const definition = requests[0]?.tools?.find(tool => tool.name === 'botc_role_wiki')
    assert.match(definition?.description ?? '', /公聊轮询中如非必要不要花时间查阅/)
  } finally {
    await runtime.close(); rmSync(dir, { recursive: true, force: true })
  }
})

test('公聊轮询可用 Wiki 工具但不鼓励查，主持工具集不含玩家 Wiki', async () => {
  const dir = tempWiki({ '甲角色.md': '## 角色简介\n甲简介。\n' })
  const pollRequests: GenerateOptions[] = []
  const pollRoom: RoomAgentPort = {
    viewer: 2,
    async read() {
      const day: DayStatus = {
        day: 1, stage: 'poll', publicStartsAt: 0, discussionEndsAt: Date.now() + 100_000,
        nominationsEndsAt: Date.now() + 100_000, remainingNominators: [2], pendingExecution: null,
      }
      const conversation: AgentConversationOpportunity = { id: 'poll-2', expiresAt: Date.now() + 20_000, actions: [{ type: 'chat.public' }, { type: 'speech.skip' }] }
      return { rule: { viewer: 2, epoch: 1, cursor: 0, events: [], windows: [] }, messages: [], materials: identity('role-a', '甲角色'), day, conversation }
    },
    async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
    async submitConversation(command) { return { ok: true, requestId: command.requestId, replayed: false } },
  }
  const runtime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      pollRequests.push(options)
      return { name: 'botc_chat', args: { choice: 'speech.skip' } }
    }),
  }, { roleWikiDir: dir })
  try {
    const actor = runtime.bind({ port: pollRoom })
    await actor.poll(); await actor.whenIdle()
    assert.deepEqual(pollRequests[0]?.tools?.map(tool => tool.name).sort(), ['botc_chat', 'botc_role_wiki'])
  } finally {
    await runtime.close()
  }

  const moderatorRequests: GenerateOptions[] = []
  const moderatorPort: RoomAgentPort = {
    viewer: 'moderator',
    async read() {
      return {
        rule: { viewer: 'moderator', epoch: 1, cursor: 0, events: [], windows: [{
          id: 'm1', actor: 'moderator', expiresAt: Date.now() + 30_000, candidates: [],
          adjudication: { seat: 2, roleId: 'role-a', hook: 'setup', rules: '规则', reminders: [], sources: ['role-a'] },
        }] },
        messages: [], materials: { book },
      }
    },
    async submit(command) { return { ok: true, requestId: command.requestId, replayed: false } },
  }
  const moderatorRuntime = await createDshRoomRuntime({
    model: 'fixture',
    adapter: new DshSyntheticAdapter(options => {
      moderatorRequests.push(options)
      return { name: 'botc_rule', args: { mode: 'normal', reason: '无需操作', tools: [] } }
    }),
  }, { roleWikiDir: dir })
  try {
    const actor = moderatorRuntime.bind({ port: moderatorPort })
    await actor.poll(); await actor.whenIdle()
    assert.deepEqual(moderatorRequests[0]?.tools?.map(tool => tool.name).sort(), ['botc_branch', 'botc_rule', 'botc_view'])
    assert.doesNotMatch(JSON.stringify(moderatorRequests[0]?.messages), /甲简介/)
  } finally {
    await moderatorRuntime.close(); rmSync(dir, { recursive: true, force: true })
  }
})
