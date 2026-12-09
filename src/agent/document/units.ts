/**
 * 一个块里的「单位」：段落按句子切，其余块整体算一个单位。
 *
 * 单位是编辑的最小定位粒度 —— 模型发 `k3f9.2` 表示「这个块的第 2 句」。
 * 单位的文本按顺序拼起来必须**逐字节**等于块的原文，否则接受编辑时
 * 会把用户没碰过的空白或换行吃掉。
 *
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 *
 * 为什么不用 `Intl.Segmenter` 的类型：项目的 `tsconfig` 是 `lib: ES2020`，
 * 里面没有它的声明。运行时会用（存在时），但类型上走一个本地接口，
 * 免得为这点事去改构建配置。
 */

import type { BlockKind } from './blocks.ts'

/** 一个单位在块内的 `[start, end)` 字节偏移。 */
export type UnitSpan = readonly [start: number, end: number]

/** `Intl.Segmenter` 用到的部分，只声明我们实际调的。 */
interface SentenceSegmenter {
  segment(input: string): Iterable<{ segment: string; index: number }>
}

/** 行内 Markdown：句子边界不能落在这里面。
 *
 *  代码片段、公式、链接目标、自动链接、裸地址里的句点不是句号。 */
const INLINE = /`+[^`]*`+|\$[^$\n]+\$|\]\([^)\n]*\)|<[a-zA-Z][^>\n]*>|https?:\/\/[^\s)\]>]+/g

/** 退化的句子边界：没有 `Intl.Segmenter` 的老引擎用。
 *
 *  句末标点后跟可选的引号/括号，再跟空白。中英文标点都认。 */
const FALLBACK_BOUNDARY = /[.!?。！？…]+["'”’」』）)》】]*\s*/g

/** 一个块里各单位的范围。
 *
 *  只有 `paragraph` 切句子；标题、列表、表格、代码、图片、引用里的
 *  多句话算一个整体 —— 它们是结构，不该被逐句拆开。 */
export function unitSpans(markdown: string, kind: BlockKind): UnitSpan[] {
  if (kind !== 'paragraph' || markdown === '') return [[0, markdown.length]]

  const inline: UnitSpan[] = []
  for (const match of markdown.matchAll(INLINE)) {
    const start = match.index ?? 0
    inline.push([start, start + match[0].length])
  }
  /** 这个位置是否落在行内 Markdown 里面。 */
  const insideInline = (at: number) => inline.some(([start, end]) => start < at && at < end)

  const spans: [number, number][] = []
  for (const [start, end] of boundaries(markdown)) {
    const text = markdown.slice(start, end)
    const last = spans.length > 0 ? spans[spans.length - 1] : null
    // 纯空白的片段（分段器在换行后切的）归前一句；
    // 切点落在行内 Markdown 里的也归前一句。
    if (last && (!text.trim() || insideInline(start))) last[1] = end
    else spans.push([start, end])
  }
  if (spans.length === 0) spans.push([0, markdown.length])
  return spans
}

/** 句子的 `[start, end)`，用 `Intl.Segmenter`（UAX #29）；没有就退化成正则。 */
function boundaries(markdown: string): UnitSpan[] {
  const segmenter = makeSegmenter()
  if (!segmenter) {
    const spans: UnitSpan[] = []
    let at = 0
    for (const match of markdown.matchAll(FALLBACK_BOUNDARY)) {
      const end = (match.index ?? 0) + match[0].length
      if (end > at) {
        spans.push([at, end])
        at = end
      }
    }
    if (at < markdown.length) spans.push([at, markdown.length])
    return spans
  }
  const spans: UnitSpan[] = []
  for (const segment of segmenter.segment(markdown)) {
    spans.push([segment.index, segment.index + segment.segment.length])
  }
  return spans
}

let cached: SentenceSegmenter | null | undefined

/** 这台机器上的句子分段器；不支持时为 `null`（老 WebKitGTK）。 */
function makeSegmenter(): SentenceSegmenter | null {
  if (cached !== undefined) return cached
  cached = segmenterConstructor()
    ? new (segmenterConstructor() as new (
        locale?: string,
        options?: { granularity: string },
      ) => SentenceSegmenter)(undefined, { granularity: 'sentence' })
    : null
  return cached
}

/** `Intl.Segmenter` 的构造器，没有则 `undefined`。 */
function segmenterConstructor():
  | (new (locale?: string, options?: { granularity: string }) => SentenceSegmenter)
  | undefined {
  if (typeof Intl === 'undefined') return undefined
  return (Intl as unknown as {
    Segmenter?: new (
      locale?: string,
      options?: { granularity: string },
    ) => SentenceSegmenter
  }).Segmenter
}

/** 丢掉缓存的分段器，下一次调用重新检测。
 *
 *  给测试用：模拟「老引擎没有 `Intl.Segmenter`」时，必须先让缓存失效，
 *  否则永远走不到兜底那条路 —— 那会让兜底形同虚设却测不出来。 */
export function forgetSegmenter(): void {
  cached = undefined
}

/** 一个块各单位在文档里的绝对范围，给定块在文档中的起点。 */
export function absoluteUnits(blockStart: number, markdown: string, kind: BlockKind): UnitSpan[] {
  return unitSpans(markdown, kind).map(
    ([start, end]) => [blockStart + start, blockStart + end] as const,
  )
}

/** 一个块的各单位文本。 */
export function unitTexts(markdown: string, kind: BlockKind): string[] {
  return unitSpans(markdown, kind).map(([start, end]) => markdown.slice(start, end))
}

/** 第 `n` 个单位（1 起）的 ID。 */
export function unitId(blockId: string, n: number): string {
  return `${blockId}.${n}`
}

/** 单位的 ID：第 1 个单位用块自己的 ID，其余用 `块ID.n`。
 *
 *  第 1 句用块 ID 是因为块的原文已经包含了它 —— 行内再标一次是冗余。 */
export function idOfUnit(blockId: string, index: number): string {
  return index === 0 ? blockId : unitId(blockId, index + 1)
}
