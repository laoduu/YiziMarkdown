/**
 * 路由步：先判断「这句话要产出什么、落在哪、何时生效、该怎么开始」。
 *
 * 这是一次**独立的模型调用**（小提示 + 一个 `route` 工具、不思考），
 * 代替「关键词猜意图」。模型只做分类，不回答问题；本地规则只在没走路由
 * 或路由结果无效时兜底。
 *
 * 纯逻辑部分（提示词、工具 schema、解析）不引 Tauri，`node --test` 能直接跑。
 */

import type { DocContext } from './tools/context.ts'
import type { TaskContract, TaskKind, TaskStyle, TaskTarget } from './task.ts'
import type { StepResult, ToolSpec } from './types.ts'

/** 这句话该怎么开始。 */
export type RouteMode = 'direct' | 'plan' | 'plan_fast'

/** 路由步给出的任务约定（scale 由 mode/outline_first 推导）。 */
export type RouteContract = Pick<TaskContract, 'kind' | 'style' | 'target' | 'outlineFirst'>

export interface RouteClarification {
  /** 需要向用户确认的一句话问题。 */
  question: string
  /** 可直接点击的选项（可为空，用户也可以自己输入）。 */
  options: string[]
}

export interface RouteDecision {
  mode: RouteMode
  reason: string
  /** 模型判断的任务约定；旧调用或字段不全时缺省，由本地规则兜底。 */
  contract?: RouteContract
  /** 用户确认了对话历史里的提纲，要求开始写正文。 */
  useOutline?: boolean
  /** 需求不够清楚：先向用户确认，不要直接执行。 */
  clarify?: RouteClarification
}

export const ROUTE_TOOL = 'route'

const KINDS: readonly TaskKind[] = ['answer', 'compose', 'revise', 'research', 'structure']
const STYLES: readonly TaskStyle[] = ['reply', 'direct', 'review']
const TARGETS: readonly TaskTarget[] = ['chat', 'cursor', 'end', 'document', 'selection']

/** 路由工具：执行方式 + 任务约定 + 一句理由。 */
export function routeSpec(): ToolSpec {
  return {
    name: ROUTE_TOOL,
    description:
      'Decide what the user wants, where the result belongs, when it takes effect, and how to start. Call this once; do not answer the user.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['direct', 'plan', 'plan_fast'],
          description:
            '`direct` for one answer or one passage action; `plan` when the work has several parts and splitting it needs judgment; `plan_fast` when it obviously has several parts and the split is mechanical.',
        },
        kind: {
          type: 'string',
          enum: [...KINDS],
          description:
            '`answer` to explain or answer in chat; `compose` to create new text; `revise` to edit text that already exists; `research` when facts or web pages must be checked; `structure` to reorganise the document outline.',
        },
        style: {
          type: 'string',
          enum: [...STYLES],
          description:
            '`reply` to answer in the chat bubble; `direct` to write new text straight into the document as it streams; `review` to propose changes the user accepts or rejects (required when editing existing text).',
        },
        target: {
          type: 'string',
          enum: [...TARGETS],
          description:
            'Where the result lands: `chat`, the whole empty `document`, the `cursor`, the `end` of the document, or the current `selection`.',
        },
        outline_first: {
          type: 'boolean',
          description:
            'True when the request asks for a long or structured piece (a multi-section paper, report, or book) that should get an outline for review before writing. False for short text, answers, revisions and when the user is confirming an outline already in the conversation.',
        },
        needs_clarification: {
          type: 'boolean',
          description:
            'True only when the request is genuinely ambiguous and acting on a guess could waste work or write to the wrong place/target (e.g. unclear topic, missing goal, unclear which text or what kind of result). False for clear requests and when the history already answers the question.',
        },
        use_outline: {
          type: 'boolean',
          description:
            'True when the conversation history contains an outline and the user confirms it or asks to proceed with writing the full document from it. In that case set kind=compose, style=direct, target=document (empty document) or end, outline_first=false. False when the user wants to edit the outline itself or there is no confirmed outline.',
        },
        question: {
          type: 'string',
          description:
            'When needs_clarification is true: one concise question to the user in their language. Empty otherwise.',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description:
            'When needs_clarification is true: 2–4 short clickable choices the user can pick from. Empty otherwise.',
        },
        reason: {
          type: 'string',
          description: 'One short sentence on why this choice.',
        },
      },
      required: ['mode', 'kind', 'style', 'target', 'outline_first', 'needs_clarification', 'use_outline'],
    },
  }
}

/** 路由步的提示词：只给文档状态与提纲，不给全文。 */
export function buildRoutingPrompt(
  document: DocContext,
  options: { canEdit?: boolean; uiLanguage?: string } = {},
): string {
  const outline = document.blocks
    .slice(0, 60)
    .map((block, index) => {
      const first = block.markdown.split('\n')[0].replace(/^#+\s*/, '').slice(0, 80)
      return `${index + 1}. ${block.kind}: ${first}`
    })
    .join('\n')
  const empty = document.blocks.length === 0
  const readOnly =
    options.canEdit === false
      ? '\nThe document is read-only in this mode: never choose compose, revise, structure, direct or review; answer in chat (`answer`, `reply`, `chat`).\n'
      : ''

  return `You are the routing step of a writing agent. Read the user's request, the conversation history and the document state, then call route once. Do not answer the user.
Judge by what the user means, not by surface words: a request may mention "sources" or "citation" while still being a writing task, or ask to "write" while only wanting an explanation.

- kind: answer (respond in chat), compose (create new text), revise (edit existing text), research (check facts or read web pages), structure (reorganise the document).
- style: reply (chat bubble), direct (stream new text into the document), review (propose edits for accept/reject). Editing existing text must use review.
- target: chat, document (empty document), cursor, end, selection.
- outline_first: true only for a long structured piece that should get an outline first. False if the user is confirming or refining an outline already in the conversation.
- mode: direct for one answer or one action; plan when several parts need judgment to split; plan_fast when several parts split mechanically (one step per section, per question or per claim).
- needs_clarification: ask before acting ONLY when the request is genuinely too vague to choose safely — e.g. no topic or goal for a writing request, unclear which passage/selection to act on, or contradictory instructions. Then set needs_clarification=true, write one concise question in the user's language and 2–4 short options (or fewer if natural). Do not ask when a sensible default is obvious, when the request is clear, or when the conversation already answers it. Small ambiguities should be resolved by choosing the best default and noting it, not by blocking.
- use_outline: look at the conversation history. If it contains an outline and the user now confirms it or asks to continue/write the full text from it (e.g. "确认", "可以", "按这个写", "开始写吧"), set use_outline=true and choose kind=compose, style=direct, target=document when the document is empty or end otherwise, outline_first=false. A short confirmation on a previous outline means "write the document from that outline", NOT a chat answer. Set use_outline=false when the user wants to revise the outline itself, asks a question about it, or there is no outline in the history.

${empty ? 'The document is currently empty.' : `Document outline:\n${outline}`}${readOnly}
${options.uiLanguage ? `Write reason, question and options in the user's interface language (${options.uiLanguage}).` : ''}

Call route now.`
}

/** 从一次 `StepResult` 里读出路由决定；没有或无效时返回 `null`。 */
export function parseRoute(step: StepResult): RouteDecision | null {
  if (step.kind !== 'toolCalls') return null
  const call = step.turns.find(
    (turn) => turn.kind === 'toolCall' && turn.name === ROUTE_TOOL,
  )
  if (!call || call.kind !== 'toolCall') return null
  return parseRouteArguments(call.arguments)
}

/** 解析 `route` 的参数；无效时返回 `null`。 */
export function parseRouteArguments(argumentsJson: string): RouteDecision | null {
  try {
    const args = JSON.parse(argumentsJson) as {
      mode?: unknown
      reason?: unknown
      kind?: unknown
      style?: unknown
      target?: unknown
      outline_first?: unknown
      needs_clarification?: unknown
      question?: unknown
      options?: unknown
      use_outline?: unknown
    }
    const mode = args.mode
    if (mode !== 'direct' && mode !== 'plan' && mode !== 'plan_fast') return null
    const decision: RouteDecision = {
      mode,
      reason: typeof args.reason === 'string' ? args.reason.trim() : '',
    }
    if (typeof args.use_outline === 'boolean') decision.useOutline = args.use_outline
    if (
      KINDS.includes(args.kind as TaskKind) &&
      STYLES.includes(args.style as TaskStyle) &&
      TARGETS.includes(args.target as TaskTarget)
    ) {
      decision.contract = {
        kind: args.kind as TaskKind,
        style: args.style as TaskStyle,
        target: args.target as TaskTarget,
        outlineFirst: args.outline_first === true,
      }
    }
    if (args.needs_clarification === true) {
      const question = typeof args.question === 'string' ? args.question.trim() : ''
      const options = Array.isArray(args.options)
        ? args.options
            .filter((option): option is string => typeof option === 'string')
            .map((option) => option.trim())
            .filter((option) => option !== '')
            .slice(0, 4)
        : []
      if (question !== '') {
        decision.clarify = { question, options }
      }
    }
    return decision
  } catch {
    return null
  }
}
