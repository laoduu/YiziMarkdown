/**
 * 编辑动作表 —— 前后端共用的一份定义。
 *
 * Rust 侧用 `include_str!` 编进同一个文件（如果以后需要在那儿校验），
 * 所以这里的字段改动必须两边一起看。
 *
 * - `anchored`：这个动作要一个位置（块 ID 或句子 ID）；否则作用于
 *   用户的选区、光标或文档末尾。
 * - `text`：这个动作要新内容；`delete` 不要。
 */

export interface EditActionRule {
  action: string
  /** 需要一个 ID 指位置。 */
  anchored: boolean
  /** 需要 `text`。 */
  text: boolean
}

export const EDIT_ACTIONS: readonly EditActionRule[] = [
  { action: 'replace', anchored: true, text: true },
  { action: 'insert_before', anchored: true, text: true },
  { action: 'insert_after', anchored: true, text: true },
  { action: 'delete', anchored: true, text: false },
  { action: 'append', anchored: false, text: true },
  { action: 'insert_at_cursor', anchored: false, text: true },
]

const BY_ACTION = new Map(EDIT_ACTIONS.map((rule) => [rule.action, rule]))

/** 这个动作的规则；不认识的动作返回 `undefined`。 */
export function editRule(action: string): EditActionRule | undefined {
  return BY_ACTION.get(action)
}

/** 全部动作名，用于「不认识这个动作」的报错。 */
export function editActionNames(): string[] {
  return EDIT_ACTIONS.map((rule) => rule.action)
}

/** 这个动作是否需要 `text`。不认识的动作按「需要」处理 —— 宁缺勿错。 */
export function needsText(action: string): boolean {
  return BY_ACTION.get(action)?.text ?? true
}
