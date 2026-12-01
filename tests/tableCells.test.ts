/**
 * 实时模式表格单元格纯逻辑（src/lib/tableCells.ts）的回归测试。
 *
 * 键盘跳格和行内标记 toggle 都从 widget 里拆出来，就是为了能在这里覆盖边界：
 * 末行末格按 Tab 要增行、Shift+Tab 到首格要停住、方向键不能越界、
 * `*` 不能把 `**bold**` 误判成斜体。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { arrowTarget, caretAtEdge, caretAtEdgeWithProbe, enterTarget, tabTarget, toggleWrap } from '../src/lib/tableCells.ts'

test('Tab 在行内向右移一格', () => {
  assert.deepEqual(tabTarget(1, 0, 3, 3, 1), { r: 1, c: 1 })
})

test('Tab 在行末跳到下一行第一格', () => {
  assert.deepEqual(tabTarget(1, 2, 3, 3, 1), { r: 2, c: 0 })
})

test('Tab 在最后一格要求新增一行（落在行首）', () => {
  assert.deepEqual(tabTarget(2, 2, 3, 3, 1), { r: 3, c: 0, addRow: true })
})

test('Shift+Tab 在行首跳到上一行末格', () => {
  assert.deepEqual(tabTarget(1, 0, 3, 3, -1), { r: 0, c: 2 })
})

test('Shift+Tab 在第一格停住（返回 null）', () => {
  assert.equal(tabTarget(0, 0, 3, 3, -1), null)
})

test('Enter 同列下一行；最后一行要求新增一行', () => {
  assert.deepEqual(enterTarget(1, 1, 3), { r: 2, c: 1 })
  assert.deepEqual(enterTarget(2, 1, 3), { r: 3, c: 1, addRow: true })
})

test('方向键越界返回 null', () => {
  assert.equal(arrowTarget(0, 0, 3, 3, 'ArrowUp'), null)
  assert.equal(arrowTarget(0, 0, 3, 3, 'ArrowLeft'), null)
  assert.equal(arrowTarget(2, 2, 3, 3, 'ArrowDown'), null)
  assert.equal(arrowTarget(2, 2, 3, 3, 'ArrowRight'), null)
  assert.deepEqual(arrowTarget(1, 1, 3, 3, 'ArrowRight'), { r: 1, c: 2 })
  assert.deepEqual(arrowTarget(1, 1, 3, 3, 'ArrowUp'), { r: 0, c: 1 })
})

// 方向键只在光标位于文本边界时换格。这一组同时锁住 Linux（WebKit）读不到选区时
// 的退化行为：必须返回 false，否则会把「读不到」当成「在行首」而乱跳。
test('上下方向键：折叠光标在格内即换格（单行单元格没有行内移动语义）', () => {
  const info = { offset: 3, collapsed: true, inside: true }
  assert.equal(caretAtEdge(info, 'ArrowUp', 11), true)
  assert.equal(caretAtEdge(info, 'ArrowDown', 11), true)
})

test('左右方向键：仅在文本首/尾换格', () => {
  assert.equal(caretAtEdge({ offset: 0, collapsed: true, inside: true }, 'ArrowLeft', 11), true)
  assert.equal(caretAtEdge({ offset: 1, collapsed: true, inside: true }, 'ArrowLeft', 11), false)
  assert.equal(caretAtEdge({ offset: 11, collapsed: true, inside: true }, 'ArrowRight', 11), true)
  assert.equal(caretAtEdge({ offset: 10, collapsed: true, inside: true }, 'ArrowRight', 11), false)
  assert.equal(caretAtEdge({ offset: 0, collapsed: true, inside: true }, 'ArrowRight', 0), true)
})

test('有文本选区 / 选区不在格内 / 读不到选区时都不换格', () => {
  assert.equal(caretAtEdge({ offset: 0, collapsed: false, inside: true }, 'ArrowLeft', 11), false)
  assert.equal(caretAtEdge({ offset: 11, collapsed: true, inside: false }, 'ArrowDown', 11), false)
  assert.equal(caretAtEdge(null, 'ArrowDown', 11), false)
  assert.equal(caretAtEdge(null, 'ArrowLeft', 11), false)
})

// macOS 12 WKWebView 既没有 shadowRoot.getSelection()，也没有 getComposedRanges()，
// 只能靠 Selection.modify + toString 探测「还能不能往外走一格」。这一组锁住探测结果
// 到「要不要换格」的映射，避免把「探测不到」当成「在边界」而乱跳。
test('读不到选区时：探测到边界才换格', () => {
  assert.equal(caretAtEdgeWithProbe(null, 'edge', 'ArrowLeft', 11), true)
  assert.equal(caretAtEdgeWithProbe(null, 'edge', 'ArrowRight', 11), true)
  assert.equal(caretAtEdgeWithProbe(null, 'interior', 'ArrowLeft', 11), false)
  assert.equal(caretAtEdgeWithProbe(null, 'interior', 'ArrowRight', 11), false)
})

test('读不到选区时：上下键不需要偏移，探测成功即换格', () => {
  assert.equal(caretAtEdgeWithProbe(null, 'edge', 'ArrowUp', 11), true)
  assert.equal(caretAtEdgeWithProbe(null, 'edge', 'ArrowDown', 11), true)
  assert.equal(caretAtEdgeWithProbe(null, 'interior', 'ArrowUp', 11), true)
  assert.equal(caretAtEdgeWithProbe(null, 'interior', 'ArrowDown', 11), true)
})

test('探测结果 unknown（有文本选区 / 不支持 modify）时不换格，交回浏览器', () => {
  for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'] as const) {
    assert.equal(caretAtEdgeWithProbe(null, 'unknown', key, 11), false)
  }
})

test('有快照时忽略探测结果，仍按真实偏移判定', () => {
  const info = { offset: 5, collapsed: true, inside: true }
  assert.equal(caretAtEdgeWithProbe(info, 'edge', 'ArrowLeft', 11), false)
  assert.equal(caretAtEdgeWithProbe(info, 'interior', 'ArrowRight', 11), false)
  const end = { offset: 11, collapsed: true, inside: true }
  assert.equal(caretAtEdgeWithProbe(end, 'unknown', 'ArrowRight', 11), true)
})

test('无选区时对整格加粗 / 去加粗', () => {
  const wrapped = toggleWrap('abc', 0, 0, '**', '**')
  assert.equal(wrapped.text, '**abc**')
  assert.equal(wrapped.selFrom, 2)
  assert.equal(wrapped.selTo, 5)

  const unwrapped = toggleWrap('**abc**', 0, 0, '**', '**')
  assert.equal(unwrapped.text, 'abc')
  assert.equal(unwrapped.selFrom, 0)
  assert.equal(unwrapped.selTo, 3)
})

test('有选区时只包裹选中片段，并保留两侧文本', () => {
  const res = toggleWrap('hello world', 6, 11, '**', '**')
  assert.equal(res.text, 'hello **world**')
  assert.equal(res.selFrom, 8)
  assert.equal(res.selTo, 13)
})

test('选中已加粗片段再次加粗 → 去掉标记', () => {
  const res = toggleWrap('a **b** c', 2, 7, '**', '**')
  assert.equal(res.text, 'a b c')
  assert.equal(res.selFrom, 2)
  assert.equal(res.selTo, 3)
})

test('选中标记内部文字再次加粗 → 去掉外侧标记（不叠加成 ****）', () => {
  const res = toggleWrap('**a1**', 2, 4, '**', '**')
  assert.equal(res.text, 'a1')
  assert.equal(res.selFrom, 0)
  assert.equal(res.selTo, 2)
})

test('单字符标记的外侧拆除：*a1* 里的 a1 再点斜体', () => {
  const res = toggleWrap('*a1*', 1, 3, '*', '*')
  assert.equal(res.text, 'a1')
})

test('对加粗内部文字点斜体 → 叠加为 ***a1***，不误拆', () => {
  const res = toggleWrap('**a1**', 2, 4, '*', '*')
  assert.equal(res.text, '***a1***')
})

test('斜体标记不能误拆加粗：`*` 对 `**bold**` 应继续包裹', () => {
  const res = toggleWrap('**bold**', 0, 0, '*', '*')
  assert.equal(res.text, '***bold***')
})

test('单字符标记不把 "a * b *" 当包裹', () => {
  const res = toggleWrap('a * b *', 0, 0, '*', '*')
  assert.equal(res.text, '*a * b **')
})

test('空文本不产生标记', () => {
  const res = toggleWrap('', 0, 0, '**', '**')
  assert.equal(res.text, '')
})

test('标签对（上下标）走同一套包裹/去包裹', () => {
  const wrapped = toggleWrap('x', 0, 0, '<sup>', '</sup>')
  assert.equal(wrapped.text, '<sup>x</sup>')
  const unwrapped = toggleWrap('<sup>x</sup>', 0, 0, '<sup>', '</sup>')
  assert.equal(unwrapped.text, 'x')
})
