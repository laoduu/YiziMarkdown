/**
 * 发给模型的文档文本：每块前面标 `[#id]`，段落里每句再标 `[#id.n]`。
 *
 * 块的**第一句用块自己的 ID**，第二句起用 `块ID.n` —— 块的原文已经包含
 * 第一句的全部内容，行内再标一次是冗余。
 *
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 */

import type { SentBlock } from './blocks.ts'
import { frontMatterEnd } from './blocks.ts'
import { idOfUnit, unitSpans } from './units.ts'

/** 整个文档带 ID 的文本。 */
export function annotateDocument(blocks: readonly SentBlock[]): string {
  return blocks.map(annotateBlock).join('\n\n')
}

/** 一块带 ID 的文本：块首标块 ID，段落里每句（第二句起）标句子 ID。
 *
 *  做法是「在每句的起点插入标记」，其余字节原样流过 —— 不切片、不拼接，
 *  所以不可能吃掉正文。 */
export function annotateBlock(block: SentBlock): string {
  const spans = unitSpans(block.markdown, block.kind)
  const marks = new Map<number, string>()
  for (const [index, [start]] of spans.entries()) {
    marks.set(start, `[#${idOfUnit(block.id, index)}] `)
  }
  let out = ''
  let at = 0
  for (const [start, text] of [...marks.entries()].sort((a, b) => a[0] - b[0])) {
    out += block.markdown.slice(at, start) + text
    at = start
  }
  out += block.markdown.slice(at)
  return out
}

/** 只有块 ID 的文本：读全一段时用，句子 ID 会淹没正文。 */
export function annotateBlocksOnly(blocks: readonly SentBlock[]): string {
  return blocks.map((block) => `[#${block.id}] ${block.markdown}`).join('\n\n')
}

/** 只把正文文本发出去（不带任何 ID），用于「问问题」而不是「改文档」的场景。 */
export function plainDocument(text: string): string {
  return text.slice(frontMatterEnd(text))
}

/** 一段带 ID 的摘录：`blocks` 里从 `from` 到 `to` 那些块。 */
export function annotateRun(blocks: readonly SentBlock[], from: number, to: number): string {
  return blocks.slice(from, to + 1).map(annotateBlock).join('\n\n')
}

/** 给模型看的文档，含前言的说明。
 *
 *  `shownFrom` / `shownTo` 是**要发出去的块范围**（含两端），`total` 是
 *  整份文档有多少块 —— 只发一段时用它说清「第几块到第几块，总共多少块」。
 *  模型需要知道自己看的是全文还是其中一段，否则会以为文档就到这里。 */
export function documentForModel(
  blocks: readonly SentBlock[],
  options: { shownFrom?: number; shownTo?: number; total?: number } = {},
): string {
  const from = options.shownFrom ?? 0
  const to = options.shownTo ?? blocks.length - 1
  const total = options.total ?? blocks.length
  const whole = from === 0 && to === total - 1
  const body = whole ? annotateDocument(blocks) : annotateRun(blocks, from, to)
  const note = whole
    ? 'The whole document follows. Every block starts with its id, and each sentence after a paragraph\u2019s first has its own; ids are not part of the text.'
    : `Blocks ${from + 1}\u2013${to + 1} of ${total} follow. Read the rest with read_document if you need it.`
  return `${note}\n\n${body}`
}
