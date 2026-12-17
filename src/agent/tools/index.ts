/**
 * 工具的注册表：有哪些、怎么描述给模型、怎么执行、怎么跑。
 *
 * 一张表定三件事，避免它们在代码里各说一套：
 *   - 给模型的 JSON Schema（`specs()`）
 *   - 执行时的分发（`execute()`）
 *   - 循环里的并发策略（`howToRun()`）
 */

import type { ToolOutput, ToolRun, ToolSpec } from '../types.ts'
import type { DocContext } from './context.ts'
import { readDocument, searchDocument } from './document.ts'
import { newLedger, proposeEdits, proposedOutput, type Proposal, type ProposalLedger } from './edit.ts'
import { fetchPage, fetchUrlSpec, type PageFetcher } from './fetch.ts'
import { newFindingState, recordFinding, type FindingState } from '../findings.ts'
import { newPlanState, updatePlan, type PlanState } from './plan.ts'
import type { AgentWorkspace, WritePosition } from './workspace.ts'

/** 一个请求里工具要用的东西。 */
export interface ToolEnv {
  document: DocContext
  /** 这次请求的提议账本：同一回复里不许覆盖同一段两次。 */
  ledger: ProposalLedger
  /** 这次请求提出的所有提议，按顺序。 */
  proposals: Proposal[]
  /** 这次请求的计划：模型列出步骤，循环据此判断是否继续。 */
  plan: PlanState
  /** 这次请求记下的核查结论：外部记忆，下一步读摘要。 */
  findings: FindingState
  /** 只读（`ask` 模式）：不提供改文档的工具。 */
  canEdit: boolean
  /** 抓网页的实现：应用里走 Tauri，测试里注入假的。 */
  fetcher?: PageFetcher
  /** 这次请求已经抓了几页。 */
  fetches: number
  /** 同一 URL 只抓一次：缓存的是给模型看的文本。 */
  fetched: Map<string, string>
  /** 已打开文档 / 新建文档的工作区能力（应用提供；纯测试可不传）。 */
  workspace?: AgentWorkspace
  /** `write_document` 未显式给 position 时用哪个落点（由任务约定 target 决定）。 */
  defaultWritePosition?: WritePosition
  /** 本次任务约定的目标（new_document 时 write_document 默认落到新建文档）。 */
  taskTarget?: string
  /** create_document 创建出的文档 id，供后续 write_document 默认使用。 */
  newDocumentId?: string
}

export function newToolEnv(
  document: DocContext,
  canEdit: boolean,
  workspace?: AgentWorkspace,
): ToolEnv {
  return {
    document,
    ledger: newLedger(),
    proposals: [],
    plan: newPlanState(),
    findings: newFindingState(),
    canEdit,
    fetches: 0,
    fetched: new Map(),
    workspace,
    defaultWritePosition: 'cursor',
  }
}

const READ_DOCUMENT = 'read_document'
const SEARCH_DOCUMENT = 'search_document'
const FETCH_URL = 'fetch_url'
const RECORD_FINDING = 'record_finding'
const PROPOSE_EDIT = 'propose_edit'
const UPDATE_PLAN = 'update_plan'
const LIST_DOCUMENTS = 'list_documents'
const WRITE_DOCUMENT = 'write_document'
const CREATE_DOCUMENT = 'create_document'

export interface ToolSpecOptions {
  /** 直接写入类任务（style=direct）才提供 write_document / create_document。 */
  directWrite?: boolean
  /** 有工作区能力时才提供 list_documents。 */
  workspace?: boolean
  /** 回答类任务不提供 propose_edit（只读工具仍可查文档）。 */
  allowEdit?: boolean
}

/** 给模型的工具清单。 */
export function toolSpecs(canEdit: boolean, options: ToolSpecOptions = {}): ToolSpec[] {
  const specs: ToolSpec[] = [
    {
      name: READ_DOCUMENT,
      description:
        'Read part of the document verbatim: a whole section by its heading (subsections included), or a range of lines. Use it before revising a passage you cannot see in full. Each block comes back after its `[#id]`, as in the document section.',
      parameters: {
        type: 'object',
        properties: {
          heading: {
            type: 'string',
            description:
              'Heading text of the section to read (case-insensitive, partial match). Takes precedence over the line range.',
          },
          start_line: { type: 'integer', description: 'First line to read, 1-based.' },
          end_line: { type: 'integer', description: 'Last line to read, inclusive.' },
          document: {
            type: 'string',
            description:
              'Optional id or name of another open document from list_documents. Omit to read the current document.',
          },
        },
      },
    },
    {
      name: SEARCH_DOCUMENT,
      description:
        'Find a word or phrase in the document. Each match comes back with its line, the `[#id]` of the block (and sentence) it is in, and a short excerpt — use that id to edit it.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to search for in the document' },
          document: {
            type: 'string',
            description:
              'Optional id or name of another open document from list_documents. Omit to search the current document.',
          },
        },
        required: ['query'],
      },
    },
  ]
  specs.push(recordFindingSpec())
  specs.push(fetchUrlSpec())
  if (options.workspace) specs.push(listDocumentsSpec())
  if (canEdit && options.allowEdit !== false) specs.push(proposeEditSpec())
  if (canEdit && options.directWrite && options.allowEdit !== false) {
    specs.push(writeDocumentSpec())
    specs.push(createDocumentSpec())
  }
  specs.push(updatePlanSpec())
  return specs
}

/** `record_finding` 的 schema：一条 claim 一个结论，带来源。 */
function recordFindingSpec(): ToolSpec {
  return {
    name: RECORD_FINDING,
    description:
      'Record one checked claim, so it does not have to be held in your head or restated later. ' +
      'Use it while fact-checking: one call per claim, with the verdict and the source. ' +
      '`confirmed` and `contradicted` need a source (link, citation or document id); a claim you cannot check against one is `unverifiable` — never confirmed from memory. ' +
      'Recording the same claim again updates it. The list is shown to you at every step.',
    parameters: {
      type: 'object',
      properties: {
        claim: {
          type: 'string',
          description: 'The one fact you checked, in a sentence (the language of the document).',
        },
        verdict: {
          type: 'string',
          enum: ['confirmed', 'contradicted', 'unverifiable'],
          description:
            '`confirmed` (the source says the same), `contradicted` (the source says otherwise), `unverifiable` (no source could be checked).',
        },
        source: {
          type: 'string',
          description:
            'Where you checked it: a link, a citation, or the document id. Required unless `unverifiable`.',
        },
        confidence: {
          type: 'string',
          enum: ['high', 'medium', 'low'],
          description: 'How sure the check is; defaults to `medium`.',
        },
        note: {
          type: 'string',
          description: 'One sentence on the difference or the exact wording, when it matters.',
        },
      },
      required: ['claim', 'verdict'],
    },
  }
}

/** `update_plan` 的 schema：完整步骤列表，每步一个状态。 */
function updatePlanSpec(): ToolSpec {
  return {
    name: UPDATE_PLAN,
    description:
      'Set or update the plan for this request. Use it when the task needs more than one action — several sections, or reading before editing — and skip it for a single-passage edit. ' +
      'Send the FULL list every time, 3-6 concrete steps, one action each. Mark exactly one step `in_progress`; mark a step `done` as soon as its work is finished. ' +
      'Every step of a multi-part plan needs a `scope` (the heading it covers) and a `doneWhen` (what can be checked to call it finished). ' +
      'Work on one step at a time: do that step\'s reads and edits, then update the plan. The request does not end while steps remain open.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'The whole plan, in the order you will do it',
          items: {
            type: 'object',
            properties: {
              title: {
                type: 'string',
                description: 'One short action, in the language of your reply',
              },
              scope: {
                type: 'string',
                description:
                  'The one section this step covers, copied from the document outline (a heading), or a line range. Not a category across the whole document.',
              },
              doneWhen: {
                type: 'string',
                description:
                  'The observable check that means this step is finished, e.g. "every date in this section matches its cited source, or is marked unverifiable". Not "check it".',
              },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'done'],
                description: '`pending`, `in_progress`, or `done`',
              },
            },
            required: ['title', 'status'],
          },
        },
      },
      required: ['steps'],
    },
  }
}

/** `propose_edit` 的 schema。
 *
 *  分三段拼出来而不是一个巨大字面量：`required` 曾经因为缩进算错而
 *  落进了 `properties` 里面，真实的 MiMo 接口直接 400，而单元测试
 *  看不出 —— 结构错了也能过。
 */
function proposeEditSpec(): ToolSpec {
  const editItem = {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['replace', 'insert_before', 'insert_after', 'delete', 'append'],
        description: 'What kind of edit this is',
      },
      block: {
        type: 'string',
        description:
          'The id the edit names, as the document shows it: a block\u2019s (`k3f9` for `[#k3f9]`) or a sentence\u2019s (`k3f9.2` for `[#k3f9.2]`). Write it first.',
      },
      last_block: {
        type: 'string',
        description:
          'Only for a run of consecutive blocks: the id of the last of them, `block` being the first.',
      },
      sentences: {
        type: 'array',
        description:
          'With `replace`: only the sentences of the passage that change, in document order. The others stay exactly as they are.',
        items: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              description:
                'The sentence\u2019s id (`k3f9.2`; a paragraph\u2019s first sentence is `k3f9`)',
            },
            text: {
              type: 'string',
              description:
                'The whole sentence as it should read (markdown), or "" to take it out',
            },
          },
          required: ['id', 'text'],
        },
      },
      text: {
        type: 'string',
        description:
          'New content (markdown) for whole blocks; not with `sentences`. Required for every action except `delete`.',
      },
      reason: {
        type: 'string',
        description:
          'One short sentence, in the language of your reply, on why this change \u2014 shown on the proposal card so the user can judge it at a glance.',
      },
    },
    required: ['action'],
  }

  const parameters = {
    type: 'object',
    properties: {
      edits: {
        type: 'array',
        description: 'Every edit of this reply, in document order',
        items: editItem,
      },
    },
    required: ['edits'],
  }

  return {
    name: PROPOSE_EDIT,
    description:
      'Propose edits to the document. Each lands as a revision the user accepts or rejects \u2014 nothing changes until they decide. Every edit of the reply goes in this one call\u2019s `edits`, one item per distinct edit, in document order. ' +
      'Name the place by ids: every block starts with its id, like `[#k3f9]`, and each sentence after a paragraph\u2019s first has its own, like `[#k3f9.2]` (the first sentence goes by the block\u2019s id). Write `block` first. ' +
      'To revise prose \u2014 reword, tighten, fix words in any sentences of a paragraph or of consecutive blocks \u2014 send one `replace` with `block` (the first), `last_block` (the last, for a run) and `sentences`: only the sentences you change, each `{id, text}` with the whole sentence as it should read (`""` takes it out). Sentences you leave out stay exactly as they are \u2014 never repeat them. ' +
      '`text` is for whole blocks: with a block\u2019s id, `replace` swaps the whole block, `delete` removes it, and `insert_before`/`insert_after` add a new block next to it. `append` (no block id needed) adds new blocks at the very end of the document. Use `replace` with `text` over a run only when the sentences cannot be kept apart: a translation, or a reorganisation. ' +
      'Pictures in the passage stay as they are. The ids are not part of the text: never write them in `text`. ' +
      'Write your reply in the same message as your proposals, before the call, as done ("Cut the repeated point about cost"), not as a plan.',
    parameters,
  }
}

function listDocumentsSpec(): ToolSpec {
  return {
    name: LIST_DOCUMENTS,
    description:
      'List the documents currently open in tabs, with their id, name, path, whether they are active, saved state, size and first headings. Use it when the user refers to another open document or asks to write into a specific document.',
    parameters: { type: 'object', properties: {} },
  }
}

function writeDocumentSpec(): ToolSpec {
  return {
    name: WRITE_DOCUMENT,
    description:
      'Directly write new Markdown into a document (for direct-write tasks only — not for revisions). By default it lands at the task target: end of the document for append tasks, cursor for insert tasks. Pass `document` to write into another open document from list_documents. For existing-text edits use propose_edit instead.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'The Markdown to write, without block ids like [#k3f9].',
        },
        document: {
          type: 'string',
          description:
            'Optional id or name of the target document from list_documents. Omit for the current document.',
        },
        position: {
          type: 'string',
          enum: ['end', 'cursor'],
          description:
            'Where to insert: `end` appends after the last block; `cursor` inserts at the user cursor (or end for an inactive document). Defaults to the task target.',
        },
      },
      required: ['text'],
    },
  }
}

function createDocumentSpec(): ToolSpec {
  return {
    name: CREATE_DOCUMENT,
    description:
      'Create a new document tab and write Markdown into it. Use it when the user asks to write something in a new document. The new tab is created without switching the current tab, so the running conversation is not interrupted; return the new document id so later calls can target it.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Optional title / file name for the new document.',
        },
        content: {
          type: 'string',
          description:
            'Markdown to put in the new document. Omit to create an empty document and write to it later with write_document.',
        },
      },
    },
  }
}

/** 这个工具该怎么跑：只读的（文档与网页）并发，其余串行。 */
export function howToRun(name: string): ToolRun {
  if (name === READ_DOCUMENT || name === SEARCH_DOCUMENT || name === FETCH_URL || name === LIST_DOCUMENTS) {
    return 'concurrent'
  }
  return 'inOrder'
}

/** 执行一个工具调用。不认识的工具如实告诉模型。
 *
 *  `fetch_url` 要走网络，所以整个入口是异步的；文档类工具仍然立即返回。 */
function parseToolArgs(json: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(json) as unknown
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function documentTargetArg(args: Record<string, unknown> | null): string {
  return typeof args?.document === 'string' ? args.document.trim() : ''
}

/** 解析一个工具要操作的文档：不给 document 参数就用当前文档；给了就查工作区。 */
function resolveToolDocument(
  env: ToolEnv,
  query: string,
): { document: DocContext } | { error: ToolOutput } {
  if (query === '') return { document: env.document }
  if (!env.workspace) {
    return {
      error: {
        text: `Not run: no open-document workspace is available to resolve "${query}". Omit \`document\` to use the current document.`,
        settled: false,
        refused: true,
      },
    }
  }
  const found = env.workspace.readDocument(query)
  if (!found) {
    return {
      error: {
        text: `Not run: no open document matches "${query}". Call list_documents to see the open document ids and names.`,
        settled: false,
        refused: true,
      },
    }
  }
  return { document: found }
}

export async function executeTool(
  env: ToolEnv,
  call: { callId: string; name: string; arguments: string },
): Promise<ToolOutput> {
  const args = parseToolArgs(call.arguments)
  switch (call.name) {
    case READ_DOCUMENT: {
      const target = resolveToolDocument(env, documentTargetArg(args))
      if ('error' in target) return target.error
      return readDocument(target.document, call.arguments)
    }
    case SEARCH_DOCUMENT: {
      const target = resolveToolDocument(env, documentTargetArg(args))
      if ('error' in target) return target.error
      return searchDocument(target.document, call.arguments)
    }
    case LIST_DOCUMENTS: {
      if (!env.workspace) {
        return {
          text: 'No open-document list is available in this context.',
          settled: false,
          refused: true,
        }
      }
      const docs = env.workspace.listDocuments()
      if (docs.length === 0) return { text: 'No documents are open.', settled: false }
      const lines = docs.map((doc) => {
        const where = doc.remotePath ? `remote:${doc.remotePath}` : doc.filePath ? `path:${doc.filePath}` : 'unsaved'
        const headings = doc.headings.length > 0 ? ` headings: ${doc.headings.join(' / ')}` : ''
        return `- ${doc.active ? '[active] ' : ''}id=${doc.id} name="${doc.name}" (${where}, ${doc.saved ? 'saved' : 'unsaved'}, ${doc.chars} chars)${headings}`
      })
      return {
        text: `Open documents:\n${lines.join('\n')}\n\nUse the id or exact name as the \`document\` argument of read_document / search_document / write_document.`,
        settled: false,
      }
    }
    case WRITE_DOCUMENT: {
      if (!env.canEdit) {
        return {
          text: 'Not run: this conversation cannot change documents.',
          settled: false,
          refused: true,
        }
      }
      if (!env.workspace) {
        return {
          text: 'Not run: no document workspace is available to write into.',
          settled: false,
          refused: true,
        }
      }
      const text = typeof args?.text === 'string' ? args.text : ''
      if (text.trim() === '') {
        return { text: 'Not run: `text` is required — the Markdown to write.', settled: false, refused: true }
      }
      const position: WritePosition =
        args?.position === 'cursor' || args?.position === 'end'
          ? args.position
          : env.taskTarget === 'new_document'
            ? 'end'
            : env.defaultWritePosition ?? 'end'
      let target = documentTargetArg(args)
      if (target === '' && env.taskTarget === 'new_document') {
        if (env.newDocumentId) {
          target = env.newDocumentId
        } else {
          // 没有先调 create_document：直接写一个新文档，别误写进当前文档。
          const created = env.workspace.createDocument({ content: text })
          if (created.ok && created.id) env.newDocumentId = created.id
          return { text: created.message, settled: false, ...(created.ok ? {} : { refused: true }) }
        }
      }
      const result = env.workspace.writeDocument(target === '' ? null : target, text, position)
      return { text: result.message, settled: false, ...(result.ok ? {} : { refused: true }) }
    }
    case CREATE_DOCUMENT: {
      if (!env.canEdit) {
        return {
          text: 'Not run: this conversation cannot create documents.',
          settled: false,
          refused: true,
        }
      }
      if (!env.workspace) {
        return {
          text: 'Not run: no document workspace is available to create a document.',
          settled: false,
          refused: true,
        }
      }
      const title = typeof args?.title === 'string' ? args.title : undefined
      const content = typeof args?.content === 'string' ? args.content : undefined
      const result = env.workspace.createDocument({ title, content })
      if (result.ok && result.id) env.newDocumentId = result.id
      return { text: result.message, settled: false, ...(result.ok ? {} : { refused: true }) }
    }
    case FETCH_URL:
      return fetchPage(env, call.arguments)
    case RECORD_FINDING:
      return recordFinding(env.findings, env.plan, call.arguments)
    case UPDATE_PLAN:
      return updatePlan(env.plan, call.arguments)
    case PROPOSE_EDIT: {
      if (!env.canEdit) {
        return {
          text: `Not run: this conversation cannot change the document. Answer in your reply instead, or ask the user to switch to a mode that edits.`,
          settled: false,
          refused: true,
        }
      }
      const result = proposeEdits(env.document, call.arguments, env.ledger, call.callId)
      if ('error' in result) {
        return { text: result.error, settled: false, refused: true }
      }
      env.proposals.push(...result.proposals)
      return proposedOutput(result.proposals, result.skipped)
    }
    default:
      return {
        text: `Unknown tool: ${call.name}`,
        settled: false,
        refused: true,
      }
  }
}
