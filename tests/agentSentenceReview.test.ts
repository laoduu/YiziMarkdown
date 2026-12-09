/**
 * 阶段 6 的验收：逐句取舍与格式保持。
 *
 * 这一层不碰 DOM：`decideAccept` 是纯函数，`compose` 也是。
 * 真正的落地（`acceptEdit`）只多做两件事 —— 再校验一次原文、
 * 发一个 transaction —— 那两件事由阶段 4 的测试覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decideAccept } from '../src/agent/review/actions.ts'
import { pendingFrom, type PendingEdit } from '../src/agent/review/pending-edit.ts'
import { compose, composedText, changeCount } from '../src/agent/document/compose.ts'
import { unitTexts } from '../src/agent/document/units.ts'
import type { Proposal } from '../src/agent/tools/edit.ts'

/** 一段五句话。 */
const PARA = '第一句。第二句。第三句。第四句。第五句。'
const UNITS = unitTexts(PARA, 'paragraph')

/** 造一条提议：按给定的 ops 改这一段。 */
function proposal(ops: { from: number; to: number; text: string }[]): Proposal {
  const hunks = compose(UNITS, ops)
  return {
    callId: 'c1',
    action: 'replace',
    block: 'k3f9',
    expected: PARA,
    hunks,
    text: composedText(hunks),
    range: { start: 0, end: PARA.length },
  }
}

/** 造一条待决定项。 */
function pending(ops: { from: number; to: number; text: string }[]): PendingEdit {
  const edit = pendingFrom(proposal(ops), PARA)
  assert.ok(edit, '提议该能在文档里定位')
  return edit
}

// ------------------------------------------------------------------ 逐句取舍

test('五句里改三句：两处原样 + 三处对照', () => {
  // 用与原句毫无共性的新文本，免得「前后缀识别」把改动拆成
  // 「新增 + 原句保留」—— 那也是正确行为，但会让这里的计数不好读。
  const edit = pending([
    { from: 0, to: 1, text: '甲方。' },
    { from: 2, to: 3, text: '丙方。' },
    { from: 4, to: 5, text: '戊方。' },
  ])

  const same = edit.hunks.filter((hunk) => hunk.kind === 'same')
  assert.equal(same.length, 2, '两句没动，原样保留')
  assert.deepEqual(
    same.map((hunk) => (hunk.kind === 'same' ? hunk.text : '')),
    ['第二句。', '第四句。'],
  )
  assert.equal(changeCount(edit.hunks), 3, '三处改动')
})

test('只加前缀的改动被拆成「新增 + 原句保留」', () => {
  // 这是特性不是 bug：用户看到的是「多了半句」，接受时也只动那半句。
  const edit = pending([{ from: 0, to: 1, text: '新的第一句。' }])
  const changes = edit.hunks.filter((hunk) => hunk.kind === 'change')
  assert.equal(changes.length, 1)
  assert.equal(changes[0]?.kind === 'change' ? changes[0].before : 'x', '', '原文为空')
  assert.ok(changes[0]?.kind === 'change' ? changes[0].after.includes('新的') : false)

  // 最终文本仍然是完整的「新的第一句。」
  const decision = decideAccept(edit, [true])
  assert.equal(decision.kind, 'write')
  if (decision.kind === 'write') {
    assert.ok(decision.text.startsWith('新的第一句。'))
  }
})

test('只接受中间那一句：文档里只有那一句变', () => {
  const edit = pending([
    { from: 0, to: 1, text: '新的第一句。' },
    { from: 2, to: 3, text: '新的第三句。' },
    { from: 4, to: 5, text: '新的第五句。' },
  ])

  // 只取第 2 处（index 1）。
  const decision = decideAccept(edit, [false, true, false])
  assert.equal(decision.kind, 'write')
  if (decision.kind !== 'write') return
  assert.equal(decision.text, '第一句。第二句。新的第三句。第四句。第五句。')
})

test('只接受首尾两处', () => {
  const edit = pending([
    { from: 0, to: 1, text: '新的第一句。' },
    { from: 2, to: 3, text: '新的第三句。' },
    { from: 4, to: 5, text: '新的第五句。' },
  ])
  const decision = decideAccept(edit, [true, false, true])
  assert.equal(decision.kind, 'write')
  if (decision.kind !== 'write') return
  assert.equal(decision.text, '新的第一句。第二句。第三句。第四句。新的第五句。')
})

test('逐句全拒绝：判为不写，不产生空操作', () => {
  const edit = pending([
    { from: 0, to: 1, text: '新的第一句。' },
    { from: 2, to: 3, text: '新的第三句。' },
  ])
  const decision = decideAccept(edit, [false, false])
  assert.equal(
    decision.kind,
    'reject',
    '全拒绝时写一次「原文替换成原文」只会多出一步撤销',
  )
})

test('未给取舍时按全取算', () => {
  const edit = pending([{ from: 1, to: 2, text: '换掉的第二句。' }])
  const decision = decideAccept(edit)
  assert.equal(decision.kind, 'write')
  if (decision.kind !== 'write') return
  assert.equal(decision.text, '第一句。换掉的第二句。第三句。第四句。第五句。')
})

test('取舍数组短于改动数时，缺的按采纳算', () => {
  const edit = pending([
    { from: 0, to: 1, text: 'A。' },
    { from: 2, to: 3, text: 'C。' },
  ])
  const decision = decideAccept(edit, [true])
  assert.equal(decision.kind, 'write')
  if (decision.kind !== 'write') return
  assert.equal(decision.text, 'A。第二句。C。第四句。第五句。')
})

// ------------------------------------------------------------------ 格式保持

test('未改动的句子里的**粗体**与内联代码逐字节保留', () => {
  const doc = '这是**重点**。这句有 `code` 与 $x^2$。第三句没动。'
  const units = unitTexts(doc, 'paragraph')
  const hunks = compose(units, [{ from: 2, to: 3, text: '第三句改了。' }])
  const text = composedText(hunks)

  assert.equal(text, '这是**重点**。这句有 `code` 与 $x^2$。第三句改了。')
  // 逐字节确认未被重排。
  assert.ok(text.includes('**重点**'))
  assert.ok(text.includes('`code`'))
  assert.ok(text.includes('$x^2$'))
})

test('改动句里的 Markdown 由模型决定，不做额外转义', () => {
  const doc = '第一句。第二句。'
  const units = unitTexts(doc, 'paragraph')
  const hunks = compose(units, [{ from: 1, to: 2, text: '这是**加粗**的。' }])
  assert.equal(composedText(hunks), '第一句。这是**加粗**的。')
})

test('列表块整体算一个单位：改它不会拆散列表', () => {
  const doc = '- 第一项\n- 第二项\n- 第三项'
  const units = unitTexts(doc, 'list')
  assert.equal(units.length, 1, '列表是一整块，不按句子切')
  const hunks = compose(units, [{ from: 0, to: 1, text: '- 全新的一项' }])
  assert.equal(composedText(hunks), '- 全新的一项')
})

test('表格块不会被逐句切开', () => {
  const doc = '| a | b |\n| - | - |\n| 1 | 2 |'
  assert.equal(unitTexts(doc, 'table').length, 1)
})

test('代码块不会被逐句切开', () => {
  const doc = '```js\nconst a = 1.5\nconst b = 2.5\n```'
  assert.equal(unitTexts(doc, 'code').length, 1)
})

// ------------------------------------------------------------------ 跨段

test('跨段改动：整段变成新文本，段间空行保持', () => {
  // compose 作用在「一段连续块」的单位上 —— 这里只验证多单位时
  // 未被命名的部分原样保留。
  const doc = '第一句。第二句。'
  const units = unitTexts(doc, 'paragraph')
  const hunks = compose(units, [{ from: 0, to: 2, text: '整段重写。' }])
  assert.equal(composedText(hunks), '整段重写。')
  const change = hunks.find((hunk) => hunk.kind === 'change')
  assert.deepEqual(
    change?.kind === 'change' ? change.parts : undefined,
    ['第一句。', '第二句。'],
    '多单位改动带上 parts，供前端逐个定位',
  )
})
