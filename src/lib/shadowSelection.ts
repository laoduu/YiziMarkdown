/**
 * shadowSelection.ts — 跨引擎读写 Shadow DOM 内的选区
 *
 * 背景（v0.4.7 修的 Linux 表格方向键换格失效就是这一层）：
 *   · Chrome / Edge（Windows 的 WebView2）：`document.getSelection()` 对 shadow 内的选区
 *     只会返回锚在宿主上的空 Range，必须走**非标准**的 `shadowRoot.getSelection()`。
 *   · WebKit（macOS WKWebView、Linux WebKitGTK）：既没有 `shadowRoot.getSelection()`，
 *     `document.getSelection()` 也只把选区重定向到 body；但它支持标准的
 *     `Selection.getComposedRanges({ shadowRoots })`。写光标同样不能走
 *     `removeAllRanges() + addRange()`（WebKit 会直接把选区清空），要用 `setBaseAndExtent()`。
 *   · Firefox：`document.getSelection()` 直接穿透 shadow，普通 Range API 即可。
 *
 * 所以这里统一成「读快照 / 写光标 / 写选区」三个入口，调用方不再自己判断引擎。
 * 纯逻辑（要不要换格）留在 tableCells.ts，便于 node --test 直接覆盖。
 */

/** 选区快照：把 Selection / StaticRange / Range 归一成同一份字段 */
export interface ShadowRangeSnapshot {
  collapsed: boolean
  startContainer: Node
  startOffset: number
  endContainer: Node
  endOffset: number
}

type ShadowRootWithSelection = ShadowRoot & {
  /** Chrome 的非标准实现，WebKit / Firefox 没有 */
  getSelection?: () => Selection | null
}

type SelectionWithComposed = Selection & {
  /** 标准的 shadow 感知读取（Safari 17+ / WebKitGTK 2.40+ / Chrome 129+） */
  getComposedRanges?: (options: { shadowRoots: ShadowRoot[] }) => StaticRange[]
}

function snapshotOf(range: Range | StaticRange): ShadowRangeSnapshot {
  return {
    collapsed: range.collapsed,
    startContainer: range.startContainer,
    startOffset: range.startOffset,
    endContainer: range.endContainer,
    endOffset: range.endOffset,
  }
}

/**
 * 读取 shadow 树里的当前选区。
 *
 * 返回 null 表示「读不到」——调用方应把它当成「不在单元格文本边界」处理，
 * 不能拿宿主上的假 Range 去算偏移（那样会永远是 0）。
 */
export function readShadowRange(shadow: ShadowRoot): ShadowRangeSnapshot | null {
  // 1) Chrome / Edge：shadow 作用域的原生 Selection，最精确
  const shadowSel = (shadow as ShadowRootWithSelection).getSelection?.()
  if (shadowSel && shadowSel.rangeCount > 0) return snapshotOf(shadowSel.getRangeAt(0))

  const sel = window.getSelection() as SelectionWithComposed | null
  if (!sel) return null

  // 2) WebKit：window.getSelection() 会重定向到 body，只能靠 getComposedRanges
  const composed = sel.getComposedRanges
  if (typeof composed === 'function') {
    const roots = { shadowRoots: [shadow] }
    let ranges: StaticRange[] | null = null
    try {
      ranges = composed.call(sel, roots)
    } catch {
      // 早期实现只接受位置参数（getComposedRanges(shadowRoot)）
      try {
        ranges = (composed as unknown as (r: ShadowRoot) => StaticRange[]).call(sel, shadow)
      } catch {
        ranges = null
      }
    }
    if (ranges && ranges.length > 0) return snapshotOf(ranges[0])
  }

  // 3) Firefox：document 选区直接穿透 shadow
  if (sel.rangeCount === 0) return null
  return snapshotOf(sel.getRangeAt(0))
}

/**
 * 在 shadow 树里设置选区（start === end 即落光标）。
 *
 * Chrome 走 shadow 作用域的 Selection；WebKit 必须用 setBaseAndExtent，
 * 否则 `addRange()` 会把选区丢掉（后续光标无落点、方向键全部失效）。
 */
export function setShadowRange(
  shadow: ShadowRoot,
  startContainer: Node,
  startOffset: number,
  endContainer: Node = startContainer,
  endOffset: number = startOffset,
): void {
  const shadowSel = (shadow as ShadowRootWithSelection).getSelection?.()
  const sel = shadowSel ?? window.getSelection()
  if (!sel) return

  const range = document.createRange()
  range.setStart(startContainer, startOffset)
  range.setEnd(endContainer, endOffset)

  if (!shadowSel && typeof sel.setBaseAndExtent === 'function') {
    try {
      sel.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset)
      return
    } catch {
      // 落到下面的通用路径
    }
  }

  sel.removeAllRanges()
  sel.addRange(range)
}

/** 在 shadow 树里落光标（折叠选区） */
export function setShadowCaret(shadow: ShadowRoot, node: Node, offset: number): void {
  setShadowRange(shadow, node, offset, node, offset)
}

/**
 * 把光标放到单元格内容的首 / 尾。
 *
 * 单元格是单行文本：有文本节点就按长度定位，空单元格（contentEditable 里没有
 * 子节点）只能把光标挂在元素本身上，否则 setStart 找不到节点。
 */
export function setShadowCaretInElement(
  shadow: ShadowRoot,
  el: HTMLElement,
  where: 'start' | 'end',
): void {
  const node = el.firstChild
  if (node && node.nodeType === Node.TEXT_NODE) {
    setShadowCaret(shadow, node, where === 'start' ? 0 : (node as Text).length)
    return
  }
  setShadowCaret(shadow, el, 0)
}
