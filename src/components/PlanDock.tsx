/**
 * 计划悬浮条：放在输入框上方，默认展开，可收折。
 *
 * 计划跟着最新一条回复走；收起时也保留「当前步骤 + 进度」，
 * 用户随时能看到跑到哪了。
 */

import { useState } from 'react'
import { Check, ChevronDown, Circle, ListChecks, Loader2 } from 'lucide-react'
import type { PlanItem } from '../agent/tools/plan.ts'

interface PlanDockProps {
  plan?: readonly PlanItem[]
  t: (key: string, values?: Record<string, string>) => string
}

export default function PlanDock({ plan, t }: PlanDockProps) {
  const [open, setOpen] = useState(true)
  if (!plan || plan.length === 0) return null

  const done = plan.filter((item) => item.status === 'done').length
  const current = plan.find((item) => item.status === 'in_progress')

  return (
    <div className="mx-3 mb-1 overflow-hidden rounded-lg border border-[var(--editor-border)] bg-[var(--editor-surface)] shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[0.6875rem] text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)]"
      >
        <ListChecks size={12} className="shrink-0" />
        <span className="shrink-0 font-medium">{t('ai.planTitle')}</span>
        <span className="opacity-60">
          {t('ai.planProgress', { done: String(done), total: String(plan.length) })}
        </span>
        {current && (
          <span className="ml-1 truncate opacity-80">· {current.title}</span>
        )}
        <ChevronDown
          size={12}
          className={`ml-auto shrink-0 transition-transform ${open ? '' : '-rotate-90'}`}
        />
      </button>
      {open && (
        <ol className="max-h-40 space-y-0.5 overflow-y-auto border-t border-[var(--editor-border)] px-2.5 py-1.5">
          {plan.map((item, index) => (
            <li
              key={index}
              className="flex items-start gap-1.5 text-[0.6875rem] leading-relaxed text-[var(--sidebar-text)]"
            >
              {item.status === 'done' ? (
                <Check size={11} className="mt-0.5 shrink-0 text-[var(--editor-accent)]" />
              ) : item.status === 'in_progress' ? (
                <Loader2
                  size={11}
                  className="mt-0.5 shrink-0 animate-spin text-[var(--editor-accent)]"
                />
              ) : (
                <Circle size={11} className="mt-0.5 shrink-0 opacity-40" />
              )}
              <span className="min-w-0">
                <span className={item.status === 'done' ? 'line-through opacity-60' : ''}>
                  {item.title}
                </span>
                {(item.scope || item.doneWhen) && (
                  <span className="block text-[0.625rem] leading-snug opacity-55">
                    {item.scope && <span className="mr-1.5">{item.scope}</span>}
                    {item.doneWhen}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
