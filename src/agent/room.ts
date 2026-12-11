/**
 * 一次请求能带多少内容。
 *
 * 不设上限会出两种事故：真实文档（论文、小说）直接超上下文被拒；
 * 或者没被拒，但每条消息都重发一遍全文，账单和延迟都失控。
 *
 * 不追求精确：宁可保守。模型的窗口按名字前缀估一张表，认不出的一律
 * 按最小的算 —— 算小了只会多读几次（`read_document`），算大了直接失败。
 *
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 */

import type { SentBlock } from './document/blocks.ts'
import type { DocContext } from './tools/context.ts'
import type { AgentTurn } from './types.ts'

/** 一个「单位」约合几个 token：英文近 4 字符一个 token，CJK 近 0.75 个。 */
export const UNITS_PER_TOKEN = 4

/** 认不出的模型按这个窗口算（当前最小的聊天模型量级）。 */
export const UNKNOWN_WINDOW = 32_768

/** 硬上限：再大也只是更贵更慢，不会读得更好。 */
export const DOCUMENT_MOST = 120_000
export const HISTORY_MOST = 150_000

/** 窗口的切分：文档占四分之一，历史占一半，剩下留给提示、工具与回答。 */
const DOCUMENT_SHARE = 4
const HISTORY_SHARE = 2

/** 一次请求的两笔预算，单位与 `unitsOf` 一致。 */
export interface Room {
  document: number
  history: number
}

/** 一个窗口的预算。 */
export function roomOfWindow(tokens: number): Room {
  const share = (divisor: number, most: number) =>
    Math.min(Math.floor((tokens / divisor) * UNITS_PER_TOKEN), most)
  return {
    document: share(DOCUMENT_SHARE, DOCUMENT_MOST),
    history: share(HISTORY_SHARE, HISTORY_MOST),
  }
}

/** 一段文字有几个单位：字符数，CJK 按 3 算。 */
export function unitsOf(text: string): number {
  let units = 0
  for (const char of text) units += isCjk(char) ? 3 : 1
  return units
}

function isCjk(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return (
    (code >= 0x3040 && code <= 0x30ff) || // 假名
    (code >= 0x3400 && code <= 0x4dbf) || // 扩展 A
    (code >= 0x4e00 && code <= 0x9fff) || // 基本区
    (code >= 0xac00 && code <= 0xd7af) || // 谚文
    (code >= 0xf900 && code <= 0xfaff) || // 兼容
    (code >= 0xff01 && code <= 0xff60) // 全角
  )
}

/** 模型名 → 窗口（token）。认不出返回 `UNKNOWN_WINDOW`。
 *
 *  按前缀匹配而不是精确名：模型迭代太快，写死名字很快就会全部失配。
 *  同一家族的窗口通常一致，估小了只是多读几次。 */
export function windowFor(model: string): number {
  const name = model.toLowerCase()
  const table: { match: string[]; window: number }[] = [
    { match: ['gemini'], window: 1_000_000 },
    { match: ['claude'], window: 200_000 },
    { match: ['minimax'], window: 200_000 },
    { match: ['doubao', 'seed'], window: 256_000 },
    { match: ['qwen', 'qwen2'], window: 131_072 },
    { match: ['llama', 'mistral', 'mixtral'], window: 131_072 },
    { match: ['kimi', 'moonshot'], window: 131_072 },
    { match: ['gpt-4.1'], window: 1_000_000 },
    { match: ['gpt', 'o1', 'o3', 'o4'], window: 128_000 },
    { match: ['deepseek'], window: 128_000 },
    { match: ['glm'], window: 128_000 },
    { match: ['mimo'], window: 128_000 },
    { match: ['longcat'], window: 128_000 },
    { match: ['grok'], window: 131_072 },
    { match: ['command'], window: 128_000 },
  ]
  for (const row of table) {
    if (row.match.some((prefix) => name.startsWith(prefix))) return row.window
  }
  return UNKNOWN_WINDOW
}

/** 一份文档被裁到预算内的样子。 */
export interface FittedDocument {
  /** 真发出去的块 —— 一段连续的切片。 */
  blocks: readonly SentBlock[]
  /** 切片在第一块在原文档里的序号。 */
  from: number
  /** 切片前面没发出去多少块。 */
  before: number
  /** 切片后面没发出去多少块。 */
  after: number
  /** 没发出去那些地方的标题，附块号。 */
  outline: string
}

/** 把文档裁到 `budget` 个单位内。
 *
 *  在预算内就整篇发。超了就以 `focus`（用户光标所在块）为中心取窗口 ——
 *  长文档里用户多半正在看某一节，发开头那些块对他没用。没给 `focus`
 *  时从开头取。 */
export function fitDocument(
  document: DocContext,
  budget: number,
  focus?: number,
): FittedDocument {
  const blocks = document.blocks
  if (unitsOf(document.text) <= budget) {
    return { blocks, from: 0, before: 0, after: 0, outline: '' }
  }
  if (blocks.length === 0) return { blocks, from: 0, before: 0, after: 0, outline: '' }

  const centre = clamp(focus ?? 0, 0, blocks.length - 1)
  const cost = (index: number) => unitsOf(blocks[index].markdown) + 2

  // 从光标那一块开始往外扩：先前后各取一半，扩不动了就把剩下的额度
  // 让给另一侧。这样光标附近一定在里面。
  let first = centre
  let last = centre
  let used = cost(centre)
  const half = budget / 2
  let forward = 0
  let backward = 0
  while (first > 0 && backward + cost(first - 1) <= half) {
    first--
    backward += cost(first)
    used += cost(first)
  }
  while (last + 1 < blocks.length && forward + cost(last + 1) <= half) {
    last++
    forward += cost(last)
    used += cost(last)
  }
  // 一侧先撑满时，把剩下的额度继续给另一侧。
  while (first > 0 && used + cost(first - 1) <= budget) {
    first--
    used += cost(first)
  }
  while (last + 1 < blocks.length && used + cost(last + 1) <= budget) {
    last++
    used += cost(last)
  }

  return {
    blocks: blocks.slice(first, last + 1),
    from: first,
    before: first,
    after: blocks.length - 1 - last,
    outline: outlineOf(blocks, first, last),
  }
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value))
}

/** 没发出去那些地方的标题清单：切片前后的都要列。 */
function outlineOf(blocks: readonly SentBlock[], first: number, last: number): string {
  const lines: string[] = []
  const headings = blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block.kind === 'heading')
  const before = headings.filter(({ index }) => index < first)
  const after = headings.filter(({ index }) => index > last)
  if (before.length > 0) {
    lines.push('Before what is shown:')
    lines.push(...headingsNear(before, 'last', first))
  }
  if (after.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push('After what is shown:')
    lines.push(...headingsNear(after, 'first', last))
  }
  if (lines.length === 0) {
    return '(No headings outside what is shown — use read_document with start_line to read on.)'
  }
  return lines.join('\n')
}

/** 一份清单最多列多少条 —— 小说有几百个标题时，提纲本身不该撑爆预算。 */
const OUTLINE_MOST = 40

/** 贴近切片的那一头优先：前面的取最后几条，后面的取最前几条。 */
function headingsNear(
  headings: readonly { block: SentBlock; index: number }[],
  side: 'first' | 'last',
  edge: number,
): string[] {
  const rows = headings.map(({ block, index }) => {
    const distance = Math.abs(index - edge)
    return { distance, text: `  block ${index + 1}: ${block.markdown.replace(/^#+\s*/, '')}` }
  })
  rows.sort((a, b) => a.distance - b.distance)
  const kept = rows.slice(0, OUTLINE_MOST)
  kept.sort((a, b) => a.distance - b.distance)
  void side
  const lines = kept.map((row) => row.text)
  if (rows.length > kept.length) {
    lines.push(`  …and ${rows.length - kept.length} more`)
  }
  return lines
}

/** 历史裁到预算内后的样子。 */
export interface FittedHistory {
  history: readonly AgentTurn[]
  /** 丢掉了多少条最早的记录。 */
  dropped: number
}

/** 把历史裁到 `budget` 个单位内：丢最早的，保留最近的对话。
 *
 *  一次 user + assistant 的往返算一组，成组丢 —— 只丢一半会让模型看到
 *  一条没有前因的答复。
 *
 *  连最后一条都放不下时**全丢掉**：留着它就是把预算撑爆，
 *  比「模型看不到这段历史」糟得多。 */
export function fitHistory(history: readonly AgentTurn[], budget: number): FittedHistory {
  let used = 0
  let keep = history.length
  let kept = 0
  for (let index = history.length - 1; index >= 0; index--) {
    const cost = unitsOf(turnText(history[index]))
    if (used + cost > budget) break
    used += cost
    keep = index
    kept++
  }
  if (kept === 0) return { history: [], dropped: history.length }
  if (keep === 0) return { history, dropped: 0 }
  // 起点落在 assistant / toolResult 上时往前挪一条：别让对话从半句开始。
  while (keep > 0 && history[keep].kind !== 'user') keep--
  return { history: history.slice(keep), dropped: keep }
}

/** 一条记录里要算进预算的文字。 */
function turnText(turn: AgentTurn): string {
  switch (turn.kind) {
    case 'user':
    case 'assistant':
      return turn.text
    case 'toolCall':
      return turn.name + turn.arguments
    case 'toolResult':
      return turn.output
  }
}

/** 一次请求的规模（单位，CJK 按 3 算）：system + 全部 turns。
 *
 *  窗口守卫用它判断「这一步再发出去会不会超窗」，从而要求模型收尾，
 *  而不是事后裁剪历史（裁剪会打碎前缀缓存）。 */
export function promptUnits(system: string, turns: readonly AgentTurn[]): number {
  let total = unitsOf(system)
  for (const turn of turns) total += unitsOf(turnText(turn))
  return total
}

/** 哪些工具的结果在计划项翻页后可以只留一行提示。
 *
 *  它们都是「读」：结论应该已经由 `record_finding` 或那一项的编辑消化掉；
 *  真要原文，模型可以按标题重读一次。写的结果（提议、计划）从不裁。 */
const COMPACTABLE = new Set(['read_document', 'search_document', 'fetch_url'])

/** 短于这个长度的结果留着：省不下几行，却可能正是下一句要用的原话。 */
const COMPACT_MIN_CHARS = 600

/** 把「当前计划项之前」的大块读取结果换成一行占位。
 *
 *  这是「思考越来越长」的主要治理点：之前每一轮都把前面几万字符的原文
 *  重新发一遍，模型只能反复消化。占位保留 `toolCall` / `toolResult` 的
 *  配对与 `callId` —— 三家 wire format 都要求它们成对出现。
 *
 *  `pruneBefore` 是当前计划项开始时历史的下标；`keep` 是无论如何都保留
 *  原文的最近结果数。返回副本，不改原历史（界面轨迹仍完整）。 */
export function compactHistory(
  turns: readonly AgentTurn[],
  pruneBefore: number,
  keep = 3,
): AgentTurn[] {
  if (pruneBefore <= 0) return [...turns]
  const results = turns
    .map((turn, index) => ({ turn, index }))
    .filter(({ turn }) => turn.kind === 'toolResult')
  const keepFrom = Math.max(0, results.length - keep)
  const keptIndexes = new Set(results.slice(keepFrom).map(({ index }) => index))

  const names = new Map<string, string>()
  for (const turn of turns) {
    if (turn.kind === 'toolCall') names.set(turn.callId, turn.name)
  }

  return turns.map((turn, index) => {
    if (turn.kind !== 'toolResult') return turn
    if (index >= pruneBefore) return turn
    if (keptIndexes.has(index)) return turn
    const name = names.get(turn.callId) ?? ''
    if (!COMPACTABLE.has(name)) return turn
    if (turn.output.length < COMPACT_MIN_CHARS) return turn
    return {
      ...turn,
      output: `[${name} result omitted from the re-sent history: ${turn.output.length.toLocaleString()} characters from an earlier plan step. Its conclusion is in the findings; read that section again only if you need the exact wording.]`,
    }
  })
}
