/**
 * 一次对话请求：把循环、工具、传输与提议接到一起。
 *
 * 循环本身在 `loop.ts`，工具在 `tools/`，传输在 `lib/aiStream.ts` ——
 * 这里是唯一把它们串起来的地方，也是唯一知道「历史里要回写提议状态」
 * 的地方。
 */

import { runAgentLoop } from './loop.ts'
import type { AgentTurn, LoopEvent, StepResult } from './types.ts'
import { buildSystemPrompt, MODES, type AgentMode } from './prompt.ts'
import type { DocContext } from './tools/context.ts'
import { executeTool, howToRun, newToolEnv, toolSpecs } from './tools/index.ts'
import type { Proposal } from './tools/edit.ts'
import { pendingFrom, type PendingEdit } from './review/pending-edit.ts'
import { startAIStep, type AIStepHandle, type AIStepRequest } from '../lib/aiStream.ts'

/** 一次请求要什么。 */
export interface ChatRequest {
  /** 供应商信息，与改造前一致。 */
  provider: string
  apiFormat?: string | null
  model: string
  baseUrl?: string | null
  /** 这次请求针对的文档。 */
  document: DocContext
  /** 之前的对话。 */
  history: AgentTurn[]
  /** 用户这句话。 */
  message: string
  mode: AgentMode
  /** 界面语言，告诉模型用哪种语言回应。 */
  uiLanguage: string
  /** 用户的系统提示与技能提示：都影响这次请求的写法，一起进 system。 */
  instructions?: string
}

/** 请求过程中交给 UI 的事件。 */
export type ChatEvent =
  /** 模型的一个文本片段。 */
  | { type: 'text'; text: string }
  /** 模型的思考片段。 */
  | { type: 'thinking'; text: string }
  /** 模型开始调某个工具 —— 界面上显示「正在查阅」。 */
  | { type: 'toolStart'; name: string }
  /** 工具跑完了。 */
  | { type: 'toolResult'; name: string; text: string; refused: boolean }
  /** 有了一条可以给用户看的提议（已定位到文档里）。 */
  | { type: 'proposal'; edit: PendingEdit }
  /** 一次请求结束。 */
  | { type: 'done'; turns: AgentTurn[]; reply: string }
  /** 出错了。 */
  | { type: 'error'; message: string }

/** 一次请求的句柄。 */
export interface ChatHandle {
  cancel: () => void
  dispose: () => void
}

/** 跑一次。`onEvent` 会被调很多次；返回的句柄用来取消。 */
export function runChat(request: ChatRequest, onEvent: (event: ChatEvent) => void): ChatHandle {
  const env = newToolEnv(request.document, MODES[request.mode].canEdit)
  const base = buildSystemPrompt(request.mode, request.document, request.uiLanguage)
  const extra = request.instructions?.trim()
  const system = extra ? `${base}\n\n${extra}` : base
  let cancelled = false
  /** 当前这一步的流：取消时要把它也放掉，否则监听与计时器会留到超时。 */
  let inflight: AIStepHandle | null = null

  const cancelAll = () => {
    cancelled = true
    inflight?.dispose()
    inflight = null
  }

  const loop = runAgentLoop({
    history: request.history,
    userTurn: { kind: 'user', text: request.message },
    maxSteps: 12,
    step: (turns) =>
      oneStep(request, system, turns, env.canEdit, onEvent, () => cancelled, (handle) => {
        inflight = handle
      }),
    executeTool: async (call) => {
      const before = env.proposals.length
      const output = executeTool(env, call)
      onEvent({
        type: 'toolResult',
        name: call.name,
        text: output.text,
        refused: output.refused === true,
      })
      // 这次调用新产出的提议：定位到文档里，交给界面画卡片。
      if (env.proposals.length > before) {
        const fresh = env.proposals.slice(before)
        for (const edit of pendingFromProposals(fresh, request.document.text)) {
          onEvent({ type: 'proposal', edit })
        }
      }
      return output
    },
    howToRun,
    onEvent: (event: LoopEvent) => {
      if (event.type === 'turn' && event.turn.kind === 'toolCall') {
        onEvent({ type: 'toolStart', name: event.turn.name })
      }
    },
    cancelled: () => cancelled,
  })

  void loop
    .then((turns) => {
      if (cancelled) return
      inflight = null
      const reply = [...turns].reverse().find((turn) => turn.kind === 'assistant')
      onEvent({
        type: 'done',
        turns,
        reply: reply?.kind === 'assistant' ? reply.text : '',
      })
    })
    .catch((error: unknown) => {
      if (cancelled) return
      inflight = null
      onEvent({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    })

  return { cancel: cancelAll, dispose: cancelAll }
}

/** 一步：一次 HTTP 请求，把流翻译成 `StepResult` 交给循环。 */
function oneStep(
  request: ChatRequest,
  system: string,
  turns: AgentTurn[],
  canEdit: boolean,
  onEvent: (event: ChatEvent) => void,
  isCancelled: () => boolean,
  track: (handle: AIStepHandle) => void,
): Promise<StepResult> {
  return new Promise<StepResult>((resolve, reject) => {
    if (isCancelled()) {
      reject(new Error('cancelled'))
      return
    }
    const payload: AIStepRequest = {
      provider: request.provider,
      apiFormat: request.apiFormat,
      model: request.model,
      baseUrl: request.baseUrl,
      turns,
      tools: toolSpecs(canEdit),
      system,
    }
    let done = false
    void startAIStep(payload, {
      onChunk: (chunk) => {
        if (isCancelled()) return
        onEvent({ type: 'text', text: chunk })
      },
      onThinking: (chunk) => {
        if (isCancelled()) return
        onEvent({ type: 'thinking', text: chunk })
      },
      onStep: (step) => {
        if (done) return
        done = true
        resolve(step)
      },
      onError: (message) => {
        if (done) return
        done = true
        reject(new Error(message))
      },
    }).then(track)
  })
}

/** 从工具环境里取出这次请求产出的提议，转成待决定项。
 *
 *  文档变了会导致定位失败 —— 那些提议直接丢掉：模型会在下一轮看到
 *  「块 ID 不存在」，自己重试。 */
export function pendingFromProposals(
  proposals: readonly Proposal[],
  documentText: string,
): PendingEdit[] {
  const edits: PendingEdit[] = []
  for (const proposal of proposals) {
    const edit = pendingFrom(proposal, documentText)
    if (edit) edits.push(edit)
  }
  return edits
}
