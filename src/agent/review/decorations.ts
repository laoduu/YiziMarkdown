/**
 * 一条提议在文档里的样子：原文划掉、新文并列，每处改动一对按钮。
 *
 * 装饰挂在**段落的末尾之外**，不挂在段落内部 —— live 模式里代码块、
 * 表格、mermaid 已经各自是 widget，往里面塞按钮会打架。
 */

import { EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import { Decoration } from '@codemirror/view'
import type { PendingEdit } from './pending-edit.ts'
import { changeRows, choices } from './pending-edit.ts'

/** 用户在卡片上做什么。 */
export interface PendingCardHandlers {
  onAccept: (callId: string, take: boolean[]) => void
  onReject: (callId: string) => void
  onDecide: (callId: string, index: number, take: boolean) => void
  /** 关掉一条已失效的提议。 */
  onDismiss: (callId: string) => void
}

/** 一张卡片可以装几条提议（同一位置的会合在一起，见 `pendingDecorations`）。 */
class PendingCardWidget extends WidgetType {
  constructor(
    readonly edits: readonly PendingEdit[],
    readonly handlers: PendingCardHandlers,
  ) {
    super()
  }

  eq(other: PendingCardWidget): boolean {
    if (other.edits.length !== this.edits.length) return false
    return other.edits.every((edit, index) => {
      const mine = this.edits[index]
      return (
        edit.callId === mine.callId &&
        edit.status === mine.status &&
        edit.reason === mine.reason &&
        JSON.stringify(edit.take) === JSON.stringify(mine.take) &&
        JSON.stringify(edit.hunks) === JSON.stringify(mine.hunks)
      )
    })
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'agent-pending-group'
    for (const edit of this.edits) wrap.appendChild(this.card(edit))
    return wrap
  }

  /** 一条提议的卡片。 */
  private card(edit: PendingEdit): HTMLElement {
    const card = document.createElement('div')
    card.className = `agent-pending agent-pending-${edit.status}`

    if (edit.status === 'invalid') {
      card.appendChild(this.message(edit.invalidReason ?? 'This proposal no longer fits the document.'))
      card.appendChild(this.button('Dismiss', () => this.handlers.onDismiss(edit.callId)))
      return card
    }

    if (edit.reason) {
      const reason = document.createElement('div')
      reason.className = 'agent-pending-reason'
      reason.textContent = edit.reason
      card.appendChild(reason)
    }

    const rows = document.createElement('div')
    rows.className = 'agent-pending-rows'
    const take = choices(edit)
    const showToggles = changeRows(edit) > 1
    let change = 0
    for (const hunk of edit.hunks) {
      if (hunk.kind === 'same') continue
      const index = change++
      const row = document.createElement('div')
      row.className = 'agent-pending-row'

      if (hunk.before !== '') {
        const before = document.createElement('span')
        before.className = 'agent-pending-before'
        before.textContent = hunk.before
        row.appendChild(before)
      }
      if (hunk.after !== '') {
        const after = document.createElement('span')
        after.className = 'agent-pending-after'
        after.textContent = hunk.after
        row.appendChild(after)
      }
      // 只有一处改动时不显示逐句开关：整体接受就是接受它。
      if (showToggles) row.appendChild(this.toggle(edit, index, take[index] ?? true))
      rows.appendChild(row)
    }
    card.appendChild(rows)

    const actions = document.createElement('div')
    actions.className = 'agent-pending-actions'
    actions.appendChild(
      this.button('Accept', () => this.handlers.onAccept(edit.callId, take), 'primary'),
    )
    actions.appendChild(this.button('Reject', () => this.handlers.onReject(edit.callId)))
    card.appendChild(actions)
    return card
  }

  /** 逐句开关：这一处改不改。 */
  private toggle(edit: PendingEdit, index: number, on: boolean): HTMLElement {
    const button = document.createElement('button')
    button.className = `agent-pending-toggle${on ? ' is-on' : ''}`
    button.textContent = on ? '\u2713' : '\u2717'
    button.title = on ? 'Keep this change' : 'Keep the original'
    button.setAttribute('aria-pressed', String(on))
    button.addEventListener('click', (event) => {
      event.preventDefault()
      this.handlers.onDecide(edit.callId, index, !on)
    })
    return button
  }

  private button(label: string, onClick: () => void, kind?: 'primary'): HTMLElement {
    const button = document.createElement('button')
    button.className = `agent-pending-button${kind === 'primary' ? ' is-primary' : ''}`
    button.textContent = label
    button.addEventListener('click', (event) => {
      event.preventDefault()
      onClick()
    })
    return button
  }

  private message(text: string): HTMLElement {
    const note = document.createElement('div')
    note.className = 'agent-pending-message'
    note.textContent = text
    return note
  }

  /** 卡片里的点击与选中是自己的事，不交给编辑器。 */
  ignoreEvent(): boolean {
    return true
  }

  /** 块级 widget 要自己撑开纵向空间。 */
  get estimatedHeight(): number {
    return 48 * this.edits.length
  }
}

/** 由待决定的提议算出装饰。
 *
 *  卡片画在每段的**末尾**，不覆盖正文。同一个位置只能有一个块级 widget
 *  （CodeMirror 会去重），所以同一位置的提议合成一张卡 —— 交给
 *  `PendingCardWidget` 按多条渲染。 */
export function pendingDecorations(
  edits: readonly PendingEdit[],
  handlers: PendingCardHandlers,
): DecorationSet {
  const byPosition = new Map<number, PendingEdit[]>()
  for (const edit of edits) {
    if (edit.status !== 'pending' && edit.status !== 'invalid') continue
    const bucket = byPosition.get(edit.to)
    if (bucket) bucket.push(edit)
    else byPosition.set(edit.to, [edit])
  }
  const ranges = [...byPosition.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([at, group]) =>
      Decoration.widget({
        widget: new PendingCardWidget(group, handlers),
        block: true,
        side: 1,
      }).range(at),
    )
  return Decoration.set(ranges, true)
}

/** 空装饰集。 */
export const noDecorations: DecorationSet = Decoration.none

/** 文档变了以后清掉卡片的焦点，避免停在已失效的按钮上。 */
export function blurCards(view: EditorView): void {
  const active = document.activeElement
  if (active instanceof HTMLElement && active.closest('.agent-pending')) active.blur()
  void view
}
