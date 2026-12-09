/**
 * 一条回复的执行轨迹：第几步、在做什么、想了什么、工具结果是什么。
 *
 * 这是通用 agent 的样子 —— 平时只占几行，点开看细节。
 * 代替了之前「一大块深度思考 + 一行状态」的写法。
 */

import { ChevronRight } from 'lucide-react'
import type { ChatStep } from '../agent/panel-steps.ts'
import { stepActivity, toolTextKey } from '../agent/panel-steps.ts'

interface AgentTraceProps {
  steps: readonly ChatStep[]
  /** 这条回复还在跑：最后一步默认展开，光标也在闪。 */
  streaming: boolean
  t: (key: string, values?: Record<string, string>) => string
}

export default function AgentTrace({ steps, streaming, t }: AgentTraceProps) {
  if (steps.length === 0) return null

  return (
    <div className="mb-1.5 w-full max-w-[85%] space-y-0.5">
      {steps.map((step, at) => {
        // 只有最后一步在跑，前面的都已定稿。
        const live = streaming && at === steps.length - 1
        return (
          <details
            key={step.index}
            open={live}
            className="group rounded-md border border-[var(--editor-border)] bg-[var(--editor-surface)]"
          >
            <summary className="flex cursor-pointer select-none items-center gap-1 px-2 py-1 text-[0.6875rem] text-[var(--sidebar-text)]">
              <ChevronRight
                size={11}
                className="shrink-0 transition-transform group-open:rotate-90"
              />
              <span className="shrink-0 opacity-70">{t('ai.stepLabel', { index: String(step.index) })}</span>
              <span className="truncate">{activity(step, live, t)}</span>
              {live && (
                <span className="ml-auto inline-block h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--editor-accent)]" />
              )}
            </summary>

            <div className="space-y-1.5 border-t border-[var(--editor-border)] px-2 py-1.5">
              {step.thinking && (
                <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[0.6875rem] leading-relaxed text-[var(--sidebar-text)] opacity-80">
                  {step.thinking}
                </div>
              )}
              {step.tools.map((tool, index) => (
                <div key={index} className="space-y-0.5">
                  <div className="flex items-center gap-1 text-[0.6875rem] text-[var(--sidebar-text)]">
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
              ))}
            </div>
          </details>
        )
      })}
    </div>
  )
}

/** 一步的标题文字：在做什么。 */
function activity(
  step: ChatStep,
  live: boolean,
  t: (key: string, values?: Record<string, string>) => string,
): string {
  const state = stepActivity(step)
  switch (state.kind) {
    case 'starting':
      return t('ai.stepStarting')
    case 'thinking':
      return t('ai.stepThinking')
    case 'using':
      // 跑完的工具只报它做了什么，不再说「正在」。
      return live
        ? t('ai.stepUsing', { tool: t(toolTextKey(state.tool)) })
        : t(toolTextKey(state.tool))
    case 'retrying':
      return t('ai.stepRetrying', { tool: t(toolTextKey(state.tool)) })
    case 'proposed':
      return t('ai.stepProposed')
  }
}
