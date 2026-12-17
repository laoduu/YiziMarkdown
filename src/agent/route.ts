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

export interface ClarifyOption {
  /** 按钮上显示的文字，也是用户点击后发出的消息。 */
  label: string
  /** 选择该选项后直接采用的任务约定；字段齐全时不再重新路由。 */
  mode?: RouteMode
  kind?: TaskKind
  style?: TaskStyle
  target?: TaskTarget
  outlineFirst?: boolean
  reason?: string
}

export interface RouteClarification {
  /** 需要向用户确认的一句话问题。 */
  question: string
  /** 可直接点击的选项；新消息是带工具配置的对象，旧存档可能是纯字符串。 */
  options: Array<ClarifyOption | string>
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
const TARGETS: readonly TaskTarget[] = ['chat', 'cursor', 'end', 'document', 'selection', 'new_document']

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
            'Where the result lands: `chat`, the whole empty `document`, the `cursor`, the `end` of the document, the current `selection`, or `new_document` when the user explicitly asks to create a new document/file to write into.',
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
          description:
            'When needs_clarification is true: 2–4 clickable choices. Each choice has a short `label` and, when choosing it fixes how to act, the execution config (mode / kind / style / target / outline_first) so the user\'s pick runs directly without another routing guess. Empty otherwise.',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Short button text in the user language.' },
              mode: { type: 'string', enum: ['direct', 'plan', 'plan_fast'] },
              kind: { type: 'string', enum: [...KINDS] },
              style: { type: 'string', enum: [...STYLES] },
              target: { type: 'string', enum: [...TARGETS] },
              outline_first: { type: 'boolean' },
              reason: { type: 'string', description: 'Why this option, one short sentence.' },
            },
            required: ['label'],
          },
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

/** 路由步的提示词：用户消息 + 当前文档状态 + 已打开文档 + 可用工具，由模型决定。 */
export function buildRoutingPrompt(
  document: DocContext,
  options: {
    canEdit?: boolean
    uiLanguage?: string
    tools?: string[]
    documents?: Array<{ id: string; name: string; active: boolean; headings?: string[] }>
  } = {},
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
  const toolList = options.tools && options.tools.length > 0
    ? options.tools.join(', ')
    : '(none — the direct channel has no tools)'
  const docs = options.documents ?? []
  const docList = docs.length > 0
    ? docs
        .map((doc) => `- ${doc.active ? '[active] ' : ''}id=${doc.id} name="${doc.name}"${doc.headings?.length ? ` headings: ${doc.headings.join(' / ')}` : ''}`)
        .join('\n')
    : '(no other open documents)'

  return `You are the routing step of a writing agent. Read the user's request, the conversation history, the document state, the open documents and the tools available in the execution step, then call route once. Do not answer the user.
Judge by what the user means, not by surface words: a request may mention "sources" or "citation" while still being a writing task, or ask to "write" while only wanting an explanation.
Classify the LATEST user message in the context of the conversation. Do not copy the previous task's contract just because the conversation was about it. Short follow-ups such as "？", "完成了吗？", "执行完了吗？", "为什么停了？", "继续" are questions about the previous task: choose kind=answer, style=reply, target=chat, mode=direct unless the message explicitly asks for a new action. Never choose target=new_document for a follow-up question; choose new_document only when the latest message asks to create a new document.

Available tools in the execution step: ${toolList}
Open documents:
${docList}

- kind: answer (respond in chat), compose (create new text), revise (edit existing text), research (check facts or read web pages), structure (reorganise the document).
- style: reply (chat bubble), direct (stream new text into the document), review (propose edits for accept/reject). Editing existing text must use review.
- target: chat, document (empty document), cursor, end, selection, or new_document when the user asks to create a new document/file to write into (including "以新文档写" / "write in a new document").
- outline_first: true only for a long structured piece that should get an outline first. False if the user is confirming or refining an outline already in the conversation.
- mode: direct ONLY when the request can be completed in one model call without any tool (a chat answer from the supplied context, or one short direct write with no reading/tools). If answering or acting may need read_document / search_document / list_documents / fetch_url / create_document / update_plan, or needs several actions, choose plan or plan_fast so the execution step gets tools. Never choose direct for a question about other open documents or the document list.
- needs_clarification: ask before acting ONLY when the request is genuinely too vague to choose safely — e.g. no topic or goal for a writing request, unclear which passage/selection to act on, or contradictory instructions. Then set needs_clarification=true, write one concise question in the user's language and 2–4 clickable options. Each option must include its \`label\` and, when choosing it fixes how to act, the execution config (\`mode\`, \`kind\`, \`style\`, \`target\`, \`outline_first\`) so the user's pick can run directly with those tools without another routing guess. Do not ask when a sensible default is obvious, when the request is clear, or when the conversation already answers it. Small ambiguities should be resolved by choosing the best default and noting it, not by blocking.
- use_outline: look at the conversation history. If it contains an outline and the user now confirms it or asks to continue/write the full text from it (e.g. "确认", "可以", "按这个写", "开始写吧"), set use_outline=true and choose kind=compose, style=direct, target=document when the document is empty, end otherwise, or new_document if the outline was for a new document; outline_first=false. A short confirmation on a previous outline means "write the document from that outline", NOT a chat answer. Set use_outline=false when the user wants to revise the outline itself, asks a question about it, or there is no outline in the history.

${empty ? 'The document is currently empty.' : `Current document outline:\n${outline}`}${readOnly}
${options.uiLanguage ? `Write reason, question and option labels in the user's interface language (${options.uiLanguage}).` : ''}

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
      const options: ClarifyOption[] = []
      if (Array.isArray(args.options)) {
        for (const raw of args.options) {
          if (options.length >= 4) break
          if (typeof raw === 'string') {
            const label = raw.trim()
            if (label !== '') options.push({ label })
            continue
          }
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
          const item = raw as Record<string, unknown>
          const label = typeof item.label === 'string' ? item.label.trim() : ''
          if (label === '') continue
          const option: ClarifyOption = { label }
          if (item.mode === 'direct' || item.mode === 'plan' || item.mode === 'plan_fast') {
            option.mode = item.mode
          }
          if (KINDS.includes(item.kind as TaskKind)) option.kind = item.kind as TaskKind
          if (STYLES.includes(item.style as TaskStyle)) option.style = item.style as TaskStyle
          if (TARGETS.includes(item.target as TaskTarget)) option.target = item.target as TaskTarget
          if (typeof item.outline_first === 'boolean') option.outlineFirst = item.outline_first
          if (typeof item.reason === 'string' && item.reason.trim() !== '') {
            option.reason = item.reason.trim()
          }
          options.push(option)
        }
      }
      if (question !== '') {
        decision.clarify = { question, options }
      }
    }
    return decision
  } catch {
    return null
  }
}
