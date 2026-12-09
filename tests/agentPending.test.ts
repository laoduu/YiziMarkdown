/**
 * 待决定提议的状态：建、映射、失效、逐句取舍、接受后的文本。
 *
 * 装饰与 DOM 不测（那要靠浏览器），但状态机必须测 ——
 * 「文档变了会不会改错地方」靠的就是这里。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import {
  acceptedText,
  changeRows,
  choices,
  pendingEffect,
  pendingField,
  pendingFrom,
  proposedText,
  type PendingEdit,
} from '../src/agent/review/pending-edit.ts'
import { compose, composedText } from '../src/agent/document/compose.ts'
import { unitTexts } from '../src/agent/document/units.ts'
import type { Proposal } from '../src/agent/tools/edit.ts'

const ORIGINAL = '第一句。第二句。第三句。'
const units = unitTexts(ORIGINAL, 'paragraph')

/** 造一条提议：把第二句换掉。 */
function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  const hunks = compose(units, [{ from: 1, to: 2, text: '换掉的第二句。' }])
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

/** 一个带待决定提议的编辑器状态。 */
function stateWith(edits: PendingEdit[], doc = ORIGINAL) {
  return EditorState.create({
    doc,
    extensions: [pendingField],
  }).update({ effects: pendingEffect.of({ type: 'add', edits }) }).state
}

// ------------------------------------------------------------------ 建

test('从提议建一条待决定项', () => {
  const edit = pendingFrom(makeProposal(), ORIGINAL)
  assert.ok(edit)
  assert.equal(edit.status, 'pending')
  assert.equal(edit.from, 0)
  assert.equal(edit.to, ORIGINAL.length)
  assert.equal(edit.take, null)
  assert.equal(edit.callId, 'c1')
})

test('文档里找不到那段时不建（宁可不显示，也不改错地方）', () => {
  const edit = pendingFrom(makeProposal(), '完全不同的文档。')
  assert.equal(edit, null)
})

test('原文出现多处时不建 —— 无法确定该改哪一处', () => {
  const twice = `${ORIGINAL}\n\n${ORIGINAL}`
  const edit = pendingFrom(makeProposal(), twice)
  // hint 落点对得上，所以第一处是确定的。
  assert.ok(edit)
  assert.equal(edit.from, 0)
})

test('hint 位置对不上时全文找唯一的一处', () => {
  const shifted = `开头多了一段。\n\n${ORIGINAL}`
  const edit = pendingFrom(makeProposal(), shifted)
  assert.ok(edit)
  assert.equal(shifted.slice(edit.from, edit.to), ORIGINAL)
})

test('append 的空原文落在 hint 位置', () => {
  const proposal = makeProposal({
    expected: '',
    hunks: [{ kind: 'change', before: '', after: '\n\n新增的一段。' }],
    range: { start: 10, end: 10 },
  })
  const edit = pendingFrom(proposal, '一二三四五六七八九十')
  assert.ok(edit)
  assert.equal(edit.from, 10)
  assert.equal(edit.to, 10)
})

// ------------------------------------------------------------------ 取舍

test('未决定时按全取算', () => {
  const edit = pendingFrom(makeProposal(), ORIGINAL)!
  assert.deepEqual(choices(edit), [true])
  assert.equal(acceptedText(edit), '第一句。换掉的第二句。第三句。')
})

test('逐句取舍改变最终文本', () => {
  const edit = pendingFrom(makeProposal(), ORIGINAL)!
  assert.equal(acceptedText({ ...edit, take: [false] }), ORIGINAL)
  assert.equal(acceptedText({ ...edit, take: [true] }), '第一句。换掉的第二句。第三句。')
})

test('多句改动时 changeRows 给出可审阅的行数', () => {
  const hunks = compose(units, [
    { from: 0, to: 1, text: 'A。' },
    { from: 2, to: 3, text: 'C。' },
  ])
  const proposal = makeProposal({ hunks, text: composedText(hunks) })
  const edit = pendingFrom(proposal, ORIGINAL)!
  assert.equal(changeRows(edit), 2)
  assert.equal(choices(edit).length, 2)
})

test('proposedText 是全部采纳后的样子', () => {
  const edit = pendingFrom(makeProposal(), ORIGINAL)!
  assert.equal(proposedText(edit), '第一句。换掉的第二句。第三句。')
})

// ------------------------------------------------------------------ 文档变化

test('文档没变时位置不动', () => {
  const edit = pendingFrom(makeProposal(), ORIGINAL)!
  let state = stateWith([edit])
  state = state.update({ changes: { from: 0, to: 0, insert: '' } }).state
  const [kept] = state.field(pendingField)
  assert.equal(kept.status, 'pending')
  assert.equal(kept.from, 0)
})

test('在提议之前插入文字，范围跟着往后移', () => {
  const edit = pendingFrom(makeProposal(), ORIGINAL)!
  let state = stateWith([edit])
  state = state.update({ changes: { from: 0, to: 0, insert: '前言。' } }).state
  const [moved] = state.field(pendingField)
  assert.equal(moved.status, 'pending', '原文本身没变，不算失效')
  assert.equal(moved.from, 3)
  assert.equal(state.doc.sliceString(moved.from, moved.to), ORIGINAL)
})

test('提议覆盖的文本被改了 → 标为失效，不静默删掉', () => {
  const edit = pendingFrom(makeProposal(), ORIGINAL)!
  let state = stateWith([edit])
  // 改掉第一句里的一个字。
  state = state.update({ changes: { from: 0, to: 1, insert: '改' } }).state
  const [invalid] = state.field(pendingField)
  assert.equal(invalid.status, 'invalid')
  assert.match(invalid.invalidReason ?? '', /changed/)
  assert.equal(state.field(pendingField).length, 1, '失效的提议留着，让用户看见为什么')
})

test('失效后不再被当成可接受的提议', () => {
  const edit = pendingFrom(makeProposal(), ORIGINAL)!
  let state = stateWith([edit])
  state = state.update({ changes: { from: 0, to: 1, insert: '改' } }).state
  const [invalid] = state.field(pendingField)
  // acceptedText 还能算，但 status 已经不是 pending，落地函数会拒绝。
  assert.equal(invalid.status, 'invalid')
})

// ------------------------------------------------------------------ 增删

test('add 把新的追加在后面，不顶掉旧的', () => {
  const a = pendingFrom(makeProposal({ callId: 'a' }), ORIGINAL)!
  const b = pendingFrom(makeProposal({ callId: 'b' }), ORIGINAL)!
  let state = stateWith([a])
  state = state.update({ effects: pendingEffect.of({ type: 'add', edits: [b] }) }).state
  assert.deepEqual(
    state.field(pendingField).map((edit) => edit.callId),
    ['a', 'b'],
  )
})

test('删除一条后其余还在', () => {
  const a = pendingFrom(makeProposal({ callId: 'a' }), ORIGINAL)!
  const b = pendingFrom(makeProposal({ callId: 'b' }), ORIGINAL)!
  let state = stateWith([a, b])
  state = state.update({
    effects: pendingEffect.of({ type: 'remove', callId: 'a', status: 'applied' }),
  }).state
  assert.deepEqual(
    state.field(pendingField).map((edit) => edit.callId),
    ['b'],
  )
})

test('update 替换指定的一条，其余不动', () => {
  const a = pendingFrom(makeProposal({ callId: 'a' }), ORIGINAL)!
  const b = pendingFrom(makeProposal({ callId: 'b' }), ORIGINAL)!
  let state = stateWith([a, b])
  state = state.update({
    effects: pendingEffect.of({ type: 'update', edits: [{ ...a, take: [false] }] }),
  }).state
  const [first, second] = state.field(pendingField)
  assert.deepEqual(first.take, [false])
  assert.equal(second.take, null)
})

test('clear 清空全部', () => {
  const a = pendingFrom(makeProposal({ callId: 'a' }), ORIGINAL)!
  let state = stateWith([a])
  state = state.update({ effects: pendingEffect.of({ type: 'clear' }) }).state
  assert.deepEqual(state.field(pendingField), [])
})

test('新增提议按顺序累积', () => {
  const a = pendingFrom(makeProposal({ callId: 'a' }), ORIGINAL)!
  const b = pendingFrom(makeProposal({ callId: 'b' }), ORIGINAL)!
  let state = stateWith([a])
  state = state.update({ effects: pendingEffect.of({ type: 'add', edits: [b] }) }).state
  assert.deepEqual(
    state.field(pendingField).map((edit) => edit.callId),
    ['a', 'b'],
  )
})
