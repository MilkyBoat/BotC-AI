import assert from 'node:assert/strict'
import test from 'node:test'
import { panelHeightKey, panelHeightLimits, resizedPanelHeight } from './panel-height.ts'

test('事件底边向下、会话顶边向上时分别增高', () => {
  assert.equal(resizedPanelHeight('recap', 300, 40, 900), 340)
  assert.equal(resizedPanelHeight('chat', 540, -40, 900), 580)
  assert.equal(resizedPanelHeight('recap', 300, -40, 900), 260)
  assert.equal(resizedPanelHeight('chat', 540, 40, 900), 500)
})

test('两窗拖动受当前视口限制，屏幕过矮时视口优先于各自最小值', () => {
  assert.equal(resizedPanelHeight('recap', 300, 500, 600), 584)
  assert.equal(resizedPanelHeight('chat', 400, -500, 600), 584)
  assert.equal(resizedPanelHeight('recap', 300, -500, 600), 144)
  assert.equal(resizedPanelHeight('chat', 400, 500, 600), 180)
  assert.deepEqual(panelHeightLimits('chat', 150), { min: 134, max: 134 })
  assert.equal(resizedPanelHeight('chat', 400, 0, 150), 134)
})

test('高度记忆按对局与窗口分别存放', () => {
  const keys = ['111111', '222222'].flatMap(room => [panelHeightKey(room, 'recap'), panelHeightKey(room, 'chat')])
  assert.equal(new Set(keys).size, 4)
})
