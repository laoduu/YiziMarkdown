/**
 * The agent conversation's atomic units, shared by the loop, the tools and
 * the transport.
 *
 * A shape that also exists in Rust (`src-tauri/src/ai_proxy.rs`, `AgentTurn`
 * and `StepResult`) carries a comment naming the other side; change both
 * together.
 */

/** One entry in an agent conversation, kept provider-agnostic.
 *
 *  `arguments` is the **unparsed JSON string**: it arrives a fragment at a
 *  time while streaming, so parsing it early fails; and providers want the
 *  original string back when the history is sent again. */
export type AgentTurn =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'toolCall'; callId: string; name: string; arguments: string }
  | { kind: 'toolResult'; callId: string; output: string; refused?: boolean }

/** Narrowing helpers: `AgentTurn` is a union, and most call sites want one
 *  member of it. */
export type UserTurn = Extract<AgentTurn, { kind: 'user' }>
export type AssistantTurn = Extract<AgentTurn, { kind: 'assistant' }>
export type ToolCallTurn = Extract<AgentTurn, { kind: 'toolCall' }>
export type ToolResultTurn = Extract<AgentTurn, { kind: 'toolResult' }>

/** A tool the model may call. `parameters` is a JSON Schema object. */
export interface ToolSpec {
  name: string
  description: string
  parameters: unknown
}

/** What a tool returns to the loop. */
export interface ToolOutput {
  /** What the model reads. */
  text: string
  /** The call needs nothing more from the model. When every call of a step
   *  is settled and the model wrote its reply with them, the loop ends. */
  settled: boolean
  /** Settled only beside other calls: a step of this call alone goes on to
   *  one more step, since a lone one means the model meant to go on. */
  settlesWithOthers?: boolean
  /** The call's arguments as they are to be recorded, for a tool that
   *  corrected what the model sent (an `amending` tool). */
  callArguments?: string
  /** The call was turned down; the model is told why in `text`. */
  refused?: boolean
}

/** 一条回复的最终状态：完成、被用户停止、出错、超时、上下文到顶提前收尾。 */
export type ReplyStatus = 'done' | 'stopped' | 'error' | 'timeout' | 'limited'

/** What a single model step produced: done (with optional text), or tool
 *  calls. Calls may end with an assistant turn carrying the prose written
 *  with them, which becomes the reply when every call is settled. */
export type StepResult =
  | { kind: 'done'; text: string; usage?: TokenUsage }
  | { kind: 'toolCalls'; turns: AgentTurn[]; usage?: TokenUsage }

/** 一步的 token 用量。缓存命中由供应商在 usage 里报告：
 *  OpenAI/DeepSeek 看 `cached_tokens` / `prompt_cache_hit_tokens`，
 *  Anthropic 看 `cache_read_input_tokens`。 */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  /** 命中前缀缓存的输入 token。 */
  cachedTokens: number
  /** 写入缓存的输入 token（Anthropic 才有）。 */
  cacheWriteTokens: number
}

/** How the loop runs a tool's calls. */
export type ToolRun =
  /** It only reads: its step's calls run together, up to
   *  `MAX_CONCURRENT_TOOLS`. */
  | 'concurrent'
  /** It proposes or changes something: one call at a time, in the order the
   *  model sent them. */
  | 'inOrder'
  /** In order, and its output gives its call's final arguments
   *  (`ToolOutput.callArguments`). */
  | 'amending'

/** What the loop reports while it runs. */
export type LoopEvent =
  /** An intermediate turn - a tool call or its result - has landed. */
  | { type: 'turn'; turn: AgentTurn }
  /** The step that just streamed came back garbled and is asked for again:
   *  whatever it streamed is void. */
  | { type: 'retry' }
