/**
 * 右侧修订卡片的排布：两张卡片挨得近时，下面一张往下让。
 *
 * 这是「上面一张点不到」的回归：位置冲突必须按**实测高度**推开，
 * 不能按拍出来的常数，也不能让下面的卡片盖住上面的按钮。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CARD_FALLBACK_HEIGHT,
  CARD_GAP,
  linkPath,
  stackTops,
} from '../src/agent/review/rail-layout.ts'

const heights = (entries: Record<string, number>) =>
  new Map<string, number>(Object.entries(entries))

// ------------------------------------------------------------------ 排布

test('两张卡片贴得很近时，下面一张让开实测高度 + 间距', () => {
  const tops = stackTops(
    [
      { id: 'a', anchorTop: 100 },
      { id: 'b', anchorTop: 120 },
    ],
    heights({ a: 180, b: 90 }),
  )
  assert.equal(tops.get('a'), 100)
  assert.equal(tops.get('b'), 100 + 180 + CARD_GAP)
})

test('间距够大时，下面一张保留自己的行位置，不被无故推下去', () => {
  const tops = stackTops(
    [
      { id: 'a', anchorTop: 100 },
      { id: 'b', anchorTop: 500 },
    ],
    heights({ a: 180, b: 90 }),
  )
  assert.equal(tops.get('a'), 100)
  assert.equal(tops.get('b'), 500)
})

test('卡片更高 → 后面推得更远；三张连续冲突时逐张下移', () => {
  const tops = stackTops(
    [
      { id: 'a', anchorTop: 0 },
      { id: 'b', anchorTop: 10 },
      { id: 'c', anchorTop: 20 },
    ],
    heights({ a: 200, b: 50, c: 80 }),
  )
  assert.equal(tops.get('a'), 0)
  assert.equal(tops.get('b'), 208)
  assert.equal(tops.get('c'), 208 + 50 + CARD_GAP)
})

test('高度还没量到时按估算值排，仍然互不重叠', () => {
  const tops = stackTops(
    [
      { id: 'a', anchorTop: 0 },
      { id: 'b', anchorTop: 0 },
    ],
    new Map(),
  )
  assert.equal(tops.get('a'), 0)
  assert.equal(tops.get('b'), CARD_FALLBACK_HEIGHT + CARD_GAP)
})

test('不会把卡片推到负坐标：锚点本身不会小于 0', () => {
  const tops = stackTops([{ id: 'a', anchorTop: 0 }], heights({ a: 120 }))
  assert.equal(tops.get('a'), 0)
})

// ------------------------------------------------------------------ 连线

test('连线是一条折线：从正文出发，折到卡片左边，再接到卡片顶端', () => {
  const d = linkPath(600, 42, 750, 120)
  assert.match(d, /^M 600 42 /)
  assert.match(d, / H \d/)
  assert.match(d, / V 120 /)
  assert.ok(d.endsWith('H 750'), d)
  // 竖段在卡片左侧的槽里，不会穿到卡片上。
  const midX = Number(/H ([\d.]+) V/.exec(d)?.[1])
  assert.ok(midX < 750 && midX > 600, d)
})

test('起点已经贴到卡片时也不产生 NaN 或反向长线', () => {
  const d = linkPath(760, 10, 750, 40)
  assert.ok(!d.includes('NaN'), d)
  assert.ok(d.endsWith('H 750'), d)
})
