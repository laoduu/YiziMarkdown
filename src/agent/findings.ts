/**
 * 核查结论：模型查到的每一条，落在结构化状态里，而不是留在思考里。
 *
 * 这正是「思考很长、很机械」的对症药：对外部记忆来说，一条结论就是一条
 * 记录 —— 下一步读摘要即可，不必把整段推理重新想一遍。记录也带 verdict
 * 与来源，最终结论据此汇总，「没查」不会被写成「确认」。
 *
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 */

import type { ToolOutput } from './types.ts'
import { nextPlanItem, type PlanState } from './tools/plan.ts'

/** 一条 claim 的核查结论。 */
export type Verdict = 'confirmed' | 'contradicted' | 'unverifiable'

/** 模型自己给的把握程度。 */
export type Confidence = 'high' | 'medium' | 'low'

/** 一条核查记录。 */
export interface Finding {
  /** 稳定编号（`f3`）：计划项的证据引用它。 */
  id: string
  claim: string
  verdict: Verdict
  /** 来源链接、原文块 ID 或书名；没有来源时为空。 */
  source: string
  confidence: Confidence
  /** 一句补充（原文怎么写、差异在哪）。 */
  note: string
}

/** 一次请求的核查记录。 */
export interface FindingState {
  items: Finding[]
  /** 已经用过的最大编号，删改不回收。 */
  nextId: number
  /** 每次新增或更新 +1：界面据此知道该重画。 */
  revision: number
}

/** 一条请求最多记多少条：再多，摘要本身就会把上下文撑爆。 */
export const FINDING_LIMIT = 200

export function newFindingState(): FindingState {
  return { items: [], nextId: 1, revision: 0 }
}

/** 处理一次 `record_finding`。同一 claim 再记一次是更新，不是追加。 */
export function recordFinding(
  state: FindingState,
  plan: PlanState,
  argumentsJson: string,
): ToolOutput {
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsJson)
  } catch {
    return refuse('Not recorded: `arguments` is not valid JSON.')
  }
  const args = (parsed ?? {}) as Record<string, unknown>
  const claim = text(args.claim)
  if (claim === '') {
    return refuse('Not recorded: `claim` is required — the one fact you checked, in a sentence.')
  }
  if (claim.length > 300) {
    return refuse('Not recorded: `claim` is longer than 300 characters. Record one fact, not a passage.')
  }

  const verdict = verdictOf(args.verdict)
  if (!verdict) {
    return refuse(
      'Not recorded: `verdict` must be `confirmed`, `contradicted` or `unverifiable`.',
    )
  }

  const source = text(args.source).slice(0, 500)
  if ((verdict === 'confirmed' || verdict === 'contradicted') && source === '') {
    return refuse(
      `Not recorded: a ${verdict} claim needs a \`source\` (link, citation, or document id). ` +
        'Without one, record it as `unverifiable` instead — never from memory alone.',
    )
  }

  const confidence = confidenceOf(args.confidence)
  const note = text(args.note).slice(0, 300)
  const key = normalize(claim)
  const existing = state.items.find((item) => normalize(item.claim) === key)

  if (existing) {
    Object.assign(existing, { claim, verdict, source, confidence, note })
    state.revision += 1
    return {
      text: `Updated ${existing.id} [${verdict}]: ${claim}${source ? ` — ${source}` : ''}\n${countsLine(state)}`,
      settled: false,
    }
  }

  if (state.items.length >= FINDING_LIMIT) {
    return refuse(
      `Not recorded: ${FINDING_LIMIT} findings is the limit for one request. Summarise the rest in your reply.`,
    )
  }

  const finding: Finding = {
    id: `f${state.nextId++}`,
    claim,
    verdict,
    source,
    confidence,
    note,
  }
  state.items.push(finding)
  state.revision += 1

  // 当前计划项留下证据编号：界面与最终汇总据此说「这一项查了什么」。
  const current = nextPlanItem(plan)
  if (current && !current.evidence.includes(finding.id)) current.evidence.push(finding.id)

  return {
    text: `Recorded ${finding.id} [${verdict}]: ${claim}${source ? ` — ${source}` : ''}\n${countsLine(state)}`,
    settled: false,
  }
}

/** 已经记下的结论的摘要：按「需要行动」优先排列，超出预算先压成计数。
 *
 *  contradicted 排最前 —— 它是最终回复里最该先说的东西。 */
export function findingsDigest(state: FindingState, budget = 4000): string {
  const items = state.items
  if (items.length === 0) return ''
  const order: Verdict[] = ['contradicted', 'unverifiable', 'confirmed']
  let text = countsLine(state)
  let omitted = 0
  for (const verdict of order) {
    for (const finding of items.filter((item) => item.verdict === verdict)) {
      const line = `- ${finding.id} [${finding.verdict}] ${clip(finding.claim, 200)}${
        finding.source ? ` — ${clip(finding.source, 200)}` : ''
      }`
      if (text.length + line.length + 1 > budget) {
        omitted++
        continue
      }
      text += `\n${line}`
    }
  }
  if (omitted > 0) text += `\n(${omitted} more recorded; ask only if you need them.)`
  return text
}

/** `12 findings: 8 confirmed, 2 contradicted, 2 unverifiable` */
export function countsLine(state: FindingState): string {
  const count = (verdict: Verdict) =>
    state.items.filter((item) => item.verdict === verdict).length
  return `${state.items.length} finding${state.items.length === 1 ? '' : 's'}: ${count(
    'confirmed',
  )} confirmed, ${count('contradicted')} contradicted, ${count('unverifiable')} unverifiable`
}

function refuse(text: string): ToolOutput {
  return { text, settled: false, refused: true }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function verdictOf(value: unknown): Verdict | null {
  return value === 'confirmed' || value === 'contradicted' || value === 'unverifiable'
    ? value
    : null
}

function confidenceOf(value: unknown): Confidence {
  return value === 'high' || value === 'low' ? value : 'medium'
}

function normalize(claim: string): string {
  return claim.toLowerCase().replace(/\s+/g, ' ').trim()
}

function clip(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most)}…` : text
}
