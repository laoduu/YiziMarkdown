/**
 * 工具工作的那份文档：带位置信息的块，以及「一段连续块」的单位。
 *
 * 约定：这里用的是**重排后的文本** —— 块与块之间统一一个空行。模型看到的
 * 就是这份，编辑也在这份上校验。落地时前端按块 ID 找到编辑器里的真实范围，
 * 再比对 `expected`，对不上就说明文档变了。
 *
 * 这样「模型看到什么」与「我们校验什么」永远是同一份文本，不需要去猜
 * 编辑器里那两个块之间到底是几个空行。
 *
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 */

import type { BlockKind } from '../document/blocks.ts'
import { blocksOf, type SentBlock } from '../document/blocks.ts'
import { unitSpans } from '../document/units.ts'

/** 块与块之间的分隔。 */
export const SEPARATOR = '\n\n'

/** 一块，带它在整篇文本里的范围。 */
export interface PlacedBlock extends SentBlock {
  start: number
  end: number
  /** 它在文档里的序号（0 起）。 */
  index: number
}

/** 工具工作的文档。 */
export interface DocContext {
  /** 顺序排列、带范围的块。 */
  blocks: PlacedBlock[]
  /** 块用空行连接后的全文。 */
  text: string
  /** front matter 的原文（不含在 `text` 里，也不可编辑）。 */
  frontMatter: string
  /** 用户光标落在哪一块（下标）。长文档超预算时以它为中心取窗口 ——
   *  用户多半正在看某一节，发开头那些块对他没用。 */
  focusBlock?: number
}

/** 一组块 → 带位置的文档。 */
export function placeDocument(
  input: readonly { markdown: string; kind: BlockKind }[],
  frontMatter = '',
): DocContext {
  let text = ''
  const blocks: PlacedBlock[] = []
  const withIds = blocksOf(input)
  for (const [index, block] of withIds.entries()) {
    if (index > 0) text += SEPARATOR
    const start = text.length
    text += block.markdown
    blocks.push({ ...block, start, end: text.length, index })
  }
  return { blocks, text, frontMatter }
}

/** 一段连续块里的一个单位，带绝对范围。 */
export interface RunUnit {
  /** 属于文档里的哪一块。 */
  blockIndex: number
  /** 在这块里是第几个单位（0 起）。 */
  indexInBlock: number
  /** 绝对范围。 */
  start: number
  end: number
  /** 这块的最后一个单位：它的范围一直延伸到下一块的起点，
   *  这样整段的单位拼起来就是整段的文本（含块之间那个空行）。 */
  lastInBlock: boolean
}

/** `first` 到 `last`（含）这一段连续块的所有单位。 */
export function runUnits(document: DocContext, first: number, last: number): RunUnit[] {
  const units: RunUnit[] = []
  for (let index = first; index <= last; index++) {
    const block = document.blocks[index]
    const spans = unitSpans(block.markdown, block.kind)
    for (const [position, [start, end]] of spans.entries()) {
      const lastInBlock = position + 1 === spans.length
      // 非末块的最后一句一直延伸到下一块的开头，把空行也包进来。
      const absoluteEnd =
        lastInBlock && index < last ? document.blocks[index + 1].start : block.start + end
      units.push({
        blockIndex: index,
        indexInBlock: position,
        start: block.start + start,
        end: absoluteEnd,
        lastInBlock,
      })
    }
  }
  return units
}

/** 一段连续块的文本：拼起来与 `document.text` 里那段逐字节相同。 */
export function runText(document: DocContext, first: number, last: number): string {
  const start = document.blocks[first].start
  const end = document.blocks[last].end
  return document.text.slice(start, end)
}

/** 每个单位的文本。拼起来等于 `runText()`。 */
export function runUnitTexts(document: DocContext, first: number, last: number): string[] {
  return runUnits(document, first, last).map((unit) =>
    document.text.slice(unit.start, unit.end),
  )
}

/** 一个 ID（块或句子）在这段连续块里的位置：单位下标范围。
 *
 *  - 块 ID（`k3f9`）：整块的所有单位；
 *  - 句子 ID（`k3f9.2`）：那一个单位。
 *
 *  找不到时 `null` —— 调用方要把它变成给模型看的错误。 */
export function locateInRun(
  document: DocContext,
  units: readonly RunUnit[],
  id: string,
): { from: number; to: number } | null {
  const { block, unit } = parseLocator(id)
  const inBlock: number[] = []
  for (const [position, item] of units.entries()) {
    if (document.blocks[item.blockIndex].id === block) inBlock.push(position)
  }
  if (inBlock.length === 0) return null
  if (unit === null) return { from: inBlock[0], to: inBlock[inBlock.length - 1] + 1 }
  if (unit < 1 || unit > inBlock.length) return null
  return { from: inBlock[unit - 1], to: inBlock[unit - 1] + 1 }
}

/** 一个句子 ID 在这段里的**那一个**单位。
 *
 *  和 `locateInRun` 的区别：无后缀的块 ID 在这里算「这块的第一句」，
 *  不算整块。文档里段落的第一句就是这么标的 —— `[#k3f9] 第一句。` ——
 *  模型在 `sentences` 里照抄 `k3f9` 指的是第一句；若按整块解释，它会和
 *  同一批里的 `k3f9.2` 重叠，整批被拒。 */
export function locateSentence(
  document: DocContext,
  units: readonly RunUnit[],
  id: string,
): { from: number; to: number } | null {
  const { block, unit } = parseLocator(id)
  const inBlock: number[] = []
  for (const [position, item] of units.entries()) {
    if (document.blocks[item.blockIndex].id === block) inBlock.push(position)
  }
  if (inBlock.length === 0) return null
  const at = unit === null ? inBlock[0] : inBlock[unit - 1]
  if (at === undefined) return null
  return { from: at, to: at + 1 }
}

/** 把 ID 拆成块 ID 与句子序号（1 起）。 */
function parseLocator(id: string): { block: string; unit: number | null } {
  const cleaned = id
    .trim()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/^#/, '')
    .trim()
  const dot = cleaned.lastIndexOf('.')
  if (dot > 0) {
    const n = Number(cleaned.slice(dot + 1))
    if (Number.isInteger(n) && n > 0) return { block: cleaned.slice(0, dot), unit: n }
  }
  return { block: cleaned, unit: null }
}

/** `first` 到 `last` 这一段里，第 `block` 块的第 `n` 个单位（0 起）的序号。 */
export function unitPosition(
  units: readonly RunUnit[],
  blockIndex: number,
  indexInBlock: number,
): number {
  return units.findIndex(
    (unit) => unit.blockIndex === blockIndex && unit.indexInBlock === indexInBlock,
  )
}

/** 某个位置落在哪一块。找不到时返回 `undefined`。 */
export function blockIndexAt(document: DocContext, offset: number): number | undefined {
  if (document.blocks.length === 0) return undefined
  let found: number | undefined
  for (const block of document.blocks) {
    if (offset >= block.start && offset <= block.end) {
      found = block.index
      break
    }
    // 落在块之间的空行里：算下一块，因为用户多半在往下写。
    if (offset < block.start) {
      found = block.index
      break
    }
  }
  return found ?? document.blocks.length - 1
}
