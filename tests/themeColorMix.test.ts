/**
 * 旧引擎 color-mix() 求值兜底（src/lib/themeColorMix.ts）的纯函数测试。
 *
 * 只覆盖与 DOM 无关的部分：找调用、解析参数、按 CSS Color 5 的预乘 alpha 插值、
 * 文本替换、从主题 CSS 里挑出带 color-mix 的 token。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  collectColorMixTokens,
  findColorMixCalls,
  mixColorMix,
  parseColorMixArgs,
  substituteColorMix,
  toCssRgba,
} from '../src/lib/themeColorMix.ts'

test('findColorMixCalls：找到一层调用与完整参数体', () => {
  const calls = findColorMixCalls('background: color-mix(in srgb, #fff 9%, #000);')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.trim(), 'in srgb, #fff 9%, #000')
})

test('findColorMixCalls：嵌套调用的括号要配对', () => {
  const value = 'color-mix(in srgb, color-mix(in srgb, red 50%, blue) 20%, transparent)'
  const calls = findColorMixCalls(value)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].end, value.length)
})

test('findColorMixCalls：一个值里多个调用逐个返回', () => {
  const calls = findColorMixCalls('0 0 0 color-mix(in srgb, a 50%, b), 0 0 2px color-mix(in srgb, c 10%, d)')
  assert.equal(calls.length, 2)
})

test('parseColorMixArgs：显式百分比', () => {
  const args = parseColorMixArgs('in srgb, #5a7ce3 9%, #131b2e')
  assert.ok(args)
  assert.equal(args!.space, 'srgb')
  assert.equal(args!.a, '#5a7ce3')
  assert.equal(args!.pa, 9)
  assert.equal(args!.b, '#131b2e')
  assert.equal(args!.pb, 91)
})

test('parseColorMixArgs：两个百分比都缺省时为 50/50', () => {
  const args = parseColorMixArgs('in srgb, red, blue')
  assert.ok(args)
  assert.equal(args!.pa, 50)
  assert.equal(args!.pb, 50)
})

test('parseColorMixArgs：非 srgb 颜色空间能解析出来，但由替换层拒绝', () => {
  const args = parseColorMixArgs('in oklab, red, blue')
  assert.ok(args)
  assert.equal(args!.space, 'oklab')
  // 只认 srgb：其它空间插值结果不同，宁可跳过（返回 null）
  assert.equal(
    substituteColorMix('color-mix(in oklab, red, blue)', () => ({ r: 0, g: 0, b: 0, a: 1 })),
    null,
  )
  assert.equal(parseColorMixArgs('in srgb, red'), null)
})

test('mixColorMix：不透明两色按权重插值', () => {
  const mixed = mixColorMix({ r: 255, g: 255, b: 255, a: 1 }, 9, { r: 0, g: 0, b: 0, a: 1 }, 91)
  // 9% 白 + 91% 黑 ≈ 23
  assert.equal(mixed.r, 23)
  assert.equal(mixed.a, 1)
})

test('mixColorMix：与 transparent 混合得到半透明色（预乘 alpha）', () => {
  const mixed = mixColorMix({ r: 74, g: 158, b: 255, a: 1 }, 55, { r: 0, g: 0, b: 0, a: 0 }, 45)
  assert.equal(mixed.a, 0.55)
  assert.equal(mixed.r, 74)
  assert.equal(mixed.g, 158)
  assert.equal(mixed.b, 255)
})

test('mixColorMix：全透明时 alpha 为 0', () => {
  const mixed = mixColorMix({ r: 0, g: 0, b: 0, a: 0 }, 50, { r: 0, g: 0, b: 0, a: 0 }, 50)
  assert.equal(mixed.a, 0)
})

test('toCssRgba：输出三位小数以内的 rgba()', () => {
  assert.equal(toCssRgba({ r: 1, g: 2, b: 3, a: 0.123456 }), 'rgba(1, 2, 3, 0.123)')
  assert.equal(toCssRgba({ r: 1, g: 2, b: 3, a: 1 }), 'rgba(1, 2, 3, 1)')
})

test('substituteColorMix：按解析出来的颜色替换掉整个调用', () => {
  const out = substituteColorMix('color-mix(in srgb, #fff 9%, #000)', (raw) => {
    if (raw === '#fff') return { r: 255, g: 255, b: 255, a: 1 }
    if (raw === '#000') return { r: 0, g: 0, b: 0, a: 1 }
    return null
  })
  assert.equal(out, 'rgba(23, 23, 23, 1)')
})

test('substituteColorMix：解析不出颜色时整体放弃', () => {
  const out = substituteColorMix('color-mix(in srgb, currentColor 10%, transparent)', () => null)
  assert.equal(out, null)
})

test('substituteColorMix：保留调用之外的其它内容（渐变里的多层）', () => {
  const out = substituteColorMix(
    'linear-gradient(90deg, #fff, color-mix(in srgb, #fff 50%, transparent))',
    (raw) => (raw === '#fff' ? { r: 255, g: 255, b: 255, a: 1 } : { r: 0, g: 0, b: 0, a: 0 }),
  )
  assert.equal(out, 'linear-gradient(90deg, #fff, rgba(255, 255, 255, 0.5))')
})

test('collectColorMixTokens：只挑值里带 color-mix 的自定义属性', () => {
  const css = `
:root.theme-x {
  --solid: #fff;
  --table-head-bg: color-mix(in srgb, #5a7ce3 9%, #131b2e);
  --toc-bg: color-mix(in srgb, var(--editor-surface) 55%, transparent);
  --radius: 6px;
}`
  const tokens = collectColorMixTokens(css)
  assert.deepEqual(tokens.map((t) => t.name), ['--table-head-bg', '--toc-bg'])
  assert.equal(tokens[0].value, 'color-mix(in srgb, #5a7ce3 9%, #131b2e)')
})
