/**
 * 接受与拒绝：把提议真正写进文档，或者丢掉它。
 *
 * 一次接受是**一个 transaction** —— 所以 Ctrl+Z 能整体退回，
 * 不会退回一半、留一半。
 *
 * 「要不要写」的判断抽成纯函数 `decideAccept()`：它不需要 DOM，
 * 所以边界情况（逐句全拒绝、原文没变）都能单测。
 */

import type { EditorView } from '@codemirror/view'
import { pendingEffect, acceptedText, type PendingEdit } from './pending-edit.ts'

/** 文档在提议之后变了：接受会改错地方，所以先拒绝落地。 */
export interface AcceptResult {
  ok: boolean
  /** 失败的原因，给用户看。 */
  reason?: string
}

/** 一条提议该不该写进文档。 */
export type AcceptDecision =
  /** 写这段文本。 */
  | { kind: 'write'; text: string }
  /** 不写：用户不要任何改动，或者写了也是原样。 */
  | { kind: 'reject' }

/** 给定取舍，决定这条提议要不要写、写成什么。
 *
 *  三种「没什么可写」都归到 `reject`：逐句全拒绝、原文本来等于新文、
 *  新文与原文逐字节相同。写一次空操作只会多出一步撤销，
 *  用户按 Ctrl+Z 看不出发生了什么。 */
export function decideAccept(edit: PendingEdit, take?: readonly boolean[]): AcceptDecision {
  const text = take ? applyTakeOf(edit, take) : acceptedText(edit)
  return text === edit.expected ? { kind: 'reject' } : { kind: 'write', text }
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
  // 落地前最后对一次：文档可能已经变了。对不上就把卡片收掉 ——
  // 留着它只会让用户点一个必然失败的东西。
  const current = view.state.doc.sliceString(edit.from, Math.min(edit.to, view.state.doc.length))
  if (current !== edit.expected) {
    view.dispatch({
      effects: pendingEffect.of({ type: 'remove', callId: edit.callId, status: 'rejected' }),
    })
    return { ok: false, reason: 'The text changed after this was proposed.' }
  }

  const decision = decideAccept(edit, take)
  if (decision.kind === 'reject') {
    view.dispatch({
      effects: pendingEffect.of({ type: 'remove', callId: edit.callId, status: 'rejected' }),
    })
    return { ok: true }
  }

  // 一个 transaction：撤销就是一步。
  view.dispatch({
    changes: { from: edit.from, to: edit.to, insert: decision.text },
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
