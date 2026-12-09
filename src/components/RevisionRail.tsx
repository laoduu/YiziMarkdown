/**
 * 右侧修订卡片：正文里只留修订标记，卡片按改动所在行对齐，排到文档右侧，
 * 用一条细线连到改动处。
 *
 * 位置不写进文档流：用 `coordsAtPos` 把改动行映射到容器坐标，滚动/缩放时
 * 重算。这样卡片不会把正文撑开，也不会跟着段落一起被重排。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { EditorView } from '@codemirror/view'
import type { PendingEdit } from '../agent/review/pending-edit.ts'
import { changeRows, choices } from '../agent/review/pending-edit.ts'
import { acceptEdit, decideEdit, dismissEdit, rejectEdit } from '../agent/review/actions.ts'
import { pendingEdits } from '../agent/review/extension.ts'

interface RevisionRailProps {
  view: EditorView | null
  /** 文档变化时由 Editor 递增，用来重算位置。 */
  tick: number
  t: (key: string, values?: Record<string, string>) => string
}

interface Placed {
  edit: PendingEdit
  top: number
  lineTop: number
  lineLeft: number
  lineWidth: number
}

const RAIL_WIDTH = 260

export default function RevisionRail({ view, tick, t }: RevisionRailProps) {
  const railRef = useRef<HTMLDivElement>(null)
  const [placed, setPlaced] = useState<Placed[]>([])
  const lastKey = useRef('')

  const measure = useCallback(() => {
    const rail = railRef.current
    const host = rail?.parentElement
    if (!view || !rail || !host) return
    const hostRect = host.getBoundingClientRect()
    if (hostRect.width <= 0) return

    // 直接读编辑器里的 pendingField：不依赖 React 侧是否及时同步。
    const edits = pendingEdits(view)
    const cardLeft = Math.max(0, hostRect.width - RAIL_WIDTH - 8)
    const next: Placed[] = []
    let lastBottom = -Infinity

    for (const edit of edits) {
      if (edit.status !== 'pending' && edit.status !== 'invalid') continue
      const coords = view.coordsAtPos(edit.from, 1)
      // 改动不在可见区域就不画：宁可等它滚进来，也不要把卡片堆在顶部。
      if (!coords || coords.bottom < hostRect.top || coords.top > hostRect.bottom) continue

      let top = Math.max(0, coords.top - hostRect.top)
      if (top < lastBottom + 6) top = lastBottom + 6

      // 连线从这一行的右端出发，而不是改动文字的起点；否则线会横穿正文。
      const lineEnd = view.state.doc.lineAt(edit.from).to
      const endCoords = view.coordsAtPos(lineEnd, -1) ?? coords
      const lineLeft = Math.max(
        0,
        Math.min(cardLeft - 8, endCoords.right - hostRect.left),
      )
      next.push({
        edit,
        top,
        lineTop: top + 10,
        lineLeft,
        lineWidth: Math.max(0, cardLeft - lineLeft),
      })
      lastBottom = top + 240
    }
    const key = next
      .map(
        (item) =>
          `${item.edit.callId}:${item.edit.status}:${item.top}:${item.lineWidth}:${JSON.stringify(item.edit.take)}`,
      )
      .join('|')
    if (key === lastKey.current) return
    lastKey.current = key
    setPlaced(next)
  }, [view])

  // 提议或文档变化时重算。
  useEffect(() => {
    measure()
  }, [measure, tick])

  // 兜底：即使某次 effect 漏了（HMR / 外部 dispatch），也能在 800ms 内补上。
  useEffect(() => {
    if (!view) return
    const id = setInterval(measure, 800)
    return () => clearInterval(id)
  }, [view, measure])

  // 有提议时给正文右侧留出空间；按 pendingField 的总数算，不按可见卡片算，
  // 否则滚出视口时 padding 消失，正文会突然变宽、跳一下。
  useEffect(() => {
    const host = railRef.current?.parentElement
    if (!host) return
    const count = view ? pendingEdits(view).length : 0
    host.classList.toggle('has-revisions', count > 0)
  }, [view, placed.length, tick])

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

  if (placed.length === 0) return <div ref={railRef} className="agent-revision-rail" />

  return (
    <div ref={railRef} className="agent-revision-rail" aria-label="Revisions">
      {placed.map((item) => (
        <div key={item.edit.callId}>
          <div
            className="agent-revision-line"
            style={{ top: item.lineTop, left: item.lineLeft, width: item.lineWidth }}
          />
          <div className="agent-revision-card" style={{ top: item.top }}>
            <Card edit={item.edit} view={view!} t={t} onChanged={measure} />
          </div>
        </div>
      ))}
    </div>
  )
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
        <div className="agent-pending-message">
          {edit.invalidReason ?? 'This proposal no longer fits the document.'}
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
