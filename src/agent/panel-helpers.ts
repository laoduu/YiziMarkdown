/**
 * 聊天面板要的几件小事：往回复里追加、收尾、给工具起个界面上的名字。
 *
 * 单独一个模块是因为它们**是纯函数** —— 能单测，也能被面板与
 * 其他入口共用。放在组件里就只能靠读代码确认了。
 */

import type { RouteClarification } from './route.ts'
import type { TaskContract } from './task.ts'
import type { ReplyStatus } from './types.ts'

export type { ReplyStatus }

/** 一条聊天消息。 */
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  /** 这条回复的执行轨迹（谁在什么时候查了什么、提议了什么）。 */
  steps?: import('./panel-steps.ts').ChatStep[]
  /** 这条回复的任务计划，逐项打勾。 */
  plan?: import('./tools/plan.ts').PlanItem[]
  /** 这次请求的测量结果：步数、思考字数、重复读取、被拒次数。 */
  trace?: import('./trace.ts').TraceMetrics
  /** 这次请求记下的核查结论。 */
  findings?: import('./findings.ts').Finding[]
  /** agent 这一轮真实发过的对话（含工具调用与结果）：下一轮接着用，
   *  否则用户只发一个「？」，模型会把整件事重做一遍。 */
  turns?: import('./types.ts').AgentTurn[]
  /** 任务约定：做什么、落在哪、何时生效。 */
  contract?: TaskContract
  /** 直接写入文档的字数（生成类任务）。 */
  writtenChars?: number
  /** 结构化批量执行的状态与真实进度（逐节润色/翻译等）。 */
  batch?: import('./batch.ts').BatchState
  /** 路由步给出的简短理由（界面用一句人话展示）。 */
  routeReason?: string
  /** 多步任务当前走到第几步（界面提示预算）。 */
  stepProgress?: { index: number; max: number }
  /** 这条回复是待确认的提纲（不写入文档），界面给出「按提纲写 / 修改提纲 / 直接写」。 */
  outline?: boolean
  /** 需求不够清楚：向用户确认的问题与可点击选项。 */
  clarify?: RouteClarification
  /** 从本地存储恢复的消息：编辑器撤销栈不跨重启，界面不提供「撤销本次任务」。 */
  restored?: boolean
  /** 最终状态；流式中为空。 */
  status?: ReplyStatus
  /** 错误说明（与正文分开显示：出错时已生成的内容仍保留在 content 里）。 */
  errorMessage?: string
  error?: boolean
}

/** React 的 setState，只取用得到的那一种形状。 */
type SetMessages = (update: (previous: ChatMessage[]) => ChatMessage[]) => void

/** 把一段文本追加到当前回复。
 *
 *  只动最后一条助手消息 —— 用户消息不该被流式内容污染。 */
export function appendToReply(setMessages: SetMessages, chunk: string): void {
  setMessages((previous) => {
    const last = previous[previous.length - 1]
    if (!last || last.role !== 'assistant') return previous
    const next = [...previous]
    next[next.length - 1] = { ...last, content: last.content + chunk }
    return next
  })
}

/** 收尾函数：清掉流状态并写最终内容。 */
export type Finish = (update: (previous: ChatMessage[]) => ChatMessage[]) => void

/** 一次请求结束：以最终文本为准，自愈个别片段丢失导致的截断。
 *
 *  `turns` 是这一轮 agent 的完整记录：存下来，下一次请求才能看到自己
 *  读过什么、提过什么。普通补全（没有工具）不传。
 *
 *  消息列表可能已经被清空（用户在请求中途点了「清空」）——
 *  那时没有一条助手消息可写，什么都不做。 */
export function finishReply(
  finish: Finish,
  fullText: string,
  turns?: import('./types.ts').AgentTurn[],
  status: ReplyStatus = 'done',
  outline = false,
  clarify?: RouteClarification,
): void {
  finish((previous) => {
    const last = previous[previous.length - 1]
    if (!last || last.role !== 'assistant') return previous
    const next = [...previous]
    next[next.length - 1] = {
      ...last,
      content: fullText,
      status,
      ...(turns && turns.length > 0 ? { turns } : {}),
      ...(outline ? { outline: true } : {}),
      ...(clarify ? { clarify } : {}),
    }
    return next
  })
}

/** 出错、超时或用户停止。
 *
 *  不替换 `content`：已经流出来的正文要留下（停止后能复制、能插入）；
 *  错误文案单独放 `errorMessage`。取消不算错误，不标红，状态为 stopped。 */
export function finishError(
  finish: Finish,
  setMessages: SetMessages,
  message: string,
  t: (key: string, values?: Record<string, string>) => string,
  status?: ReplyStatus,
  summary?: string,
): void {
  void setMessages
  finish((previous) => {
    const last = previous[previous.length - 1]
    // 列表已被清空：没有可写的地方，保持清空。
    if (!last || last.role !== 'assistant') return previous
    const next = [...previous]
    // 出错时保留已经跑出来的轨迹、计划、结论和正文：用户要能看到停在哪、
    // 写了什么、花了多少 token，而不是只剩一行红字。
    const resolved: ReplyStatus =
      status ?? (message === 'cancelled' ? 'stopped' : /^timeout\b/.test(message) ? 'timeout' : 'error')
    let content = last.content
    if (content.trim() === '') {
      if (summary) {
        content = summary
      } else {
        // 停止在 agent 最后一步的正文中间时，正文只在 step.output 里：
        // 提升到气泡里，别随停止一起消失。
        const partial = [...(last.steps ?? [])]
          .reverse()
          .map((step) => step.output)
          .find((output) => output.trim() !== '')
        if (partial) content = partial
      }
    }
    const errorMessage =
      resolved === 'stopped'
        ? undefined
        : t('ai.error', { msg: localizeAgentError(message, t) })
    next[next.length - 1] = {
      ...last,
      content,
      status: resolved,
      ...(errorMessage ? { error: true, errorMessage } : {}),
    }
    return next
  })
}

/** 已知的内部错误转成界面语言；模型/网络返回的未知错误保持原文，避免吞掉信息。 */
function localizeAgentError(
  message: string,
  t: (key: string, values?: Record<string, string>) => string,
): string {
  const text = message.trim()
  if (/^timeout after\b/i.test(text)) return t('ai.errorTimeout')
  if (/^The model tried to call a tool/i.test(text)) return t('ai.errorUnexpectedTool')
  if (/^The model did not return/i.test(text) || /^The model returned an empty section/i.test(text)) {
    return t('ai.errorEmptyReply')
  }
  if (/^Could not find section/i.test(text)) return t('ai.errorSectionNotFound')
  if (/^This request is too large for one run/i.test(text)) return t('ai.errorTooLarge')
  return text
}

/** 批量任务结束时给对话气泡的一句小结（按完成数与任务类型）。 */
export function batchSummary(
  batch: import('./batch.ts').BatchState | null | undefined,
  t: (key: string, values?: Record<string, string>) => string,
): string | undefined {
  if (!batch) return undefined
  const done = batch.units.filter(
    (unit) => unit.status === 'done' || unit.status === 'awaiting_review',
  ).length
  const total = batch.units.length
  const values = { done: String(done), total: String(total) }
  if (batch.status === 'done') {
    return t(batch.op === 'compose' ? 'ai.batchDoneCompose' : 'ai.batchDoneRevise', values)
  }
  if (batch.status === 'stopped' || batch.status === 'failed') {
    return t('ai.batchStopped', values)
  }
  return undefined
}

/** 工具在界面上的名字。
 *
 *  用户不该看到 `propose_edit` 这种标识符 —— 它说的是「模型在干什么」，
 *  不是「代码里叫什么」。 */
export function toolLabel(name: string): string {
  switch (name) {
    case 'read_document':
      return 'Reading the document…'
    case 'search_document':
      return 'Searching the document…'
    case 'propose_edit':
      return 'Preparing a change…'
    case 'update_plan':
      return 'Updating the plan…'
    case 'list_documents':
      return 'Listing open documents…'
    case 'write_document':
      return 'Writing to the document…'
    case 'create_document':
      return 'Creating a document…'
    default:
      return 'Working…'
  }
}
