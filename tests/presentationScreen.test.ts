/**
 * 多屏演示屏幕选择的纯函数测试。
 *
 * 运行：npm test（node --test）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  monitorId,
  toPresentationScreen,
  pickDefaultScreenId,
  type MonitorLike,
  type PresentationScreen,
} from '../src/lib/presentationScreen.ts'

function monitor(x: number, y: number, width: number, height: number, name: string | null = null): MonitorLike {
  return { name, position: { x, y }, size: { width, height }, scaleFactor: 1 }
}

function screen(id: string, isCurrent: boolean): PresentationScreen {
  return { id, name: null, x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isCurrent }
}

test('monitorId 用左上角与分辨率标识同一块屏，并取整', () => {
  assert.equal(monitorId(monitor(0, 0, 1920, 1080)), '0,0:1920x1080')
  assert.equal(monitorId(monitor(-1920.4, 0.6, 1920.2, 1080.8)), '-1920,1:1920x1081')
})

test('toPresentationScreen 保留物理像素并标记当前屏幕', () => {
  const current = monitor(0, 0, 1920, 1080)
  const external = monitor(1920, 0, 2560, 1440, 'DELL')
  const currentId = monitorId(current)

  const a = toPresentationScreen(current, currentId)
  assert.deepEqual(a, {
    id: currentId, name: null, x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isCurrent: true,
  })

  const b = toPresentationScreen(external, currentId)
  assert.equal(b.name, 'DELL')
  assert.equal(b.isCurrent, false)
  assert.equal(b.x, 1920)
  assert.equal(b.width, 2560)
})

test('默认选非当前屏（应用留在当前屏、幻灯片放到另一块屏）', () => {
  const screens = [screen('a', true), screen('b', false), screen('c', false)]
  assert.equal(pickDefaultScreenId(screens), 'b')
  // 顺序无关：当前屏在中间也选第一块非当前屏
  assert.equal(pickDefaultScreenId([screen('b', false), screen('a', true)]), 'b')
})

test('只有一块屏时默认选它；空列表返回 null', () => {
  assert.equal(pickDefaultScreenId([screen('a', true)]), 'a')
  assert.equal(pickDefaultScreenId([]), null)
})
