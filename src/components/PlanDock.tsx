/**
 * 计划悬浮条：放在输入框上方，默认展开，可收折。
 *
 * 计划跟着最新一条回复走；收起时也保留「当前步骤 + 进度」，
 * 用户随时能看到跑到哪了。核查结论列在它下面：一条 claim 一行，
 * 结果是「已确认 / 有矛盾 / 无法证实」，不是一长段思考。
 */

import { useState } from 'react'
import { Check, ChevronDown, Circle, ListChecks, Loader2, ShieldCheck, X } from 'lucide-react'
import type { Finding } from '../agent/findings.ts'
import type { PlanItem } from '../agent/tools/plan.ts'
import type { ReplyStatus } from '../agent/types.ts'

interface PlanDockProps {
  plan?: readonly PlanItem[]
  findings?: readonly Finding[]
  /** 计划所属回复的状态：结束/停止后不再转圈。 */
  planStatus?: ReplyStatus
  t: (key: string, values?: Record<string, string>) => string
}

export default function PlanDock({ plan, findings, planStatus, t }: PlanDockProps) {
  const hasPlan = !!plan && plan.length > 0
  const hasFindings = !!findings && findings.length > 0
  if (!hasPlan && !hasFindings) return null

  return (
    <div className="mx-3 mb-1 space-y-1">
      {hasPlan && <PlanBox plan={plan} status={planStatus} t={t} />}
      {hasFindings && <FindingsBox findings={findings} t={t} />}
    </div>
  )
}

function PlanBox({
  plan,
  status,
  t,
}: {
  plan: readonly PlanItem[]
  status?: ReplyStatus
  t: (key: string, values?: Record<string, string>) => string
}) {
  const [open, setOpen] = useState(true)
  const done = plan.filter((item) => item.status === 'done').length
  const current = plan.find((item) => item.status === 'in_progress')

  return (
    <div className="overflow-hidden rounded-lg border border-[var(--editor-border)] bg-[var(--editor-surface)] shadow-sm">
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
              ) : item.status === 'in_progress' && !status ? (
                // 只有仍在流式运行（没有最终状态）时才转圈；停止/出错/完成后不再转。
                <Loader2
                  size={11}
                  className="mt-0.5 shrink-0 animate-spin text-[var(--editor-accent)]"
                />
              ) : (
                <Circle size={11} className="mt-0.5 shrink-0 opacity-40" />
              )}
              <span className="min-w-0">
                <span
                  className={
                    item.status === 'done' && !item.awaitingReview
                      ? 'line-through opacity-60'
                      : ''
                  }
                >
                  {item.title}
                </span>
                {item.awaitingReview && (
                  <span className="ml-1.5 rounded bg-[var(--editor-accent)]/10 px-1 py-0.5 text-[0.5625rem] text-[var(--editor-accent)]">
                    {t('ai.planAwaitingReview')}
                  </span>
                )}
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

/** 核查结论：默认收折 —— 十几条 claim 全展开会把输入框顶走。 */
function FindingsBox({
  findings,
  t,
}: {
  findings: readonly Finding[]
  t: (key: string, values?: Record<string, string>) => string
}) {
  const [open, setOpen] = useState(false)
  const contradicted = findings.filter((item) => item.verdict === 'contradicted').length
  const unverifiable = findings.filter((item) => item.verdict === 'unverifiable').length

  return (
    <div className="overflow-hidden rounded-lg border border-[var(--editor-border)] bg-[var(--editor-surface)] shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[0.6875rem] text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)]"
      >
        <ShieldCheck size={12} className="shrink-0" />
        <span className="shrink-0 font-medium">{t('ai.findingsTitle')}</span>
        <span className="opacity-60">{findings.length}</span>
        {contradicted > 0 && (
          <span className="text-[var(--editor-warning,#c98a2e)]">
            · {contradicted} {t('ai.findingContradicted')}
          </span>
        )}
        {unverifiable > 0 && (
          <span className="opacity-60">
            · {unverifiable} {t('ai.findingUnverifiable')}
          </span>
        )}
        <ChevronDown
          size={12}
          className={`ml-auto shrink-0 transition-transform ${open ? '' : '-rotate-90'}`}
        />
      </button>
      {open && (
        <ul className="max-h-48 space-y-1 overflow-y-auto border-t border-[var(--editor-border)] px-2.5 py-1.5">
          {findings.map((finding) => (
            <li
              key={finding.id}
              className="flex items-start gap-1.5 text-[0.6875rem] leading-relaxed text-[var(--sidebar-text)]"
            >
              <VerdictIcon verdict={finding.verdict} />
              <span className="min-w-0">
                <span>{finding.claim}</span>
                {finding.source && (
                  <span className="block truncate text-[0.625rem] opacity-55">
                    {finding.source}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function VerdictIcon({ verdict }: { verdict: Finding['verdict'] }) {
  if (verdict === 'contradicted') {
    return (
      <X size={11} className="mt-0.5 shrink-0 text-[var(--editor-warning,#c98a2e)]" />
    )
  }
  if (verdict === 'unverifiable') {
    return <Circle size={11} className="mt-0.5 shrink-0 opacity-40" />
  }
  return <Check size={11} className="mt-0.5 shrink-0 text-[var(--editor-accent)]" />
}
