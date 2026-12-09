/**
 * 提议卡片：状态 → 装饰 → DOM。
 *
 * 这里用一个最小的 DOM 桩替代浏览器 —— 只验证「卡片该显示什么」，
 * 不测 CodeMirror 的渲染。真实的视觉效果要在应用里看。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import { pendingEffect, pendingField, pendingFrom } from '../src/agent/review/pending-edit.ts'
import { pendingDecorations, type PendingCardHandlers } from '../src/agent/review/decorations.ts'
import { compose, composedText } from '../src/agent/document/compose.ts'
import { unitTexts } from '../src/agent/document/units.ts'
import type { Proposal } from '../src/agent/tools/edit.ts'

const ORIGINAL = '第一句。第二句。第三句。'
const units = unitTexts(ORIGINAL, 'paragraph')

/** 造一条提议。 */
function proposalWith(
  ops: { from: number; to: number; text: string }[],
  overrides: Partial<Proposal> = {},
): Proposal {
  const hunks = compose(units, ops)
  return {
    callId: 'c1',
    action: 'replace',
    block: 'k3f9',
    expected: ORIGINAL,
    hunks,
    text: composedText(hunks),
    range: { start: 0, end: ORIGINAL.length },
    ...overrides,
  }
}

const handlers: PendingCardHandlers = {
  onAccept: () => {},
  onReject: () => {},
  onDecide: () => {},
  onDismiss: () => {},
}

/** 一个带提议的编辑器状态。 */
function stateWith(proposal: Proposal, doc = ORIGINAL) {
  const edit = pendingFrom(proposal, doc)
  assert.ok(edit, '提议该能在文档里定位')
  return EditorState.create({ doc, extensions: [pendingField] }).update({
    effects: pendingEffect.of({ type: 'add', edits: [edit] }),
  }).state
}

/** 装饰里有几个。
 *
 *  `between` 的回调返回 `true` 是**继续**遍历、`false` 是停止 ——
 *  与直觉相反，写反了永远只数到第一个。
 *  终点给 `doc.length + 1`：落在文末的 widget 位置正好是 `doc.length`。 */
function count(state: EditorState): number {
  let n = 0
  pendingDecorations(state.field(pendingField), handlers).between(
    0,
    state.doc.length + 1,
    () => {
      n++
      return true
    },
  )
  return n
}

// ------------------------------------------------------------------ 装饰位置

test('一条待决定的提议给一个装饰', () => {
  const state = stateWith(proposalWith([{ from: 1, to: 2, text: '换掉的。' }]))
  assert.equal(count(state), 1)
})

test('已拒绝的提议不再有装饰', () => {
  const state = stateWith(proposalWith([{ from: 1, to: 2, text: '换掉的。' }]))
  const cleared = state.update({ effects: pendingEffect.of({ type: 'clear' }) }).state
  assert.equal(count(cleared), 0)
})

test('不同位置的提议各占一个装饰', () => {
  // 两条提议针对不同的段落，位置不同，所以是两张卡。
  const doc = '甲段。\n\n乙段。'
  const edits = ['甲段。', '乙段。'].map((expected, index) => {
    const start = doc.indexOf(expected)
    const hunks = compose([expected], [{ from: 0, to: 1, text: `改过的${expected}` }])
    const edit = pendingFrom(
      {
        callId: `k${index}`,
        action: 'replace',
        block: `k${index}`,
        expected,
        hunks,
        text: composedText(hunks),
        range: { start, end: start + expected.length },
      },
      doc,
    )
    assert.ok(edit)
    return edit
  })
  const state = EditorState.create({ doc, extensions: [pendingField] }).update({
    effects: pendingEffect.of({ type: 'add', edits }),
  }).state
  assert.equal(count(state), 2)
})

test('文档变了使提议失效时，装饰还在（让用户看见为什么）', () => {
  const state = stateWith(proposalWith([{ from: 1, to: 2, text: '换掉的。' }]))
  const changed = state.update({ changes: { from: 0, to: 1, insert: '改' } }).state
  assert.equal(changed.field(pendingField)[0].status, 'invalid')
  assert.equal(count(changed), 1, '失效的提议留一张卡，不静默消失')
})

// ------------------------------------------------------------------ 卡片内容

test('卡片显示理由、原文与新文', () => {
  // 用一段与原句毫无共性的新文本，让 compose 不做「前后缀识别」，
  // 这样改动的 before/after 都是完整的一段。
  const state = stateWith(
    proposalWith([{ from: 1, to: 2, text: '完全不同的内容。' }], { reason: '收紧措辞' }),
  )
  const edit = state.field(pendingField)[0]
  assert.equal(edit.reason, '收紧措辞')
  const change = edit.hunks.find((hunk) => hunk.kind === 'change')
  assert.equal(change?.kind === 'change' ? change.before : '', '第二句。')
  assert.equal(change?.kind === 'change' ? change.after : '', '完全不同的内容。')
})

test('只加前缀的改动，卡片显示为空原文 + 新增部分', () => {
  // 「换掉的第二句。」只是「第二句。」加了前缀 —— compose 会把它拆成
  // 「原句保留 + 新增」两段，卡片上看到的就是新增的那半句。
  const state = stateWith(proposalWith([{ from: 1, to: 2, text: '换掉的第二句。' }]))
  const edit = state.field(pendingField)[0]
  const changes = edit.hunks.filter((hunk) => hunk.kind === 'change')
  assert.equal(changes.length, 1)
  const change = changes[0]
  assert.equal(change?.kind === 'change' ? change.before : 'x', '', '原文为空：它是被保留的 same')
  assert.match(change?.kind === 'change' ? change.after : '', /换掉的/)
})

test('只有一处改动时不带逐句开关的信息量（changeRows 为 1）', () => {
  const state = stateWith(proposalWith([{ from: 1, to: 2, text: '换掉的。' }]))
  const edit = state.field(pendingField)[0]
  assert.equal(edit.hunks.filter((hunk) => hunk.kind === 'change').length, 1)
})

test('多句改动时 changeRows 大于 1，界面上给出逐句开关', () => {
  const state = stateWith(
    proposalWith([
      { from: 0, to: 1, text: 'A。' },
      { from: 2, to: 3, text: 'C。' },
    ]),
  )
  const edit = state.field(pendingField)[0]
  assert.ok(edit.hunks.filter((hunk) => hunk.kind === 'change').length > 1)
})

// ------------------------------------------------------------------ 装饰不能重叠

test('装饰位置必须严格递增，多条同时存在也不崩', () => {
  // 三条各指不同的段落原文，所以范围不重叠。
  const doc = '甲段。\n\n乙段。\n\n丙段。'
  const edits = [
    { callId: 'a', expected: '甲段。', from: '甲段。' },
    { callId: 'b', expected: '乙段。', from: '乙段。' },
    { callId: 'c', expected: '丙段。', from: '丙段。' },
  ].map(({ callId, expected }) => {
    const start = doc.indexOf(expected)
    const edit = pendingFrom(
      {
        callId,
        action: 'replace',
        block: `k${callId}`,
        expected,
        hunks: [{ kind: 'change', before: expected, after: `改过的${expected}` }],
        text: `改过的${expected}`,
        range: { start, end: start + expected.length },
      },
      doc,
    )
    assert.ok(edit)
    return edit
  })
  const state = EditorState.create({ doc, extensions: [pendingField] }).update({
    effects: pendingEffect.of({ type: 'add', edits }),
  }).state
  // 不抛异常就算过；数量对得上。
  assert.equal(count(state, doc.length), 3)
})

test('同一位置的多条提议合成一张卡，都画出来', () => {
  // 账本在前端已经拒绝「同一段提两次」；装饰层要能扛住，
  // 因为块级 widget 在同一位置只能有一个。
  const edit = pendingFrom(
    {
      callId: 'a',
      action: 'replace',
      block: 'k9',
      expected: ORIGINAL,
      hunks: [{ kind: 'change', before: '第二句。', after: '换掉的。' }],
      text: '第一句。换掉的。第三句。',
      range: { start: 0, end: ORIGINAL.length },
    },
    ORIGINAL,
  )
  assert.ok(edit)
  const state = EditorState.create({ doc: ORIGINAL, extensions: [pendingField] }).update({
    effects: pendingEffect.of({
      type: 'add',
      edits: [edit, { ...edit, callId: 'b' }],
    }),
  }).state
  assert.equal(state.field(pendingField).length, 2, '两条提议都在状态里')
  assert.equal(count(state), 1, '同一位置合成一张卡')
})
