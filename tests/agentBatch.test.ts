/**
 * 阶段 B：结构化批量执行、单元级提交、真实进度、能力边界与提纲确认。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runChat, type ChatEvent, type ChatRequest, type StepTransport } from '../src/agent/chat.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import type { StepResult } from '../src/agent/types.ts'
import {
  batchPlanItems,
  detectBatch,
  documentSections,
  finishedUnits,
  locateBatchUnit,
  mentionedSectionIndexes,
  nextBatchIndex,
  type BatchState,
} from '../src/agent/batch.ts'
import { capabilityProblem, classifyTask, isOutlineConfirmation } from '../src/agent/task.ts'
import { applyChatEvent, toolSummary } from '../src/agent/panel-steps.ts'
import { finishReply, type ChatMessage } from '../src/agent/panel-helpers.ts'
import { newLedger, proposeEdits } from '../src/agent/tools/edit.ts'
import { pendingFrom } from '../src/agent/review/pending-edit.ts'

const FIVE_SECTIONS = `# 年度报告

## 第一节 概述

这是第一节的内容。

## 第二节 进展

这是第二节的内容。

## 第三节 问题

这是第三节的内容。

## 第四节 计划

这是第四节的内容。

## 第五节 总结

这是第五节的内容。`

const DOC = documentOfMarkdown(FIVE_SECTIONS)
const EMPTY = documentOfMarkdown('')

function request(transport: StepTransport, overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    provider: 'fake',
    model: 'fake',
    document: DOC,
    history: [],
    message: '逐节润色全文',
    mode: 'edit',
    uiLanguage: 'zh',
    transport,
    ...overrides,
  }
}

function settled(events: ChatEvent[], ms = 2000): Promise<ChatEvent[]> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      if (events.some((event) => event.type === 'done' || event.type === 'error')) {
        resolve(events)
        return
      }
      if (Date.now() - started > ms) {
        reject(new Error(`no settling event; got ${events.map((e) => e.type).join(',')}`))
        return
      }
      setTimeout(tick, 10)
    }
    tick()
  })
}

function sectionFromPayload(payload: Parameters<StepTransport>[0]): string {
  const turn = payload.turns[payload.turns.length - 1]
  const text = turn && turn.kind === 'user' ? turn.text : ''
  const match = /"""\n([\s\S]*?)\n"""/.exec(text)
  return match ? match[1] : text
}

function fakeSectionTransport(
  calls: string[],
  transform: (section: string, n: number) => string = (section) => `${section}\n\n修订后的内容。`,
): StepTransport {
  return (payload, callbacks) => {
    const section = sectionFromPayload(payload)
    calls.push(section)
    const index = calls.length
    queueMicrotask(() => {
      const text = transform(section, index)
      callbacks.onChunk(text)
      callbacks.onStep({ kind: 'done', text })
    })
    return { requestId: `r${index}`, cancel: () => {}, dispose: () => {} }
  }
}

// ------------------------------------------------------------------ 纯逻辑：切节与单元

test('documentSections 按顶层标题切节，并忽略总标题', () => {
  const sections = documentSections(DOC)
  assert.equal(sections.length, 5)
  assert.deepEqual(
    sections.map((s) => s.title),
    ['第一节 概述', '第二节 进展', '第三节 问题', '第四节 计划', '第五节 总结'],
  )
  const first = locateBatchUnit(DOC, {
    id: 'u1',
    index: 0,
    title: '第一节 概述',
    status: 'pending',
  })
  assert.ok(first)
  assert.match(first!.markdown, /^## 第一节 概述/)
  assert.match(first!.markdown, /这是第一节的内容/)
  assert.doesNotMatch(first!.markdown, /第二节/)
})

test('无标题文档按正文段落切分，总标题不计入单元', () => {
  const doc = documentOfMarkdown('# 总标题\n\n第一段。\n\n第二段。\n\n第三段。')
  const sections = documentSections(doc)
  assert.equal(sections.length, 3)
  assert.equal(sections[0].kind, 'paragraph')
  assert.match(sections[0].title, /第一段/)
})

test('detectBatch 按用户点名范围生成单元并识别操作类型', () => {
  const contract = classifyTask({ message: '逐节润色第 2 到第 4 节', mode: 'edit', document: DOC })
  const state = detectBatch(contract, '逐节润色第 2 到第 4 节', DOC)
  assert.ok(state)
  assert.equal(state!.op, 'polish')
  assert.deepEqual(
    state!.units.map((u) => u.title),
    ['第二节 进展', '第三节 问题', '第四节 计划'],
  )
  assert.equal(finishedUnits(state!), 0)
  assert.equal(nextBatchIndex(state!), 0)
  assert.deepEqual(mentionedSectionIndexes('第 1、3 节'), null)
  assert.deepEqual(mentionedSectionIndexes('第 1 到 3 节'), [1, 2, 3])
})

test('batchPlanItems 区分进行中、已完成与待确认', () => {
  const state: BatchState = {
    id: 'b',
    op: 'translate',
    instruction: '逐节翻译',
    units: [
      { id: 'u1', index: 0, title: 'A', status: 'done' },
      { id: 'u2', index: 1, title: 'B', status: 'awaiting_review' },
      { id: 'u3', index: 2, title: 'C', status: 'running' },
      { id: 'u4', index: 3, title: 'D', status: 'pending' },
    ],
    current: 2,
    currentChars: 0,
    status: 'running',
  }
  const items = batchPlanItems(state)
  assert.deepEqual(
    items.map((item) => item.status),
    ['done', 'done', 'in_progress', 'pending'],
  )
  assert.equal(items[1].awaitingReview, true)
  assert.equal(items[0].awaitingReview, undefined)
})

// ------------------------------------------------------------------ 批量执行：停止与继续

test('逐节润色 5 节：完成 2 节后停止，保留 2 节与进度 2/5，继续后补齐', async () => {
  const contract = classifyTask({ message: '逐节润色全文', mode: 'edit', document: DOC })
  const calls: string[] = []
  /** 第三节卡住，直到取消。 */
  const transport: StepTransport = (payload, callbacks) => {
    const section = sectionFromPayload(payload)
    calls.push(section)
    const n = calls.length
    if (n <= 2) {
      queueMicrotask(() => {
        const text = `${section}\n\n修订后的内容。`
        callbacks.onChunk(text)
        callbacks.onStep({ kind: 'done', text })
      })
    }
    return { requestId: `r${n}`, cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  let handle: ReturnType<typeof runChat> | null = null
  handle = runChat(
    request(transport, { document: DOC, message: '逐节润色全文' }),
    (event) => {
      events.push(event)
      // 第 3 节开始跑之后用户点停止。
      if (
        event.type === 'batch' &&
        event.state.current === 2 &&
        event.state.units[2]?.status === 'running' &&
        finishedUnits(event.state) === 2
      ) {
        handle?.cancel()
      }
    },
  )

  await settled(events)

  const proposals = events.filter((event) => event.type === 'proposal')
  assert.equal(proposals.length, 2)

  const batches = events
    .filter((event) => event.type === 'batch')
    .map((event) => (event.type === 'batch' ? event.state : null))
  const last = batches[batches.length - 1]!
  assert.equal(last.status, 'stopped')
  assert.equal(finishedUnits(last), 2)
  assert.equal(last.units[2].status, 'stopped')
  assert.equal(last.units[3].status, 'pending')

  const error = events.find((event) => event.type === 'error')
  assert.ok(error && error.type === 'error')
  assert.equal(error.type === 'error' ? error.status : '', 'stopped')

  // 继续：从第 3 节开始，完成剩余 3 节。
  const resumeCalls: string[] = []
  const resumeEvents: ChatEvent[] = []
  runChat(
    request(fakeSectionTransport(resumeCalls), {
      document: DOC,
      message: '逐节润色全文',
      batchResume: { state: last, contract },
    }),
    (event) => resumeEvents.push(event),
  )
  await settled(resumeEvents)
  assert.equal(resumeCalls.length, 3)
  assert.match(resumeCalls[0], /第三节 问题/)
  assert.equal(resumeEvents.filter((event) => event.type === 'proposal').length, 3)
  const done = resumeEvents.find((event) => event.type === 'done')
  assert.ok(done && done.type === 'done')
  const finalBatch = [...resumeEvents]
    .reverse()
    .find((event) => event.type === 'batch')
  assert.ok(finalBatch && finalBatch.type === 'batch')
  assert.equal(finalBatch.type === 'batch' ? finalBatch.state.status : '', 'done')
  assert.equal(finalBatch.type === 'batch' ? finishedUnits(finalBatch.state) : 0, 5)
})

test('批量单元没有改动时不生成修订提议，仍标记完成', async () => {
  const calls: string[] = []
  const events: ChatEvent[] = []
  runChat(
    request(fakeSectionTransport(calls, (section) => section), {
      document: DOC,
      message: '逐节润色全文',
    }),
    (event) => events.push(event),
  )
  await settled(events)
  assert.equal(calls.length, 5)
  assert.equal(events.filter((event) => event.type === 'proposal').length, 0)
  const finalBatch = [...events].reverse().find((event) => event.type === 'batch')
  assert.ok(finalBatch && finalBatch.type === 'batch')
  assert.equal(finalBatch.type === 'batch' ? finishedUnits(finalBatch.state) : 0, 5)
})

// ------------------------------------------------------------------ 能力边界

test('「写 1000 章」在执行前被拒绝并给出可选项', async () => {
  const problem = capabilityProblem('写 1000 章的长篇小说')
  assert.ok(problem)
  assert.match(problem!, /1000 chapters/)
  assert.match(problem!, /outline first/)
  assert.match(problem!, /one section/)
  assert.equal(capabilityProblem('写 3 章的产品介绍'), null)
  assert.ok(capabilityProblem('永不完结地写下去'))

  let called = 0
  const transport: StepTransport = () => {
    called++
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
  const events: ChatEvent[] = []
  runChat(
    request(transport, {
      document: EMPTY,
      mode: 'edit',
      message: '写 1000 章的长篇小说',
    }),
    (event) => events.push(event),
  )
  await settled(events)
  assert.equal(called, 0)
  const error = events.find((event) => event.type === 'error')
  assert.ok(error && error.type === 'error')
  assert.match(error.type === 'error' ? error.message : '', /too large for one run/)
})

// ------------------------------------------------------------------ 长篇提纲确认

test('结构化长篇先出提纲（流进气泡、不写文档），确认后按提纲直写', async () => {
  const payloads: Parameters<StepTransport>[0][] = []
  const outlineTransport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    queueMicrotask(() => {
      callbacks.onChunk('# 年度报告\n\n## 一、概述\n说明全年背景。\n\n## 二、进展\n列出关键成果。')
      callbacks.onStep({ kind: 'done', text: '# 年度报告\n\n## 一、概述\n说明全年背景。\n\n## 二、进展\n列出关键成果。' })
    })
    return { requestId: 'o', cancel: () => {}, dispose: () => {} }
  }
  const outlineEvents: ChatEvent[] = []
  runChat(
    request(outlineTransport, {
      document: EMPTY,
      mode: 'edit',
      message: '写一篇 5000 字的年度报告',
    }),
    (event) => outlineEvents.push(event),
  )
  await settled(outlineEvents)
  const outlineContract = outlineEvents.find((event) => event.type === 'contract')
  assert.ok(outlineContract && outlineContract.type === 'contract')
  assert.equal(outlineContract.type === 'contract' ? outlineContract.contract.outlineFirst : false, true)
  assert.equal(outlineEvents.some((event) => event.type === 'write'), false)
  assert.equal(outlineEvents.filter((event) => event.type === 'text').length > 0, true)
  assert.match(payloads[0].system, /OUTLINE first/)
  assert.deepEqual(payloads[0].tools, [])
  const outlineDone = outlineEvents.find((event) => event.type === 'done')
  assert.ok(outlineDone && outlineDone.type === 'done')
  assert.equal(outlineDone.type === 'done' ? outlineDone.outline : false, true)

  // 面板保存 outline 标记。
  let messages: ChatMessage[] = [
    { role: 'user', content: '写一篇 5000 字的年度报告' },
    { role: 'assistant', content: '', steps: [] },
  ]
  for (const event of outlineEvents) messages = applyChatEvent(messages, event)
  if (outlineDone.type === 'done') {
    finishReply(
      (update) => (messages = update(messages)),
      outlineDone.reply,
      outlineDone.turns,
      outlineDone.status,
      outlineDone.outline,
    )
  }
  assert.equal(messages[1].outline, true)

  // 确认按提纲写：不再出提纲，走单步直写。
  const writeEvents: ChatEvent[] = []
  const writeTransport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    queueMicrotask(() => {
      callbacks.onChunk('# 年度报告\n\n## 一、概述\n这是正文。')
      callbacks.onStep({ kind: 'done', text: '# 年度报告\n\n## 一、概述\n这是正文。' })
    })
    return { requestId: 'w', cancel: () => {}, dispose: () => {} }
  }
  const confirmation = 'Use the outline above to write the full draft into the document.'
  assert.equal(isOutlineConfirmation(confirmation), true)
  runChat(
    request(writeTransport, { document: EMPTY, mode: 'edit', message: confirmation }),
    (event) => writeEvents.push(event),
  )
  await settled(writeEvents)
  const writeContract = writeEvents.find((event) => event.type === 'contract')
  assert.ok(writeContract && writeContract.type === 'contract')
  assert.equal(writeContract.type === 'contract' ? writeContract.contract.outlineFirst : true, false)
  assert.equal(writeContract.type === 'contract' ? writeContract.contract.style : '', 'direct')
  assert.equal(writeEvents.some((event) => event.type === 'write'), true)
  assert.equal(writeEvents.some((event) => event.type === 'text'), false)
})

test('复现：5000 字论文含文献引用，空白文档不会误入核查/工具循环', async () => {
  const payloads: Parameters<StepTransport>[0][] = []
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    queueMicrotask(() => {
      callbacks.onChunk('# 论文提纲\n\n## 摘要\n概述研究。')
      callbacks.onStep({ kind: 'done', text: '# 论文提纲\n\n## 摘要\n概述研究。' })
    })
    return { requestId: 'p', cancel: () => {}, dispose: () => {} }
  }
  const events: ChatEvent[] = []
  runChat(
    request(transport, {
      document: EMPTY,
      mode: 'edit',
      message:
        '撰写一篇5000字论文，主题为：镀锡软钎焊的可焊性提升研究。要有中英文摘要，以及文献引用。',
    }),
    (event) => events.push(event),
  )
  await settled(events)
  const contract = events.find((event) => event.type === 'contract')
  assert.ok(contract && contract.type === 'contract')
  assert.equal(contract.type === 'contract' ? contract.contract.kind : '', 'compose')
  assert.equal(
    contract.type === 'contract' ? contract.contract.outlineFirst : false,
    true,
  )
  assert.equal(payloads.length, 1)
  assert.deepEqual(payloads[0].tools, [])
  assert.equal(events.some((event) => event.type === 'toolStart'), false)
  assert.equal(events.some((event) => event.type === 'proposal'), false)
  const done = events.find((event) => event.type === 'done')
  assert.ok(done && done.type === 'done')
  assert.equal(done.type === 'done' ? done.outline : false, true)
})

// ------------------------------------------------------------------ 空白文档写入提议

test('空白文档上 append 仍能生成写入提议，不再报「nothing to append to」', () => {
  const ledger = newLedger()
  const result = proposeEdits(
    EMPTY,
    JSON.stringify({
      edits: [{ action: 'append', text: '# 标题\n\n第一段。', reason: 'draft' }],
    }),
    ledger,
    'call-1',
  )
  assert.equal('error' in result, false)
  if ('error' in result) return
  assert.equal(result.proposals.length, 1)
  const proposal = result.proposals[0]
  assert.equal(proposal.expected, '')
  assert.equal(proposal.text, '# 标题\n\n第一段。')
  const pending = pendingFrom(proposal, EMPTY.text)
  assert.ok(pending)
  assert.equal(pending!.from, 0)
  assert.equal(pending!.to, 0)
})

// ------------------------------------------------------------------ 界面呈现的状态

test('路由理由与工具摘要落到消息/界面语言键', () => {
  let messages: ChatMessage[] = [{ role: 'assistant', content: '', steps: [] }]
  messages = applyChatEvent(messages, {
    type: 'route',
    mode: 'direct',
    reason: 'single short question',
  })
  assert.equal(messages[0].routeReason, 'single short question')

  assert.equal(toolSummary({ name: 'read_document', characters: 0 }), 'ai.toolSummaryRead')
  assert.equal(toolSummary({ name: 'propose_edit', characters: 0 }), 'ai.toolSummaryEdit')
  assert.equal(
    toolSummary({ name: 'fetch_url', characters: 0, refused: true }),
    'ai.toolSummaryRefused',
  )
  assert.equal(toolSummary({ name: 'unknown_tool', characters: 0 }), 'ai.toolSummaryOther')
})
