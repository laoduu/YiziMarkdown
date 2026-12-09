/**
 * 待决定的提议：文档里那些「模型提议了、用户还没点头」的改动。
 *
 * 一个 StateField 管全部状态，装饰也从它算出来 —— 只有一份真相，
 * 不会出现「状态说有三个提议、界面上只有两个」。
 *
 * 纯状态逻辑，不碰 DOM；装饰的绘制在 `decorations.ts`，
 * 落地在 `actions.ts`。
 */

import { StateEffect, StateField, type Text } from '@codemirror/state'
import type { Hunk } from '../document/compose.ts'
import { applyTake, composedText } from '../document/compose.ts'
import type { Proposal } from '../tools/edit.ts'

/** 一条提议在文档里的样子。 */
export interface PendingEdit {
  /** 哪个工具调用提的 —— 与历史里的 ToolResult 对应。 */
  callId: string
  action: string
  /** 起始块的 ID。 */
  block: string
  lastBlock?: string
  /** 提议那一刻这段的原文。文档变了就再对一次，对不上说明失效。 */
  expected: string
  /** 文档里的范围。 */
  from: number
  to: number
  /** 差异：`same` 保留、`change` 换成新文本。 */
  hunks: Hunk[]
  /** 逐句取舍；`null` 表示还没决定（接受时按全取处理）。 */
  take: boolean[] | null
  reason?: string
  status: 'pending' | 'applied' | 'rejected' | 'invalid'
  /** 失效的原因，显示给用户看。 */
  invalidReason?: string
}

/** 一条提议的选择状态，供装饰与外部读取。 */
export function choices(edit: PendingEdit): boolean[] {
  if (edit.take) return edit.take
  return edit.hunks
    .filter((hunk) => hunk.kind === 'change')
    .map(() => true)
}

/** 人在界面上做的事。 */
export type PendingAction =
  /** 接受整条（可带逐句取舍）。 */
  | { type: 'accept'; callId: string; take?: boolean[] }
  /** 拒绝整条。 */
  | { type: 'reject'; callId: string }
  /** 逐句取舍，还不落地。 */
  | { type: 'decide'; callId: string; index: number; take: boolean }
  /** 文档变了：重新校验每条的范围。 */
  | { type: 'revalidate' }

/** 状态效果。 */
export const pendingEffect = StateEffect.define<
  | { type: 'add'; edits: PendingEdit[] }
  | { type: 'update'; edits: PendingEdit[] }
  | { type: 'remove'; callId: string; status: 'applied' | 'rejected' }
  | { type: 'clear' }
>()

/** 全部待决定的提议。 */
export const pendingField = StateField.define<PendingEdit[]>({
  create: () => [],
  update(edits, tr) {
    let next = edits
    for (const effect of tr.effects) {
      if (!effect.is(pendingEffect)) continue
      const value = effect.value
      switch (value.type) {
        case 'add':
          next = [...next.filter((edit) => edit.status === 'pending'), ...value.edits]
          break
        case 'update':
          next = next.map((edit) => {
            const replacement = value.edits.find((candidate) => candidate.callId === edit.callId)
            return replacement ?? edit
          })
          break
        case 'remove':
          next = next.filter((edit) => edit.callId !== value.callId)
          break
        case 'clear':
          next = []
          break
      }
    }
    // 文档变了：范围跟着移动，同时再对一次原文。
    if (tr.docChanged) next = next.map((edit) => remap(edit, tr))
    return next
  },
})

/** 文档变化后把一条提议映射到新位置，并重新校验它的原文。 */
function remap(
  edit: PendingEdit,
  tr: { changes: { mapPos: (pos: number, assoc?: number) => number }; newDoc: Text },
): PendingEdit {
  if (edit.status !== 'pending') return edit
  // 起点取「靠右」（1）、终点取「靠右」（1）：在起点处插入的文字算在提议
  // 之前，范围整体往后移；在终点处插入的算在提议之后，范围不变。
  const from = tr.changes.mapPos(edit.from, 1)
  const to = tr.changes.mapPos(edit.to, 1)
  const now = tr.newDoc.sliceString(from, Math.min(to, tr.newDoc.length))
  // 用户改动了这段：提议失效。不静默删掉 —— 让他看见为什么。
  if (now !== edit.expected) {
    return {
      ...edit,
      from,
      to,
      status: 'invalid',
      invalidReason: 'The text changed after this was proposed.',
    }
  }
  return { ...edit, from, to }
}

/** 一条提议最终会写进文档的文本（按当前的逐句取舍）。 */
export function acceptedText(edit: PendingEdit): string {
  return applyTake(edit.hunks, choices(edit))
}

/** 建议的最终文本 —— 全部采纳时的样子。 */
export function proposedText(edit: PendingEdit): string {
  return composedText(edit.hunks)
}

/** 这条提议有几处改动（逐句审阅时的行数）。 */
export function changeRows(edit: PendingEdit): number {
  return edit.hunks.filter((hunk) => hunk.kind === 'change').length
}

/** 从工具的提议建一条待决定项。文档里找不到那段时返回 `null`。 */
export function pendingFrom(
  proposal: Proposal,
  documentText: string,
): PendingEdit | null {
  // 提议带的是「按块重排后」的范围；落地时在真实文档里找这段原文。
  const from = findRange(documentText, proposal.expected, proposal.range)
  if (from === null) return null
  return {
    callId: proposal.callId,
    action: proposal.action,
    block: proposal.block,
    ...(proposal.lastBlock ? { lastBlock: proposal.lastBlock } : {}),
    expected: proposal.expected,
    from,
    to: from + proposal.expected.length,
    hunks: proposal.hunks,
    take: null,
    ...(proposal.reason ? { reason: proposal.reason } : {}),
    status: 'pending',
  }
}

/** 在真实文档里找这段原文。
 *
 *  `hint` 是提议按「块重排后」算出的范围 —— 同一篇文档里它通常已经对了，
 *  先按它对齐，对不上再全文找。找不到（或有多处）就返回 `null`：
 *  宁可不显示，也不改错地方。 */
function findRange(
  text: string,
  expected: string,
  hint: { start: number; end: number },
): number | null {
  if (expected === '') return Math.min(hint.start, text.length)
  if (text.slice(hint.start, hint.start + expected.length) === expected) return hint.start
  const at = text.indexOf(expected)
  if (at === -1) return null
  // 多处出现时只接受唯一的那一处。
  if (text.indexOf(expected, at + 1) !== -1) return null
  return at
}
