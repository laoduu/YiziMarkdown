/**
 * 一条提议在文档里的样子：原文划掉、新文插入，像 Word/WPS 的修订标记。
 *
 * 卡片不在这里画 —— 它由 `RevisionRail` 放在文档右侧，按行的位置对齐，
 * 用一条线连到改动处。这样正文里只留修订标记，不会被卡片撑开。
 *
 * 装饰挂在改动范围内；`same` 段原样不动。
 */

import type { Range } from '@codemirror/state'
import { WidgetType, type DecorationSet } from '@codemirror/view'
import { Decoration } from '@codemirror/view'
import type { PendingEdit } from './pending-edit.ts'

/** 插入的新文本：只用于显示，点它不落进编辑器。 */
class RevisionInsertWidget extends WidgetType {
  constructor(readonly text: string) {
    super()
  }

  eq(other: RevisionInsertWidget): boolean {
    return other.text === this.text
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'agent-revision-ins'
    span.textContent = this.text
    return span
  }

  ignoreEvent(): boolean {
    return true
  }
}

/** 由待决定的提议算出正文里的修订标记。
 *
 *  失效的提议不再画标记：原文已经对不上，划掉反而误导；卡片仍会在
 *  右侧显示「已失效」。
 */
export function pendingDecorations(edits: readonly PendingEdit[]): DecorationSet {
  const ranges: Range<Decoration>[] = []
  for (const edit of edits) {
    if (edit.status !== 'pending') continue
    let at = edit.from
    for (const hunk of edit.hunks) {
      if (hunk.kind === 'same') {
        at += hunk.text.length
        continue
      }
      const before = hunk.before
      if (before.length > 0) {
        ranges.push(
          Decoration.mark({ class: 'agent-revision-del' }).range(at, at + before.length),
        )
      }
      if (hunk.after) {
        ranges.push(
          Decoration.widget({
            widget: new RevisionInsertWidget(hunk.after),
            side: 1,
          }).range(at + before.length),
        )
      }
      at += before.length
    }
  }
  return Decoration.set(ranges, true)
}

/** 空装饰集。 */
export const noDecorations: DecorationSet = Decoration.none
