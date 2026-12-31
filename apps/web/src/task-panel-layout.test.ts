import assert from 'node:assert/strict'
import test from 'node:test'
import { adjustPanel, fitPanel, readPanelLayout, savePanelLayout, taskPanelKey } from './task-panel-layout.ts'
import type { PanelLayout, PanelRect } from './task-panel-layout.ts'

const viewport = { width: 1000, height: 720 }
const todo = { width: 360, height: 140 }
const vote = { width: 330, height: 260 }
const start = { ...todo, x: 320, y: 290 }

function rect(layout: PanelLayout, natural = todo, bounds = viewport): PanelRect {
  const box = fitPanel(layout, natural, bounds)
  return { ...box, x: box.x ?? 0, y: box.y ?? 0 }
}

test('中央窗默认用当前形态的自然尺寸，未拖过的轴仍由盘面居中', () => {
  assert.deepEqual(fitPanel({}, todo, viewport), todo)
  assert.deepEqual(fitPanel({}, vote, viewport), vote)
  assert.deepEqual(fitPanel({ x: 450 }, vote, viewport), { ...vote, x: 450 })
})

test('拖动和独立拉宽／拉高只调整对应坐标与尺寸，不能缩过原始尺寸', () => {
  const moved = adjustPanel({}, start, 'move', { x: 20, y: -40 }, todo, viewport)
  assert.deepEqual(moved, { x: 340, y: 250 })
  const wide = adjustPanel(moved, rect(moved), 'width', { x: 180, y: 210 }, todo, viewport)
  assert.deepEqual(wide, { ...moved, width: 540 })
  const tall = adjustPanel(wide, rect(wide), 'height', { x: 170, y: 210 }, todo, viewport)
  assert.deepEqual(tall, { ...wide, height: 350 })
  assert.deepEqual(fitPanel(tall, todo, viewport), { x: 340, y: 250, width: 540, height: 350 })
  assert.equal(adjustPanel(tall, rect(tall), 'width', { x: -999, y: 2 }, todo, viewport).width, 360)
  assert.equal(adjustPanel(tall, rect(tall), 'height', { x: 2, y: -999 }, todo, viewport).height, 140)
  assert.strictEqual(adjustPanel(tall, rect(tall), 'width', { x: 0, y: 200 }, todo, viewport), tall)
})

test('拖到四边和拉到全宽／全高不出界，窄窗优先缩小且不改变保存的原位置与尺寸', () => {
  assert.deepEqual(adjustPanel({}, start, 'move', { x: -1000, y: -1000 }, todo, viewport), { x: 0, y: 0 })
  const edge = adjustPanel({}, start, 'move', { x: 1000, y: 1000 }, todo, viewport)
  assert.deepEqual(edge, { x: 640, y: 580 })
  const saved = { x: 470, y: 250, width: 500, height: 410 }
  const wide = adjustPanel(saved, rect(saved), 'width', { x: 1000, y: 0 }, todo, viewport)
  assert.deepEqual(fitPanel(wide, todo, viewport), { ...saved, x: 0, width: 1000 })
  const tall = adjustPanel(wide, rect(wide), 'height', { x: 0, y: 1000 }, todo, viewport)
  assert.deepEqual(fitPanel(tall, todo, viewport), { x: 0, y: 0, ...viewport })
  assert.deepEqual(fitPanel(saved, todo, { width: 180, height: 110 }), { x: 0, y: 0, width: 180, height: 110 })
  assert.deepEqual(fitPanel(saved, todo, viewport), saved)
})

test('同一对局关闭重开、切换内容和刷新后恢复几何；其他局、视角、控权代次与浏览器会话隔离', () => {
  const items = new Map<string, string>()
  const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value) } }
  const key = taskPanelKey('ABC123', 'player', 2, 1)
  const saved = { x: 25, y: 45, width: 620, height: 390 }
  assert.deepEqual(readPanelLayout(storage, key), {})
  savePanelLayout(storage, key, { ...saved, ...{ draft: '私聊内容', token: '凭据' } })
  assert.deepEqual(JSON.parse(items.get(key)!), saved)
  for (const content of [todo, vote, { width: 360, height: 90 }]) {
    assert.deepEqual(fitPanel(readPanelLayout(storage, key), content, viewport), saved)
  }
  for (const otherKey of [taskPanelKey('DEF456', 'player', 2, 1), taskPanelKey('ABC123', 'player', 3, 1),
    taskPanelKey('ABC123', 'host', null, 1), taskPanelKey('ABC123', 'player', 2, 2)]) {
    assert.deepEqual(readPanelLayout(storage, otherKey), {})
  }
  assert.deepEqual(readPanelLayout({ ...storage, getItem: () => null }, key), {}, '另一个浏览器页签的会话没有这局的布局')
})

test('右下角同时调整两轴，仍受视口和自然最小尺寸限制', () => {
  const layout = { ...start }
  const grown = adjustPanel(layout, start, 'corner', { x: 180, y: 230 }, todo, viewport)
  assert.deepEqual(grown, { ...start, width: 540, height: 370 })
  const maximum = adjustPanel(grown, rect(grown), 'corner', { x: 2000, y: 2000 }, todo, viewport)
  assert.deepEqual(maximum, { ...viewport, x: 0, y: 0 })
  assert.deepEqual(adjustPanel(grown, rect(grown), 'corner', { x: -2000, y: -2000 }, todo, viewport), start)
  assert.deepEqual(adjustPanel(layout, start, 'corner', { x: 0, y: 24 }, todo, viewport), { ...start, height: 164 })
})
