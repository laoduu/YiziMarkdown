/**
 * 把待决定的提议接进 CodeMirror：一个 StateField 存状态，一层装饰画
 * 正文里的修订标记。
 *
 * 右侧的修订卡片由 `RevisionRail` 根据同一个 StateField 渲染；接受/拒绝
 * 走 `actions.ts`，不在这里重复。
 *
 * 用法（Editor.tsx）：
 *
 * ```ts
 * extensions: [ pendingEditsExtension() ]
 * // 有了提议之后：
 * view.dispatch({ effects: pendingEffect.of({ type: 'add', edits }) })
 * ```
 */

import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { pendingField, type PendingEdit } from './pending-edit.ts'
import { pendingDecorations } from './decorations.ts'

/** 完整的扩展：状态 + 正文修订标记。 */
export function pendingEditsExtension(): Extension {
  return [
    pendingField,
    // 装饰从状态算出：只有一份真相。
    EditorView.decorations.compute([pendingField], (state) =>
      pendingDecorations(state.field(pendingField)),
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

/** 读当前待决定的提议（给外部 UI 数数量、画右侧卡片用）。 */
export function pendingEdits(view: EditorView): PendingEdit[] {
  return view.state.field(pendingField, false) ?? []
}

/** 扩展正在跟踪的那个 view。 */
export function trackedView(): EditorView | null {
  return currentView
}
