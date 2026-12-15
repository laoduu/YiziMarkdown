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
  /** 它覆盖的章节标题（或一段有界的行范围）。文档类计划必须落到一节，
   *  否则执行时又会变成「整篇一起做」。 */
  scope: string
  /** 可观察的完成标准：「这一节里每个年份都与引文一致」，而不是
   *  「检查完毕」。没有它，打勾只是表演。 */
  doneWhen: string
  status: PlanStatus
  /** 这一步记下的核查结论（`record_finding` 的 id）。 */
  evidence: string[]
  /** 这一步提出了修订，尚未被用户全部接受/拒绝。 */
  awaitingReview?: boolean
}

/** 一次请求的计划。`revision` 用来让界面知道它变了。 */
export interface PlanState {
  items: PlanItem[]
  revision: number
  /** 已经提醒过一次「这一项缺完成标准」：同一个请求里只拒一次，
   *  否则模型会反复撞同一堵墙，把步数全烧在计划上。 */
  reminded?: boolean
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
    const scope = textField(entry, 'scope')
    const prior = plan.items.find((item) => item.title === title && item.scope === scope)
    items.push({
      title,
      scope,
      doneWhen: textField(entry, 'doneWhen'),
      status: statusOf((entry as { status?: unknown }).status),
      evidence: [],
      ...(prior?.awaitingReview ? { awaitingReview: true } : {}),
    })
  }

  // 多步计划必须有可观察的完成标准。缺了先拒一次并给出例子；同一个请求
  // 里只拒一次 —— 模型反复撞同一堵墙会把步数全烧在计划上，比没有标准更糟。
  const weak = items
    .map((item, index) => ({ index, why: doneWhenProblem(item) }))
    .filter((entry): entry is { index: number; why: string } => entry.why !== null)
  const warn = weak.length > 0
  // 只在「第一次出计划」时拒：之后的进度更新通常是同一份计划，重发时
  // 少写字段很常见，再拒一次没有收益，只会多耗一步。
  if (warn && items.length > 1 && plan.items.length === 0 && plan.reminded !== true) {
    plan.reminded = true
    const list = weak.map(({ index, why }) => `  step ${index + 1}: ${why}`).join('\n')
    return {
      text:
        'Not applied: a multi-part plan needs a `doneWhen` per step — the observable check that says the step is finished.\n' +
        `${list}\n` +
        'Example: {"title": "核对第二节的年份", "scope": "第二节 早年", "doneWhen": "这一节每个年份都能在引用的来源里找到，或标为无法证实"}. ' +
        'Send the full plan again with it.',
      settled: false,
      refused: true,
    }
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
  const warning = warn
    ? '\n(Accepted this time, but add `doneWhen` on the next update — a step without an observable check tends to be ticked off without being done.)'
    : ''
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
      `Current step: ${stepLine(next)}. ` +
      'Do its work now, then mark it done and the next one in progress.' +
      warning,
    settled: false,
  }
}

/** 一步的完整说明，交给模型与界面。 */
function stepLine(item: PlanItem | undefined): string {
  if (!item) return 'the next one'
  const parts = [`"${item.title}"`]
  if (item.scope) parts.push(`section: ${item.scope}`)
  if (item.doneWhen) parts.push(`done when: ${item.doneWhen}`)
  return parts.join(' — ')
}

/** 读一个字符串字段。 */
function textField(entry: unknown, key: string): string {
  const value = (entry as Record<string, unknown> | null)?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** 空话式完成标准：长度很短、只说了「检查 / 完成 / 确认」。 */
const VAGUE_DONE =
  /^(完成|做完|检查|检查完|检查完毕|确认|确认无误|核对|核对完|整理|处理|ok|done|finished?|complete[d]?|checked?|verified?|looks good|reviewed?)[。.!！\s]*$/i

/** 这一项的完成标准有什么问题；没问题返回 `null`。 */
function doneWhenProblem(item: PlanItem): string | null {
  if (item.doneWhen === '') return 'missing `doneWhen`'
  if (item.doneWhen.length > 300) return '`doneWhen` is longer than 300 characters'
  if (VAGUE_DONE.test(item.doneWhen)) {
    return `too vague ("${item.doneWhen}") — name what can be checked`
  }
  return null
}

/** 未知状态按 `pending` 算，不让一个拼错的状态整条失败。 */
function statusOf(value: unknown): PlanStatus {
  return value === 'done' || value === 'in_progress' ? value : 'pending'
}
