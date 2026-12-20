/**
 * 右侧修订卡片：正文里只留修订标记，卡片按改动所在行对齐，排到文档右侧，
 * 用一条折线连到改动行。
 *
 * 位置不写进文档流：用 `coordsAtPos` 把改动行映射到容器坐标，滚动/缩放时
 * 重算。这样卡片不会把正文撑开，也不会跟着段落一起被重排。
 *
 * 两张卡片挤在一起时**往下让**，不叠在一起：上一张永远可点。让开的距离
 * 用实测高度算（`rail-layout.ts`），不是拍一个常数。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { EditorView } from '@codemirror/view'
import type { PendingEdit } from '../agent/review/pending-edit.ts'
import { changeRows, choices } from '../agent/review/pending-edit.ts'
import { acceptEdit, decideEdit, dismissEdit, rejectEdit } from '../agent/review/actions.ts'
import { pendingEdits } from '../agent/review/extension.ts'
import { linkPath, fitTops, stackTops } from '../agent/review/rail-layout.ts'

interface RevisionRailProps {
  view: EditorView | null
  /** 文档变化时由 Editor 递增，用来重算位置。 */
  tick: number
  t: (key: string, values?: Record<string, string>) => string
}

/** 一张卡片想贴着哪一行。 */
interface Anchor {
  edit: PendingEdit
  /** 改动行顶端（相对修订栏）。 */
  anchorTop: number
  /** 连线在正文一侧的起点。 */
  lineX: number
  /** 连线起点的高度：改动行的中线。 */
  lineY: number
}

const CARD_WIDTH = 250
const CARD_MARGIN = 8
/** 折线在卡片顶端下方多少像素接入。 */
const LINE_INSET = 14
/** 正文右侧的留白（与 `.has-revisions .cm-scroller` 的 padding-right 同源）。 */
const RAIL_PAD = 300

export default function RevisionRail({ view, tick, t }: RevisionRailProps) {
  const railRef = useRef<HTMLDivElement>(null)
  const [anchors, setAnchors] = useState<Anchor[]>([])
  /** 修订栏的尺寸：卡片的落位与向上让位都要用它。 */
  const [size, setSize] = useState({ width: 0, height: 0 })
  /** 实测的卡片高度：先渲染再量，量到之后重排。 */
  const heights = useRef(new Map<string, number>())
  /** 只用来在高度变化后触发一次重渲染。 */
  const [, setLayoutVersion] = useState(0)
  const lastKey = useRef('')

  const measure = useCallback(() => {
    const rail = railRef.current
    if (!view || !rail) return
    const railRect = rail.getBoundingClientRect()
    if (railRect.width <= 0) return
    setSize((previous) =>
      Math.abs(previous.width - railRect.width) > 0.5 ||
      Math.abs(previous.height - railRect.height) > 0.5
        ? { width: railRect.width, height: railRect.height }
        : previous,
    )

    const cardLeft = Math.max(0, railRect.width - CARD_WIDTH - CARD_MARGIN)
    // 正文区域的右缘：从这里起笔，线不会横穿文字（活页模式下正文可能居中）。
    // 右留白生效前 `contentDOM` 还是宽的，所以再和「留白后的位置」取小值，
    // 第一帧就不会画成一段贴着卡片的短线。
    const contentRight = view.contentDOM.getBoundingClientRect().right - railRect.left
    const gutterRight = Math.min(contentRight, railRect.width - RAIL_PAD)
    const lineX = clamp(gutterRight + 2, 0, Math.max(0, cardLeft - 4))

    const next: Anchor[] = []
    for (const edit of pendingEdits(view)) {
      if (edit.status !== 'pending' && edit.status !== 'invalid') continue
      const coords = view.coordsAtPos(edit.from, 1)
      // 改动不在可见区域就不画：宁可等它滚进来，也不要把卡片堆在顶部。
      if (!coords || coords.bottom < railRect.top || coords.top > railRect.bottom) continue

      next.push({
        edit,
        anchorTop: Math.max(0, coords.top - railRect.top),
        lineX,
        lineY: Math.max(0, (coords.top + coords.bottom) / 2 - railRect.top),
      })
    }

    const key = next
      .map(
        (item) =>
          `${item.edit.callId}:${item.edit.status}:${item.anchorTop}:${item.lineX}:${item.lineY}:${JSON.stringify(item.edit.take)}`,
      )
      .join('|')
    if (key === lastKey.current) return
    lastKey.current = key
    setAnchors(next)
  }, [view])

  /** 量卡片真实高度。卡片内容变了（逐句取舍）或字体加载完，都要重排。 */
  const syncHeights = useCallback(() => {
    const rail = railRef.current
    if (!rail) return
    let changed = false
    for (const element of rail.querySelectorAll<HTMLElement>('[data-revision-card]')) {
      const id = element.dataset.revisionCard
      if (!id) continue
      const height = element.getBoundingClientRect().height
      const before = heights.current.get(id) ?? 0
      if (Math.abs(height - before) > 1) {
        heights.current.set(id, height)
        changed = true
      }
    }
    if (changed) setLayoutVersion((value) => value + 1)
  }, [])

  // 提议或文档变化时重算。
  useEffect(() => {
    measure()
  }, [measure, tick])

  // 绘制之前量高度并重排：用户看不到「先叠一下再弹开」。
  useLayoutEffect(() => {
    syncHeights()
  }, [anchors, tick, size, syncHeights])

  // 兜底：即使某次 effect 漏了（HMR / 外部 dispatch），也能在 800ms 内补上。
  useEffect(() => {
    if (!view) return
    const id = setInterval(() => {
      measure()
      syncHeights()
    }, 800)
    return () => clearInterval(id)
  }, [view, measure, syncHeights])

  // 有提议时给正文右侧留出空间；按 pendingField 的总数算，不按可见卡片算，
  // 否则滚出视口时 padding 消失，正文会突然变宽、跳一下。
  useEffect(() => {
    const host = railRef.current?.parentElement
    if (!host) return
    const count = view ? pendingEdits(view).length : 0
    host.classList.toggle('has-revisions', count > 0)
  }, [view, anchors.length, tick])

  // 编辑器滚动、窗口缩放时只重算位置，不动文档。
  useEffect(() => {
    if (!view) return
    let raf = 0
    const schedule = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        measure()
      })
    }
    view.scrollDOM.addEventListener('scroll', schedule, { passive: true })
    // 捕获阶段的 window scroll 也能覆盖分栏/预览等其它滚动容器。
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      view.scrollDOM.removeEventListener('scroll', schedule)
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
    }
  }, [view, measure])

  const anchorList = anchors.map((anchor) => ({
    id: anchor.edit.callId,
    anchorTop: anchor.anchorTop,
  }))
  const stacked = stackTops(anchorList, heights.current)
  // 最后一张掉出视口时，整列往上让；仍放不下就靠正文底部的滚动空间。
  const tops =
    size.height > 0
      ? fitTops(anchorList, stacked, heights.current, size.height).tops
      : stacked
  const cardLeft = Math.max(0, size.width - CARD_WIDTH - CARD_MARGIN)

  return (
    <div ref={railRef} className="agent-revision-rail" aria-label="Revisions">
      <svg className="agent-revision-links" aria-hidden="true">
        {anchors.map((anchor) => {
          const top = tops.get(anchor.edit.callId) ?? anchor.anchorTop
          return (
            <path
              key={anchor.edit.callId}
              className={`agent-revision-link${anchor.edit.status === 'invalid' ? ' is-invalid' : ''}`}
              d={linkPath(anchor.lineX, anchor.lineY, cardLeft, top + LINE_INSET)}
            />
          )
        })}
      </svg>
      {anchors.map((item) => {
        const top = tops.get(item.edit.callId) ?? item.anchorTop
        return (
          <div
            key={item.edit.callId}
            className="agent-revision-card"
            data-revision-card={item.edit.callId}
            style={{ top }}
          >
            <Card edit={item.edit} view={view!} t={t} onChanged={measure} />
          </div>
        )
      })}
    </div>
  )
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value))
}

function Card({
  edit,
  view,
  t,
  onChanged,
}: {
  edit: PendingEdit
  view: EditorView
  t: (key: string, values?: Record<string, string>) => string
  onChanged: () => void
}) {
  if (edit.status === 'invalid') {
    return (
      <div className="agent-pending agent-pending-invalid">
        <div className="agent-pending-body">
          <div className="agent-pending-message">
            {edit.invalidReason ?? 'This proposal no longer fits the document.'}
          </div>
        </div>
        <div className="agent-pending-actions">
          <button
            type="button"
            className="agent-pending-button"
            onClick={() => {
              dismissEdit(view, edit)
              onChanged()
            }}
          >
            Dismiss
          </button>
        </div>
      </div>
    )
  }

  const take = choices(edit)
  const showToggles = changeRows(edit) > 1
  let change = 0

  return (
    <div className="agent-pending">
      <div className="agent-pending-body">
        {edit.reason && <div className="agent-pending-reason">{edit.reason}</div>}
        <div className="agent-pending-rows">
          {edit.hunks.map((hunk, index) => {
            if (hunk.kind === 'same') return null
            const at = change++
            return (
              <div key={index} className="agent-pending-row">
                {hunk.before !== '' && (
                  <span className="agent-pending-before">{hunk.before}</span>
                )}
                {hunk.after !== '' && (
                  <span className="agent-pending-after">{hunk.after}</span>
                )}
                {showToggles && (
                  <button
                    type="button"
                    className={`agent-pending-toggle${take[at] ?? true ? ' is-on' : ''}`}
                    aria-pressed={take[at] ?? true}
                    title={(take[at] ?? true) ? 'Keep this change' : 'Keep the original'}
                    onClick={() => {
                      decideEdit(view, edit, at, !(take[at] ?? true))
                      onChanged()
                    }}
                  >
                    {(take[at] ?? true) ? '\u2713' : '\u2717'}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </div>
      <div className="agent-pending-actions">
        <button
          type="button"
          className="agent-pending-button is-primary"
          onClick={() => {
            acceptEdit(view, edit, take)
            onChanged()
          }}
        >
          {t('ai.accept')}
        </button>
        <button
          type="button"
          className="agent-pending-button"
          onClick={() => {
            rejectEdit(view, edit)
            onChanged()
          }}
        >
          {t('ai.reject')}
        </button>
      </div>
    </div>
  )
}
