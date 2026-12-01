/**
 * shadowSelection.ts — 跨引擎读写 Shadow DOM 内的选区
 *
 * 背景（v0.4.7 修的 Linux 表格方向键换格失效就是这一层）：
 *   · Chrome / Edge（Windows 的 WebView2）：`document.getSelection()` 对 shadow 内的选区
 *     只会返回锚在宿主上的空 Range，必须走**非标准**的 `shadowRoot.getSelection()`。
 *   · 新版 WebKit（Linux WebKitGTK 2.4x+、iOS/macOS 上较新的 Safari）：既没有
 *     `shadowRoot.getSelection()`，`document.getSelection()` 也只把选区重定向到宿主；
 *     但它支持标准的 `Selection.getComposedRanges`。写光标同样不能走
 *     `removeAllRanges() + addRange()`（WebKit 会直接把选区清空），要用 `setBaseAndExtent()`。
 *   · 旧版 WebKit（实测 macOS 12.7.6 WKWebView / Safari 17.6）：上面两样都没有，
 *     `getComposedRanges` 是 undefined，`isCollapsed` 还会谎报 true —— 只有
 *     `Selection.modify()` 和 `toString()` 是真的。这种情况交给 probeCaretEdge()
 *     用「扩展一格再收回」的无破坏探测判断光标是否在边界。
 *   · Firefox：`document.getSelection()` 直接穿透 shadow，普通 Range API 即可。
 *
 * 所以这里统一成「读快照 / 探测边界 / 写光标 / 写选区」四个入口，调用方不再自己判断引擎。
 * 纯逻辑（要不要换格）留在 tableCells.ts，便于 node --test 直接覆盖。
 *
 * ⚠️ 所有读取路径都必须校验「拿到的 Range 真的落在同一个 shadow root 里」：
 * 读不到时引擎会把选区重定向成锚在宿主 / BODY 上的假 Range，用它算偏移会永远得 0，
 * 于是方向键判定「在行首」而乱跳。校验不过一律返回 null，交给上层走探测退路。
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
  /**
   * 标准的 shadow 感知读取。
   * 新实现按字典接收（`{ shadowRoots }`），Safari 17–18.1 那批只认变参
   * （`getComposedRanges(shadow)`），所以调用方两种都试。
   */
  getComposedRanges?: (
    options: { shadowRoots: ShadowRoot[] } | ShadowRoot,
  ) => StaticRange[]
}

/** 光标是否在文本边界（探测结果）；纯判定在 tableCells.ts */
type CaretEdgeProbe = 'edge' | 'interior' | 'unknown'

/** 非标准的选区移动（WebKit / Chrome 有，lib.dom 里没有类型） */
type SelectionWithModify = Selection & {
  modify?: (alter: 'extend' | 'move', direction: 'backward' | 'forward', granularity: 'character') => void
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

/** 节点是否属于这个 shadow root（含它自己） */
function insideShadow(shadow: ShadowRoot, node: Node | null | undefined): boolean {
  if (!node) return false
  if (node === shadow) return true
  if (node.getRootNode) return node.getRootNode() === shadow
  return shadow.contains(node)
}

/** 从一批候选 Range 里挑出真正落在本 shadow root 内的第一个 */
function pickInsideShadow(
  ranges: ArrayLike<Range | StaticRange> | null | undefined,
  shadow: ShadowRoot,
): Range | StaticRange | null {
  if (!ranges) return null
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]
    if (range && insideShadow(shadow, range.startContainer)) return range
  }
  return null
}

/**
 * 读取 shadow 树里的当前选区。
 *
 * 返回 null 表示「读不到」——调用方不能拿宿主上的假 Range 去算偏移
 * （那样会永远是 0），应改用 probeCaretEdge() 的退路。
 */
export function readShadowRange(shadow: ShadowRoot): ShadowRangeSnapshot | null {
  // 1) Chrome / Edge：shadow 作用域的原生 Selection，最精确
  const shadowSel = (shadow as ShadowRootWithSelection).getSelection?.()
  if (shadowSel && shadowSel.rangeCount > 0) {
    const range = shadowSel.getRangeAt(0)
    if (insideShadow(shadow, range.startContainer)) return snapshotOf(range)
  }

  const sel = window.getSelection() as SelectionWithComposed | null
  if (!sel) return null

  // 2) 新版 WebKit：getComposedRanges（字典式 / 变参式都试，且必须校验落点）
  const composed = sel.getComposedRanges
  if (typeof composed === 'function') {
    try {
      const picked = pickInsideShadow(composed.call(sel, { shadowRoots: [shadow] }), shadow)
      if (picked) return snapshotOf(picked)
    } catch {
      // 该引擎只认变参写法
    }
    try {
      const picked = pickInsideShadow(composed.call(sel, shadow), shadow)
      if (picked) return snapshotOf(picked)
    } catch {
      // 两种写法都不支持，落到下面
    }
  }

  // 3) Firefox（以及部分实现的退化路径）：document 选区能穿透 shadow。
  //    旧 WebKit 这里拿到的是锚在 BODY 上的假 Range，校验不通过 ⇒ null。
  if (sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  return insideShadow(shadow, range.startContainer) ? snapshotOf(range) : null
}

/** 选区里的文字（读不到 Range 时用它兜底；WebKit 的 toString 不做重定向） */
export function readShadowSelectedText(): string {
  const sel = window.getSelection()
  if (!sel) return ''
  try {
    return sel.toString()
  } catch {
    return ''
  }
}

/**
 * 判断光标是否已在单元格文本首 / 尾——**读不到选区时的退路**。
 *
 * 旧 WebKit（macOS 12 WKWebView 实测）既没有 shadowRoot.getSelection()，
 * 也没有 getComposedRanges()，但 `Selection.modify()` 和 `toString()` 是真的：
 *   · 向外扩展一个字符：`toString()` 有内容 ⇒ 这个方向还能走，光标不在边界；
 *     随后反向 `move` 一个字符把光标原样收回（实测回收后落点与探测前一致）。
 *   · 扩展不到字符 ⇒ 已经在边界，且扩展本身是空操作，光标不动。
 *
 * 已有文本选区 / 引擎不支持 modify 时返回 'unknown'，让调用方保持浏览器原生行为
 * （探测会破坏用户的选区，不能动）。
 */
export function probeCaretEdge(dir: 'backward' | 'forward'): CaretEdgeProbe {
  const sel = window.getSelection() as SelectionWithModify | null
  if (!sel || typeof sel.modify !== 'function') return 'unknown'
  if (readShadowSelectedText() !== '') return 'unknown'
  try {
    sel.modify('extend', dir, 'character')
    const moved = readShadowSelectedText() !== ''
    if (moved) sel.modify('move', dir === 'forward' ? 'backward' : 'forward', 'character')
    return moved ? 'interior' : 'edge'
  } catch {
    return 'unknown'
  }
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
