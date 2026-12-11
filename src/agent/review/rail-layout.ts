/**
 * 右侧修订卡片的排布与连线：先按改动所在行对齐，位置冲突就往下让。
 *
 * 纯函数，不碰 DOM、不碰 CodeMirror，`node --test` 能直接跑：
 * 卡片高度由调用方测量后传进来，这里只负责「谁在谁下面」。
 */

/** 一张卡片的锚点：它想对齐到哪一行。 */
export interface RailAnchor {
  /** 稳定的卡片 id（`PendingEdit.callId`，一次调用里的每条编辑都不同）。 */
  id: string
  /** 改动行顶端的纵坐标（相对修订栏）。 */
  anchorTop: number
}

/** 两张卡片之间至少留多少像素。 */
export const CARD_GAP = 8

/** 卡片高度还没量到时按这个估：只影响首帧，`useLayoutEffect` 会在绘制前校正。 */
export const CARD_FALLBACK_HEIGHT = 96

/** 每张卡片的最终 `top`：不早于自己的锚点，也不压住上一张。
 *
 *  `anchors` 必须按文档顺序给（`pendingEdits` 就是），第二张卡只会被
 *  推得更低，不会往上跳 —— 上方的改动永远可点。 */
export function stackTops(
  anchors: readonly RailAnchor[],
  heights: ReadonlyMap<string, number>,
  gap = CARD_GAP,
): Map<string, number> {
  const tops = new Map<string, number>()
  let bottom = Number.NEGATIVE_INFINITY
  for (const anchor of anchors) {
    const height = heights.get(anchor.id) ?? CARD_FALLBACK_HEIGHT
    const top = Math.max(anchor.anchorTop, bottom + gap)
    tops.set(anchor.id, top)
    bottom = top + height
  }
  return tops
}

/** 连线：从正文右侧的空白出发，先横着走到卡片左边，再折到卡片顶端。
 *
 *  画成折线而不是直线：卡片被往下让开之后，直线会斜穿到别的卡片上；
 *  折线的竖段走在卡片左侧的窄槽里，永远指着正确的那一张。 */
export function linkPath(
  startX: number,
  startY: number,
  cardX: number,
  cardY: number,
): string {
  // 竖段落在卡片左侧的槽里；起点太靠右时退回起点附近，避免线折回穿字。
  const midX = Math.min(Math.max(startX + 8, cardX - 18), cardX - 4)
  return `M ${round(startX)} ${round(startY)} H ${round(midX)} V ${round(cardY)} H ${round(cardX)}`
}

/** 一列卡片排完之后的结果。 */
export interface RailFit {
  tops: Map<string, number>
  /** 让不开、仍然超出视口的高度；0 表示全部可见。 */
  overflow: number
}

/** 整列卡片放不下时，向上整体让位。
 *
 *  `stackTops` 只保证卡片不互相压住；最后一张仍可能掉出视口底部，按钮点
 *  不到。这里把整列往上推 `min(超出量, 第一张的 top)` —— 第一张不越过
 *  顶边，超出多少就推多少。推完仍然放不下（卡片比视口还高）时返回剩余的
 *  `overflow`，由界面给文档补一段可滚动空间。
 */
export function fitTops(
  anchors: readonly RailAnchor[],
  stacked: ReadonlyMap<string, number>,
  heights: ReadonlyMap<string, number>,
  viewportHeight: number,
): RailFit {
  if (anchors.length === 0) return { tops: new Map(), overflow: 0 }

  let bottom = 0
  for (const anchor of anchors) {
    const top = stacked.get(anchor.id) ?? anchor.anchorTop
    const height = heights.get(anchor.id) ?? CARD_FALLBACK_HEIGHT
    bottom = Math.max(bottom, top + height)
  }
  const firstTop = stacked.get(anchors[0].id) ?? anchors[0].anchorTop
  const overflow = Math.max(0, bottom - viewportHeight)
  const shift = Math.min(overflow, Math.max(0, firstTop))
  if (shift <= 0) return { tops: new Map(stacked), overflow }

  const tops = new Map<string, number>()
  for (const [id, top] of stacked) tops.set(id, top - shift)
  return { tops, overflow: overflow - shift }
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}
