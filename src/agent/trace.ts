/**
 * What one request actually did, written down in numbers.
 *
 * The loop is only as good as what we can see of it: which step took the
 * time, how much the model thought, what it re-read, what was refused. This
 * module keeps that count so a run can be compared with the one before it —
 * "feels better" is not a measurement.
 *
 * Pure: no Tauri, no DOM. `node --test` runs it.
 */

import type { AgentTurn, TokenUsage } from './types.ts'

/** Which kind of model step this was. */
export type TracePhase = 'route' | 'plan' | 'step'

/** One tool call, as the metric sees it. */
export interface TraceTool {
  name: string
  /** Where the call pointed (`heading:安装`, `query:年份`, `url:…`); empty
   *  when the tool has no such target. Repeats of the same target are how
   *  "it read the same section three times" becomes a number. */
  target: string
  argumentsChars: number
  resultChars: number
  refused: boolean
  /** Wall clock of the call itself. */
  ms: number
}

/** One model step. */
export interface TraceStep {
  index: number
  phase: TracePhase
  /** Characters sent: system prompt plus every turn of this step's history. */
  promptChars: number
  /** Characters of thinking the model streamed. */
  thinkingChars: number
  /** Characters of prose it wrote (not the final reply). */
  outputChars: number
  outcome: 'done' | 'toolCalls' | 'error'
  tools: TraceTool[]
  ms: number
  /** 这一步的 token 用量；供应商没报就没有。 */
  usage?: TokenUsage
}

/** A request's running record. */
export interface Trace {
  startedAt: number
  steps: TraceStep[]
  /** A garbled step was asked for again. */
  retries: number
  /** 上下文到顶，已撤掉工具并要求模型收尾。 */
  forced: boolean
}

/** What the panel shows and what a comparison reads. */
export interface TraceMetrics {
  /** Whole request, including the final reply. */
  elapsedMs: number
  steps: number
  toolCalls: number
  /** Calls per tool, only tools that ran. */
  byTool: Record<string, number>
  /** All thinking of the request. */
  thinkingChars: number
  /** The longest single step's thinking — the "one long chain" signal. */
  maxStepThinkingChars: number
  /** Characters of the first step's prompt, and of the last one. */
  firstPromptChars: number
  lastPromptChars: number
  refused: number
  /** Reads/searches/fetches of a target already visited. */
  repeatedWork: number
  retries: number
  /** 因为上下文到顶而提前收尾。 */
  forcedDelivery: boolean
  /** Token 用量与缓存命中（只统计供应商报告了 usage 的步骤）。 */
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  /** `cachedTokens / inputTokens`；没有数据时为 0。 */
  cacheHitRate: number
}

export function newTrace(startedAt: number): Trace {
  return { startedAt, steps: [], retries: 0, forced: false }
}

/** Append a finished step. */
export function pushStep(trace: Trace, step: TraceStep): void {
  trace.steps.push(step)
}

/** Characters of one step's request: the system prompt plus every turn. */
export function promptChars(system: string, turns: readonly AgentTurn[]): number {
  let total = system.length
  for (const turn of turns) total += turnChars(turn)
  return total
}

function turnChars(turn: AgentTurn): number {
  switch (turn.kind) {
    case 'user':
    case 'assistant':
      return turn.text.length
    case 'toolCall':
      return turn.name.length + turn.arguments.length
    case 'toolResult':
      return turn.output.length
  }
}

/** The target a call names, for spotting repeated work.
 *
 *  Best effort: the arguments are the model's JSON, which may be malformed —
 *  a call that cannot be parsed simply has no target. */
export function toolTarget(name: string, argumentsJson: string): string {
  let args: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (!parsed || typeof parsed !== 'object') return ''
    args = parsed as Record<string, unknown>
  } catch {
    return ''
  }
  const text = (value: unknown): string =>
    typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (name === 'read_document') {
    const heading = text(args.heading)
    if (heading) return `heading:${heading}`
    const start = typeof args.start_line === 'number' ? args.start_line : undefined
    if (start !== undefined) {
      const end = typeof args.end_line === 'number' ? args.end_line : start
      return `lines:${start}-${end}`
    }
    return ''
  }
  if (name === 'search_document') {
    const query = text(args.query)
    return query ? `query:${query}` : ''
  }
  if (name === 'fetch_url') {
    const url = text(args.url)
    return url ? `url:${url}` : ''
  }
  return ''
}

/** Turn a finished run into the numbers the panel shows. */
export function metricsOf(trace: Trace, finishedAt: number): TraceMetrics {
  const tools = trace.steps.flatMap((step) => step.tools)
  const byTool: Record<string, number> = {}
  const targets = new Map<string, number>()
  let repeatedWork = 0
  for (const tool of tools) {
    byTool[tool.name] = (byTool[tool.name] ?? 0) + 1
    if (!tool.refused && tool.target) {
      const key = `${tool.name}:${tool.target}`
      targets.set(key, (targets.get(key) ?? 0) + 1)
    }
  }
  for (const count of targets.values()) repeatedWork += Math.max(0, count - 1)

  let inputTokens = 0
  let outputTokens = 0
  let cachedTokens = 0
  let cacheWriteTokens = 0
  for (const step of trace.steps) {
    if (!step.usage) continue
    inputTokens += step.usage.inputTokens
    outputTokens += step.usage.outputTokens
    cachedTokens += step.usage.cachedTokens
    cacheWriteTokens += step.usage.cacheWriteTokens
  }

  return {
    elapsedMs: Math.max(0, finishedAt - trace.startedAt),
    steps: trace.steps.length,
    toolCalls: tools.length,
    byTool,
    thinkingChars: trace.steps.reduce((sum, step) => sum + step.thinkingChars, 0),
    maxStepThinkingChars: trace.steps.reduce(
      (most, step) => Math.max(most, step.thinkingChars),
      0,
    ),
    firstPromptChars: trace.steps[0]?.promptChars ?? 0,
    lastPromptChars: trace.steps[trace.steps.length - 1]?.promptChars ?? 0,
    refused: tools.filter((tool) => tool.refused).length,
    repeatedWork,
    retries: trace.retries,
    forcedDelivery: trace.forced,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheWriteTokens,
    cacheHitRate: inputTokens > 0 ? cachedTokens / inputTokens : 0,
  }
}
