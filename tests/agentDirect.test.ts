/**
 * 单步直出通道：问答流式进气泡，短文案流式写进文档；改写仍走修订并标「待确认」。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runChat, type ChatEvent, type ChatRequest, type StepTransport } from '../src/agent/chat.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import type { StepResult } from '../src/agent/types.ts'
import { applyChatEvent } from '../src/agent/panel-steps.ts'
import { finishError, finishReply, type ChatMessage } from '../src/agent/panel-helpers.ts'

const EMPTY = documentOfMarkdown('')
const DOC = documentOfMarkdown('# 标题\n\n第一段内容。\n\n第二段内容。')

function request(transport: StepTransport, overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    provider: 'fake',
    model: 'fake',
    document: DOC,
    history: [],
    message: '这段写得怎么样？',
    mode: 'ask',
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

// ------------------------------------------------------------------ 问答直出

test('简单问答单步直出：正文从 text 事件流进气泡，不走路由/工具', async () => {
  const payloads: Parameters<StepTransport>[0][] = []
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    queueMicrotask(() => {
      callbacks.onChunk('这是一段')
      callbacks.onChunk('回答。')
      callbacks.onStep({ kind: 'done', text: '这是一段回答。' })
    })
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(request(transport), (event) => events.push(event))
  await settled(events)

  const contract = events.find((event) => event.type === 'contract')
  assert.ok(contract && contract.type === 'contract')
  assert.equal(contract.type === 'contract' ? contract.contract.kind : '', 'answer')
  assert.equal(contract.type === 'contract' ? contract.contract.style : '', 'reply')

  const text = events
    .filter((event) => event.type === 'text')
    .map((event) => (event.type === 'text' ? event.text : ''))
    .join('')
  assert.equal(text, '这是一段回答。')
  assert.equal(events.some((event) => event.type === 'stepText'), false)
  assert.equal(events.some((event) => event.type === 'toolStart'), false)
  assert.equal(payloads.length, 1)
  // 回答类现在走 agent 循环，带只读工具（不含 propose_edit / 写入工具）。
  const toolNames = (payloads[0].tools ?? []).map((tool) => tool.name)
  assert.ok(toolNames.includes('read_document'))
  assert.ok(!toolNames.includes('propose_edit'))
  assert.ok(!toolNames.includes('write_document'))

  const done = events.find((event) => event.type === 'done')
  assert.ok(done && done.type === 'done')
  assert.equal(done.type === 'done' ? done.reply : '', '这是一段回答。')
  assert.equal(done.type === 'done' ? done.status : '', 'done')
})

test('停止时保留已流出的正文，状态为 stopped 而不是错误', async () => {
  const transport: StepTransport = (_payload, callbacks) => {
    queueMicrotask(() => callbacks.onChunk('写了一半'))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
  const events: ChatEvent[] = []
  const handle = runChat(request(transport), (event) => events.push(event))
  await new Promise((resolve) => setTimeout(resolve, 30))
  handle.cancel()
  await settled(events)

  let message: ChatMessage[] = [
    { role: 'user', content: '这段写得怎么样？' },
    { role: 'assistant', content: '', steps: [] },
  ]
  for (const event of events) {
    message = applyChatEvent(message, event)
    if (event.type === 'error') {
      finishError((update) => (message = update(message)), () => {}, event.message, (k) => k, event.status)
    }
  }
  assert.equal(message[1].content, '写了一半')
  assert.equal(message[1].status, 'stopped')
  assert.equal(message[1].errorMessage, undefined)
})

// ------------------------------------------------------------------ 短文案直写

test('空白文档短文案：write 事件流式进文档，气泡不重复显示正文', async () => {
  const payloads: Parameters<StepTransport>[0][] = []
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    queueMicrotask(() => {
      callbacks.onChunk('第一段。')
      callbacks.onChunk('第二段。')
      callbacks.onStep({ kind: 'done', text: '第一段。第二段。' })
    })
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(
    request(transport, { document: EMPTY, mode: 'edit', message: '写一段产品介绍' }),
    (event) => events.push(event),
  )
  await settled(events)

  const contract = events.find((event) => event.type === 'contract')
  assert.ok(contract && contract.type === 'contract')
  assert.equal(contract.type === 'contract' ? contract.contract.kind : '', 'compose')
  assert.equal(contract.type === 'contract' ? contract.contract.style : '', 'direct')

  const written = events
    .filter((event) => event.type === 'write')
    .map((event) => (event.type === 'write' ? event.text : ''))
    .join('')
  assert.equal(written, '第一段。第二段。')
  assert.equal(events.some((event) => event.type === 'text'), false)
  assert.equal(payloads.length, 1)
  assert.deepEqual(payloads[0].tools, [])

  const done = events.find((event) => event.type === 'done')
  assert.ok(done && done.type === 'done')
  assert.equal(done.type === 'done' ? done.reply : 'x', '')
  assert.equal(done.type === 'done' ? done.status : '', 'done')

  // 面板按事件累积 writtenChars；正文不重复进气泡。
  let message: ChatMessage[] = [
    { role: 'user', content: '写一段产品介绍' },
    { role: 'assistant', content: '', steps: [] },
  ]
  for (const event of events) {
    message = applyChatEvent(message, event)
    if (event.type === 'done' && done.type === 'done') {
      finishReply((update) => (message = update(message)), done.reply, done.turns, done.status)
    }
  }
  assert.equal(message[1].content, '')
  assert.equal(message[1].writtenChars, 8)
  assert.ok(message[1].turns?.some((turn) => turn.kind === 'assistant'))
})

test('非流式供应商没有 chunk 时，done 前补发一次 write', async () => {
  const transport: StepTransport = (_payload, callbacks) => {
    queueMicrotask(() => callbacks.onStep({ kind: 'done', text: '只有一段。' }))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
  const events: ChatEvent[] = []
  runChat(
    request(transport, { document: EMPTY, mode: 'edit', message: '写一段产品介绍' }),
    (event) => events.push(event),
  )
  await settled(events)

  const written = events
    .filter((event) => event.type === 'write')
    .map((event) => (event.type === 'write' ? event.text : ''))
    .join('')
  assert.equal(written, '只有一段。')
})

test('直写时模型抄出的块编号会被去掉，包括跨 chunk 的编号', async () => {
  const transport: StepTransport = (_payload, callbacks) => {
    queueMicrotask(() => {
      callbacks.onChunk('[#p4')
      callbacks.onChunk('km] 第一段。')
      callbacks.onChunk('\n[#x9] 第二段。')
      callbacks.onStep({ kind: 'done', text: '[#p4km] 第一段。\n[#x9] 第二段。' })
    })
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
  const events: ChatEvent[] = []
  runChat(
    request(transport, { document: EMPTY, mode: 'edit', message: '写一段产品介绍' }),
    (event) => events.push(event),
  )
  await settled(events)

  const written = events
    .filter((event) => event.type === 'write')
    .map((event) => (event.type === 'write' ? event.text : ''))
    .join('')
  assert.equal(written, '第一段。\n第二段。')
})

test('非流式补发时同样去掉块编号', async () => {
  const transport: StepTransport = (_payload, callbacks) => {
    queueMicrotask(() => callbacks.onStep({ kind: 'done', text: '[#p4km] 只有一段。' }))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
  const events: ChatEvent[] = []
  runChat(
    request(transport, { document: EMPTY, mode: 'edit', message: '写一段产品介绍' }),
    (event) => events.push(event),
  )
  await settled(events)

  const written = events
    .filter((event) => event.type === 'write')
    .map((event) => (event.type === 'write' ? event.text : ''))
    .join('')
  assert.equal(written, '只有一段。')
})

test('停止在直写中途：已写入文档的部分保留（write 事件已发出），状态 stopped', async () => {
  const transport: StepTransport = (_payload, callbacks) => {
    queueMicrotask(() => callbacks.onChunk('已经写了一部分'))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
  const events: ChatEvent[] = []
  const handle = runChat(
    request(transport, { document: EMPTY, mode: 'edit', message: '写一段产品介绍' }),
    (event) => events.push(event),
  )
  await new Promise((resolve) => setTimeout(resolve, 30))
  handle.cancel()
  await settled(events)

  const written = events
    .filter((event) => event.type === 'write')
    .map((event) => (event.type === 'write' ? event.text : ''))
    .join('')
  assert.equal(written, '已经写了一部分')
  const error = events.find((event) => event.type === 'error')
  assert.ok(error && error.type === 'error')
  assert.equal(error.type === 'error' ? error.status : '', 'stopped')
})

// ------------------------------------------------------------------ 改写待确认

test('改写任务提出的修订把当前计划项标为待确认', async () => {
  const block = DOC.blocks[1].id
  const steps: StepResult[] = [
    {
      kind: 'toolCalls',
      turns: [
        {
          kind: 'toolCall',
          callId: 'u1',
          name: 'update_plan',
          arguments: JSON.stringify({
            steps: [
              { title: '改第一段', status: 'in_progress', scope: '第一段', doneWhen: '第一段改完' },
              { title: '改第二段', status: 'pending', scope: '第二段', doneWhen: '第二段改完' },
            ],
          }),
        },
      ],
    },
    {
      kind: 'toolCalls',
      turns: [
        {
          kind: 'toolCall',
          callId: 'p1',
          name: 'propose_edit',
          arguments: JSON.stringify({
            edits: [{ action: 'replace', block, text: '改写后的第一段。' }],
          }),
        },
      ],
    },
    {
      kind: 'toolCalls',
      turns: [
        {
          kind: 'toolCall',
          callId: 'u2',
          name: 'update_plan',
          arguments: JSON.stringify({
            steps: [
              { title: '改第一段', status: 'done', scope: '第一段', doneWhen: '第一段改完' },
              { title: '改第二段', status: 'done', scope: '第二段', doneWhen: '第二段改完' },
            ],
          }),
        },
      ],
    },
    { kind: 'done', text: '改好了。' },
  ]
  let at = 0
  const transport: StepTransport = (_payload, callbacks) => {
    const step = steps[Math.min(at++, steps.length - 1)]
    queueMicrotask(() => callbacks.onStep(step))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(
    request(transport, { mode: 'edit', message: '分别改第一段和第二段' }),
    (event) => events.push(event),
  )
  await settled(events)

  const plans = events.filter((event) => event.type === 'plan')
  assert.ok(plans.length >= 1)
  const afterProposal = events.findIndex((event) => event.type === 'proposal')
  assert.ok(afterProposal >= 0, '该有修订提议')
  const reviewPlan = events
    .slice(0, afterProposal)
    .reverse()
    .find((event) => event.type === 'plan')
  assert.ok(reviewPlan && reviewPlan.type === 'plan')
  assert.equal(
    reviewPlan.type === 'plan' ? reviewPlan.steps[0].awaitingReview : false,
    true,
  )

  const done = events.find((event) => event.type === 'done')
  assert.equal(done?.type === 'done' ? done.status : '', 'done')
})
