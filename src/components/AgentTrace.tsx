/**
 * 一条回复在做什么：平时一行，点开是完整过程。
 *
 * 不列「第几步」—— 那是实现细节，用户关心的是「它现在在干什么」。
 * 跑着的时候这行跟着更新，跑完了变成一句小结。
 */

import { ChevronRight } from 'lucide-react'
import type { ChatStep, ToolRun } from '../agent/panel-steps.ts'
import { stepActivity, toolTextKey } from '../agent/panel-steps.ts'

interface AgentTraceProps {
  steps: readonly ChatStep[]
  /** 这条回复还在跑：小结行跟着最后一步走，光标也在闪。 */
  streaming: boolean
  t: (key: string, values?: Record<string, string>) => string
}

export default function AgentTrace({ steps, streaming, t }: AgentTraceProps) {
  if (steps.length === 0) return null

  const last = steps[steps.length - 1]
  const summary = streaming ? liveActivity(last, t) : doneSummary(steps, t)

  return (
    <details
      // 跑着的时候展开，跑完收起：用户要的是结论，过程按需看。
      open={streaming}
      className="group mb-1.5 w-full max-w-[85%] rounded-md border border-[var(--editor-border)] bg-[var(--editor-surface)]"
    >
      <summary className="flex cursor-pointer select-none items-center gap-1.5 px-2 py-1 text-[0.6875rem] text-[var(--sidebar-text)]">
        <ChevronRight size={11} className="shrink-0 transition-transform group-open:rotate-90" />
        <span className="truncate">{summary}</span>
        {streaming && (
          <span className="ml-auto inline-block h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--editor-accent)]" />
        )}
      </summary>

      <div className="space-y-1.5 border-t border-[var(--editor-border)] px-2 py-1.5">
        {steps.map((step) => (
          <div key={step.index} className="space-y-1">
            {step.thinking && (
              <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[0.6875rem] leading-relaxed text-[var(--sidebar-text)] opacity-80">
                {step.thinking}
              </div>
            )}
            {step.tools.map((tool) => (
              <ToolRow key={`${step.index}:${tool.index ?? tool.name}`} tool={tool} t={t} />
            ))}
          </div>
        ))}
      </div>
    </details>
  )
}

/** 一个工具：做了什么、写了多少、结果是什么。 */
function ToolRow({
  tool,
  t,
}: {
  tool: ToolRun
  t: (key: string, values?: Record<string, string>) => string
}) {
  return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-1.5 text-[0.6875rem] text-[var(--sidebar-text)]">
        <span className="font-medium">{t(toolTextKey(tool.name))}</span>
        {tool.characters > 0 && (
          <span className="opacity-60">
            {t('ai.toolCharacters', { count: tool.characters.toLocaleString() })}
          </span>
        )}
        {tool.refused && (
          <span className="text-[var(--editor-warning,#c98a2e)]">{t('ai.toolRefused')}</span>
        )}
      </div>
      {tool.result && (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--editor-bg)] p-1.5 text-[0.625rem] leading-relaxed text-[var(--sidebar-text)] opacity-80">
          {tool.result}
        </pre>
      )}
    </div>
  )
}

/** 跑着时那行字：它此刻在干什么。 */
function liveActivity(
  step: ChatStep,
  t: (key: string, values?: Record<string, string>) => string,
): string {
  const state = stepActivity(step)
  switch (state.kind) {
    case 'starting':
      return t('ai.stepStarting')
    case 'thinking':
      return t('ai.stepThinking')
    case 'using':
      // 参数在流的时候把字数带上：长编辑时这行在动，不像卡住。
      return [
        t('ai.stepUsing', { tool: t(toolTextKey(state.tool)) }),
        state.characters > 0
          ? t('ai.toolCharacters', { count: state.characters.toLocaleString() })
          : '',
      ]
        .filter(Boolean)
        .join(' ')
    case 'retrying':
      return t('ai.stepRetrying', { tool: t(toolTextKey(state.tool)) })
    case 'proposed':
      return t('ai.stepProposed')
  }
}

/** 跑完之后那行字：一共做了什么。 */
function doneSummary(
  steps: readonly ChatStep[],
  t: (key: string, values?: Record<string, string>) => string,
): string {
  const tools = steps.flatMap((step) => step.tools)
  if (tools.length === 0) return t('ai.traceThinkingOnly')

  // 按工具名数：3 次读取、1 次提议。顺序按第一次出现的先后。
  const counts = new Map<string, number>()
  for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
  const parts = [...counts.entries()].map(([name, count]) =>
    t('ai.traceCount', { tool: t(toolTextKey(name)), count: String(count) }),
  )
  return `${t('ai.traceDone')} · ${parts.join(t('ai.traceJoin'))}`
}
