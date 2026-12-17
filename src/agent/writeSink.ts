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
  /** 撤回这次写入已经追加的全部文本（逐节写作中停止/出错时丢掉半截当前节）。 */
  rollback: () => void
}

/** 写入目标：光标处、文末，或新建文档。 */
export type WriteTarget = 'cursor' | 'end' | 'new_document'

/** 文末追加时，与已有内容之间的分隔。 */
export function endInsertionPrefix(docText: string): string {
  if (docText.length === 0) return ''
  if (docText.endsWith('\n\n')) return ''
  return docText.endsWith('\n') ? '\n' : '\n\n'
}

/** 任务目标 → 编辑器写入目标。 */
export function writeTargetOf(
  target: 'chat' | 'cursor' | 'end' | 'document' | 'selection' | 'new_document',
): WriteTarget {
  if (target === 'end') return 'end'
  if (target === 'new_document') return 'new_document'
  return 'cursor'
}

/** 文档块/句子编号：`[#p4km]`、`[#p4km.2]`。模型看到的是带编号的文档，
 *  生成文档正文时可能把编号也抄进来；编号不是正文的一部分。 */
const BLOCK_MARKER = /^\[#[0-9a-z][0-9a-z-]*(?:\.[0-9]+)?\][ \t]?/i

/** 去掉每行行首的块/句子编号（整段文本版本，用于测试与非流式补发）。 */
export function stripBlockIds(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(BLOCK_MARKER, ''))
    .join('\n')
}

/** 流式去掉行首块编号：编号可能被切在两个 chunk 之间，所以要留少量缓冲。 */
export class IdStripper {
  private buffer = ''
  private atLineStart = true

  /** 追加一个流片段，返回现在可以安全输出的文本。 */
  push(chunk: string): string {
    if (chunk === '') return ''
    this.buffer += chunk
    let out = ''
    for (;;) {
      if (this.buffer === '') break
      if (this.atLineStart && this.buffer.startsWith('[')) {
        const marker = BLOCK_MARKER.exec(this.buffer)
        if (marker) {
          this.buffer = this.buffer.slice(marker[0].length)
          continue
        }
        // 还可能是编号的前半截：等下一个 chunk；不是编号则照常输出。
        if (this.buffer.length <= 40 && /^\[#?[0-9a-z.-]*$/i.test(this.buffer)) break
      }
      const newline = this.buffer.indexOf('\n')
      if (newline === -1) {
        out += this.buffer
        this.atLineStart = false
        this.buffer = ''
        break
      }
      out += this.buffer.slice(0, newline + 1)
      this.buffer = this.buffer.slice(newline + 1)
      this.atLineStart = true
    }
    return out
  }

  /** 输出最后剩下的文本（如果等编号等到结束，就原样放出去）。 */
  flush(): string {
    const out = this.buffer
    this.buffer = ''
    this.atLineStart = false
    return out
  }
}
