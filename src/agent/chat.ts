/**
 * 一次对话请求：把循环、工具、传输与提议接到一起。
 *
 * 循环本身在 `loop.ts`，工具在 `tools/`，传输在 `lib/aiStream.ts` ——
 * 这里是唯一把它们串起来的地方，也是唯一知道「历史里要回写提议状态」
 * 的地方。
 */

import { runAgentLoop } from './loop.ts'
import type { AgentTurn, LoopEvent, ReplyStatus, StepResult, ToolOutput, ToolSpec } from './types.ts'
import { buildBatchUnitPrompt, buildComposePrompt, buildComposeSectionPrompt, buildOutlinePrompt, buildPlanningPrompt, buildSystemPrompt, MODES, type AgentMode } from './prompt.ts'
import { needsPlan } from './planning.ts'
import { capabilityProblem, contractFromDecision, isOutlineConfirmation, usesDirectChannel, type TaskContract } from './task.ts'
import {
  batchPlanItems,
  cloneBatch,
  detectBatch,
  detectComposeBatch,
  finishedUnits,
  locateBatchUnit,
  nextBatchIndex,
  type BatchState,
} from './batch.ts'
import {
  buildRoutingPrompt,
  parseRouteArguments,
  ROUTE_TOOL,
  routeSpec,
  type RouteClarification,
  type RouteDecision,
  type RouteMode,
} from './route.ts'
import type { DocContext } from './tools/context.ts'
import type { AgentWorkspace } from './tools/workspace.ts'
import { executeTool, howToRun, newToolEnv, toolSpecs } from './tools/index.ts'
import type { FetchedPage, PageFetcher } from './tools/fetch.ts'
import { nextPlanItem, planUnfinished, type PlanItem } from './tools/plan.ts'
import { IdStripper, stripBlockIds } from './writeSink.ts'
import { normalizeTextToolCalls } from './textToolCalls.ts'
import type { Finding } from './findings.ts'
import { noThinkingFor } from '../lib/providerBody.ts'
import { proposeEdits, type Proposal } from './tools/edit.ts'
import { pendingFrom, type PendingEdit } from './review/pending-edit.ts'
import { fitHistory, promptUnits, roomOfWindow, windowFor } from './room.ts'
import {
  metricsOf,
  newTrace,
  promptChars,
  pushStep,
  toolTarget,
  type TraceMetrics,
  type TracePhase,
  type TraceTool,
} from './trace.ts'
import type { AIStepHandle, AIStepRequest } from '../lib/aiStream.ts'

/** 一次请求要什么。 */
export interface ChatRequest {
  /** 供应商信息，与改造前一致。 */
  provider: string
  apiFormat?: string | null
  model: string
  baseUrl?: string | null
  /** 这次请求针对的文档。 */
  document: DocContext
  /** 已打开文档 / 新建文档的工作区能力（工具 list_documents 等用）。 */
  workspace?: AgentWorkspace
  /** 之前的对话。 */
  history: AgentTurn[]
  /** 用户这句话。 */
  message: string
  mode: AgentMode
  /** 界面语言，告诉模型用哪种语言回应。 */
  uiLanguage: string
  /** 用户的系统提示与技能提示：都影响这次请求的写法，一起进 system。 */
  instructions?: string
  /** 先用一次路由判断再开始（应用里开着；测试默认关）。 */
  router?: boolean
  /** 供应商原生的服务端工具（联网搜索等），原样并入 `tools`。 */
  serverTools?: unknown[]
  /** 供应商原生的顶层字段（`enable_search` / `web_search_options`）。 */
  extraBody?: Record<string, unknown>
  /** 一次模型步骤的传输实现。
   *
   *  默认走 `ai_step`（Tauri）。测试里换成一个假的，就能在没有网络、
   *  没有 Tauri 的环境里验证循环、取消与提议事件。 */
  transport?: StepTransport
  /** 抓网页的实现。默认走 Tauri；测试里注入假的。 */
  fetcher?: PageFetcher
  /** 继续/重试一个被停止或失败的批量任务（结构化批量专用）。 */
  batchResume?: { state: BatchState; contract: TaskContract }
  /** 用户确认了提纲：按提纲逐节写入文档（每节一次调用，可停止/继续）。 */
  outline?: { text: string; request: string }
  /** 上一条助手消息是待确认的提纲（用户可能用自然语言确认，由路由模型判断）。 */
  outlineContext?: { text: string; request: string }
  /** 用户点击了澄清选项：直接采用该选项携带的任务约定，不再重新路由。 */
  forcedRoute?: RouteDecision
}

/** 一次模型步骤的传输：给定请求，把流翻译成一个 `StepResult`。
 *
 *  `track` 用来把句柄交给调用方，取消时才能把底层流也停掉。 */
export type StepTransport = (
  request: AIStepRequest,
  callbacks: {
    onChunk: (text: string) => void
    onThinking: (text: string) => void
    /** 某个工具调用开了头（有名字）。 */
    onToolStart: (index: number, name: string) => void
    /** 某个工具调用的参数又来了一段。 */
    onToolArgs: (index: number, delta: string) => void
    onStep: (step: StepResult) => void
    onError: (message: string) => void
  },
) => AIStepHandle

/** 请求过程中交给 UI 的事件。 */
export type ChatEvent =
  /** 模型的一个文本片段（普通补全）。 */
  | { type: 'text'; text: string }
  /** agent 一步里写出的正文片段：归到那一步，不并进最终回复。 */
  | { type: 'stepText'; text: string }
  /** 模型的思考片段。 */
  | { type: 'thinking'; text: string }
  /** 模型开始调某个工具 —— 界面上显示「正在查阅」。 */
  | { type: 'toolStart'; index: number; name: string }
  /** 走到第几步了（一共几步）。界面据此说「还在跑，第 2 步」。 */
  | { type: 'step'; index: number; max: number }
  /** 某个工具被拒绝了：界面把原因说出来，别让人以为卡住。 */
  | { type: 'refused'; name: string; text: string }
  /** 正在写的那次工具调用又长了一些：给界面一个进度，别让人觉得卡住。 */
  | { type: 'toolProgress'; index: number; name: string; characters: number }
  /** 工具跑完了。 */
  | { type: 'toolResult'; name: string; text: string; refused: boolean }
  /** 计划变了：界面据此逐项打勾，并知道还有几步没做。 */
  | { type: 'plan'; steps: PlanItem[] }
  /** 路由步的判断：直接做、要计划、快速计划。 */
  | { type: 'route'; mode: RouteMode; reason: string }
  /** 有了一条可以给用户看的提议（已定位到文档里）。 */
  | { type: 'proposal'; edit: PendingEdit }
  /** 对话太长，最早的几条没有发给模型：它看不到那部分了。 */
  | { type: 'forgot'; dropped: number }
  /** 这次请求的测量结果：步数、思考字数、重复读取、被拒次数。 */
  | { type: 'trace'; metrics: TraceMetrics }
  /** 任务约定：做什么、落在哪、何时生效。 */
  | { type: 'contract'; contract: TaskContract }
  /** 生成内容的一段：任务约定是「直接写入」时，追加到文档。 */
  | { type: 'write'; text: string }
  /** 批量执行状态：单元列表、当前单元、真实进度。 */
  | { type: 'batch'; state: BatchState }
  /** 逐节写作：这一节写完，关闭当前写入组，下一节另起一次。 */
  | { type: 'writeBreak' }
  /** 逐节写作停止/失败：撤回半截当前节（已完成的前面各节保留）。 */
  | { type: 'writeRollback' }
  /** 核查结论有变化：界面据此列出「已确认 / 有矛盾 / 无法证实」。 */
  | { type: 'findings'; findings: Finding[] }
  /** 一次请求结束。`outline` 表示这条回复是待确认的提纲（不写入文档）；
   *  `clarify` 表示需求不够清楚，先请用户确认（带可点击选项）。 */
  | {
      type: 'done'
      turns: AgentTurn[]
      reply: string
      status?: ReplyStatus
      outline?: boolean
      clarify?: RouteClarification
    }
  /** 出错了。 */
  | { type: 'error'; message: string; status?: ReplyStatus }

/** 一次请求的句柄。 */
export interface ChatHandle {
  cancel: () => void
  dispose: () => void
}

/** 一次请求最多跑多久。20 步 × 单步 1 分钟左右，10 分钟对长任务太紧：
 *  LongCat / MiMo 这类推理模型一步就要几十秒，核查类任务经常跑到第 10 步
 *  就被掐断，用户看到的是「没做完就停了」。放宽到 20 分钟，由 MAX_STEPS
 *  和窗口守卫控制成本；用户随时可以手动停止。 */
const REQUEST_DEADLINE_MS = 20 * 60_000

/** 上下文到顶时的收尾提示：不再读、不再查，把已有结果交出来。 */
const DELIVER_NOW =
  "[The conversation reached the model's context limit. Stop reading, searching and fetching now. Give your final reply with what is done, what is still open, and propose any edits you already have.]"

/** 把提示追加在对话末尾，而不是改 system。
 *
 *  追加到最后一条 toolResult（或用户话）后面：前面的 prompt 逐字不变，
 *  前缀缓存仍然命中；只有这条之后的部分按原价计费。 */
function withTailNote(turns: readonly AgentTurn[], note: string): AgentTurn[] {
  if (note.trim() === '') return [...turns]
  const next = [...turns]
  const last = next[next.length - 1]
  if (!last) return [{ kind: 'user', text: note }]
  if (last.kind === 'toolResult') {
    next[next.length - 1] = { ...last, output: `${last.output}\n\n${note}` }
    return next
  }
  if (last.kind === 'user') {
    next[next.length - 1] = { ...last, text: `${last.text}\n\n${note}` }
    return next
  }
  return [...next, { kind: 'user', text: note }]
}

/** 跑一次。`onEvent` 会被调很多次；返回的句柄用来取消。 */
export function runChat(request: ChatRequest, onEvent: (event: ChatEvent) => void): ChatHandle {
  const env = newToolEnv(request.document, MODES[request.mode].canEdit, request.workspace)
  env.fetcher = request.fetcher ?? defaultPageFetcher
  const room = roomOfWindow(windowFor(request.model))
  // 只有这次真的带上了供应商联网配置，才告诉模型可以联网。
  const webSearch = Boolean(
    (request.serverTools?.length ?? 0) > 0 ||
      request.extraBody?.enable_search ||
      request.extraBody?.web_search_options,
  )
  const base = buildSystemPrompt(
    request.mode,
    request.document,
    request.uiLanguage,
    room.document,
    webSearch,
  )
  const extra = request.instructions?.trim()
  let system = extra ? `${base}\n\n${extra}` : base
  const fitted = fitHistory(request.history, room.history)
  /** 这次请求的测量记录：哪一步慢、想了多少、重复读了什么。 */
  const trace = newTrace(Date.now())
  /** 当前这一步的计数，随 `step()` 重置。 */
  let thinkingThisStep = 0
  let outputThisStep = 0
  let toolsThisStep: TraceTool[] = []
  /** 所有事件都从这里走：测量顺手记下流过去的思考与正文。 */
  const emit = (event: ChatEvent) => {
    if (event.type === 'thinking') thinkingThisStep += event.text.length
    else if (event.type === 'stepText' || event.type === 'text' || event.type === 'write') {
      outputThisStep += event.text.length
    }
    onEvent(event)
  }
  let cancelled = false
  /** 这次请求是否已经报过收尾（done / error）。 */
  let settled = false
  /** 当前这一步的流：取消时要把它也放掉，否则监听与计时器会留到超时。 */
  let inflight: AIStepHandle | null = null
  /** 批量任务在取消/超时前把当前单元标成停止（在 settle 之前调用）。 */
  let batchCancel: (() => void) | null = null

  /** 整体时限：清掉它的地方只有 settle。 */
  const deadline = setTimeout(() => {
    if (settled) return
    cancelled = true
    inflight?.dispose()
    inflight = null
    batchCancel?.()
    settle({ type: 'error', message: 'timeout after 20 minutes', status: 'timeout' })
  }, REQUEST_DEADLINE_MS)

  /** 报一次收尾，且只报一次。 */
  const settle = (event: Extract<ChatEvent, { type: 'done' | 'error' }>) => {
    if (settled) return
    settled = true
    inflight = null
    clearTimeout(deadline)
    // 先交测量再交收尾：面板拿到 done 时诊断已经可以显示。
    emit({ type: 'trace', metrics: metricsOf(trace, Date.now()) })
    emit(event)
  }

  const cancelAll = () => {
    if (cancelled) return
    cancelled = true
    inflight?.dispose()
    inflight = null
    batchCancel?.()
    // **必须**报一次收尾：面板靠 done/error 清掉「停止」按钮。
    // 之前这里只置了标志，面板永远等不到收尾，按钮一直是「停止」。
    settle({ type: 'error', message: 'cancelled', status: 'stopped' })
  }

  /** 单步直出：一次模型调用，流式到它该去的位置（气泡或文档）。 */
  const runDirect = (task: TaskContract) => {
    const userTurn: AgentTurn = { kind: 'user', text: request.message }
    const sent = [...fitted.history, userTurn]
    const direct = task.style === 'direct'
    const baseSystem = direct
      ? buildComposePrompt(request.document, request.uiLanguage, room.document)
      : buildSystemPrompt('ask', request.document, request.uiLanguage, room.document, webSearch)
    const directSystem = extra ? `${baseSystem}\n\n${extra}` : baseSystem
    const started = Date.now()
    const requestChars = promptChars(directSystem, sent)
    thinkingThisStep = 0
    outputThisStep = 0
    toolsThisStep = []
    const stripper = direct ? new IdStripper() : null
    /** 直写时去掉行首块编号后再发给界面；编号可能被切在两个 chunk 之间。 */
    const directEmit = (event: ChatEvent) => {
      if (direct && stripper && event.type === 'write') {
        const clean = stripper.push(event.text)
        if (clean !== '') emit({ type: 'write', text: clean })
        return
      }
      emit(event)
    }
    const directStep = oneStep(
      request,
      {
        system: directSystem,
        turns: sent,
        canEdit: false,
        tools: [],
        serverTools: direct ? [] : request.serverTools,
        extraBody: direct ? undefined : request.extraBody,
        textEvent: direct ? 'write' : 'text',
      },
      directEmit,
      () => cancelled,
      (handle) => {
        inflight = handle
      },
    )
    void directStep.then(
      (result) => {
        if (cancelled) return
        pushStep(trace, {
          index: 1,
          phase: 'step',
          promptChars: requestChars,
          thinkingChars: thinkingThisStep,
          outputChars: outputThisStep,
          outcome: result.kind === 'done' ? 'done' : 'toolCalls',
          tools: [],
          ms: Date.now() - started,
          usage: result.usage,
        })
        if (result.kind !== 'done') {
          settle({
            type: 'error',
            message: 'The model tried to call a tool in a direct request.',
            status: 'error',
          })
          return
        }
        const reply = result.text
        if (direct) {
          // 流式阶段没有 chunk（非流式供应商/测试）时补发一次，保证文档能收到。
          if (stripper) {
            if (outputThisStep === 0 && reply !== '') {
              const clean = stripper.push(reply)
              if (clean !== '') emit({ type: 'write', text: clean })
            }
            const tail = stripper.flush()
            if (tail !== '') emit({ type: 'write', text: tail })
          }
          const marker: AgentTurn = {
            kind: 'assistant',
            text: `[Wrote the requested text into the document (${stripBlockIds(reply).length} characters).]`,
          }
          settle({ type: 'done', turns: [userTurn, marker], reply: '', status: 'done' })
        } else {
          if (outputThisStep === 0 && reply !== '') emit({ type: 'text', text: reply })
          const assistant: AgentTurn = { kind: 'assistant', text: reply }
          settle({ type: 'done', turns: [userTurn, assistant], reply, status: 'done' })
        }
      },
      (error: unknown) => {
        if (cancelled) return
        pushStep(trace, {
          index: 1,
          phase: 'step',
          promptChars: requestChars,
          thinkingChars: thinkingThisStep,
          outputChars: outputThisStep,
          outcome: 'error',
          tools: [],
          ms: Date.now() - started,
        })
        settle({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          status: 'error',
        })
      },
    )
  }

  /** 长篇先给提纲：一次模型调用，提纲流进对话气泡，由用户决定按提纲写还是直接写。 */
  const runOutline = () => {
    const userTurn: AgentTurn = { kind: 'user', text: request.message }
    const sent = [...fitted.history, userTurn]
    const baseSystem = buildOutlinePrompt(request.document, request.uiLanguage, room.document)
    const outlineSystem = extra ? `${baseSystem}\n\n${extra}` : baseSystem
    const started = Date.now()
    const requestChars = promptChars(outlineSystem, sent)
    thinkingThisStep = 0
    outputThisStep = 0
    toolsThisStep = []
    const step = oneStep(
      request,
      {
        system: outlineSystem,
        turns: sent,
        canEdit: false,
        tools: [],
        serverTools: [],
        textEvent: 'text',
      },
      emit,
      () => cancelled,
      (handle) => {
        inflight = handle
      },
    )
    void step.then(
      (result) => {
        if (cancelled) return
        pushStep(trace, {
          index: 1,
          phase: 'step',
          promptChars: requestChars,
          thinkingChars: thinkingThisStep,
          outputChars: outputThisStep,
          outcome: result.kind === 'done' ? 'done' : 'toolCalls',
          tools: [],
          ms: Date.now() - started,
          usage: result.usage,
        })
        if (result.kind !== 'done') {
          settle({
            type: 'error',
            message: 'The model tried to call a tool while drafting an outline.',
            status: 'error',
          })
          return
        }
        const reply = result.text
        if (outputThisStep === 0 && reply !== '') emit({ type: 'text', text: reply })
        const assistant: AgentTurn = { kind: 'assistant', text: reply }
        settle({ type: 'done', turns: [userTurn, assistant], reply, status: 'done', outline: true })
      },
      (error: unknown) => {
        if (cancelled) return
        pushStep(trace, {
          index: 1,
          phase: 'step',
          promptChars: requestChars,
          thinkingChars: thinkingThisStep,
          outputChars: outputThisStep,
          outcome: 'error',
          tools: [],
          ms: Date.now() - started,
        })
        settle({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          status: 'error',
        })
      },
    )
  }

  /** 结构化批量：程序按节生成单元，逐单元调用模型、提交、更新真实进度。 */
  const runBatch = (initial: BatchState) => {
    const compose = initial.op === 'compose'
    const userOrigin: AgentTurn = { kind: 'user', text: request.message }
    let state: BatchState = {
      ...cloneBatch(initial),
      status: 'running',
      current: -1,
      currentChars: 0,
      error: undefined,
    }
    // 继续/重试：把上次没完成的单元（stopped/failed/running）重置为 pending。
    state.units = state.units.map((unit) =>
      unit.status === 'pending' ||
      unit.status === 'done' ||
      unit.status === 'awaiting_review'
        ? unit
        : { ...unit, status: 'pending', note: undefined },
    )
    const announceBatch = () => emit({ type: 'batch', state: cloneBatch(state) })
    const announcePlan = () => emit({ type: 'plan', steps: batchPlanItems(state) })
    const doneMarker = (): AgentTurn => ({
      kind: 'assistant',
      text: compose
        ? `[Wrote ${finishedUnits(state)} sections into the document.]`
        : `[Revised ${finishedUnits(state)} sections; changes are pending review in the document.]`,
    })

    batchCancel = () => {
      if (state.status !== 'running') return
      const current = state.units[state.current]
      if (current && current.status === 'running') {
        state.units[state.current] = { ...current, status: 'stopped' }
      }
      if (compose) emit({ type: 'writeRollback' })
      state.status = 'stopped'
      state.currentChars = 0
      announceBatch()
      announcePlan()
    }

    announceBatch()
    announcePlan()

    let index = nextBatchIndex(state)
    if (index < 0) {
      state.status = 'done'
      state.current = -1
      state.currentChars = 0
      batchCancel = null
      announceBatch()
      announcePlan()
      settle({ type: 'done', turns: [userOrigin, doneMarker()], reply: '', status: 'done' })
      return
    }

    const fail = (message: string) => {
      const current = state.units[index]
      if (current) {
        state.units[index] = { ...current, status: 'failed', note: message }
      }
      if (compose) emit({ type: 'writeRollback' })
      state.status = 'failed'
      state.error = message
      state.current = index
      state.currentChars = 0
      batchCancel = null
      announceBatch()
      announcePlan()
      settle({ type: 'error', message, status: 'error' })
    }

    void (async () => {
      while (index >= 0 && index < state.units.length) {
        if (cancelled) return
        const unit = state.units[index]
        state.units[index] = { ...unit, status: 'running' }
        state.current = index
        state.currentChars = 0
        announceBatch()
        announcePlan()

        if (compose) {
          const composePrompt = buildComposeSectionPrompt({
            documentTitle: state.documentTitle,
            outline: state.outline ?? '',
            request: state.instruction,
            title: unit.title,
            heading: unit.heading,
            brief: unit.brief,
            firstSection: index === 0,
            uiLanguage: request.uiLanguage,
          })
          const unitTurn: AgentTurn = { kind: 'user', text: composePrompt.user }
          const started = Date.now()
          const requestChars = promptChars(composePrompt.system, [unitTurn])
          const stripper = new IdStripper()
          let streamed = ''
          let result: StepResult
          const appendText = (text: string) => {
            if (text === '') return
            streamed += text
            state.currentChars = streamed.length
            emit({ type: 'write', text })
            announceBatch()
          }
          try {
            result = await oneStep(
              request,
              {
                system: composePrompt.system,
                turns: [unitTurn],
                canEdit: false,
                tools: [],
                serverTools: [],
                suppressText: true,
                suppressThinking: true,
                onChunk: (chunk) => {
                  if (cancelled) return
                  const clean = stripper.push(chunk)
                  if (clean !== '') appendText(clean)
                },
              },
              emit,
              () => cancelled,
              (handle) => {
                inflight = handle
              },
            )
          } catch (error) {
            if (cancelled) return
            pushStep(trace, {
              index: index + 1,
              phase: 'step',
              promptChars: requestChars,
              thinkingChars: 0,
              outputChars: streamed.length,
              outcome: 'error',
              tools: [],
              ms: Date.now() - started,
            })
            fail(error instanceof Error ? error.message : String(error))
            return
          }
          if (cancelled) return
          pushStep(trace, {
            index: index + 1,
            phase: 'step',
            promptChars: requestChars,
            thinkingChars: 0,
            outputChars: streamed.length,
            outcome: result.kind === 'done' ? 'done' : 'toolCalls',
            tools: [],
            ms: Date.now() - started,
            usage: result.usage,
          })
          if (result.kind !== 'done') {
            fail('The model did not return the section text.')
            return
          }
          const tail = stripper.flush()
          if (tail !== '') appendText(tail)
          if (streamed === '') {
            const clean = stripBlockIds(result.text)
            if (clean !== '') appendText(clean)
          }
          if (streamed.trim() === '') {
            fail('The model returned an empty section.')
            return
          }
          // 每节之间留一个空行；也保证下一节新开写入组时不再多插分隔。
          if (!streamed.endsWith('\n\n')) {
            appendText(streamed.endsWith('\n') ? '\n' : '\n\n')
          }
          state.units[index] = { ...state.units[index], status: 'done', note: undefined }
          // 每节一个撤销组：上一节保持完成，停止时只撤回当前节。
          emit({ type: 'writeBreak' })
          index = nextBatchIndex(state)
          state.current = index
          state.currentChars = 0
          announceBatch()
          announcePlan()
          continue
        }

        const section = locateBatchUnit(request.document, unit)
        if (!section) {
          fail(`Could not find section "${unit.title}" in the document.`)
          return
        }
        const { system, user } = buildBatchUnitPrompt({
          op: state.op === 'compose' ? 'rewrite' : state.op,
          instruction: state.instruction,
          title: section.title,
          markdown: section.markdown,
          uiLanguage: request.uiLanguage,
        })
        const unitTurn: AgentTurn = { kind: 'user', text: user }
        const started = Date.now()
        const requestChars = promptChars(system, [unitTurn])
        let chars = 0
        let result: StepResult
        try {
          result = await oneStep(
            request,
            {
              system,
              turns: [unitTurn],
              canEdit: false,
              tools: [],
              suppressText: true,
              suppressThinking: true,
              onChunk: (chunk) => {
                if (cancelled) return
                chars += chunk.length
                state.currentChars = chars
                // 长文本生成时让界面看到字数在涨；不必每个字符都触发计划更新。
                announceBatch()
              },
            },
            emit,
            () => cancelled,
            (handle) => {
              inflight = handle
            },
          )
        } catch (error) {
          if (cancelled) return
          pushStep(trace, {
            index: index + 1,
            phase: 'step',
            promptChars: requestChars,
            thinkingChars: 0,
            outputChars: chars,
            outcome: 'error',
            tools: [],
            ms: Date.now() - started,
          })
          fail(error instanceof Error ? error.message : String(error))
          return
        }
        if (cancelled) return
        pushStep(trace, {
          index: index + 1,
          phase: 'step',
          promptChars: requestChars,
          thinkingChars: 0,
          outputChars: chars,
          outcome: result.kind === 'done' ? 'done' : 'toolCalls',
          tools: [],
          ms: Date.now() - started,
          usage: result.usage,
        })
        if (result.kind !== 'done') {
          fail('The model did not return the revised section.')
          return
        }
        const revised = stripBlockIds(result.text).trim()
        if (revised === '') {
          fail('The model returned an empty section.')
          return
        }
        if (revised === section.markdown.trim()) {
          state.units[index] = {
            ...state.units[index],
            status: 'done',
            note: 'No changes needed.',
          }
          index = nextBatchIndex(state)
          announceBatch()
          announcePlan()
          continue
        }
        const firstBlock = request.document.blocks[section.from].id
        const lastBlock = request.document.blocks[section.to].id
        const args = {
          edits: [
            {
              action: 'replace',
              block: firstBlock,
              ...(section.to > section.from ? { last_block: lastBlock } : {}),
              text: revised,
              reason: state.instruction.slice(0, 160),
            },
          ],
        }
        const batch = proposeEdits(
          request.document,
          JSON.stringify(args),
          env.ledger,
          `${state.id}:${unit.id}`,
        )
        if ('error' in batch) {
          fail(batch.error)
          return
        }
        const pending = batch.proposals.flatMap((proposal) =>
          pendingFromProposals([proposal], request.document.text),
        )
        if (pending.length === 0) {
          fail(`Could not locate section "${unit.title}" in the document.`)
          return
        }
        state.units[index] = { ...state.units[index], status: 'awaiting_review' }
        for (const edit of pending) emit({ type: 'proposal', edit })
        index = nextBatchIndex(state)
        state.current = index
        state.currentChars = 0
        announceBatch()
        announcePlan()
      }
      if (cancelled) return
      state.status = 'done'
      state.current = -1
      state.currentChars = 0
      batchCancel = null
      announceBatch()
      announcePlan()
      settle({ type: 'done', turns: [userOrigin, doneMarker()], reply: '', status: 'done' })
    })()
  }

  // 计划可能有多步：每个步骤一次 update_plan + 读/改的往返，12 步不够
  // 走完 5-6 项。整体时限 20 分钟，防止真的跑飞。
  const MAX_STEPS = 20
  /** 走到第几步了：界面用它告诉用户「还在跑，第 2 步」。 */
  let stepIndex = 0
  /** 先用一次路由判断，再决定「直接做 / 计划 / 快速计划」。 */
  const useRouter = request.router === true
  let routed = !useRouter
  let routeMode: RouteMode = 'direct'
  /** 不走路由时退回关键词判断；走路由时等 route 决定。 */
  let planGate = !useRouter && needsPlan(request.message)
  /** 计划可以快速出：计划步关掉思考（支持的厂商）。 */
  let planningFast = false
  /** 当前这一步开始时是否还在「只能计划」的门里。 */
  let gatedThisStep = false
  /** 当前这一步已经提交了几条 propose_edit：多步计划里一步只做一件事。 */
  let proposedThisStep = 0
  /** 上下文接近模型窗口：这一步起只交付，不再给工具。 */
  let forceDeliver = false

  /** 路由步：一次独立的小模型调用，判断任务约定与执行方式。 */
  const runRoute = async (): Promise<RouteDecision | null> => {
    stepIndex++
    thinkingThisStep = 0
    outputThisStep = 0
    toolsThisStep = []
    const turns: AgentTurn[] = [...fitted.history, { kind: 'user', text: request.message }]
    const availableTools = toolSpecs(request.mode === 'edit', {
      directWrite: request.mode === 'edit',
      workspace: Boolean(request.workspace),
    }).map((spec) => spec.name)
    const systemForStep = buildRoutingPrompt(request.document, {
      canEdit: request.mode === 'edit',
      uiLanguage: request.uiLanguage,
      tools: availableTools,
      documents: request.workspace?.listDocuments() ?? [],
    })
    const startedAt = Date.now()
    const requestChars = promptChars(systemForStep, turns)
    emit({ type: 'step', index: stepIndex, max: MAX_STEPS })
    try {
      const result = await oneStep(
        request,
        {
          system: systemForStep,
          turns,
          canEdit: false,
          suppressText: true,
          tools: [routeSpec()],
          serverTools: [],
          extraBody: noThinkingFor(request.provider) ?? undefined,
        },
        emit,
        () => cancelled,
        (handle) => {
          inflight = handle
        },
      )
      pushStep(trace, {
        index: stepIndex,
        phase: 'route',
        promptChars: requestChars,
        thinkingChars: thinkingThisStep,
        outputChars: outputThisStep,
        outcome: result.kind === 'done' ? 'done' : 'toolCalls',
        tools: toolsThisStep,
        ms: Date.now() - startedAt,
        usage: result.usage,
      })
      if (result.kind !== 'toolCalls') return null
      const call = result.turns.find(
        (turn) => turn.kind === 'toolCall' && turn.name === ROUTE_TOOL,
      )
      return call && call.kind === 'toolCall' ? parseRouteArguments(call.arguments) : null
    } catch (error) {
      pushStep(trace, {
        index: stepIndex,
        phase: 'route',
        promptChars: requestChars,
        thinkingChars: thinkingThisStep,
        outputChars: outputThisStep,
        outcome: 'error',
        tools: toolsThisStep,
        ms: Date.now() - startedAt,
      })
      throw error
    }
  }

  /** 路由完成后按任务约定分流。 */
  const start = async () => {
    let contract: TaskContract
    let outlineBatch: BatchState | null = null
    if (request.batchResume) {
      contract = request.batchResume.contract
    } else {
      const explicitOutline = Boolean(request.outline && request.mode === 'edit')
      let decision: RouteDecision | null = null
      if (request.forcedRoute) {
        // 用户点了澄清选项：采用选项携带的任务约定与工具配置，不再让模型重新猜。
        decision = request.forcedRoute
        routeMode = decision.mode
        routed = true
        planGate = routeMode !== 'direct'
        planningFast = routeMode === 'plan_fast'
        emit({ type: 'route', mode: routeMode, reason: decision.reason })
      } else if (useRouter && !explicitOutline) {
        decision = await runRoute()
        if (cancelled) return
        routeMode = decision?.mode ?? (needsPlan(request.message) ? 'plan' : 'direct')
        routed = true
        planGate = routeMode !== 'direct'
        planningFast = routeMode === 'plan_fast'
        emit({ type: 'route', mode: routeMode, reason: decision?.reason ?? '' })
        // 需求不够清楚：先问清楚再执行，不进入任何写入/工具通道。
        if (decision?.clarify) {
          const userTurn: AgentTurn = { kind: 'user', text: request.message }
          const assistant: AgentTurn = { kind: 'assistant', text: decision.clarify.question }
          settle({
            type: 'done',
            turns: [userTurn, assistant],
            reply: decision.clarify.question,
            status: 'done',
            clarify: decision.clarify,
          })
          return
        }
      }
      contract = contractFromDecision(decision, {
        message: request.message,
        mode: request.mode,
        document: request.document,
      })
      // 只有没拿到模型约定（未开路由/路由无效）时才用关键词兜底。
      if (
        !decision?.contract &&
        contract.kind === 'compose' &&
        contract.outlineFirst &&
        isOutlineConfirmation(request.message)
      ) {
        contract = { ...contract, scale: 'single', outlineFirst: false, reason: 'outline confirmed' }
      }
      // 用户点「按提纲写」：按已确认的提纲逐节生成，不再取决于模型把这句话
      // 判成一次性写作还是别的；只读模式仍然不能写文档。
      // 用户也可以在历史里有提纲时直接打字确认（如「确认」「按这个写」）：
      // 由路由模型用 use_outline 判定，避免被误当成普通对话回答。
      const confirmedTypedOutline =
        request.mode === 'edit' &&
        request.outlineContext &&
        (decision?.useOutline === true || isOutlineConfirmation(request.message))
      const outlineSource =
        request.mode === 'edit'
          ? request.outline ?? (confirmedTypedOutline ? request.outlineContext : null)
          : null
      if (outlineSource) {
        outlineBatch = detectComposeBatch(
          outlineSource.text,
          outlineSource.request || request.message,
        )
        if (outlineBatch) {
          const emptyDocument =
            request.document.blocks.length === 0 || request.document.text.trim() === ''
          contract = {
            ...contract,
            kind: 'compose',
            style: 'direct',
            target: contract.target === 'new_document'
              ? 'new_document'
              : emptyDocument
                ? 'document'
                : 'end',
            scale: 'multi',
            outlineFirst: false,
            reason: 'confirmed outline sections',
          }
        }
      }
    }
    emit({ type: 'contract', contract })
    // 执行阶段的 system 要带上最终任务约定：写哪里、走修订还是直接写入。
    // 路由步之前不知道 contract，所以在这里重建一次（只用于后面的循环步骤）。
    const contractedBase = buildSystemPrompt(
      request.mode,
      request.document,
      request.uiLanguage,
      room.document,
      webSearch,
      contract,
    )
    system = extra ? `${contractedBase}\n\n${extra}` : contractedBase
    env.taskTarget = contract.target
    env.defaultWritePosition = contract.target === 'end' || contract.target === 'new_document' ? 'end' : 'cursor'

    // 历史超预算时丢掉最早的几条：模型看不到那部分了，告诉界面一声。
    if (fitted.dropped > 0) emit({ type: 'forgot', dropped: fitted.dropped })

    // 继续/重试一个批量任务：沿用原单元列表，从第一个未完成的单元开始。
    if (request.batchResume) {
      runBatch(request.batchResume.state)
      return
    }

    if (outlineBatch) {
      runBatch(outlineBatch)
      return
    }

    // 能力边界：一次运行做不完的超长请求，在调用模型之前就说明并给选项。
    if (request.mode === 'edit' && contract.kind === 'compose') {
      const problem = capabilityProblem(request.message)
      if (problem) {
        settle({ type: 'error', message: problem, status: 'error' })
        return
      }
    }

    // 结构化批量：按章节/段落逐单元处理，单元级提交与真实进度。
    const batch = detectBatch(contract, request.message, request.document)
    if (batch) {
      runBatch(batch)
      return
    }

    // 长篇先给提纲：提纲进对话，由用户选择按提纲写 / 修改提纲 / 直接写。
    if (contract.kind === 'compose' && contract.outlineFirst) {
      runOutline()
      return
    }

    // 单步直出：简单问答（流式进气泡）与短文案创作（流式写入文档）。
    // 不经过计划循环，一个模型调用完成，所以不会出现「计划几轮、正文藏着」。
    if (usesDirectChannel(contract)) {
      runDirect(contract)
      return
    }

  const loop = runAgentLoop({
    history: [...fitted.history],
    userTurn: { kind: 'user', text: request.message },
    maxSteps: MAX_STEPS,
    step: (turns) => {
      stepIndex++
      proposedThisStep = 0
      gatedThisStep = planGate
      thinkingThisStep = 0
      outputThisStep = 0
      toolsThisStep = []
      emit({ type: 'step', index: stepIndex, max: MAX_STEPS })

      const routing = !routed
      const planning = !routing && planGate
      const phase: TracePhase = routing ? 'route' : planning ? 'plan' : 'step'

      // 窗口守卫：请求已经接近模型窗口时，只要求交付，不再加工具。
      // 不裁剪历史 —— 裁剪会打碎前缀缓存，也会让模型忘掉刚读到的原文。
      if (!routing && !planning && !forceDeliver) {
        const budget = room.document + room.history
        if (promptUnits(system, turns) > budget) {
          forceDeliver = true
          trace.forced = true
        }
      }

      // 提示只追加在末尾（且只在上下文到顶时用一次），system 全程不变：
      // system 是缓存前缀的开头，每步改它等于每步都从零开始计费。
      const sentTurns = forceDeliver ? withTailNote(turns, DELIVER_NOW) : turns
      const systemForStep = routing
        ? buildRoutingPrompt(request.document)
        : planning
          ? buildPlanningPrompt(request.document)
          : system
      const startedAt = Date.now()
      const requestChars = promptChars(systemForStep, sentTurns)

      const stepRequest = routing
        ? // 第一步只做路由：小提示 + route 工具，不思考，不显示正文。
          oneStep(
            request,
            {
              system: systemForStep,
              turns: sentTurns,
              canEdit: false,
              suppressText: true,
              tools: [routeSpec()],
              serverTools: [],
              extraBody: noThinkingFor(request.provider) ?? undefined,
            },
            emit,
            () => cancelled,
            (handle) => {
              inflight = handle
            },
          )
        : oneStep(
            request,
            {
              system: systemForStep,
              turns: sentTurns,
              canEdit: env.canEdit,
              directWrite: contract.style === 'direct',
              workspace: Boolean(request.workspace),
              allowEdit: contract.style !== 'reply',
              textEvent: contract.style === 'reply' ? 'text' : undefined,
              suppressText: planning,
              planningOnly: planning,
              planningFast: planning && planningFast,
              serverTools: request.serverTools,
              extraBody: request.extraBody,
              tools: forceDeliver ? [] : undefined,
            },
            emit,
            () => cancelled,
            (handle) => {
              inflight = handle
            },
          )

      return stepRequest.then(
        (result) => {
          pushStep(trace, {
            index: stepIndex,
            phase,
            promptChars: requestChars,
            thinkingChars: thinkingThisStep,
            outputChars: outputThisStep,
            outcome: result.kind === 'done' ? 'done' : 'toolCalls',
            tools: toolsThisStep,
            ms: Date.now() - startedAt,
            usage: result.usage,
          })
          return result
        },
        (error: unknown) => {
          pushStep(trace, {
            index: stepIndex,
            phase,
            promptChars: requestChars,
            thinkingChars: thinkingThisStep,
            outputChars: outputThisStep,
            outcome: 'error',
            tools: toolsThisStep,
            ms: Date.now() - startedAt,
          })
          throw error
        },
      )
    },
    executeTool: async (call) => {
      const before = env.proposals.length
      const planBefore = env.plan.revision
      const findingsBefore = env.findings.revision
      const toolStartedAt = Date.now()
      let output: ToolOutput
      if (!routed && call.name === ROUTE_TOOL) {
        const decision = parseRouteArguments(call.arguments)
        routeMode = decision?.mode ?? (needsPlan(request.message) ? 'plan' : 'direct')
        routed = true
        planGate = routeMode !== 'direct'
        planningFast = routeMode === 'plan_fast'
        emit({ type: 'route', mode: routeMode, reason: decision?.reason ?? '' })
        output = { text: `Route: ${routeMode}.`, settled: false }
      } else if (gatedThisStep && call.name !== 'update_plan') {
        output = {
          text:
            'Not run: this request has several parts. Call update_plan first, with one step per part; the work starts in the next step.',
          settled: false,
          refused: true,
        }
      } else if (
        call.name === 'propose_edit' &&
        env.plan.items.length > 1 &&
        proposedThisStep >= 1
      ) {
        output = {
          text:
            'Not run: one plan step at a time. Finish the current step, call update_plan, then propose the next passage.',
          settled: false,
          refused: true,
        }
      } else {
        output = await executeTool(env, call)
      }
      // 测量：这次调用指向哪里、要了多久、回了多少字。
      toolsThisStep.push({
        name: call.name,
        target: toolTarget(call.name, call.arguments),
        argumentsChars: call.arguments.length,
        resultChars: output.text.length,
        refused: output.refused === true,
        ms: Date.now() - toolStartedAt,
      })
      if (call.name === 'propose_edit' && output.refused !== true) proposedThisStep++
      if (call.name === 'update_plan' && env.plan.items.length > 0) planGate = false
      emit({
        type: 'toolResult',
        name: call.name,
        text: output.text,
        refused: output.refused === true,
      })
      // 这一步提了修订：当前计划项标为「待确认」（用户接受/拒绝前不算应用）。
      if (env.proposals.length > before) {
        const current = nextPlanItem(env.plan)
        if (current && !current.awaitingReview) {
          current.awaitingReview = true
          env.plan.revision += 1
        }
      }
      // 计划变了：把最新的完整列表交给界面。
      if (env.plan.revision !== planBefore) {
        emit({ type: 'plan', steps: env.plan.items.map((item) => ({ ...item })) })
      }
      // 核查结论变了：界面列出结果，最终回答不必逐条复述。
      if (env.findings.revision !== findingsBefore) {
        emit({ type: 'findings', findings: env.findings.items.map((item) => ({ ...item })) })
      }
      // 被拒绝时把原因说给用户听：否则他看到的是「跑了很久、什么也没有」。
      if (output.refused === true) emit({ type: 'refused', name: call.name, text: output.text })
      // 这次调用新产出的提议：定位到文档里，交给界面画卡片。
      if (env.proposals.length > before) {
        const fresh = env.proposals.slice(before)
        for (const edit of pendingFromProposals(fresh, env.document.text)) {
          emit({ type: 'proposal', edit })
        }
      }
      return output
    },
    howToRun,
    planRequired: () => !forceDeliver && routed && planGate && env.plan.items.length === 0,
    unfinished: () =>
      !forceDeliver &&
      (planUnfinished(env.plan) || (routed && planGate && env.plan.items.length === 0)),
    onEvent: (event: LoopEvent) => {
      // 工具调用在流式阶段就报过了（见 oneStep 的 onToolStart），
      // 这里再报一次会让轨迹里出现两个同样的工具。
      if (event.type === 'retry') trace.retries++
    },
    cancelled: () => cancelled,
  })

  void loop
    .then((turns) => {
      if (cancelled) return
      const reply = [...turns].reverse().find((turn) => turn.kind === 'assistant')
      settle({
        type: 'done',
        turns,
        reply: reply?.kind === 'assistant' ? reply.text : '',
        status: trace.forced ? 'limited' : 'done',
      })
    })
    .catch((error: unknown) => {
      if (cancelled) return
      settle({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
        status: 'error',
      })
    })
  }

  void start().catch((error: unknown) => {
    if (cancelled) return
    settle({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
      status: 'error',
    })
  })
  return { cancel: cancelAll, dispose: cancelAll }
}

/** 一步请求要带的东西：路由步、计划步、正常步各给各的。 */
interface OneStepOptions {
  system: string
  turns: AgentTurn[]
  canEdit: boolean
  /** 模型写的正文先别显示（计划门 / 路由步）。 */
  suppressText?: boolean
  /** 计划步：只给 update_plan，不带联网。 */
  planningOnly?: boolean
  /** 计划可以快速出：计划步关掉思考（支持的厂商）。 */
  planningFast?: boolean
  /** 直接写入类任务才提供 write_document / create_document。 */
  directWrite?: boolean
  /** 有工作区能力时提供 list_documents。 */
  workspace?: boolean
  /** 回答类任务不提供 propose_edit。 */
  allowEdit?: boolean
  /** 直接指定工具表；不给就用 `toolSpecs(canEdit, options)`。 */
  tools?: ToolSpec[]
  serverTools?: unknown[]
  extraBody?: Record<string, unknown>
  /** 这一步的正文片段发成哪种事件：轨迹（默认）/ 对话气泡 / 直接写入文档。 */
  textEvent?: 'stepText' | 'text' | 'write'
  /** 不把思考内容发给界面（批量单元用）。 */
  suppressThinking?: boolean
  /** 每一步正文片段都先回调（批量执行用来统计字数），不影响事件发送。 */
  onChunk?: (chunk: string) => void
}

/** 一步：一次模型请求，把流翻译成 `StepResult` 交给循环。 */
function oneStep(
  request: ChatRequest,
  options: OneStepOptions,
  onEvent: (event: ChatEvent) => void,
  isCancelled: () => boolean,
  track: (handle: AIStepHandle) => void,
): Promise<StepResult> {
  return new Promise<StepResult>((resolve, reject) => {
    if (isCancelled()) {
      reject(new Error('cancelled'))
      return
    }
    const { system, turns } = options
    const specs = options.tools ?? toolSpecs(options.canEdit, {
      directWrite: options.directWrite,
      workspace: options.workspace,
      allowEdit: options.allowEdit,
    })
    // 计划步只做计划：关掉思考（支持的厂商），也不带联网 —— 先看清要做
    // 哪几件事，别在这一步就去搜资料。
    const extraBody = options.planningOnly
      ? options.planningFast
        ? (noThinkingFor(request.provider) ?? undefined)
        : undefined
      : options.extraBody
    const payload: AIStepRequest = {
      provider: request.provider,
      apiFormat: request.apiFormat,
      model: request.model,
      baseUrl: request.baseUrl,
      turns,
      tools: options.planningOnly
        ? specs.filter((spec) => spec.name === 'update_plan')
        : specs,
      system,
      serverTools: options.planningOnly ? [] : options.serverTools,
      extraBody,
    }
    const transport = request.transport ?? defaultTransport
    let done = false
    /** 这一步里各工具调用的名字（按 index），以及已经收到多少参数。 */
    const names = new Map<number, string>()
    const lengths = new Map<number, number>()
    const handle = transport(payload, {
      onChunk: (chunk) => {
        if (isCancelled()) return
        options.onChunk?.(chunk)
        if (options.suppressText) return
        const kind = options.textEvent ?? 'stepText'
        if (kind === 'text') onEvent({ type: 'text', text: chunk })
        else if (kind === 'write') onEvent({ type: 'write', text: chunk })
        else onEvent({ type: 'stepText', text: chunk })
      },
      onThinking: (chunk) => {
        if (isCancelled() || options.suppressThinking) return
        onEvent({ type: 'thinking', text: chunk })
      },
      onToolStart: (index, name) => {
        if (isCancelled()) return
        names.set(index, name)
        onEvent({ type: 'toolStart', index, name })
      },
      onToolArgs: (index, delta) => {
        if (isCancelled()) return
        const total = (lengths.get(index) ?? 0) + delta.length
        lengths.set(index, total)
        const name = names.get(index)
        // 只报会写内容的工具：读文档的参数就几个字，报进度反而吵。
        if (name === 'propose_edit' || name === 'write_document')
          onEvent({ type: 'toolProgress', index, name, characters: total })
      },
      onStep: (rawStep) => {
        if (done) return
        done = true
        // 少数模型把工具调用写成正文里的 XML（如 LongCat）；带工具的步骤里兜底解析，
        // 否则它会被当成普通回复显示，文档什么也不会发生。直写 / 提纲 / 批量单元
        // 显式传 tools=[]，不走这里，避免把正文里举例的标签误当工具。
        const hasTools = options.canEdit || options.tools === undefined || options.tools.length > 0
        const step = hasTools
          ? normalizeTextToolCalls(rawStep, `call_text_${Math.random().toString(36).slice(2, 8)}`)
          : rawStep
        // 供应商整块发工具调用时不走流式（测试里的假传输也是）——
        // 从完整结果补报一次，轨迹里才不会缺这一步。
        if (step.kind === 'toolCalls' && lengths.size === 0) {
          let at = 0
          for (const turn of step.turns) {
            if (turn.kind !== 'toolCall') continue
            onEvent({ type: 'toolStart', index: at, name: turn.name })
            at++
          }
        }
        resolve(step)
      },
      onError: (message) => {
        if (done) return
        done = true
        reject(new Error(message))
      },
    })
    track(handle)
  })
}

/** 默认的抓取实现：Rust 的 `fetch_url`（校验、重定向、编码都在那边）。 */
const defaultPageFetcher: PageFetcher = async (url, maxChars) => {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<FetchedPage>('fetch_url', { url, maxChars })
}

/** 默认的传输：`ai_step`，经 Tauri 事件流式回来。
 *
 *  `startAIStep` 是异步的（要先注册事件监听），但它返回的句柄是同步
 *  就能拿到的一个对象 —— 里面有 `cancel` / `dispose`。所以这里不需要
 *  再包一层「等句柄到手」的逻辑。 */
const defaultTransport: StepTransport = (payload, callbacks) =>
  startAIStepSync(payload, callbacks)

/** 把异步的 `startAIStep` 包成同步返回句柄。
 *
 *  返回的句柄先占位：真正的取消在 `startAIStep` 拿到之前发生的话，
 *  记录下来，拿到之后立刻执行。
 *
 *  `aiStream` 是懒加载的：它引 `@tauri-apps/api`，而 `node --test` 加载
 *  不了。测试注入自己的 transport 时不该被这个 import 拖住。 */
function startAIStepSync(
  payload: AIStepRequest,
  callbacks: Parameters<StepTransport>[1],
): AIStepHandle {
  let real: AIStepHandle | null = null
  let pending: 'cancel' | 'dispose' | null = null

  const flush = () => {
    if (!real || !pending) return
    if (pending === 'cancel') real.cancel()
    else real.dispose()
    pending = null
  }

  void import('../lib/aiStream.ts')
    .then(({ startAIStep }) =>
      startAIStep(payload, {
        onChunk: callbacks.onChunk,
        onThinking: callbacks.onThinking,
        onToolStart: (draft) => {
          if (draft.name) callbacks.onToolStart(draft.index, draft.name)
        },
        onToolArgs: callbacks.onToolArgs,
        onStep: callbacks.onStep,
        onError: callbacks.onError,
      }),
    )
    .then((created) => {
      real = created
      flush()
    })
    .catch((error: unknown) => {
      callbacks.onError(error instanceof Error ? error.message : String(error))
    })

  return {
    requestId: '',
    cancel: () => {
      pending = 'cancel'
      flush()
    },
    dispose: () => {
      pending = 'dispose'
      flush()
    },
  }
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
