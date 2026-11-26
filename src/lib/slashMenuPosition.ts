/**
 * slashMenuPosition.ts — 斜杠菜单的落位
 *
 * 垂直：默认贴着光标向下展开；光标靠近窗口底部、面板会被裁掉时，改为向上展开。
 * 上下都放不下（窗口很矮、面板比可用空间还高）时，选空间大的一侧并把面板
 * 夹回视口内 —— 至少保证顶部不被裁掉，配合 .slash-menu 的 max-height 滚动。
 *
 * 水平：默认左边缘对齐光标；右侧会超出视口时整体左移，右边缘贴住安全边距。
 *
 * 坐标约定：anchorTop / anchorBottom / top / anchorLeft / left 都是相对**定位父元素**
 * 的像素值（与 CodeMirror 上报给组件的 coords 一致），parentTop / parentLeft 是该父
 * 元素在视口中的上沿 / 左沿。
 */

export const SLASH_MENU_GAP = 4
export const SLASH_MENU_MARGIN = 8

export interface SlashMenuPlacementInput {
  /** 光标所在行的上沿 */
  anchorTop: number
  /** 光标所在行的下沿 */
  anchorBottom: number
  /** 面板实际高度（未渲染时为 0） */
  menuHeight: number
  /** 定位父元素在视口中的上沿 */
  parentTop: number
  viewportHeight: number
}

export interface SlashMenuPlacement {
  /** 面板的 top（相对定位父元素） */
  top: number
  side: 'down' | 'up'
}

export function placeSlashMenu(input: SlashMenuPlacementInput): SlashMenuPlacement {
  const { anchorTop, anchorBottom, menuHeight, parentTop, viewportHeight } = input
  const gap = SLASH_MENU_GAP
  const margin = SLASH_MENU_MARGIN

  const downTop = anchorBottom + gap
  const downBottomInViewport = parentTop + downTop + menuHeight
  if (downBottomInViewport <= viewportHeight - margin) {
    return { top: downTop, side: 'down' }
  }

  const upTop = anchorTop - gap - menuHeight
  if (parentTop + upTop >= margin) {
    return { top: upTop, side: 'up' }
  }

  // 上下都放不下：优先给空间更大的一侧，再夹回视口。
  const roomBelow = viewportHeight - margin - (parentTop + anchorBottom + gap)
  const roomAbove = parentTop + anchorTop - gap - margin
  const clamp = (top: number) =>
    Math.max(margin - parentTop, Math.min(top, viewportHeight - margin - parentTop - menuHeight))

  return roomAbove >= roomBelow
    ? { top: clamp(upTop), side: 'up' }
    : { top: clamp(downTop), side: 'down' }
}

export interface SlashMenuHorizontalInput {
  /** 光标（行首）的左沿 */
  anchorLeft: number
  /** 面板实际宽度 */
  menuWidth: number
  /** 定位父元素在视口中的左沿 */
  parentLeft: number
  viewportWidth: number
  margin?: number
}

export interface SlashMenuHorizontalPlacement {
  /** 面板的 left（相对定位父元素） */
  left: number
  /** 是否因为超出右侧被夹取过 */
  clamped: boolean
}

/**
 * 水平落位：默认左对齐光标；右侧溢出时整体左移，让面板右边缘停在校验边距内。
 * 面板比视口还宽时贴住左边距（溢出交给面板自身宽度 / 内容处理，至少左侧可读）。
 */
export function placeSlashMenuLeft(input: SlashMenuHorizontalInput): SlashMenuHorizontalPlacement {
  const { anchorLeft, menuWidth, parentLeft, viewportWidth } = input
  const margin = input.margin ?? SLASH_MENU_MARGIN

  const minLeft = margin - parentLeft
  const maxLeft = viewportWidth - margin - parentLeft - menuWidth
  const left = Math.min(Math.max(anchorLeft, minLeft), Math.max(minLeft, maxLeft))
  return { left, clamped: left !== anchorLeft }
}
