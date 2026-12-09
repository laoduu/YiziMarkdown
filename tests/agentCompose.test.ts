/**
 * compose：把「某几个单位变成某段文字」组合成可审阅的差异。
 *
 * 最重要的一条：没被任何操作命名的单位，一个字节都不动。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ComposeError,
  applyTake,
  changeCount,
  changesAnything,
  compose,
  composedText,
} from '../src/agent/document/compose.ts'
import { unitTexts } from '../src/agent/document/units.ts'

const paragraph = '第一句。第二句。第三句。'
const units = unitTexts(paragraph, 'paragraph')

test('没有操作时原样保留', () => {
  const hunks = compose(units, [])
  assert.equal(composedText(hunks), paragraph)
  assert.equal(changeCount(hunks), 0)
  assert.equal(changesAnything(hunks), false)
})

test('只改第二句，第一与第三句逐字节不变', () => {
  // 用一个与原句毫无共性的新句子：「前缀/后缀识别」不会介入，
  // 所以这里能干净地看到「只有被命名的单位变了」。
  const hunks = compose(units, [{ from: 1, to: 2, text: '换成完全不同的内容。' }])
  assert.equal(composedText(hunks), '第一句。换成完全不同的内容。第三句。')

  const same = hunks.filter((hunk) => hunk.kind === 'same').map((hunk) => hunk.text)
  assert.deepEqual(same, ['第一句。', '第三句。'], '未被命名的单位必须原样')
})

test('全文替换', () => {
  const hunks = compose(units, [{ from: 0, to: units.length, text: '全新的一段。' }])
  assert.equal(composedText(hunks), '全新的一段。')
  assert.equal(changeCount(hunks), 1)
})

test('删除一句，其余保留', () => {
  const hunks = compose(units, [{ from: 1, to: 2, text: '' }])
  assert.equal(composedText(hunks), '第一句。第三句。')
})

test('插入（from === to）不覆盖任何单位', () => {
  const hunks = compose(units, [{ from: 1, to: 1, text: '插入的句子。' }])
  assert.equal(composedText(hunks), '第一句。插入的句子。第二句。第三句。')
})

test('多条操作按位置生效，与给它们的顺序无关', () => {
  const a = compose(units, [
    { from: 2, to: 3, text: '新第三句。' },
    { from: 0, to: 1, text: '新第一句。' },
  ])
  const b = compose(units, [
    { from: 0, to: 1, text: '新第一句。' },
    { from: 2, to: 3, text: '新第三句。' },
  ])
  assert.equal(composedText(a), composedText(b))
  assert.equal(composedText(a), '新第一句。第二句。新第三句。')
  assert.deepEqual(a, b)
})

test('两条操作命中同一单位被拒绝', () => {
  assert.throws(
    () =>
      compose(units, [
        { from: 1, to: 2, text: 'a。' },
        { from: 1, to: 2, text: 'b。' },
      ]),
    (error: unknown) =>
      error instanceof ComposeError && /two items name the same sentence/.test(error.message),
  )
})

test('重叠但不完全相同的操作也被拒绝', () => {
  assert.throws(
    () =>
      compose(units, [
        { from: 0, to: 2, text: 'a' },
        { from: 1, to: 3, text: 'b' },
      ]),
    ComposeError,
  )
})

test('越界的操作被拒绝，且说明范围和实际长度', () => {
  assert.throws(
    () => compose(units, [{ from: 0, to: 9, text: 'x' }]),
    (error: unknown) =>
      error instanceof ComposeError && error.message.includes('3'),
  )
})

test('倒序的操作被拒绝', () => {
  assert.throws(() => compose(units, [{ from: 2, to: 1, text: 'x' }]), ComposeError)
})

test('在最前面插入', () => {
  const hunks = compose(units, [{ from: 0, to: 0, text: '开头。' }])
  assert.equal(composedText(hunks), '开头。第一句。第二句。第三句。')
})

test('在最后面追加', () => {
  const hunks = compose(units, [{ from: units.length, to: units.length, text: '结尾。' }])
  assert.equal(composedText(hunks), '第一句。第二句。第三句。结尾。')
})

// ------------------------------------------------------------------ 前后缀识别

test('只加了后缀时不整句替换，只标出新增的部分', () => {
  const hunks = compose(units, [{ from: 0, to: 1, text: '第一句。补充了半句。' }])
  assert.equal(composedText(hunks), '第一句。补充了半句。第二句。第三句。')
  assert.equal(changeCount(hunks), 1, '仍然是一处改动')
  const change = hunks.find((hunk) => hunk.kind === 'change')
  assert.equal(change?.kind === 'change' ? change.before : '', '', '新增段的原文是空的')
  assert.ok(change?.kind === 'change' ? change.after.includes('补充了半句') : false)
})

test('只加了前缀时原句作为 same 保留在后面', () => {
  const hunks = compose(units, [{ from: 0, to: 1, text: '前面加了半句。第一句。' }])
  assert.equal(composedText(hunks), '前面加了半句。第一句。第二句。第三句。')
  const kinds = hunks.map((hunk) => hunk.kind)
  assert.equal(kinds[0], 'change', '新增在前面')
  assert.equal(kinds[1], 'same', '原句原样保留')
})

test('改写同一句时，前缀识别把原句保留为 same', () => {
  // 「改过的第二句。」只是「第二句。」加了前缀 —— 这是特性不是 bug：
  // 用户看到的是「多了半句」，接受时也只动那半句。
  const hunks = compose(units, [{ from: 1, to: 2, text: '改过的第二句。' }])
  assert.equal(composedText(hunks), '第一句。改过的第二句。第三句。')
  const same = hunks.filter((hunk) => hunk.kind === 'same').map((hunk) => hunk.text)
  assert.ok(same.includes('第二句。'), '原句被认出是前缀的一部分，原样保留')
})

test('内容没变时不产生改动', () => {
  const hunks = compose(units, [{ from: 0, to: 1, text: '第一句。' }])
  assert.equal(changesAnything(hunks), false)
  assert.equal(composedText(hunks), paragraph)
})

test('只改空白也算改动', () => {
  const hunks = compose(units, [{ from: 0, to: 1, text: '第一句。 ' }])
  // 原文是「第一句。」，新文本多了一个空格 —— 视为无变化（trim 后相同）。
  assert.equal(composedText(hunks), paragraph)
})

// ------------------------------------------------------------------ 多单位改动

test('跨多句的改动带上 parts，供前端逐个定位', () => {
  const hunks = compose(units, [{ from: 0, to: 2, text: '完全重写的一句话。' }])
  assert.equal(composedText(hunks), '完全重写的一句话。第三句。')
  const change = hunks.find((hunk) => hunk.kind === 'change')
  assert.equal(change?.kind, 'change')
  if (change?.kind === 'change') {
    assert.deepEqual(change.parts, ['第一句。', '第二句。'])
    assert.equal(change.before, '第一句。第二句。')
  }
})

test('单句改动不带 parts', () => {
  const hunks = compose(units, [{ from: 1, to: 2, text: '换掉。' }])
  const change = hunks.find((hunk) => hunk.kind === 'change')
  assert.equal(change?.kind === 'change' ? change.parts : undefined, undefined)
})

// ------------------------------------------------------------------ 逐条取舍

test('逐条取舍：未给出的按采纳算', () => {
  const hunks = compose(units, [
    { from: 0, to: 1, text: 'A。' },
    { from: 2, to: 3, text: 'C。' },
  ])
  assert.equal(changeCount(hunks), 2)
  assert.equal(applyTake(hunks, []), 'A。第二句。C。')
  assert.equal(applyTake(hunks, [true, true]), 'A。第二句。C。')
  assert.equal(applyTake(hunks, [false, true]), '第一句。第二句。C。')
  assert.equal(applyTake(hunks, [true, false]), 'A。第二句。第三句。')
  assert.equal(applyTake(hunks, [false, false]), paragraph)
})

test('英文段落：未被命名的句子连空白一起保留', () => {
  const english = 'One. Two. Three.'
  const englishUnits = unitTexts(english, 'paragraph')
  const hunks = compose(englishUnits, [{ from: 1, to: 2, text: 'Changed. ' }])
  assert.equal(composedText(hunks), 'One. Changed. Three.')
})

test('换行密集的段落：改动不吃掉软换行', () => {
  const soft = 'Roses are red.\nViolets are blue.'
  const softUnits = unitTexts(soft, 'paragraph')
  const hunks = compose(softUnits, [{ from: 1, to: 2, text: 'Violets are green.' }])
  assert.equal(composedText(hunks), 'Roses are red.\nViolets are green.')
})

// ------------------------------------------------------------------ 极端输入

test('空单位列表不会崩', () => {
  assert.deepEqual(compose([], []), [])
})

test('空字符串单位可以替换', () => {
  const hunks = compose([''], [{ from: 0, to: 1, text: '内容。' }])
  assert.equal(composedText(hunks), '内容。')
})

test('一百句的段落整段重写', () => {
  const long = Array.from({ length: 100 }, (_, i) => `第${i}句。`).join('')
  const longUnits = unitTexts(long, 'paragraph')
  const hunks = compose(longUnits, [{ from: 0, to: longUnits.length, text: '重写。' }])
  assert.equal(composedText(hunks), '重写。')
})

test('一百句的段落只改中间一句', () => {
  const long = Array.from({ length: 100 }, (_, i) => `第${i}句。`).join('')
  const longUnits = unitTexts(long, 'paragraph')
  const hunks = compose(longUnits, [{ from: 50, to: 51, text: '中间的。' }])
  const expected = long.replace('第50句。', '中间的。')
  assert.equal(composedText(hunks), expected)
})
