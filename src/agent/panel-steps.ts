/**
 * 一条回复的执行轨迹：每一步在做什么、想了什么、工具结果是什么。
 *
 * 通用 agent 的样子：把「第 1 步 读取文档」「第 2 步 提议修改」列出来，
 * 点开看思考与工具细节。这里只有**状态**，纯函数，能单测；
 * 画法在 `AIChatPanel`。
 */

import type { ChatEvent } from './chat.ts'
import type { ChatMessage } from './panel-helpers.ts'

/** 一次工具调用的记录。 */
export interface ToolRun {
  /** 工具名（`read_document` / `search_document` / `propose_edit`）。 */
  name: string
  /** 它在这次步骤里的序号：并行调用时靠它分辨谁是谁。 */
  index?: number
  /** 已经收到的参数字符数，跑的过程中在涨。 */
  characters: number
  /** 工具给模型看的结果。跑完才有。 */
  result?: string
  /** 被拒绝了 —— `result` 里是原因。 */
  refused?: boolean
}

/** 一步：一次模型往返。 */
export interface ChatStep {
  /** 第几步，1 起。 */
  index: number
  /** 这一步的思考内容。 */
  thinking: string
  /** 这一步写出的正文（中间结论，不是最终回复）。 */
  output: string
  /** 这一步调了哪些工具，按顺序。 */
  tools: ToolRun[]
  /** 这一步产出了提议。 */
  proposed: boolean
}

/** 空的一条助手回复。 */
export function emptyReply(): ChatMessage {
  return { role: 'assistant', content: '', steps: [] }
}

/** 把一条事件作用到最后一条助手消息上，返回新的消息列表。
 *
 *  面板只需要这一条入口 —— 所有流式事件都从这里落到状态上，
 *  不必在每个 case 里各写一次 setState。 */
export function applyChatEvent(messages: ChatMessage[], event: ChatEvent): ChatMessage[] {
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'assistant') return messages
  const next = [...messages]
  next[next.length - 1] = applyTo(last, event)
  return next
}

/** 一条事件对一条消息的影响。 */
export function applyTo(message: ChatMessage, event: ChatEvent): ChatMessage {
  const steps = message.steps ?? []
  switch (event.type) {
    case 'text':
      return { ...message, content: message.content + event.text }

    case 'thinking':
      return { ...message, steps: withCurrentStep(steps, (step) => ({ ...step, thinking: step.thinking + event.text })) }

    case 'stepText':
      // 中间输出归到那一步里，不并进最终回复；最终回复由 done 一次性替换。
      return { ...message, steps: withCurrentStep(steps, (step) => ({ ...step, output: step.output + event.text })) }

    case 'write':
      // 直接写入文档的片段：只计字数，正文在文档里。
      return { ...message, writtenChars: (message.writtenChars ?? 0) + event.text.length }

    case 'contract':
      return { ...message, contract: event.contract }

    case 'batch':
      return { ...message, batch: event.state }

    case 'step':
      // 记录步骤预算；第一步由 thinking / 工具自动开；从第二步起新开一步。
      return {
        ...message,
        stepProgress: { index: event.index, max: event.max },
        steps:
          event.index <= steps.length
            ? steps
            : [...steps, { index: event.index, thinking: '', output: '', tools: [], proposed: false }],
      }

    case 'toolStart':
      return {
        ...message,
        steps: withCurrentStep(steps, (step) => ({
          ...step,
          tools: [
            ...step.tools,
            { name: event.name, index: event.index, characters: 0 },
          ],
        })),
      }

    case 'toolProgress':
      return {
        ...message,
        steps: withCurrentStep(steps, (step) => ({
          ...step,
          tools: step.tools.map((tool) =>
            // 按 index 认：并行调用时名字可能相同。
            (tool.index === event.index || (tool.index === undefined && tool.name === event.name)) &&
            tool.result === undefined
              ? { ...tool, characters: event.characters }
              : tool,
          ),
        })),
      }

    case 'toolResult':
      return {
        ...message,
        steps: withCurrentStep(steps, (step) => ({
          ...step,
          tools: bindResult(step.tools, event.name, {
            result: event.text,
            refused: event.refused,
          }),
        })),
      }

    case 'refused':
      return {
        ...message,
        steps: withCurrentStep(steps, (step) => ({
          ...step,
          tools: bindResult(step.tools, event.name, { refused: true, result: event.text }),
        })),
      }

    case 'proposal':
      return { ...message, steps: withCurrentStep(steps, (step) => ({ ...step, proposed: true })) }

    case 'plan':
      return { ...message, plan: event.steps }

    case 'trace':
      return { ...message, trace: event.metrics }

    case 'findings':
      return { ...message, findings: event.findings }

    case 'route':
      return event.reason.trim() === ''
        ? message
        : { ...message, routeReason: event.reason.trim() }

    case 'forgot':
    case 'writeBreak':
    case 'writeRollback':
    case 'done':
    case 'error':
      return message
  }
}

/** 对「当前这一步」做变换；还没有步时先开第一步。 */
function withCurrentStep(
  steps: readonly ChatStep[],
  change: (step: ChatStep) => ChatStep,
): ChatStep[] {
  if (steps.length === 0) {
    return [change({ index: 1, thinking: '', output: '', tools: [], proposed: false })]
  }
  const next = [...steps]
  next[next.length - 1] = change(next[next.length - 1])
  return next
}

/** 把一次结果绑到它那个工具上。
 *
 *  按名字配对、取**第一个还没有结果**的：同一步里可以有两个 `read_document`
 *  并行跑，结果按调用顺序回来，不能一律给最后一个。 */
function bindResult(
  tools: readonly ToolRun[],
  name: string,
  patch: { result?: string; refused?: boolean },
): ToolRun[] {
  const match = tools.findIndex((tool) => tool.name === name && tool.result === undefined)
  const fallback = tools.findIndex((tool) => tool.result === undefined)
  const at = match !== -1 ? match : fallback !== -1 ? fallback : tools.length - 1
  if (at < 0) return [...tools]
  return tools.map((tool, index) => (index === at ? { ...tool, ...patch } : tool))
}

/** 把同一帧内到达的流式事件合并成更少的状态更新。
 *
 *  文本/思考/写入片段按相邻同类型拼接；同一工具的参数进度只保留最新值；
 *  其它事件保持原顺序，不跨事件合并。 */
export function coalesceChatEvents(events: readonly ChatEvent[]): ChatEvent[] {
  const out: ChatEvent[] = []
  for (const event of events) {
    const last = out[out.length - 1]
    if (
      (event.type === 'text' || event.type === 'thinking' || event.type === 'stepText' || event.type === 'write') &&
      last?.type === event.type
    ) {
      out[out.length - 1] = { ...last, text: last.text + event.text }
      continue
    }
    if (
      event.type === 'toolProgress' &&
      last?.type === 'toolProgress' &&
      last.index === event.index &&
      last.name === event.name
    ) {
      out[out.length - 1] = {
        ...event,
        characters: Math.max(last.characters, event.characters),
      }
      continue
    }
    out.push(event)
  }
  return out
}

/** 一步此刻在做什么。 */
export type StepActivity =
  | { kind: 'starting' }
  | { kind: 'thinking' }
  /** 正在调某个工具；`characters` 是已经收到的参数长度。 */
  | { kind: 'using'; tool: string; characters: number }
  /** 工具被拒绝，模型正在改。 */
  | { kind: 'retrying'; tool: string }
  /** 这一步的提议已经交给用户。 */
  | { kind: 'proposed'; tool: string }

/** 一步此刻在做什么 —— 界面据此写标题，不在这里查文案。 */
export function stepActivity(step: ChatStep): StepActivity {
  const last = step.tools[step.tools.length - 1]
  if (last?.refused) return { kind: 'retrying', tool: last.name }
  if (step.proposed) return { kind: 'proposed', tool: last?.name ?? 'propose_edit' }
  if (last) return { kind: 'using', tool: last.name, characters: last.characters }
  if (step.thinking) return { kind: 'thinking' }
  return { kind: 'starting' }
}

/** 工具结果给用户看的一句话摘要：中文化、按结果说话。
 *
 *  原始返回（通常是模型看的英文）收进详情的 `<details>` 里，不占主视线。 */
export function toolSummary(tool: ToolRun): string {
  if (tool.refused) return 'ai.toolSummaryRefused'
  switch (tool.name) {
    case 'read_document':
      return 'ai.toolSummaryRead'
    case 'search_document':
      return 'ai.toolSummarySearch'
    case 'propose_edit':
      return 'ai.toolSummaryEdit'
    case 'fetch_url':
      return 'ai.toolSummaryFetch'
    case 'record_finding':
      return 'ai.toolSummaryFinding'
    case 'update_plan':
      return 'ai.toolSummaryPlan'
    case 'route':
      return 'ai.toolSummaryRoute'
    default:
      return 'ai.toolSummaryOther'
  }
}

/** 工具名 → i18n 键。 */
export function toolTextKey(name: string): string {
  if (name === 'read_document') return 'ai.toolRead'
  if (name === 'search_document') return 'ai.toolSearch'
  if (name === 'record_finding') return 'ai.toolFinding'
  if (name === 'fetch_url') return 'ai.toolFetch'
  if (name === 'propose_edit') return 'ai.toolEdit'
  if (name === 'update_plan') return 'ai.toolPlan'
  if (name === 'route') return 'ai.toolRoute'
  return 'ai.toolOther'
}

/** 一条回复里所有工具调用，展平 —— 给「共几次工具」这类汇总用。 */
export function allTools(message: ChatMessage): ToolRun[] {
  return (message.steps ?? []).flatMap((step) => step.tools)
}
