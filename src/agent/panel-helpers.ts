/**
 * 聊天面板要的几件小事：往回复里追加、收尾、给工具起个界面上的名字。
 *
 * 单独一个模块是因为它们**是纯函数** —— 能单测，也能被面板与
 * 其他入口共用。放在组件里就只能靠读代码确认了。
 */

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
): void {
  finish((previous) => {
    const last = previous[previous.length - 1]
    if (!last || last.role !== 'assistant') return previous
    const next = [...previous]
    next[next.length - 1] = {
      ...last,
      content: fullText,
      ...(turns && turns.length > 0 ? { turns } : {}),
    }
    return next
  })
}

/** 出错了，或者被用户停下。
 *
 *  `cancelled` 不算错误：把内容留空、不标红，用户可以接着问。 */
export function finishError(
  finish: Finish,
  setMessages: SetMessages,
  message: string,
  t: (key: string, values?: Record<string, string>) => string,
): void {
  void setMessages
  finish((previous) => {
    const last = previous[previous.length - 1]
    // 列表已被清空：没有可写的地方，保持清空。
    if (!last || last.role !== 'assistant') return previous
    const next = [...previous]
    // 出错时保留已经跑出来的轨迹、计划与结论：用户要能看到停在哪、
    // 花了多少 token，而不是只剩一行红字。
    next[next.length - 1] = {
      ...last,
      content: message === 'cancelled' ? '' : t('ai.error', { msg: message }),
      ...(message === 'cancelled' ? {} : { error: true }),
    }
    return next
  })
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
    default:
      return 'Working…'
  }
}
