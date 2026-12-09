/**
 * 句子切分。最重要的性质：**各单位拼起来逐字节等于块的原文。**
 * 切分永远不能改变字节，否则接受编辑时会吃掉用户没碰过的空白或换行。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  absoluteUnits,
  forgetSegmenter,
  idOfUnit,
  unitId,
  unitSpans,
  unitTexts,
} from '../src/agent/document/units.ts'
import type { BlockKind } from '../src/agent/document/blocks.ts'

const kinds: BlockKind[] = [
  'paragraph',
  'heading',
  'list',
  'quote',
  'code',
  'table',
  'picture',
  'html',
]

/** 这些是真实会遇到的 Markdown 片段。 */
const samples: { kind: BlockKind; markdown: string }[] = [
  { kind: 'paragraph', markdown: 'One thing. Another, e.g. this one! A third?' },
  { kind: 'paragraph', markdown: '他说：“走吧。”她没有动，只说了一句“再等等”。' },
  { kind: 'paragraph', markdown: 'See [the site](https://example.com/a.b?c=1) and `x.y()` now. Then $3.14$ more.' },
  { kind: 'paragraph', markdown: 'Roses are red.\nViolets are blue.' },
  { kind: 'paragraph', markdown: '只有一个句子。' },
  { kind: 'paragraph', markdown: 'A sentence with http://example.com/a.b in it. And another.' },
  { kind: 'paragraph', markdown: '末尾带 **粗体**。第二句带 `code`。' },
  { kind: 'paragraph', markdown: 'English then 中文。Mixed 句子！And more?' },
  { kind: 'heading', markdown: '## 一个标题。里面有句号。' },
  { kind: 'list', markdown: '- 第一项。\n- 第二项。\n- 第三项。' },
  { kind: 'quote', markdown: '> 引用第一句。\n> 引用第二句。' },
  { kind: 'code', markdown: '```js\nconst a = 1.5\nconst b = 2.5\n```' },
  { kind: 'table', markdown: '| a | b |\n| - | - |\n| 1 | 2 |' },
  { kind: 'picture', markdown: '![图](a.png)' },
  { kind: 'html', markdown: '<div class="x">内容</div>' },
]

test('各单位拼起来逐字节等于原文（所有样本、所有块类型）', () => {
  for (const { kind, markdown } of samples) {
    const units = unitTexts(markdown, kind)
    assert.equal(units.join(''), markdown, `${kind}: ${JSON.stringify(markdown)}`)
  }
})

test('段落按句子切', () => {
  assert.deepEqual(unitTexts('One thing. Another, e.g. this one! A third?', 'paragraph'), [
    'One thing. ',
    'Another, e.g. this one! ',
    'A third?',
  ])
})

test('中文句子在句末标点处切，引号跟着前一句', () => {
  const units = unitTexts('他说：“走吧。”她没有动，只说了一句“再等等”。', 'paragraph')
  assert.equal(units.join(''), '他说：“走吧。”她没有动，只说了一句“再等等”。')
  assert.ok(units.length >= 2, `期望至少 2 句，实际 ${units.length}`)
  // 第一句以引号收尾，不是以引号开头。
  assert.ok(units[0].endsWith('”'), `第一句是 ${JSON.stringify(units[0])}`)
})

test('行内代码与链接里的句点不切句', () => {
  const units = unitTexts(
    'See [the site](https://example.com/a.b?c=1) and `x.y()` now. Then $3.14$ more.',
    'paragraph',
  )
  assert.deepEqual(units, [
    'See [the site](https://example.com/a.b?c=1) and `x.y()` now. ',
    'Then $3.14$ more.',
  ])
})

test('软换行留在前一句末尾', () => {
  assert.deepEqual(unitTexts('Roses are red.\nViolets are blue.', 'paragraph'), [
    'Roses are red.\n',
    'Violets are blue.',
  ])
})

test('裸地址里的点不切句', () => {
  const units = unitTexts('A sentence with http://example.com/a.b in it. And another.', 'paragraph')
  assert.deepEqual(units, ['A sentence with http://example.com/a.b in it. ', 'And another.'])
})

test('单句段落只有一个单位', () => {
  assert.equal(unitSpans('只有一个句子。', 'paragraph').length, 1)
})

test('非段落块整体算一个单位', () => {
  for (const kind of kinds) {
    if (kind === 'paragraph') continue
    const sample = samples.find((s) => s.kind === kind)
    if (!sample) continue
    assert.equal(
      unitSpans(sample.markdown, kind).length,
      1,
      `${kind} 不该被切成多句`,
    )
  }
})

test('空段落给一个空单位，不抛异常', () => {
  assert.deepEqual(unitSpans('', 'paragraph'), [[0, 0]])
})

test('范围是连续的，没有缝隙也没有重叠', () => {
  for (const { kind, markdown } of samples) {
    const spans = unitSpans(markdown, kind)
    let at = 0
    for (const [start, end] of spans) {
      assert.equal(start, at, `${kind}: 第 ${start} 处不连续`)
      assert.ok(end >= start, `${kind}: 范围倒退`)
      at = end
    }
    assert.equal(at, markdown.length, `${kind}: 没覆盖到结尾`)
  }
})

test('绝对范围加上了块的起点', () => {
  const spans = unitSpans('A. B.', 'paragraph')
  const absolute = absoluteUnits(100, 'A. B.', 'paragraph')
  assert.deepEqual(
    absolute,
    spans.map(([start, end]) => [100 + start, 100 + end]),
  )
})

test('第 1 个单位用块 ID，其余用 块ID.n', () => {
  assert.equal(idOfUnit('k3f9', 0), 'k3f9')
  assert.equal(idOfUnit('k3f9', 1), 'k3f9.2')
  assert.equal(idOfUnit('k3f9', 10), 'k3f9.11')
  assert.equal(unitId('k3f9', 3), 'k3f9.3')
})

test('长度上限：一万字的段落不会卡住', () => {
  const long = Array.from({ length: 2000 }, (_, i) => `第${i}句。`).join('')
  const start = Date.now()
  const units = unitTexts(long, 'paragraph')
  const elapsed = Date.now() - start
  assert.equal(units.join(''), long)
  assert.ok(units.length > 1000, `期望切出上千句，实际 ${units.length}`)
  assert.ok(elapsed < 2000, `切分用了 ${elapsed}ms，太慢`)
})

// ------------------------------------------------------------------ 老引擎的兜底路径

test('没有 Intl.Segmenter 时正则兜底也能切，且不丢字节', () => {
  const intl = Intl as unknown as { Segmenter?: unknown }
  const original = intl.Segmenter
  try {
    // 模拟老 WebKitGTK。必须同时清掉模块里的缓存，否则走的还是分段器。
    delete intl.Segmenter
    forgetSegmenter()

    const text = 'One thing. Another! A third? 中文也切。最后一句。'
    const units = unitTexts(text, 'paragraph')
    assert.equal(units.join(''), text, '兜底切分不能丢字节')
    assert.ok(units.length >= 4, `兜底应切出多句，实际 ${units.length}`)
    // 中文句号也能切 —— 正则里带了全角标点。
    assert.ok(
      units.some((unit) => unit.includes('中文也切')),
      `中文没被切开：${JSON.stringify(units)}`,
    )
  } finally {
    if (original !== undefined) intl.Segmenter = original
    forgetSegmenter()
  }
})

test('兜底路径下，行内 Markdown 里的句点也不切句', () => {
  const intl = Intl as unknown as { Segmenter?: unknown }
  const original = intl.Segmenter
  try {
    delete intl.Segmenter
    forgetSegmenter()

    const text = 'See `x.y()` now. Then more.'
    const units = unitTexts(text, 'paragraph')
    assert.equal(units.join(''), text)
    assert.deepEqual(units, ['See `x.y()` now. ', 'Then more.'])
  } finally {
    if (original !== undefined) intl.Segmenter = original
    forgetSegmenter()
  }
})
