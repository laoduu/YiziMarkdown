/**
 * 斜杠菜单落位（src/lib/slashMenuPosition.ts）。
 *
 * 规则：优先向下展开；底边会超出视口时翻到光标上方；上下都放不下时
 * 选空间更大的一侧并把面板夹回视口内。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { placeSlashMenu, placeSlashMenuLeft, SLASH_MENU_GAP, SLASH_MENU_MARGIN } from '../src/lib/slashMenuPosition.ts'

const VIEWPORT = 800

test('光标在中部：向下展开', () => {
  const p = placeSlashMenu({
    anchorTop: 300,
    anchorBottom: 320,
    menuHeight: 300,
    parentTop: 0,
    viewportHeight: VIEWPORT,
  })
  assert.equal(p.side, 'down')
  assert.equal(p.top, 320 + SLASH_MENU_GAP)
})

test('光标靠近底部、上方放得下：改为向上展开', () => {
  const p = placeSlashMenu({
    anchorTop: 620,
    anchorBottom: 640,
    menuHeight: 300,
    parentTop: 0,
    viewportHeight: VIEWPORT,
  })
  assert.equal(p.side, 'up')
  // 面板底边贴着光标行上沿，留出 GAP
  assert.equal(p.top + 300, 620 - SLASH_MENU_GAP)
})

test('刚好放得下（底边抵到安全边距）时不翻', () => {
  const p = placeSlashMenu({
    anchorTop: 400,
    anchorBottom: 420,
    menuHeight: VIEWPORT - SLASH_MENU_MARGIN - 420 - SLASH_MENU_GAP,
    parentTop: 0,
    viewportHeight: VIEWPORT,
  })
  assert.equal(p.side, 'down')
})

test('父元素在视口中下沉时按视口判断，而不是按父元素坐标', () => {
  // parentTop=100：向下展开到视口底部之外，应翻上去
  const p = placeSlashMenu({
    anchorTop: 560,
    anchorBottom: 580,
    menuHeight: 200,
    parentTop: 100,
    viewportHeight: VIEWPORT,
  })
  assert.equal(p.side, 'up')
  assert.equal(p.top, 560 - SLASH_MENU_GAP - 200)
})

test('上下都放不下：选空间更大的上方，并把面板夹回视口', () => {
  // 视口 300、面板 260、光标在中部：上下都不够
  const p = placeSlashMenu({
    anchorTop: 40,
    anchorBottom: 60,
    menuHeight: 260,
    parentTop: 0,
    viewportHeight: 300,
  })
  assert.equal(p.side, 'down') // 下方空间更大（300-8-60-4=228 > 40-4-8=28）
  // 夹回后顶部不进入负值区域
  assert.ok(p.top >= SLASH_MENU_MARGIN)
  assert.ok(p.top + 260 <= 300 - SLASH_MENU_MARGIN)
})

test('面板比视口还高：顶部贴住安全边距，交给 max-height 滚动', () => {
  const p = placeSlashMenu({
    anchorTop: 500,
    anchorBottom: 520,
    menuHeight: 900,
    parentTop: 0,
    viewportHeight: 600,
  })
  assert.equal(p.side, 'up')
  assert.equal(p.top, SLASH_MENU_MARGIN)
})

test('面板尚未测量（高度 0）：先向下', () => {
  const p = placeSlashMenu({
    anchorTop: 700,
    anchorBottom: 720,
    menuHeight: 0,
    parentTop: 0,
    viewportHeight: VIEWPORT,
  })
  assert.equal(p.side, 'down')
})

/* ------------------------------ 水平 ------------------------------ */

test('水平：视口内左对齐光标', () => {
  const p = placeSlashMenuLeft({ anchorLeft: 200, menuWidth: 320, parentLeft: 0, viewportWidth: 1000 })
  assert.equal(p.left, 200)
  assert.equal(p.clamped, false)
})

test('水平：贴右边缘时整体左移，右边缘留出安全边距', () => {
  const p = placeSlashMenuLeft({ anchorLeft: 900, menuWidth: 320, parentLeft: 0, viewportWidth: 1000 })
  assert.equal(p.clamped, true)
  assert.equal(p.left + 320, 1000 - SLASH_MENU_MARGIN)
})

test('水平：父元素在视口中右移时按视口判断', () => {
  const p = placeSlashMenuLeft({ anchorLeft: 700, menuWidth: 320, parentLeft: 100, viewportWidth: 1000 })
  assert.equal(p.clamped, true)
  assert.equal(100 + p.left + 320, 1000 - SLASH_MENU_MARGIN)
})

test('水平：面板比视口还宽时贴住左边距', () => {
  const p = placeSlashMenuLeft({ anchorLeft: 300, menuWidth: 1200, parentLeft: 0, viewportWidth: 1000 })
  assert.equal(p.left, SLASH_MENU_MARGIN)
  assert.equal(p.clamped, true)
})
