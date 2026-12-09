/**
 * 路由步：先判断这句话该怎么开始，再决定要不要计划、计划要不要快速出。
 *
 * 这是一次**独立的模型调用**（小提示 + 一个 `route` 工具、不思考），
 * 代替「关键词猜多件事」。模型只做分类，不回答问题。
 *
 * 纯逻辑部分（提示词、工具 schema、解析）不引 Tauri，`node --test` 能直接跑。
 */

import type { DocContext } from './tools/context.ts'
import type { StepResult, ToolSpec } from './types.ts'

/** 这句话该怎么开始。 */
export type RouteMode = 'direct' | 'plan' | 'plan_fast'

export interface RouteDecision {
  mode: RouteMode
  reason: string
}

export const ROUTE_TOOL = 'route'

/** 路由工具：一个枚举 + 一句理由。 */
export function routeSpec(): ToolSpec {
  return {
    name: ROUTE_TOOL,
    description:
      'Decide how the next step should start. Call this once; do not answer the user.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['direct', 'plan', 'plan_fast'],
          description:
            '`direct` for one passage edit or one answer; `plan` when the work has several parts and splitting it needs judgment; `plan_fast` when it obviously has several parts and the split is mechanical.',
        },
        reason: {
          type: 'string',
          description: 'One short sentence on why this mode.',
        },
      },
      required: ['mode'],
    },
  }
}

/** 路由步的提示词：只给提纲，不给全文。 */
export function buildRoutingPrompt(document: DocContext): string {
  const outline = document.blocks
    .slice(0, 60)
    .map((block, index) => {
      const first = block.markdown.split('\n')[0].replace(/^#+\s*/, '').slice(0, 80)
      return `${index + 1}. ${block.kind}: ${first}`
    })
    .join('\n')

  return `You are the routing step of a writing agent. Read the user's message and the document outline, then call route once. Do not answer the user.

- direct: one passage edit, one question answerable from the document or a quick lookup, or anything that does not need decomposition.
- plan: several parts, and how to split them needs judgment — grouping by theme, deciding scope, or reorganising the article.
- plan_fast: several parts with an obvious split — one step per section, per question, or per claim group (a fact check over an article belongs here). No deep analysis is needed to write the plan.

${outline ? `Document outline:\n${outline}\n\n` : ''}Call route now.`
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
    const args = JSON.parse(argumentsJson) as { mode?: unknown; reason?: unknown }
    const mode = args.mode
    if (mode !== 'direct' && mode !== 'plan' && mode !== 'plan_fast') return null
    return {
      mode,
      reason: typeof args.reason === 'string' ? args.reason.trim() : '',
    }
  } catch {
    return null
  }
}
