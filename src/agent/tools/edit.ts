/**
 * `propose_edit`：模型提议的改动，在落地之前逐项校验。
 *
 * 这里不写文档 —— 它只算出「哪一段变成什么」，交给审阅层让用户决定。
 * 校验失败时返回**可读的原因**，模型据此自己重发；用户永远看不到坏提议。
 *
 * 与 Rust 侧的 `propose_edit` 同一套语义，但校验在 TS：
 * 文档编辑只能发生在 webview 里，所以模型看到什么、我们校验什么、
 * 最后由谁落地，必须是同一份数据。
 */

import type { ToolOutput } from '../types.ts'
import type { Hunk } from '../document/compose.ts'
import { ComposeError, changesAnything, compose } from '../document/compose.ts'
import { editActionNames, editRule, needsText } from '../document/edit-actions.ts'
import type { DocContext } from './context.ts'
import { locateInRun, locateSentence, runUnitTexts, runUnits } from './context.ts'

/** 一个提议，已经过校验、可以交给审阅层。 */
export interface Proposal {
  /** 哪个调用提出的。审阅层与历史按它对应。 */
  callId: string
  action: string
  /** 起始块的 ID。 */
  block: string
  /** 结束块的 ID（跨块时）。 */
  lastBlock?: string
  /** 这段的文本在提议那一刻的样子。落地前要再比一次，对不上说明文档变了。 */
  expected: string
  /** 差异：原样的保留、改动的用新文本。 */
  hunks: Hunk[]
  /** 用户采纳后写进文档的文本。 */
  text: string
  /** 为什么会改 —— 显示在提议卡片上，让用户一眼判断。 */
  reason?: string
  /** 这段在整篇文本里的范围。 */
  range: { start: number; end: number }
}

/** 一个提议项的原始形状，来自模型给的 JSON。 */
interface EditArgs {
  action?: unknown
  block?: unknown
  last_block?: unknown
  sentences?: unknown
  text?: unknown
  reason?: unknown
}

/** 这一批提议的账本：同一个回复里不许覆盖同一段两次。
 *
 *  两条提议覆盖同一段时只有一条能落地，先到的那条留下、后到的拒绝 ——
 *  否则用户会看到两条互斥的修改。 */
export interface ProposalLedger {
  passages: { start: number; end: number }[]
  /** 这一批已经提议过的文本，供「引用自己刚提议的内容」时识别。 */
  texts: string[]
}

export function newLedger(): ProposalLedger {
  return { passages: [], texts: [] }
}

/** 校验并解析 `propose_edit` 的参数。
 *
 *  返回 `{ proposals }` 或 `{ error }` —— 后者是给模型看的原话。 */
export interface ProposalBatch {
  proposals: Proposal[]
  /** 跳过的项：重叠之类，不算整批失败，但要让模型知道。 */
  skipped: { index: number; reason: string }[]
}

/** 校验并解析 `propose_edit` 的参数。
 *
 *  一条真错（动作不认识、块找不到）就整批不落地 —— 模型是原子地想表达
 *  一组改动。但**落地的账本要一起回滚**：只回滚一半，重试时就会撞上
 *  自己上一轮留下的记录，永远失败。
 *
 *  重叠的项不算错，跳过并告诉模型 —— 见 `proposeOne` 里的说明。 */
export function proposeEdits(
  document: DocContext,
  argumentsJson: string,
  ledger: ProposalLedger,
  callId: string,
): ProposalBatch | { error: string } {
  let args: EditArgs
  try {
    args = JSON.parse(argumentsJson) as EditArgs
  } catch {
    return { error: 'Not applied: `arguments` is not valid JSON.' }
  }

  const items = (args as { edits?: unknown }).edits
  if (!Array.isArray(items) || items.length === 0) {
    return {
      error:
        'Not applied: `edits` is empty. Send one item per distinct edit, in document order.',
    }
  }

  // 先记下账本：整批失败要原样还回去。
  const before = { passages: [...ledger.passages], texts: [...ledger.texts] }
  const restore = () => {
    ledger.passages = before.passages
    ledger.texts = before.texts
  }

  const proposals: Proposal[] = []
  const skipped: { index: number; reason: string }[] = []
  for (const [index, item] of items.entries()) {
    const result = proposeOne(document, item as EditArgs, ledger, `${callId}#${index}`)
    if ('error' in result) {
      restore()
      return { error: `Edit ${index + 1} of ${items.length}: ${result.error}` }
    }
    if ('skip' in result) {
      skipped.push({ index: index + 1, reason: result.skip })
      continue
    }
    proposals.push(result.proposal)
  }
  // 一条都没成：整批算失败，别留下空账本。
  if (proposals.length === 0) {
    restore()
    const first = skipped[0]
    return {
      error: `Not applied: edit ${first.index} ${first.reason}. Send that one change on its own.`,
    }
  }
  return { proposals, skipped }
}

/** 校验一条提议。 */
/** 一条提议的结果：成了、跳过（不算失败）、或者整批失败。 */
type OneResult = { proposal: Proposal } | { skip: string } | { error: string }

function proposeOne(
  document: DocContext,
  args: EditArgs,
  ledger: ProposalLedger,
  callId: string,
): OneResult {
  const action = typeof args.action === 'string' ? args.action.trim() : ''
  const rule = editRule(action)
  if (!rule) {
    return {
      error: `Not applied: unknown action \`${action}\`. Use one of: ${editActionNames().join(', ')}.`,
    }
  }

  const text = typeof args.text === 'string' ? args.text : ''
  // 句子级的 `replace` 不带 `text`：它只发变了的句子。
  const bySentences = action === 'replace' && Array.isArray(args.sentences)
  if (needsText(action) && !bySentences && text.trim() === '') {
    return { error: `Not applied: \`${action}\` needs \`text\` — the new content.` }
  }
  // 模型有时会把文档里的 ID 一起抄进正文。
  if (containsMarker(text)) {
    return {
      error:
        'Not applied: `text` has an id in it (`[#…]`). Ids only name places; write the text without them.',
    }
  }

  const block = typeof args.block === 'string' ? args.block : ''
  if (rule.anchored && block === '') {
    return {
      error: `Not applied: \`${action}\` needs \`block\` — the id the document shows before the passage.`,
    }
  }

  // 不要位置的动作用在整篇上：`append` 接在最后一块之后。
  if (!rule.anchored) {
    return placeAtWholeDocument(document, action, text, ledger, callId)
  }

  const lastBlock = typeof args.last_block === 'string' ? args.last_block : null
  const run = resolveRun(document, block, lastBlock)
  if ('error' in run) return run
  const { first, last } = run

  if (text !== '' && changesPictures(document, first, last, text)) {
    return {
      error:
        'Not applied: a text edit never changes or removes a picture. Send the edit again leaving the picture line exactly as it is.',
    }
  }

  const units = runUnitTexts(document, first, last)
  const target = resolveTarget(document, first, last, block, args, units, action)
  if ('error' in target) return target
  const { ops } = target

  // 提议只覆盖「真正被改到的单位」，而不是整段。
  //
  // 模型一次处理一段时，可能把同一段的几处改动拆成几条提议（`edits`
  // 里两条，或两次 propose_edit）。若每条都拿整段当范围，第二条就会被
  // 判成「和第一条重叠」而拒绝 —— 模型说「edit 1 用 r3y1、edit 2 用
  // 7e94.2，不是重复」，它是对的。缩到改到的单位后两条互不重叠，
  // 先接受一条也不会让另一条失效（`remap` 会把位置移过去）。
  const touchedFrom = Math.min(...ops.map((op) => op.from))
  const touchedTo = Math.max(...ops.map((op) => op.to))
  const spans = runUnits(document, first, last)
  const slice = units.slice(touchedFrom, touchedTo)
  const localOps = ops.map((op) => ({
    ...op,
    from: op.from - touchedFrom,
    to: op.to - touchedFrom,
  }))

  let hunks: Hunk[]
  try {
    hunks = compose(slice, localOps)
  } catch (error) {
    if (error instanceof ComposeError) return { error: `Not applied: ${error.message}` }
    throw error
  }
  if (!changesAnything(hunks)) {
    return {
      error:
        'Not applied: the text is the same as the passage it replaces, so nothing would change. If the passage already reads as asked, say so in your reply.',
    }
  }

  const passage = { start: spans[touchedFrom].start, end: spans[touchedTo - 1].end }
  if (ledger.passages.some((kept) => overlaps(kept, passage))) {
    // 重叠的跳过、不整批失败：一次发五条时，第五条撞上第一条就废掉整批，
    // 模型只好重发，而重发时账本里的前四条还在 —— 会永远撞下去。
    return {
      skip: 'covers a passage an earlier edit of this reply already changes',
    }
  }
  ledger.passages.push(passage)
  for (const hunk of hunks) if (hunk.kind === 'change') ledger.texts.push(hunk.after)

  return {
    proposal: {
      callId,
      action,
      block: document.blocks[first].id,
      ...(last > first ? { lastBlock: document.blocks[last].id } : {}),
      expected: slice.join(''),
      hunks,
      text: composedTextOf(hunks),
      ...(typeof args.reason === 'string' && args.reason.trim() !== ''
        ? { reason: args.reason.trim() }
        : {}),
      range: passage,
    },
  }
}

/** `append` / `insert_at_cursor` 这类不需要块 ID 的动作。 */
function placeAtWholeDocument(
  document: DocContext,
  action: string,
  text: string,
  ledger: ProposalLedger,
  callId: string,
): { proposal: Proposal } | { error: string } {
  const last = document.blocks.length - 1
  if (last < 0) {
    // 空白文档也能提议写入：改的是「开头」，用空位置表示。
    const trimmed = text.trim()
    const hunks: Hunk[] = [{ kind: 'change', before: '', after: trimmed }]
    const passage = { start: 0, end: 0 }
    ledger.passages.push(passage)
    for (const hunk of hunks) if (hunk.kind === 'change') ledger.texts.push(hunk.after)
    return {
      proposal: {
        callId,
        action,
        block: '',
        expected: '',
        hunks,
        text: composedTextOf(hunks),
        range: passage,
      },
    }
  }
  if (containsMarker(text)) {
    return { error: 'Not applied: `text` has an id in it. Write the text without ids.' }
  }
  // 两者都接在最后一块之后：`insert_at_cursor` 的「光标」由前端另作处理，
  // 走到这里时按文末算，比静默丢内容好。
  const block = document.blocks[last]
  const hunks: Hunk[] = [{ kind: 'change', before: '', after: `\n\n${text.trim()}` }]
  const passage = { start: block.end, end: block.end }
  ledger.passages.push(passage)
  for (const hunk of hunks) if (hunk.kind === 'change') ledger.texts.push(hunk.after)
  return {
    proposal: {
      callId,
      action,
      block: block.id,
      expected: '',
      hunks,
      text: composedTextOf(hunks),
      range: passage,
    },
  }
}

/** 把 `block` .. `last_block` 解析成块序号。 */
function resolveRun(
  document: DocContext,
  block: string,
  lastBlock: string | null,
): { first: number; last: number } | { error: string } {
  const first = findBlockIndex(document, block)
  if (first === -1) {
    return {
      error: `Not applied: no block has the id \`${block}\` — the document changed since you saw it, or the id is mistyped. Use an id the document shows now (\`k3f9\` from \`[#k3f9]\`).`,
    }
  }
  if (lastBlock === null || lastBlock === block) return { first, last: first }
  const last = findBlockIndex(document, lastBlock)
  if (last === -1) {
    return { error: `Not applied: no block has the id \`${lastBlock}\`.` }
  }
  if (last < first) {
    return {
      error: `Not applied: \`last_block\` (\`${lastBlock}\`) comes before \`block\` (\`${block}\`). Give the first block as \`block\`.`,
    }
  }
  return { first, last }
}

/** 块 ID（可带句子后缀）→ 块序号。 */
function findBlockIndex(document: DocContext, id: string): number {
  const { block } = splitLocator(id)
  return document.blocks.findIndex((candidate) => candidate.id === block)
}

/** 把 ID 拆成块 ID 与句子序号（1 起，无则 `null`）。 */
function splitLocator(id: string): { block: string; unit: number | null } {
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

/** 一条提议要改哪些单位、改成的文本。 */
function resolveTarget(
  document: DocContext,
  first: number,
  last: number,
  block: string,
  args: EditArgs,
  units: readonly string[],
  action: string,
): { ops: { from: number; to: number; text: string }[] } | { error: string } {
  const unitList = runUnits(document, first, last)
  // 块 ID 指的是「这一块的起点」；跨块时范围要一直延续到 `last_block` 的末尾。
  const start = locateInRun(document, unitList, block)
  if (!start) {
    const locator = splitLocator(block)
    const count = unitList.filter((unit) => document.blocks[unit.blockIndex].id === locator.block).length
    return {
      error: `Not applied: block \`${locator.block}\` has ${count} sentence(s), so \`${block}\` names none. Use the ids the document shows before its sentences.`,
    }
  }
  // 句子 ID 只指那一句；块 ID 指整块 —— 跨块时延伸到 `last_block` 那一块的末尾。
  const namesAUnit = splitLocator(block).unit !== null
  const named = namesAUnit
    ? start
    : { from: start.from, to: unitList.length }

  // 句子级的写法：只列变了的句子。
  if (Array.isArray(args.sentences)) {
    if (action !== 'replace') {
      return {
        error:
          'Not applied: `sentences` goes with `replace` — the sentences of the passage that change, each by its id with its new text.',
      }
    }
    const items = args.sentences as { id?: unknown; text?: unknown }[]
    if (items.length === 0) {
      return {
        error:
          'Not applied: `sentences` is empty — list each sentence that changes, by its id, with its new text.',
      }
    }
    // 同一句出现两次时取后一条，不整批拒绝：模型偶尔会把同一句列两遍，
    // 为这一点重跑一次请求不值得。句子 ID 里的块 ID（`k3f9`）就是第一句 ——
    // 文档就是这么标的 —— 所以 `k3f9` 与 `k3f9.1` 也算同一句。
    const byUnit = new Map<number, { from: number; to: number; text: string }>()
    for (const item of items) {
      const id = typeof item.id === 'string' ? item.id : ''
      if (typeof item.text !== 'string') {
        return {
          error: `Not applied: the sentence \`${id}\` has no \`text\` — its new text, or "" to take it out.`,
        }
      }
      const span = locateSentence(document, unitList, id)
      if (!span) {
        return {
          error: `Not applied: \`${id}\` names no sentence of the passage. Use the ids the document shows before its sentences (\`${document.blocks[first].id}.2\`).`,
        }
      }
      byUnit.set(span.from, { from: span.from, to: span.to, text: item.text })
    }
    const ops = [...byUnit.values()].sort((a, b) => a.from - b.from)
    return { ops }
  }

  const text = typeof args.text === 'string' ? args.text : ''
  // 插入类动作只碰一个单位：句子 ID 碰那句，块 ID 碰末句（插在块之后）。
  const touched =
    action === 'insert_before'
      ? { from: named.from, to: named.from + 1 }
      : action === 'insert_after'
        ? { from: named.to - 1, to: named.to }
        : named
  return {
    ops: [
      {
        from: touched.from,
        to: touched.to,
        text: nextText(action, text, units, touched, namesAUnit),
      },
    ],
  }
}

/** 非句子级的动作在「整段或整块」上的语义。
 *
 *  用句子 ID 时是「插在这句旁边」，拼进同一句；用块 ID 时是「在这块旁边」，
 *  另起一块 —— 两者语义不同，模型也确实这么用。 */
function nextText(
  action: string,
  text: string,
  units: readonly string[],
  target: { from: number; to: number },
  onSentence: boolean,
): string {
  switch (action) {
    case 'delete':
      return ''
    case 'insert_before': {
      const kept = units[target.from]
      return onSentence
        ? `${text.trim()}${joiner(kept)}${kept.trimEnd()}`
        : `${text.trim()}\n\n${kept}`
    }
    case 'insert_after': {
      const kept = units[target.to - 1]
      return onSentence
        ? `${kept.trimEnd()}${joiner(kept)}${text.trim()}`
        : `${kept.trimEnd()}\n\n${text.trim()}`
    }
    default:
      return text
  }
}

/** 两段文字之间该不该加空格：中日文不加，其余加。 */
function joiner(text: string): string {
  return /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text) ? '' : ' '
}

/** 正文里是否带着文档的 ID 标记。 */
function containsMarker(text: string): boolean {
  return /\[#[0-9a-zA-Z-]{1,12}\]/.test(text)
}

/** 这次改动是否动了带图片的块：文本编辑永远不许碰图片。 */
function changesPictures(
  document: DocContext,
  first: number,
  last: number,
  text: string,
): boolean {
  for (let index = first; index <= last; index++) {
    const block = document.blocks[index]
    const isPicture = block.kind === 'picture' || /^\s*!\[[^\]]*\]\([^)]*\)\s*$/.test(block.markdown)
    if (!isPicture) continue
    // 改后的文本里没有这个图片的地址，就是把它删了或换了。
    const sources = [...block.markdown.matchAll(/!\[[^\]]*\]\(([^)]*)\)/g)].map((m) => m[1])
    if (sources.some((source) => !text.includes(source))) return true
  }
  return false
}

/** 两个范围是否重叠（相接不算）。 */
function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end
}

/** 差异的最终文本。 */
function composedTextOf(hunks: readonly Hunk[]): string {
  return hunks.map((hunk) => (hunk.kind === 'same' ? hunk.text : hunk.after)).join('')
}

/** 一条提议成功后告诉模型什么。 */
export function proposedOutput(
  proposals: readonly Proposal[],
  skipped: readonly { index: number; reason: string }[] = [],
): ToolOutput {
  const count = proposals.length
  const passages = proposals
    .map((proposal) => {
      const from = proposal.expected.trimEnd()
      const to = proposal.text.trimEnd()
      const unit = /[\u3400-\u9fff]/.test(to) ? 'characters' : 'words'
      return `${measure(from, unit)} → ${measure(to, unit)} ${unit}`
    })
    .join('; ')
  // 跳过的项说清楚：模型才不会以为整批都落了、也不会重发那一条。
  const left =
    skipped.length === 0
      ? ''
      : ` Edit ${skipped.map((item) => item.index).join(', ')} ${skipped.length === 1 ? 'was' : 'were'} left out: ${skipped[0].reason}. The first edit for a passage stands, so don't send it again — mention it in your reply if it matters.`
  return {
    text:
      `Edit proposed — the user now sees it in the document. ${count} change${count === 1 ? '' : 's'} (${passages}).${left} ` +
      'This is your proposal for that passage in this reply — don\'t send another one for it. ' +
      'In your reply, say in a sentence or two what you proposed and why; don\'t repeat the text.',
    settled: true,
    refused: false,
  }
}

/** 一段文字的长度，按它的语言算：中日文数字符，其余数词。 */
function measure(text: string, unit: string): number {
  if (unit === 'characters') return [...text.trim()].length
  return text.trim().split(/\s+/).filter(Boolean).length
}
