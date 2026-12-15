/**
 * 一条回复的执行轨迹：平时一行，点开是每一步的过程。
 *
 * 每一步里：正在跑的那步默认展开思考；已经跑完的思考自动收折，只留
 * 执行结果的一句概要。每一处思考都可以再点开/收起。
 */

import { useEffect, useRef, useState } from 'react'
import { Check, ChevronRight, Copy, Loader2 } from 'lucide-react'
import type { ChatStep, ToolRun } from '../agent/panel-steps.ts'
import { stepActivity, toolSummary, toolTextKey } from '../agent/panel-steps.ts'
import type { TraceMetrics } from '../agent/trace.ts'
import type { ReplyStatus } from '../agent/types.ts'
import { writeClipboardText } from '../lib/clipboard'

interface AgentTraceProps {
  steps: readonly ChatStep[]
  /** 这条回复还在跑：小结行跟着最后一步走，光标也在闪。 */
  streaming: boolean
  /** 这次请求的测量结果：跑完才有。 */
  metrics?: TraceMetrics
  /** 最终状态：停止/出错/超时/上下文到顶不能都写成「完成」。 */
  status?: ReplyStatus
  t: (key: string, values?: Record<string, string>) => string
}

export default function AgentTrace({ steps, streaming, metrics, status, t }: AgentTraceProps) {
  const [open, setOpen] = useState(streaming)

  // 跑起来时自动展开，跑完自动收折；用户手动开关后不再被下一次渲染抢走。
  useEffect(() => {
    setOpen(streaming)
  }, [streaming])

  if (steps.length === 0) return null

  const last = steps[steps.length - 1]
  const summary = streaming ? liveActivity(last, t) : doneSummary(steps, status, t)

  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group mb-1.5 w-full max-w-[85%] rounded-md border border-[var(--editor-border)] bg-[var(--editor-surface)]"
    >
      <summary className="flex cursor-pointer select-none items-center gap-1.5 px-2 py-1 text-[0.6875rem] text-[var(--sidebar-text)]">
        <ChevronRight size={11} className="shrink-0 transition-transform group-open:rotate-90" />
        <span className="min-w-0 flex-1 break-words">{summary}</span>
        {streaming && (
          <span className="ml-auto inline-block h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--editor-accent)]" />
        )}
      </summary>

      <div className="space-y-2 border-t border-[var(--editor-border)] px-2 py-1.5">
        {steps.map((step, at) => (
          <StepBlock
            key={step.index}
            step={step}
            live={streaming && at === steps.length - 1}
            t={t}
          />
        ))}
        {metrics && <TraceMetricsBlock metrics={metrics} t={t} />}
      </div>
    </details>
  )
}

/** 一次请求的测量：步数、工具、思考、耗时、重复读取。
 *
 *  这不是给最终用户的「功能」，而是评价 agent 的依据 —— 所以只放在
 *  轨迹的末尾，默认不抢注意力，可以一键复制给开发者。 */
function TraceMetricsBlock({
  metrics,
  t,
}: {
  metrics: TraceMetrics
  t: (key: string, values?: Record<string, string>) => string
}) {
  const [copied, setCopied] = useState(false)
  const rows: [string, string][] = [
    [t('ai.traceSteps'), String(metrics.steps)],
    [t('ai.traceTools'), String(metrics.toolCalls)],
    [t('ai.traceThinking'), formatChars(metrics.thinkingChars)],
    [t('ai.traceElapsed'), formatMs(metrics.elapsedMs)],
    [t('ai.tracePrompt'), `${formatChars(metrics.firstPromptChars)} → ${formatChars(metrics.lastPromptChars)}`],
  ]
  if (metrics.refused > 0) rows.push([t('ai.traceRefused'), String(metrics.refused)])
  if (metrics.repeatedWork > 0) rows.push([t('ai.traceRepeats'), String(metrics.repeatedWork)])
  // 供应商报了 usage 才显示；缓存命中是判断「裁剪划不划算」的依据。
  if (metrics.inputTokens > 0) {
    rows.push([
      t('ai.traceTokens'),
      `${formatChars(metrics.inputTokens)} / ${formatChars(metrics.outputTokens)}`,
    ])
    // 命中 0 也要显示：藏起来会让人以为「没有统计」。
    rows.push([t('ai.traceCache'), `${Math.round(metrics.cacheHitRate * 100)}%`])
  } else if (metrics.steps > 0) {
    rows.push([t('ai.traceTokens'), t('ai.traceNoUsage')])
  }

  return (
    <div className="space-y-1 border-t border-[var(--editor-border)] pt-1.5">
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[0.625rem] text-[var(--sidebar-text)] opacity-80">
        <span className="font-medium">{t('ai.traceDiagnostics')}</span>
        {rows.map(([label, value]) => (
          <span key={label} className="whitespace-nowrap">
            {label} {value}
          </span>
        ))}
        {metrics.forcedDelivery && (
          <span className="whitespace-nowrap text-[var(--editor-warning,#c98a2e)]">
            {t('ai.traceForced')}
          </span>
        )}
        <button
          type="button"
          onClick={() => {
            void writeClipboardText(JSON.stringify(metrics, null, 2)).then((ok) => {
              if (!ok) return
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }}
          className="ml-auto flex items-center gap-1 hover:text-[var(--editor-text)]"
          title={t('ai.traceCopy')}
        >
          <Copy size={10} />
          <span>{copied ? t('ai.traceCopied') : t('ai.traceCopy')}</span>
        </button>
      </div>
    </div>
  )
}

/** 10.4k / 934 */
function formatChars(chars: number): string {
  if (chars < 1000) return String(chars)
  return `${(chars / 1000).toFixed(1)}k`
}

/** 8s / 1m40s */
function formatMs(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
}

/** 一步：标题 + 可折叠的思考 + 结果概要 + 工具。 */
function StepBlock({
  step,
  live,
  t,
}: {
  step: ChatStep
  live: boolean
  t: (key: string, values?: Record<string, string>) => string
}) {
  const [thinkingOpen, setThinkingOpen] = useState(live)

  // 正在跑的步骤自动展开；跑完自动收折。用户手动开关不会被下一次渲染抢走。
  useEffect(() => {
    setThinkingOpen(live)
  }, [live])

  const summary = live ? liveActivity(step, t) : doneStepSummary(step, t)

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 text-[0.6875rem] text-[var(--sidebar-text)]">
        {live ? (
          <Loader2 size={10} className="shrink-0 animate-spin text-[var(--editor-accent)]" />
        ) : (
          <Check size={10} className="shrink-0 text-[var(--editor-accent)]" />
        )}
        <span className="min-w-0 flex-1 break-words">{summary}</span>
      </div>

      {step.thinking && (
        <details
          open={thinkingOpen}
          onToggle={(event) => setThinkingOpen(event.currentTarget.open)}
          className="rounded border border-[var(--editor-border)] bg-[var(--editor-bg)]"
        >
          <summary className="cursor-pointer select-none px-1.5 py-0.5 text-[0.625rem] text-[var(--sidebar-text)] opacity-80">
            {t('ai.thinkingSection')}
          </summary>
          <div className="border-t border-[var(--editor-border)] px-1.5 py-1">
            <Thinking text={step.thinking} live={live} />
          </div>
        </details>
      )}

      {step.output && (
        <LiveOutput text={step.output} live={live} />
      )}

      {step.tools.map((tool) => (
        <ToolRow key={`${step.index}:${tool.index ?? tool.name}`} tool={tool} t={t} />
      ))}
    </div>
  )
}

/** 流式输出框：只在本来就在底部/新开始时跟着滚；用户往上翻就看上文，不抢。 */
function LiveOutput({ text, live }: { text: string; live: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    if (!live) return
    const el = ref.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [text, live])

  return (
    <div
      ref={ref}
      onScroll={(event) => {
        const el = event.currentTarget
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32
      }}
      className="max-h-80 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-[var(--editor-accent)] pl-1.5 text-[0.6875rem] leading-relaxed text-[var(--editor-text)]"
    >
      {text}
    </div>
  )
}

/** 思考内容：流式增长时，只有本来就在底部才跟着滚；用户往上翻就不抢。 */
function Thinking({ text, live }: { text: string; live: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    if (!live) return
    const el = ref.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [text, live])

  return (
    <div
      ref={ref}
      onScroll={(event) => {
        const el = event.currentTarget
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32
      }}
      className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[0.6875rem] leading-relaxed text-[var(--sidebar-text)] opacity-80"
    >
      {text}
    </div>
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
      </div>
      {tool.refused && (
        <div className="text-[0.625rem] text-[var(--editor-warning,#c98a2e)]">
          {t('ai.toolSummaryRefused')}
        </div>
      )}
      {!tool.refused && tool.result && (
        <details className="text-[0.625rem] leading-relaxed text-[var(--sidebar-text)]">
          <summary className="cursor-pointer select-none opacity-80">
            {t(toolSummary(tool))}
          </summary>
          <pre className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--editor-bg)] p-1.5 opacity-80">
            {tool.result}
          </pre>
        </details>
      )}
      {!tool.refused && !tool.result && (
        <div className="text-[0.625rem] leading-relaxed text-[var(--sidebar-text)] opacity-70">
          {t(toolSummary(tool))}
        </div>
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

/** 跑完一步的概要：优先用这一步自己的结论，没有就报工具。 */
function doneStepSummary(
  step: ChatStep,
  t: (key: string, values?: Record<string, string>) => string,
): string {
  const line = step.output.trim().split('\n')[0] ?? ''
  if (line) return line.length > 90 ? `${line.slice(0, 90)}…` : line
  if (step.proposed) return t('ai.stepProposed')
  const lastTool = step.tools[step.tools.length - 1]
  if (lastTool) return t(toolTextKey(lastTool.name))
  return t('ai.stepThinking')
}

/** 跑完之后那行字：一共做了什么，以及真实的结束状态。 */
function doneSummary(
  steps: readonly ChatStep[],
  status: ReplyStatus | undefined,
  t: (key: string, values?: Record<string, string>) => string,
): string {
  const label =
    status === 'stopped'
      ? t('ai.statusStopped')
      : status === 'timeout'
        ? t('ai.statusTimeout')
        : status === 'error'
          ? t('ai.statusError')
          : status === 'limited'
            ? t('ai.traceForced')
            : t('ai.traceDone')
  const tools = steps.flatMap((step) => step.tools)
  if (tools.length === 0) {
    if (status && status !== 'done') return label
    return t('ai.traceThinkingOnly')
  }

  // 按工具名数：3 次读取、1 次提议。顺序按第一次出现的先后。
  const counts = new Map<string, number>()
  for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
  const parts = [...counts.entries()].map(([name, count]) =>
    t('ai.traceCount', { tool: t(toolTextKey(name)), count: String(count) }),
  )
  return `${label} · ${parts.join(t('ai.traceJoin'))}`
}
