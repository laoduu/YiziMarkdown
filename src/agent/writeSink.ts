/**
 * 直接写入文档的落点类型与拼接规则。
 *
 * 生成类任务把模型输出逐字插入文档；这里只放纯逻辑（插入分隔、落点判断），
 * 真正的 CodeMirror 事务在 Editor 的 `beginAgentWrite` 里。
 */

/** 一个进行中的文档写入：流式追加，结束/停止都保留已写内容。 */
export interface AgentWriteHandle {
  /** 追加一段生成文本（逐字进入文档）。 */
  append: (text: string) => void
  /** 结束写入（关闭撤销组）；停止或出错时也调用，已写内容保留。 */
  finish: () => void
}

/** 写入目标：光标处，还是文末。 */
export type WriteTarget = 'cursor' | 'end'

/** 文末追加时，与已有内容之间的分隔。 */
export function endInsertionPrefix(docText: string): string {
  if (docText.length === 0) return ''
  if (docText.endsWith('\n\n')) return ''
  return docText.endsWith('\n') ? '\n' : '\n\n'
}

/** 任务目标 → 编辑器写入目标。 */
export function writeTargetOf(target: 'chat' | 'cursor' | 'end' | 'document' | 'selection'): WriteTarget {
  return target === 'end' ? 'end' : 'cursor'
}
