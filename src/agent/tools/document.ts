/**
 * 读文档的两个工具：`read_document` 与 `search_document`。
 *
 * 都只读，所以同一步里可以并发跑。返回的文本带块 ID，模型据此写编辑。
 */

import type { ToolOutput } from '../types.ts'
import { annotateBlocksOnly } from '../document/annotate.ts'
import { blocksFromMarkdown, frontMatterEnd } from '../document/blocks.ts'
import { unitSpans } from '../document/units.ts'
import type { DocContext } from './context.ts'
import { blockIndexAt, placeDocument } from './context.ts'

/** 一次最多返回多少单位，防止一句「读全文」把上下文撑爆。 */
const READ_UNIT_LIMIT = 400
/** 搜索最多返回多少处。 */
const SEARCH_LIMIT = 40

/** `read_document`：按标题或行范围读一段。 */
export function readDocument(document: DocContext, argumentsJson: string): ToolOutput {
  const args = parseArgs(argumentsJson)
  if ('error' in args) return args.error
  const { heading, startLine, endLine } = args

  const chosen = pickBlocks(document, heading, startLine, endLine)
  if ('error' in chosen) return chosen.error
  const { first, last } = chosen

  const shown = document.blocks.slice(first, last + 1)
  const units = shown.reduce(
    (sum, block) => sum + Math.max(1, countUnits(block.markdown, block.kind)),
    0,
  )
  const truncated = units > READ_UNIT_LIMIT
  const kept = truncated ? trimToUnits(document, first, last, READ_UNIT_LIMIT) : { first, last }
  const body = annotateBlocksOnly(document.blocks.slice(kept.first, kept.last + 1))
  const note = truncated
    ? `\n\n(Stopped at ${READ_UNIT_LIMIT} sentences — this passage is longer. Read the rest with a line range.)`
    : ''
  return {
    text: `Blocks ${kept.first + 1}–${kept.last + 1} of ${document.blocks.length}:\n\n${body}${note}`,
    settled: false,
  }
}

/** `search_document`：找文本，给出它所在的块与句子 ID。 */
export function searchDocument(document: DocContext, argumentsJson: string): ToolOutput {
  const args = parseArgs(argumentsJson)
  if ('error' in args) return args.error
  const query = args.query
  if (!query) {
    return failure('Not run: `query` is required — the text to look for.')
  }

  const needle = query.toLowerCase()
  const hits: string[] = []
  for (const block of document.blocks) {
    const haystack = block.markdown.toLowerCase()
    let at = haystack.indexOf(needle)
    while (at !== -1 && hits.length < SEARCH_LIMIT) {
      const before = block.markdown.slice(0, at)
      const line = before.split('\n').length
      const column = at - before.lastIndexOf('\n')
      // 命中落在哪一句上，也给出来：模型常常要直接改那一句。
      const unit = unitAt(block.markdown, at)
      const id = unit > 1 ? `${block.id}.${unit}` : block.id
      const excerpt = excerptOf(block.markdown, at, query.length)
      hits.push(`  line ${line}:${column} [#${id}] ${excerpt}`)
      at = haystack.indexOf(needle, at + Math.max(1, needle.length))
    }
    if (hits.length >= SEARCH_LIMIT) break
  }

  if (hits.length === 0) {
    return {
      text: `No match for "${query}" in the document.`,
      settled: false,
    }
  }
  const more =
    hits.length >= SEARCH_LIMIT ? `\n(Stopped at ${SEARCH_LIMIT} matches — narrow the query.)` : ''
  return {
    text: `${hits.length} match${hits.length === 1 ? '' : 'es'} for "${query}":\n${hits.join('\n')}${more}`,
    settled: false,
  }
}

/** 解析参数；不合法时给出工具结果形式的错误。 */
function parseArgs(
  argumentsJson: string,
):
  | { heading: string; startLine?: number; endLine?: number; query: string }
  | { error: ToolOutput } {
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsJson)
  } catch {
    return { error: failure('Not run: `arguments` is not valid JSON.') }
  }
  const args = (parsed ?? {}) as Record<string, unknown>
  return {
    heading: typeof args.heading === 'string' ? args.heading.trim() : '',
    startLine: asPositiveInt(args.start_line),
    endLine: asPositiveInt(args.end_line),
    query: typeof args.query === 'string' ? args.query.trim() : '',
  }
}

function asPositiveInt(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

/** 按标题或行范围挑块。标题优先。 */
function pickBlocks(
  document: DocContext,
  heading: string,
  startLine?: number,
  endLine?: number,
): { first: number; last: number } | { error: ToolOutput } {
  if (heading) {
    const found = findHeading(document, heading)
    if ('error' in found) return found
    return { first: found.index, last: sectionEnd(document, found.index) }
  }
  if (startLine !== undefined) {
    const last = endLine ?? startLine
    const first = blockAtLine(document, startLine)
    const end = blockAtLine(document, last)
    if (first === -1 || end === -1) {
      return {
        error: failure(
          `Not run: the document has ${document.text.split('\n').length} lines. Give a line range inside it.`,
        ),
      }
    }
    return { first, last: Math.max(first, end) }
  }
  // 什么都没给：给一个提纲，让模型自己决定读哪段。
  return {
    error: {
      text: `Not run: give \`heading\` or \`start_line\`. The document has ${document.blocks.length} blocks:\n\n${outline(document)}`,
      settled: false,
    },
  }
}

/** 按标题找块，大小写不敏感、允许部分匹配。 */
function findHeading(
  document: DocContext,
  heading: string,
): { index: number } | { error: ToolOutput } {
  const needle = heading.toLowerCase().replace(/^#+\s*/, '').trim()
  const matches = document.blocks
    .map((block, index) => ({ block, index }))
    .filter(
      ({ block }) =>
        block.kind === 'heading' &&
        block.markdown.replace(/^#+\s*/, '').trim().toLowerCase().includes(needle),
    )
  if (matches.length === 0) {
    return {
      error: failure(
        `Not run: no heading contains "${heading}". The document's headings:\n\n${outline(document)}`,
      ),
    }
  }
  if (matches.length > 1) {
    const list = matches
      .map(({ block }) => `  ${block.markdown.replace(/^#+\s*/, '')}`)
      .join('\n')
    return {
      error: failure(
        `Not run: "${heading}" matches ${matches.length} headings. Use more of the title:\n${list}`,
      ),
    }
  }
  return { index: matches[0].index }
}

/** 一个标题的节延伸到下一个同级或更高级标题之前。 */
function sectionEnd(document: DocContext, index: number): number {
  const level = headingLevel(document.blocks[index].markdown)
  for (let at = index + 1; at < document.blocks.length; at++) {
    const block = document.blocks[at]
    if (block.kind === 'heading' && headingLevel(block.markdown) <= level) return at - 1
  }
  return document.blocks.length - 1
}

function headingLevel(markdown: string): number {
  const match = /^(#{1,6})\s/.exec(markdown.trim())
  return match ? match[1].length : 7
}

/** 某一行落在哪一块里。
 *
 *  块与块之间有一个空行（`SEPARATOR`），行号要把它算进去，
 *  否则越往后偏得越多。 */
function blockAtLine(document: DocContext, line: number): number {
  // 每块的行数，加上它后面那个空行。
  let at = 1
  for (const [index, block] of document.blocks.entries()) {
    const lines = block.markdown.split('\n').length
    if (line >= at && line < at + lines) return index
    at += lines + (index + 1 < document.blocks.length ? 1 : 0)
  }
  return -1
}

/** 文档的提纲：标题与它们所在的块号。 */
function outline(document: DocContext): string {
  const headings = document.blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block.kind === 'heading')
  if (headings.length === 0) return '(no headings — use start_line)'
  return headings
    .map(({ block, index }) => `  #${index + 1} ${block.markdown.replace(/^#+\s*/, '')}`)
    .join('\n')
}

/** 一段块里有几个单位。 */
function countUnits(markdown: string, kind: string): number {
  // 只有段落会被切成多句；这里只用于估算，不追求精确。
  if (kind !== 'paragraph') return 1
  return Math.max(1, Math.ceil(markdown.length / 80))
}

/** 把一段裁到大约 `limit` 个单位。 */
function trimToUnits(
  document: DocContext,
  first: number,
  last: number,
  limit: number,
): { first: number; last: number } {
  let units = 0
  for (let index = first; index <= last; index++) {
    units += countUnits(document.blocks[index].markdown, document.blocks[index].kind)
    if (units > limit) return { first, last: Math.max(first, index - 1) }
  }
  return { first, last }
}

/** 命中位置落在块的哪一句（1 起）。 */
function unitAt(markdown: string, offset: number): number {
  // 用与切分相同的规则，避免「搜索说第 2 句、编辑说第 3 句」。
  const spans = unitSpans(markdown, 'paragraph')
  for (const [index, [start, end]] of spans.entries()) {
    if (offset >= start && offset < end) return index + 1
  }
  return 1
}

/** 命中处前后的一小段，换行压成空格。 */
function excerptOf(markdown: string, at: number, length: number): string {
  const from = Math.max(0, at - 30)
  const to = Math.min(markdown.length, at + length + 30)
  const text = markdown.slice(from, to).replace(/\s+/g, ' ').trim()
  return `${from > 0 ? '…' : ''}${text}${to < markdown.length ? '…' : ''}`
}

/** 一个失败的工具结果。 */
function failure(text: string): ToolOutput {
  return { text, settled: false, refused: true }
}

/** 从一份 Markdown 文本建文档（给「没有编辑器」的场景与测试用）。 */
export function documentOfMarkdown(text: string): DocContext {
  const cut = frontMatterEnd(text)
  return placeDocument(
    blocksFromMarkdown(text).map((block) => ({ markdown: block.markdown, kind: block.kind })),
    text.slice(0, cut),
  )
}

/** 从编辑器的文档文本建文档。
 *
 *  `cursor` 是光标在全文里的位置：长文档超预算时，以它所在的块为中心
 *  取窗口。与 `documentOfMarkdown` 是同一件事，只是多记住光标在哪。 */
export function placeDocumentFromView(text: string, cursor?: number): DocContext {
  const document = documentOfMarkdown(text)
  if (cursor === undefined) return document
  const focus = blockIndexAt(document, cursor)
  return focus === undefined ? document : { ...document, focusBlock: focus }
}
