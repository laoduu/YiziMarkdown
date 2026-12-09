/**
 * 把待决定的提议接进 CodeMirror：一个 StateField 存状态，
 * 一层装饰画卡片，一个扩展把两者绑起来。
 *
 * 用法（Editor.tsx）：
 *
 * ```ts
 * extensions: [ pendingEditsExtension(handlers) ]
 * // 有了提议之后：
 * view.dispatch({ effects: pendingEffect.of({ type: 'add', edits }) })
 * ```
 */

import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  pendingField,
  type PendingEdit,
} from './pending-edit.ts'
import { pendingDecorations, type PendingCardHandlers } from './decorations.ts'
import { acceptEdit, decideEdit, dismissEdit, rejectEdit } from './actions.ts'
import type { PendingEdit as Edit } from './pending-edit.ts'

/** 每张卡片怎么把点击交回去。 */
export interface PendingHost {
  /** 接受了一条：给用户一个提示（可选）。 */
  onAccepted?: (edit: Edit) => void
  /** 拒绝了一条。 */
  onRejected?: (edit: Edit) => void
  /** 落地失败（文档变了）。 */
  onFailed?: (edit: Edit, reason: string) => void
}

/** 完整的扩展：状态 + 装饰 + 把卡片事件接到 action 上。 */
export function pendingEditsExtension(host: PendingHost = {}): Extension {
  const handlers: PendingCardHandlers = {
    onAccept: (callId, take) => {
      const view = currentView
      if (!view) return
      const edit = view.state.field(pendingField).find((item) => item.callId === callId)
      if (!edit) return
      const result = acceptEdit(view, edit, take)
      if (result.ok) host.onAccepted?.(edit)
      else host.onFailed?.(edit, result.reason ?? 'unknown')
    },
    onReject: (callId) => {
      const view = currentView
      if (!view) return
      const edit = view.state.field(pendingField).find((item) => item.callId === callId)
      if (!edit) return
      rejectEdit(view, edit)
      host.onRejected?.(edit)
    },
    onDecide: (callId, index, take) => {
      const view = currentView
      if (!view) return
      const edit = view.state.field(pendingField).find((item) => item.callId === callId)
      if (!edit) return
      decideEdit(view, edit, index, take)
    },
    onDismiss: (callId) => {
      const view = currentView
      if (!view) return
      const edit = view.state.field(pendingField).find((item) => item.callId === callId)
      if (!edit) return
      dismissEdit(view, edit)
    },
  }

  return [
    pendingField,
    // 装饰从状态算出：只有一份真相。
    EditorView.decorations.compute([pendingField], (state) =>
      pendingDecorations(state.field(pendingField), handlers),
    ),
  ]
}

/** 卡片事件拿不到 `view` 参数（DOM 回调），由扩展记一个。
 *
 *  一个窗口只有一个编辑器拥有这个扩展，所以模块级变量是安全的；
 *  如果以后多编辑器，把它换成 `WeakMap<EditorView, ...>`。 */
let currentView: EditorView | null = null

/** 告诉扩展「现在是哪个 view 在处理卡片」。 */
export function trackPendingView(view: EditorView): void {
  currentView = view
}

/** 读当前待决定的提议（给外部 UI 数数量用）。 */
export function pendingEdits(view: EditorView): PendingEdit[] {
  return view.state.field(pendingField, false) ?? []
}

/** 扩展正在跟踪的那个 view。 */
export function trackedView(): EditorView | null {
  return currentView
}
