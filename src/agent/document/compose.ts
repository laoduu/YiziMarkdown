/**
 * 把「某几个单位变成某段文字」的操作组合成可审阅的差异。
 *
 * 核心约定：**没有被任何操作命名的单位，一个字节都不动。** 这让
 * 「只改第三句」真的只改第三句 —— 不重写整段，不重排空白，不动 `**`。
 *
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 */

/** 差异的一段。 */
export type Hunk =
  /** 原样保留。 */
  | { kind: 'same'; text: string }
  /** 由 `before` 变成 `after`。
   *
   *  `parts`：这次改动吃掉了多个单位时，那几段的原文 —— 前端靠它在
   *  文档里逐个定位，不必再切一次句子。 */
  | { kind: 'change'; before: string; after: string; parts?: string[] }

/** 一个操作：`units[from, to)` 变成 `text`（`from === to` 是插入，`text` 为空是删除）。 */
export interface Op {
  from: number
  to: number
  text: string
}

/** 拒绝的原因，直接给模型看。
 *
 *  不放「Not applied:」前缀 —— 那是调用方（工具层）加的，
 *  这里再加一次会出现「Not applied: Not applied: …」。 */
export class ComposeError extends Error {}

/** 把操作应用到单位上，产出差异。
 *
 *  操作顺序不影响结果（内部按 `from` 排序）；两条操作命中同一单位会被拒绝，
 *  因为同一句不可能同时改成两个样子。 */
export function compose(units: readonly string[], ops: readonly Op[]): Hunk[] {
  if (ops.length === 0) return units.map((text) => ({ kind: 'same', text }))

  const sorted = [...ops].sort((a, b) => a.from - b.from || a.to - b.to)
  for (const [index, op] of sorted.entries()) {
    if (op.from < 0 || op.to > units.length || op.from > op.to) {
      throw new ComposeError(
        `the operation names units ${op.from}..${op.to}, but the passage has ${units.length}.`,
      )
    }
    const next = sorted[index + 1]
    if (next && next.from < op.to) {
      throw new ComposeError(
        'two items name the same sentence. Give each sentence once, with its whole new text.',
      )
    }
  }

  const hunks: Hunk[] = []
  let at = 0
  for (const op of sorted) {
    for (let index = at; index < op.from; index++) {
      hunks.push({ kind: 'same', text: units[index] })
    }
    const before = units.slice(op.from, op.to).join('')
    hunks.push(...changeHunks(before, units.slice(op.from, op.to), op.text))
    at = op.to
  }
  for (let index = at; index < units.length; index++) {
    hunks.push({ kind: 'same', text: units[index] })
  }
  return hunks
}

/** 一段原文变成 `text` 的差异。
 *
 *  能认出「只是加了前缀」或「只是加了后缀」时，产出 `same` + 一小段
 *  `change`，而不是整段替换 —— 用户看到的是「加了半句」，不是
 *  「整句被换掉」，接受时也只动那半句。 */
function changeHunks(before: string, parts: readonly string[], text: string): Hunk[] {
  const kept = before.trimEnd()
  const newText = text.trim()
  const trailing = before.slice(kept.length)

  if (newText === '' ) {
    // 整段删掉。段落中间的删除保留块与块之间的换行，
    // 让上下两段不会粘在一起。
    return [{ kind: 'change', before, after: trailing.includes('\n') ? trailing : '' }]
  }
  if (newText === kept) return [{ kind: 'same', text: before }]

  const withParts = (hunk: Hunk): Hunk =>
    parts.length > 1 && hunk.kind === 'change' && hunk.before === before
      ? { ...hunk, parts: [...parts] }
      : hunk

  // 原文是新文本的前缀：只加了后缀。
  if (newText.startsWith(kept) && kept !== '') {
    return [
      { kind: 'same', text: before },
      {
        kind: 'change',
        before: '',
        after: `${newText.slice(kept.length)}${trailing.trimStart()}`,
      },
    ]
  }
  // 原文是新文本的后缀：只加了前缀。
  if (newText.endsWith(kept) && kept !== '') {
    return [
      { kind: 'change', before: '', after: newText.slice(0, newText.length - kept.length) },
      { kind: 'same', text: before },
    ]
  }
  return [withParts({ kind: 'change', before, after: `${newText}${trailing}` })]
}

/** 差异的最终文本：原样的保留、改动的用新文本。 */
export function composedText(hunks: readonly Hunk[]): string {
  return hunks
    .map((hunk) => (hunk.kind === 'same' ? hunk.text : hunk.after))
    .join('')
}

/** 用户逐条取舍后的文本：`take[k]` 是第 k 个 `change` 是否采纳
 *  （未给出的按采纳算）。 */
export function applyTake(hunks: readonly Hunk[], take: readonly boolean[]): string {
  let change = 0
  return hunks
    .map((hunk) => {
      if (hunk.kind === 'same') return hunk.text
      const use = take[change++] ?? true
      return use ? hunk.after : hunk.before
    })
    .join('')
}

/** 差异里的改动段数 —— 逐句审阅时就是可选的行数。 */
export function changeCount(hunks: readonly Hunk[]): number {
  return hunks.filter((hunk) => hunk.kind === 'change').length
}

/** 这段差异有没有真的改变文本。 */
export function changesAnything(hunks: readonly Hunk[]): boolean {
  return hunks.some((hunk) => hunk.kind === 'change' && hunk.before !== hunk.after)
}
