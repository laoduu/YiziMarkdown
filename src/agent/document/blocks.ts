/**
 * 文档的块：编辑器顶层的节点，每块一个内容哈希 ID。
 *
 * 模型看到的是 `[#k3f9] 段落文字…`；它写编辑时引用这个 ID，而不是引用文本。
 * 这样「用户改过这段」表现为「这个 ID 找不到块」，而不是「改到了别的块」——
 * 后者会静默改坏用户没想看的地方。
 *
 * 与 Rust 的 `ai_wire`/`doc_blocks` 同源概念；本文件是纯逻辑，
 * 不引 Tauri，`node --test` 能直接跑。
 */

/** 一块是什么。决定它是否按句子切分（只有 `paragraph` 切）。 */
export type BlockKind =
  | 'paragraph'
  | 'heading'
  | 'list'
  | 'quote'
  | 'code'
  | 'math'
  | 'table'
  | 'rule'
  | 'picture'
  | 'html'
  | 'footnote'
  | 'definition'
  | 'other'

/** 一块，发给模型时的形状。 */
export interface SentBlock {
  /** 内容哈希，如 `k3f9`；同内容重复时加 `-2`、`-3`。 */
  id: string
  /** 这一块的 Markdown 原文（含列表标记、标题的 `#`）。 */
  markdown: string
  kind: BlockKind
}

/** 顶层节点名 → 块类型。看不清的一律 `other`。 */
const NODE_KINDS: Record<string, BlockKind> = {
  Paragraph: 'paragraph',
  ATXHeading1: 'heading',
  ATXHeading2: 'heading',
  ATXHeading3: 'heading',
  ATXHeading4: 'heading',
  ATXHeading5: 'heading',
  ATXHeading6: 'heading',
  SetextHeading1: 'heading',
  SetextHeading2: 'heading',
  BulletList: 'list',
  OrderedList: 'list',
  Blockquote: 'quote',
  FencedCode: 'code',
  CodeBlock: 'code',
  Table: 'table',
  HorizontalRule: 'rule',
  HTMLBlock: 'html',
  CommentBlock: 'html',
  ProcessingInstructionBlock: 'html',
  LinkReference: 'definition',
}

/** 顶层节点名 → 块类型。 */
export function blockKindOf(nodeName: string): BlockKind {
  return NODE_KINDS[nodeName] ?? 'other'
}

/** 顶层节点里算作「块」的那些。其余（如 `Document` 本身）跳过。 */
export const BLOCK_NODE_NAMES: ReadonlySet<string> = new Set(Object.keys(NODE_KINDS))

/** 一段文本的 FNV-1a 哈希，写成 4 位 base-36。 */
export function hashId(text: string): string {
  let h = 0x811c9dc5
  for (const byte of new TextEncoder().encode(text)) {
    h ^= byte
    h = Math.imul(h, 0x01000193) >>> 0
  }
  let out = ''
  for (let i = 0; i < 4; i++) {
    const digit = h % 36
    out += digit < 10 ? String.fromCharCode(48 + digit) : String.fromCharCode(87 + digit)
    h = Math.floor(h / 36)
  }
  return out
}

/** 各块的 ID，按顺序：哈希本身；同样的原文第二次起加 `-2`、`-3`。 */
export function blockIds(markdowns: readonly string[]): string[] {
  const seen = new Map<string, number>()
  return markdowns.map((markdown) => {
    const base = hashId(markdown)
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    return n === 1 ? base : `${base}-${n}`
  })
}

/** 一组原文 → 块。 */
export function blocksOf(markdowns: readonly { markdown: string; kind: BlockKind }[]): SentBlock[] {
  const ids = blockIds(markdowns.map((block) => block.markdown))
  return markdowns.map((block, index) => ({ id: ids[index], ...block }))
}

/** 一个模型可能写的 ID（`k3f9`、`#k3f9`、`[#k3f9]`、`k3f9.2`）拆成
 *  块 ID 与句子序号（1 起；无序号时为 `null`）。 */
export function parseUnitId(raw: string): { block: string; unit: number | null } {
  const id = cleanId(raw)
  const dot = id.lastIndexOf('.')
  if (dot > 0) {
    const n = Number(id.slice(dot + 1))
    if (Number.isInteger(n) && n > 0) return { block: id.slice(0, dot), unit: n }
  }
  return { block: id, unit: null }
}

/** 去掉模型可能带上的 `[` `]` `#` 与空白。 */
export function cleanId(raw: string): string {
  return raw
    .trim()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/^#/, '')
    .trim()
}

/** 文档最开头的 front matter（`---` … `---` 或 `---` … `...`）的长度，
 *  没有则是 0。
 *
 *  front matter 不参与块切分：它是配置不是正文，模型不该改它。 */
export function frontMatterEnd(text: string): number {
  if (!/^---[ \t]*\r?\n/.test(text)) return 0
  const rest = text.slice(text.indexOf('\n') + 1)
  const closing = /^(---|\.\.\.)[ \t]*(\r?\n|$)/gm
  const found = closing.exec(rest)
  if (!found) return 0
  // 结尾标记那一行（含换行）也要算进去。
  const after = rest.slice(found.index + found[0].length)
  return text.length - after.length
}

/** 没有编辑器在背后时（快照、测试、远程文件）按空行切块。
 *
 *  lezer 在用户打到一半时可能给不出完整语法树，这条路是兜底：
 *  它只按空行切，永不抛异常。
 *
 *  行内 Markdown 不影响切分，因为空行永远是段落边界。 */
export function blocksFromMarkdown(text: string): SentBlock[] {
  const offset = frontMatterEnd(text)
  const body = text.slice(offset)
  const spans = paragraphs(body)
  const blocks = spans.map(({ start, end }) => {
    const markdown = body.slice(start, end)
    return { markdown, kind: kindFromMarkdown(markdown) }
  })
  return blocksOf(blocks)
}

/** 按空行切段落，返回相对 `text` 的 `[start, end)`。
 *
 *  代码块与 front matter 里的空行不算边界：围栏内的空行属于同一块。 */
export function paragraphs(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = []
  let start: number | null = null
  let fence: string | null = null
  let at = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    const fenceMatch = /^(```+|~~~+)/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (fence === null) fence = marker
      else if (fence === marker) fence = null
    }
    const blank = trimmed === ''
    if (blank && fence === null) {
      if (start !== null) {
        spans.push({ start, end: at })
        start = null
      }
    } else if (start === null) {
      start = at
    }
    at += line.length + 1
  }
  if (start !== null) spans.push({ start, end: Math.min(at, text.length) })
  // 去掉尾随空行，与 lezer 的节点范围一致。
  return spans.map((span) => ({
    start: span.start,
    end: text.slice(span.start, span.end).replace(/\s+$/, '').length + span.start,
  }))
}

/** 从 Markdown 首行推断块类型（兜底切分用，不如 lezer 准）。 */
export function kindFromMarkdown(markdown: string): BlockKind {
  const first = markdown.trimStart()
  if (/^```|^~~~/.test(first)) return 'code'
  if (/^(?: {0,3}#{1,6}[ \t])/.test(first)) return 'heading'
  if (/^(?: {0,3}>)/.test(first)) return 'quote'
  if (/^(?: {0,3})(?:[-*+]|\d+[.)])[ \t]/.test(first)) return 'list'
  if (/^(?: {0,3})(?:\*\s*){3,}$|^(?: {0,3})(?:-\s*){3,}$|^(?: {0,3})(?:_\s*){3,}$/m.test(first))
    return 'rule'
  if (/^(?: {0,3})\|/.test(first)) return 'table'
  if (/^(?: {0,3})<\w/.test(first)) return 'html'
  if (/^(?: {0,3})!\[[^\]]*\]\([^)]*\)\s*$/.test(first)) return 'picture'
  if (/^(?: {0,3})\[[^\]]+\]:/.test(first)) return 'definition'
  return 'paragraph'
}

/** 在一组块里找索引；找不到返回 -1。 */
export function findBlock(blocks: readonly SentBlock[], id: string): number {
  const { block } = parseUnitId(id)
  return blocks.findIndex((candidate) => candidate.id === block)
}

/** `block` 到 `lastBlock`（含）的连续块范围；起止顺序不对或任一不存在则 `null`。 */
export function runOf(
  blocks: readonly SentBlock[],
  block: string,
  lastBlock?: string | null,
): { first: number; last: number } | null {
  const first = findBlock(blocks, block)
  if (first === -1) return null
  if (!lastBlock) return { first, last: first }
  const last = findBlock(blocks, lastBlock)
  if (last === -1 || last < first) return null
  return { first, last }
}
