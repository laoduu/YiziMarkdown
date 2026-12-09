/**
 * 接受与拒绝：把提议真正写进文档，或者丢掉它。
 *
 * 一次接受是**一个 transaction** —— 所以 Ctrl+Z 能整体退回，
 * 不会退回一半、留一半。
 */

import type { EditorView } from '@codemirror/view'
import { pendingEffect, acceptedText, type PendingEdit } from './pending-edit.ts'

/** 文档在提议之后变了：接受会改错地方，所以先拒绝落地。 */
export interface AcceptResult {
  ok: boolean
  /** 失败的原因，给用户看。 */
  reason?: string
}

/** 接受一条提议，把它写进文档。
 *
 *  `take` 是逐句取舍（省略时用提议自己记的，再省略按全取）。 */
export function acceptEdit(
  view: EditorView,
  edit: PendingEdit,
  take?: boolean[],
): AcceptResult {
  if (edit.status !== 'pending') {
    return { ok: false, reason: 'This proposal is no longer waiting for a decision.' }
  }
  // 落地前最后对一次：文档可能已经变了。
  const current = view.state.doc.sliceString(edit.from, Math.min(edit.to, view.state.doc.length))
  if (current !== edit.expected) {
    view.dispatch({
      effects: pendingEffect.of({ type: 'update', edits: [] }),
    })
    return { ok: false, reason: 'The text changed after this was proposed.' }
  }

  const text = take ? applyTakeOf(edit, take) : acceptedText(edit)
  // 一个 transaction：撤销就是一步。
  view.dispatch({
    changes: { from: edit.from, to: edit.to, insert: text },
    effects: pendingEffect.of({ type: 'remove', callId: edit.callId, status: 'applied' }),
    scrollIntoView: true,
  })
  return { ok: true }
}

/** 拒绝一条提议：什么都不改。 */
export function rejectEdit(view: EditorView, edit: PendingEdit): void {
  view.dispatch({
    effects: pendingEffect.of({ type: 'remove', callId: edit.callId, status: 'rejected' }),
  })
}

/** 逐句取舍，还不落地。 */
export function decideEdit(
  view: EditorView,
  edit: PendingEdit,
  index: number,
  take: boolean,
): void {
  const next = [...choicesOf(edit)]
  next[index] = take
  view.dispatch({
    effects: pendingEffect.of({ type: 'update', edits: [{ ...edit, take: next }] }),
  })
}

/** 丢掉一条已失效的提议。 */
export function dismissEdit(view: EditorView, edit: PendingEdit): void {
  view.dispatch({
    effects: pendingEffect.of({ type: 'remove', callId: edit.callId, status: 'rejected' }),
  })
}

/** 清空全部。 */
export function clearPending(view: EditorView): void {
  view.dispatch({ effects: pendingEffect.of({ type: 'clear' }) })
}

/** 一条提议当前的取舍。 */
function choicesOf(edit: PendingEdit): boolean[] {
  if (edit.take) return edit.take
  return edit.hunks.filter((hunk) => hunk.kind === 'change').map(() => true)
}

/** 给定取舍算出最终文本。 */
function applyTakeOf(edit: PendingEdit, take: readonly boolean[]): string {
  let change = 0
  return edit.hunks
    .map((hunk) => {
      if (hunk.kind === 'same') return hunk.text
      const use = take[change++] ?? true
      return use ? hunk.after : hunk.before
    })
    .join('')
}
