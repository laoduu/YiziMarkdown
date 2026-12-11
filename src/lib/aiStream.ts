/**
 * AI 流式请求的公用封装（v0.5.0：走 `ai_step`）。
 *
 * 一次调用 = 一个模型步骤：要么给出最终文本（`done`），要么给出若干工具调用
 * （`toolCalls`）。事件由 Rust 侧通过 Tauri 事件推送：
 *   yizi://ai-chunk / ai-thinking / ai-tool-start / ai-tool-args /
 *   ai-step-done / ai-error
 *
 * 约束：事件监听必须在 done/error 之前注册 —— 所以在 invoke 之前注册，
 * 并靠 request_id 过滤。封装成一次调用，内联 AI 与聊天面板共用。
 */
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { invokeTauriOrThrow } from './tauri'
import type { AgentStepResult, AIAgentTurn, AIToolSpec } from './aiTurns'

export type { AgentStepResult, AIAgentTurn, AIToolSpec }
export { splitMessages } from './aiTurns'

const EVT_CHUNK = 'yizi://ai-chunk'
const EVT_THINKING = 'yizi://ai-thinking'
const EVT_TOOL_START = 'yizi://ai-tool-start'
const EVT_TOOL_ARGS = 'yizi://ai-tool-args'
const EVT_STEP_DONE = 'yizi://ai-step-done'
const EVT_ERROR = 'yizi://ai-error'

/** 流式请求的空闲兜底：这么久没有任何事件才算挂起。
 *
 *  不能用「总时长」—— 推理模型一步可能想好几分钟，只要 token 还在流，
 *  就不该被杀掉。 */
const STREAM_TIMEOUT_MS = 120_000

interface ChunkPayload {
  request_id: string
  chunk: string
}

interface ToolStartPayload {
  request_id: string
  index: number
  call_id?: string
  name?: string
}

interface ToolArgsPayload {
  request_id: string
  index: number
  delta: string
}

interface StepDonePayload {
  request_id: string
  step: AgentStepResult
  full_thinking?: string
  usage?: import('../agent/types.ts').TokenUsage
}

interface ErrorPayload {
  request_id: string
  error: string
}

/** 一次 agent 步骤的请求。 */
export interface AIStepRequest {
  provider: string
  apiFormat?: string | null
  model: string
  baseUrl?: string | null
  turns: AIAgentTurn[]
  tools?: AIToolSpec[]
  system?: string | null
  /** 供应商原生的服务端工具（联网搜索等）。 */
  serverTools?: unknown[]
  /** 供应商原生的顶层字段。 */
  extraBody?: Record<string, unknown>
}

/** 工具调用参数的一段原文，按调用在本次步骤中的 index 归并。 */
export interface ToolCallDraft {
  index: number
  callId: string
  name: string
  arguments: string
}

export interface AIStepCallbacks {
  onChunk: (text: string) => void
  onThinking?: (text: string) => void
  /** 一个工具调用开始。参数随后以 `onToolArgs` 增量到达。 */
  onToolStart?: (draft: ToolCallDraft) => void
  /** 某个工具调用的参数又到了一段。 */
  onToolArgs?: (index: number, delta: string) => void
  /** 整步结束：有 `done` 或 `toolCalls` 两种。 */
  onStep: (step: AgentStepResult, fullThinking: string) => void
  onError: (message: string) => void
}

export interface AIStepHandle {
  requestId: string
  /** 请求被用户取消：后端回一条 error: cancelled 事件。 */
  cancel: () => void
  /** 立刻释放监听与计时器（卸载时用）。 */
  dispose: () => void
}

export async function startAIStep(
  req: AIStepRequest,
  callbacks: AIStepCallbacks,
): Promise<AIStepHandle> {
  const requestId = `step-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const unlisteners: UnlistenFn[] = []
  let finished = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const cleanup = () => {
    if (timer) { clearTimeout(timer); timer = null }
    unlisteners.forEach((u) => { try { u() } catch { /* 已注销 */ } })
    unlisteners.length = 0
  }
  const settle = (fn: () => void) => {
    if (finished) return
    finished = true
    cleanup()
    fn()
  }

  /** 每来一个事件就重置空闲计时；静默超过阈值才报超时。 */
  const arm = () => {
    if (finished) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      settle(() => callbacks.onError('timeout'))
    }, STREAM_TIMEOUT_MS)
  }

  /** 正在拼装的工具调用，按本次步骤内的 index 归并。 */
  const drafts = new Map<number, ToolCallDraft>()

  const register = async () => {
    unlisteners.push(await listen<ChunkPayload>(EVT_CHUNK, (e) => {
      if (e.payload.request_id !== requestId) return
      arm()
      callbacks.onChunk(e.payload.chunk)
    }))
    unlisteners.push(await listen<ChunkPayload>(EVT_THINKING, (e) => {
      if (e.payload.request_id !== requestId || !callbacks.onThinking) return
      arm()
      callbacks.onThinking(e.payload.chunk)
    }))
    unlisteners.push(await listen<ToolStartPayload>(EVT_TOOL_START, (e) => {
      if (e.payload.request_id !== requestId) return
      arm()
      const draft = drafts.get(e.payload.index) ?? {
        index: e.payload.index,
        callId: '',
        name: '',
        arguments: '',
      }
      if (e.payload.call_id) draft.callId = e.payload.call_id
      if (e.payload.name) draft.name = e.payload.name
      drafts.set(e.payload.index, draft)
      callbacks.onToolStart?.({ ...draft })
    }))
    unlisteners.push(await listen<ToolArgsPayload>(EVT_TOOL_ARGS, (e) => {
      if (e.payload.request_id !== requestId) return
      arm()
      const draft = drafts.get(e.payload.index) ?? {
        index: e.payload.index,
        callId: '',
        name: '',
        arguments: '',
      }
      draft.arguments += e.payload.delta
      drafts.set(e.payload.index, draft)
      callbacks.onToolArgs?.(e.payload.index, e.payload.delta)
    }))
    unlisteners.push(await listen<StepDonePayload>(EVT_STEP_DONE, (e) => {
      if (e.payload.request_id !== requestId) return
      settle(() =>
        callbacks.onStep(
          { ...e.payload.step, usage: e.payload.usage },
          e.payload.full_thinking ?? '',
        ),
      )
    }))
    unlisteners.push(await listen<ErrorPayload>(EVT_ERROR, (e) => {
      if (e.payload.request_id !== requestId) return
      settle(() => callbacks.onError(e.payload.error))
    }))
  }

  const handle: AIStepHandle = {
    requestId,
    cancel: () => {
      invokeTauriOrThrow('ai_cancel', { requestId }).catch(() => {})
    },
    dispose: () => settle(() => {}),
  }

  try {
    await register()
  } catch (e) {
    settle(() => callbacks.onError(e instanceof Error ? e.message : String(e)))
    return handle
  }

  // 事件系统异常时的兜底：从发出请求起，静默超过阈值才报超时。
  arm()

  try {
    await invokeTauriOrThrow('ai_step', {
      request: {
        provider: req.provider,
        api_format: req.apiFormat ?? null,
        model: req.model,
        base_url: req.baseUrl ?? null,
        request_id: requestId,
        turns: req.turns,
        tools: req.tools ?? [],
        system: req.system ?? null,
        server_tools: req.serverTools ?? [],
        extra_body: req.extraBody ?? null,
      },
    })
  } catch (e) {
    settle(() => callbacks.onError(e instanceof Error ? e.message : String(e)))
  }

  return handle
}

/** 一次只要最终文本的补全：`turns` 进，文本出。
 *
 *  内联 AI（选区改写、生成）用它 —— 工具传空数组，与改造前的
 *  `ai_chat` 行为一致。 */
export async function runTextCompletion(
  req: Omit<AIStepRequest, 'tools'>,
  callbacks: {
    onChunk?: (text: string) => void
    onThinking?: (text: string) => void
    onDone: (fullText: string) => void
    onError: (message: string) => void
  },
): Promise<AIStepHandle> {
  let text = ''
  return startAIStep(
    { ...req, tools: [] },
    {
      onChunk: (chunk) => {
        text += chunk
        callbacks.onChunk?.(chunk)
      },
      onThinking: callbacks.onThinking,
      onStep: (step) => {
        // 没有工具时后端只会给 done；拿到工具调用说明不该发生，
        // 但也不能吞掉已经流出来的文本。
        callbacks.onDone(step.kind === 'done' ? step.text : text)
      },
      onError: callbacks.onError,
    },
  )
}

/** 旧式的 system/user/assistant 消息数组拆成 `ai_step` 要的
 *  `system` + `turns` —— 实现与测试在 `aiTurns.ts`（不引 Tauri，
 *  可被 `node --test` 直接跑）。 */
