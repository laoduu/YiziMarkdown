/**
 * 任务计划：模型先列步骤，再一步一步做。
 *
 * 这是「通用 agent」和「一次批量输出」的分界线：计划是一个可见的状态，
 * 循环知道还有没有没做完的步骤，界面也能逐项打勾。
 *
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 */

import type { ToolOutput } from '../types.ts'

/** 一步的状态。 */
export type PlanStatus = 'pending' | 'in_progress' | 'done'

/** 计划里的一步。 */
export interface PlanItem {
  title: string
  status: PlanStatus
}

/** 一次请求的计划。`revision` 用来让界面知道它变了。 */
export interface PlanState {
  items: PlanItem[]
  revision: number
}

/** 一条计划的步数上限：多了模型自己也记不住，界面上也放不下。 */
export const PLAN_LIMIT = 10

export function newPlanState(): PlanState {
  return { items: [], revision: 0 }
}

/** 计划里还有几步没做完。 */
export function planProgress(plan: PlanState): {
  done: number
  total: number
  remaining: number
} {
  const total = plan.items.length
  const done = plan.items.filter((item) => item.status === 'done').length
  return { done, total, remaining: total - done }
}

/** 下一步该做什么：第一个 `in_progress`，没有就第一个 `pending`。 */
export function nextPlanItem(plan: PlanState): PlanItem | undefined {
  return (
    plan.items.find((item) => item.status === 'in_progress') ??
    plan.items.find((item) => item.status === 'pending')
  )
}

/** 计划里是否还有没做完的步骤。没有计划时算「做完了」。 */
export function planUnfinished(plan: PlanState): boolean {
  return plan.items.some((item) => item.status !== 'done')
}

/**
 * 处理一次 `update_plan` 调用。
 *
 * 模型每次都发**完整**的步骤列表（而不是增量命令）—— 少一种状态合并，
 * 也少一类「它以为改了、其实没改」的错。
 */
export function updatePlan(plan: PlanState, argumentsJson: string): ToolOutput {
  let args: unknown
  try {
    args = JSON.parse(argumentsJson)
  } catch {
    return {
      text: 'Not applied: `arguments` is not valid JSON.',
      settled: false,
      refused: true,
    }
  }

  const raw = (args as { steps?: unknown }).steps
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      text: 'Not applied: `steps` is empty. Give the full plan, one item per step.',
      settled: false,
      refused: true,
    }
  }
  if (raw.length > PLAN_LIMIT) {
    return {
      text: `Not applied: the plan has ${raw.length} steps; keep it to ${PLAN_LIMIT} or fewer.`,
      settled: false,
      refused: true,
    }
  }

  const items: PlanItem[] = []
  for (const [index, entry] of raw.entries()) {
    const title = typeof (entry as { title?: unknown })?.title === 'string'
      ? ((entry as { title: string }).title.trim())
      : ''
    if (title === '') {
      return {
        text: `Not applied: step ${index + 1} has no \`title\`. Give each step a short action.`,
        settled: false,
        refused: true,
      }
    }
    if (title.length > 300) {
      return {
        text: `Not applied: step ${index + 1} is longer than 300 characters. Make it one short action.`,
        settled: false,
        refused: true,
      }
    }
    // 计划项太大，执行时必然又变成一条长思考。要求按节/段命名。
    if (/(通读全文|全文|整篇|所有|全部|逐一|逐条|逐项|逐句|各章节|每一)/.test(title)) {
      return {
        text: `Not applied: step ${index + 1} is too broad ("${title}"). Name ONE section or bounded passage (a heading), not a category across the whole document. One step should be finishable in one pass.`,
        settled: false,
        refused: true,
      }
    }
    items.push({ title, status: statusOf((entry as { status?: unknown }).status) })
  }

  // 只留一个「进行中」：多个会让界面同时转两个圈，模型也会分心。
  let running = false
  for (const item of items) {
    if (item.status !== 'in_progress') continue
    if (running) item.status = 'pending'
    running = true
  }
  // 没有进行中的、也还没全做完：自动把第一步没做的标成进行中，
  // 界面和循环都因此知道「下一步是什么」。
  if (!running) {
    const next = items.find((item) => item.status === 'pending')
    if (next) next.status = 'in_progress'
  }

  plan.items = items
  plan.revision += 1

  const { done, total, remaining } = planProgress(plan)
  if (remaining === 0) {
    return {
      text: `Plan updated — all ${total} step${total === 1 ? '' : 's'} done. Give your final reply now.`,
      settled: false,
    }
  }
  const next = nextPlanItem(plan)
  return {
    text:
      `Plan updated — ${done}/${total} done. ` +
      `Current step: ${next?.title ?? 'the next one'}. ` +
      'Do its work now, then mark it done and the next one in progress.',
    settled: false,
  }
}

/** 未知状态按 `pending` 算，不让一个拼错的状态整条失败。 */
function statusOf(value: unknown): PlanStatus {
  return value === 'done' || value === 'in_progress' ? value : 'pending'
}
