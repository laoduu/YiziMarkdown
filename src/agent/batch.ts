/**
 * 结构化批量执行：程序按文档标题/段落生成单元列表，逐单元调用模型、提交，
 * 用户能看见真实的「已完成/总数」进度。
 *
 * 与开放式 Agent 循环的区别：这里不依赖模型自己拆步骤。翻译、逐节润色这类
 * 任务天然可以按节枚举；程序编排意味着停止/失败后进度是真实的，不会出现
 * 「一步写 50 章」。
 *
 * 纯逻辑，不引 Tauri / DOM，`node --test` 能直接跑。
 */

import type { DocContext } from './tools/context.ts'
import type { PlanItem } from './tools/plan.ts'
import type { TaskContract } from './task.ts'

export type BatchOp = 'translate' | 'polish' | 'proofread' | 'rewrite' | 'compose'

export type BatchUnitStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'awaiting_review'
  | 'stopped'
  | 'failed'

export interface BatchUnit {
  id: string
  /** 在单元列表里的序号（0 起）。 */
  index: number
  /** 章节标题（无标题文档取段落首句）。 */
  title: string
  /** 创作类单元：提纲里的标题原文（含 # 层级）。 */
  heading?: string
  /** 创作类单元：提纲中这一节下的说明/要点。 */
  brief?: string
  status: BatchUnitStatus
  note?: string
}

export interface BatchState {
  id: string
  op: BatchOp
  instruction: string
  /** 创作类：用户确认的完整提纲原文（跨继续/重试保留）。 */
  outline?: string
  /** 创作类：提纲里的文档总标题。 */
  documentTitle?: string
  units: BatchUnit[]
  /** 当前正在处理/最后一次处理的单元序号；-1 表示没有。 */
  current: number
  /** 当前单元已经生成的字符数（流式进度）。 */
  currentChars: number
  status: 'running' | 'done' | 'stopped' | 'failed'
  error?: string
}

/** 文档里可以当作一个单元的一节。 */
export interface DocSection {
  title: string
  index: number
  /** 块下标（含）。 */
  from: number
  to: number
  kind: 'heading' | 'paragraph'
}

const BATCH_WORDS =
  /(逐节|各节|每一节|每节|各段|每一段|每段|全文|整篇|全篇|通篇|所有章节|全部章节|所有段落|分别|按章节|依次|逐段|section by section|each section|whole document|entire document)/i

const OP_WORDS: { op: BatchOp; pattern: RegExp }[] = [
  { op: 'translate', pattern: /翻译|translate/i },
  { op: 'proofread', pattern: /校对|错别字|病句|标点|proofread/i },
  { op: 'polish', pattern: /润色|polish/i },
  { op: 'rewrite', pattern: /改写|重写|精简|压缩|rewrite/i },
]

/** 提纲里可以直接逐节写的一节。 */
export interface OutlineSection {
  /** 标题文字（不含 #）。 */
  title: string
  /** 标题行原文（含 # 层级）；无标题的列表项为空。 */
  heading: string
  /** 标题下到下一同级标题前的说明/要点。 */
  brief: string
}

/** 列表项形式的分节（编号/项目符号列表），只取顶层项、跳过缩进子项。 */
function listOutlineSections(lines: readonly string[]): OutlineSection[] {
  const sections: OutlineSection[] = []
  for (const rawLine of lines) {
    const indent = rawLine.length - rawLine.trimStart().length
    if (indent > 1) continue
    const match = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(rawLine.trim())
    if (!match) continue
    const content = match[1].trim()
    if (content === '') continue
    sections.push({
      title: cleanOutlineTitle(content),
      heading: '',
      brief: content,
    })
  }
  return sections
}

/** 提纲标题去掉编号/加粗符号与破折号后的解释，只留短标题。 */
function cleanOutlineTitle(content: string): string {
  let text = content.trim()
  const bold = /^\*\*(.+?)\*\*/.exec(text) ?? /^__(.+?)__/.exec(text)
  if (bold) text = bold[1]
  text = text.replace(/\*\*|__|`/g, '').trim()
  const head = text.split(/\s*(?:——|—|–|\s+-\s+|[：:])\s*/)[0]?.trim()
  if (head) text = head
  if (text.length > 42) text = `${text.slice(0, 42)}…`
  return text
}

/** 把模型给出的 Markdown 提纲解析成文档标题 + 可逐节写的单元。
 *
 *  - 第一个一级标题后面还有更深层级标题时，它当文档总标题，不算单元；
 *  - 其余按最外层标题分节，子标题与要点归入所属单元；
 *  - 只有一个大标题、下面用编号/项目符号列表列各节时，按列表项分节；
 *  - 没有标题时退回按列表项/单个单元处理，保证至少有一节。 */
export function parseOutline(markdown: string): {
  documentTitle?: string
  sections: OutlineSection[]
} {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const headings: { line: number; level: number; text: string; raw: string }[] = []
  for (const [line, raw] of lines.entries()) {
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(raw.trim())
    if (match) {
      headings.push({
        line,
        level: match[1].length,
        text: match[2].trim(),
        raw: raw.trim(),
      })
    }
  }
  const listSections = listOutlineSections(lines)

  if (headings.length === 0) {
    if (listSections.length >= 2) {
      return { sections: listSections }
    }
    const text = markdown.trim()
    return text === ''
      ? { sections: [] }
      : { sections: [{ title: 'Document', heading: '', brief: text }] }
  }

  // 只有一个大标题、各节写成编号/项目符号列表：标题当文档标题，列表项当节。
  if (headings.length === 1 && listSections.length >= 2) {
    return {
      documentTitle: cleanOutlineTitle(headings[0].text),
      sections: listSections,
    }
  }

  let documentTitle: string | undefined
  let candidates = headings
  if (
    headings.length > 1 &&
    headings[0].level === 1 &&
    headings.slice(1).some((item) => item.level > 1)
  ) {
    documentTitle = cleanOutlineTitle(headings[0].text)
    candidates = headings.slice(1)
  }
  const topLevel = Math.min(...candidates.map((item) => item.level))
  // 只保留最外层标题作为单元；它们之间的子标题与要点都归入前一节。
  const starts = candidates.filter((item) => item.level === topLevel)
  if (starts.length === 0) {
    return { sections: [] }
  }
  const sections = starts.map((start, i) => {
    const nextLine = starts[i + 1]?.line ?? lines.length
    const brief = lines
      .slice(start.line + 1, nextLine)
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .join('\n')
    return { title: cleanOutlineTitle(start.text), heading: start.raw, brief }
  })
  // 标题只切出一节但正文有多个顶层列表项：不要把整篇塞进一次生成。
  if (sections.length <= 1 && listSections.length >= 2) {
    return {
      documentTitle: cleanOutlineTitle(documentTitle ?? headings[0].text),
      sections: listSections,
    }
  }
  return { documentTitle, sections }
}

/** 用户确认提纲后的创作批量：按提纲每节一个单元，逐节流式写入文档。 */
export function detectComposeBatch(
  outlineText: string,
  requestText: string,
): BatchState | null {
  const parsed = parseOutline(outlineText)
  if (parsed.sections.length === 0) return null
  const units: BatchUnit[] = parsed.sections.map((section, i) => ({
    id: `u${i + 1}`,
    index: i,
    title: section.title,
    heading: section.heading,
    brief: section.brief,
    status: 'pending',
  }))
  return {
    id: `compose-${Date.now().toString(36)}`,
    op: 'compose',
    instruction: requestText.trim(),
    outline: outlineText,
    ...(parsed.documentTitle ? { documentTitle: parsed.documentTitle } : {}),
    units,
    current: -1,
    currentChars: 0,
    status: 'running',
  }
}

/** 把文档切成节：有 ≥2 个顶层标题时按标题，否则按段落块。 */
export function documentSections(document: DocContext): DocSection[] {
  const blocks = document.blocks
  if (blocks.length === 0) return []
  const headings = blocks
    .map((block, index) => ({ block, index, level: headingLevel(block.markdown) }))
    .filter((item) => item.block.kind === 'heading')
  if (headings.length > 0) {
    // 文档开头只有一个一级标题（总标题），下面还有更深标题时，忽略总标题。
    let candidates = headings
    if (
      headings.length > 1 &&
      headings[0].level === 1 &&
      headings.slice(1).some((item) => item.level > 1)
    ) {
      candidates = headings.slice(1)
    }
    const topLevel = Math.min(...candidates.map((item) => item.level))
    const starts = candidates.filter((item) => item.level === topLevel)
    if (starts.length >= 2) {
      return starts.map((start, i) => {
        const next = starts[i + 1]
        const to = next ? next.index - 1 : blocks.length - 1
        return {
          title: headingText(blocks[start.index].markdown),
          index: i,
          from: start.index,
          to: Math.max(start.index, to),
          kind: 'heading' as const,
        }
      })
    }
  }
  // 没有可分的标题：每个正文块一段（至少两块才算批量）。文档总标题不算单元。
  const bodyBlocks = blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block.kind !== 'heading' || headings.length === 0)
  if (bodyBlocks.length < 2) return []
  return bodyBlocks.map(({ block, index }, position) => ({
    title: paragraphTitle(block.markdown),
    index: position,
    from: index,
    to: index,
    kind: 'paragraph' as const,
  }))
}

function headingLevel(markdown: string): number {
  const match = /^(#{1,6})\s/.exec(markdown.trim())
  return match ? match[1].length : 7
}

function headingText(markdown: string): string {
  return markdown
    .trim()
    .replace(/^#+\s*/, '')
    .trim()
}

function paragraphTitle(markdown: string): string {
  const first = markdown.trim().split('\n')[0].replace(/^[>\-*+]\s+/, '').trim()
  return first.length > 24 ? `${first.slice(0, 24)}…` : first || 'Paragraph'
}

/** 从消息里挑出用户点名的章节序号（1 起）；没说就返回 null。 */
export function mentionedSectionIndexes(message: string): number[] | null {
  const found = new Set<number>()
  const range = /第\s*([0-9]+|[一二两三四五六七八九十百]+)\s*(?:[到至~\-—-])\s*第?\s*([0-9]+|[一二两三四五六七八九十百]+)\s*[节段章]/g
  for (const match of message.matchAll(range)) {
    const from = parseNumber(match[1])
    const to = parseNumber(match[2])
    if (from > 0 && to >= from && to - from < 100) {
      for (let index = from; index <= to; index++) found.add(index)
    }
  }
  const single = /第\s*([0-9]+|[一二两三四五六七八九十百]+)\s*[节段章]/g
  for (const match of message.matchAll(single)) {
    const value = parseNumber(match[1])
    if (value > 0) found.add(value)
  }
  return found.size > 0 ? [...found].sort((a, b) => a - b) : null
}

function parseNumber(text: string): number {
  if (/^\d+$/.test(text)) return Number(text)
  const digits: Record<string, number> = {
    零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  }
  const units: Record<string, number> = { 十: 10, 百: 100 }
  let total = 0
  let number = 0
  for (const char of text) {
    if (char in digits) number = digits[char]
    else if (char in units) {
      if (number === 0) number = 1
      total += number * units[char]
      number = 0
    }
  }
  return total + number
}

/** 判定这次请求是否走结构化批量，以及初始单元列表。 */
export function detectBatch(
  contract: TaskContract,
  message: string,
  document: DocContext,
): BatchState | null {
  if (contract.kind !== 'revise' || contract.style !== 'review') return null
  const wantsBatch = contract.scale === 'multi' || BATCH_WORDS.test(message)
  if (!wantsBatch) return null
  const sections = documentSections(document)
  if (sections.length < 2) return null
  const mentioned = mentionedSectionIndexes(message)
  let chosen = sections
  if (mentioned) {
    const picked = sections.filter((section) => mentioned.includes(section.index + 1))
    if (picked.length > 0) chosen = picked
  }
  const op = OP_WORDS.find((entry) => entry.pattern.test(message))?.op ?? 'rewrite'
  const units: BatchUnit[] = chosen.map((section, i) => ({
    id: `u${i + 1}`,
    index: section.index,
    title: section.title,
    status: 'pending',
  }))
  return {
    id: `batch-${Date.now().toString(36)}`,
    op,
    instruction: message,
    units,
    current: -1,
    currentChars: 0,
    status: 'running',
  }
}

/** 完成（含待确认）的单元数。 */
export function finishedUnits(state: BatchState): number {
  return state.units.filter(
    (unit) => unit.status === 'done' || unit.status === 'awaiting_review',
  ).length
}

/** 第一个还没完成的单元序号；都完成返回 -1。 */
export function nextBatchIndex(state: BatchState): number {
  return state.units.findIndex(
    (unit) => unit.status !== 'done' && unit.status !== 'awaiting_review',
  )
}

/** 深拷贝一份状态，供事件传给界面（避免后续修改同一对象）。 */
export function cloneBatch(state: BatchState): BatchState {
  return { ...state, units: state.units.map((unit) => ({ ...unit })) }
}

/** 当前文档里对应这个单元的片段（按标题找；标题变了退回同序号）。 */
export function locateBatchUnit(
  document: DocContext,
  unit: BatchUnit,
): (DocSection & { markdown: string }) | null {
  const sections = documentSections(document)
  if (sections.length === 0) return null
  const byIndex = sections[unit.index]
  let section: DocSection | undefined
  if (byIndex && byIndex.title === unit.title) section = byIndex
  else {
    const matches = sections.filter((item) => item.title === unit.title)
    section = matches.length === 1 ? matches[0] : byIndex ?? matches[0]
  }
  if (!section) return null
  const markdown = document.blocks
    .slice(section.from, section.to + 1)
    .map((block) => block.markdown)
    .join('\n\n')
  return { ...section, markdown }
}

/** 批量状态 → 计划条用的 PlanItem 列表。 */
export function batchPlanItems(state: BatchState): PlanItem[] {
  return state.units.map((unit) => ({
    title: unit.title,
    scope: '',
    doneWhen: '',
    status:
      unit.status === 'awaiting_review' || unit.status === 'done'
        ? 'done'
        : unit.status === 'running'
          ? 'in_progress'
          : 'pending',
    evidence: [],
    ...(unit.status === 'awaiting_review' ? { awaitingReview: true } : {}),
  }))
}
