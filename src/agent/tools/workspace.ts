/**
 * 工作区接口：让 agent 看见已打开的多个文档，并把结果落到指定文档或新文档。
 *
 * 纯类型定义，不引 DOM / Tauri。应用在 App 里实现，测试里注入假实现。
 */

import type { DocContext } from './context.ts'

export interface OpenDocumentInfo {
  /** 标签页 id，供工具引用。 */
  id: string
  name: string
  filePath?: string | null
  remotePath?: string | null
  active: boolean
  saved: boolean
  chars: number
  /** 前几个标题，帮助模型分辨文档。 */
  headings: string[]
}

export type WritePosition = 'cursor' | 'end'

export interface WriteDocumentResult {
  ok: boolean
  message: string
}

export interface CreateDocumentResult {
  ok: boolean
  id?: string
  name?: string
  message: string
}

export interface AgentWorkspace {
  listDocuments(): OpenDocumentInfo[]
  /** 按 id / 文件名 / 路径找一个已打开文档的上下文；找不到返回 null。 */
  readDocument(query: string): DocContext | null
  /** 把文本直接写到指定文档（query 为空表示当前活动文档）。 */
  writeDocument(query: string | null, text: string, position: WritePosition): WriteDocumentResult
  /** 新建一个文档标签页并写入可选内容；不切换当前活动标签，避免打断正在进行的对话。 */
  createDocument(input: { title?: string; content?: string }): CreateDocumentResult
}
