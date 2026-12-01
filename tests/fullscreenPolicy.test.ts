/**
 * 退出全屏覆盖层（演示 / 阅读）时的窗口还原策略。
 *
 * 只覆盖纯判断部分：DOM / Tauri 相关行为靠真机验证。
 *   1. 进入前是普通窗口 → 退出时应该退出全屏（系统还原窗口 frame）；
 *   2. 进入前本来就是全屏（原生或 HTML5）→ 退出时保持全屏，避免「先缩回再全屏」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shouldKeepFullscreenOnExit } from '../src/lib/fullscreen.ts'

test('进入前是全屏 → 退出时保持全屏', () => {
  assert.equal(shouldKeepFullscreenOnExit({ fullscreen: true }), true)
})

test('进入前是普通窗口 → 退出时退出全屏', () => {
  assert.equal(shouldKeepFullscreenOnExit({ fullscreen: false }), false)
})

test('没有快照（例如独立演示窗口）→ 不特殊处理', () => {
  assert.equal(shouldKeepFullscreenOnExit(null), false)
})
