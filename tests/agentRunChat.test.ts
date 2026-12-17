/**
 * `runChat` 的接线：工具循环、提议事件、取消。
 *
 * 用假的 transport 驱动 —— 不碰网络、不碰 Tauri。这一步要锁住的是：
 * **取消一定能换来一次收尾事件**（否则面板的「停止」按钮永远下不去）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runChat, type ChatEvent, type ChatRequest, type StepTransport } from '../src/agent/chat.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import type { StepResult } from '../src/agent/types.ts'

const DOC = documentOfMarkdown('# 标题\n\n第一句。第二句。第三句。')

/** 造一次请求，transport 由测试给。 */
function request(transport: StepTransport, overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    provider: 'fake',
    model: 'fake',
    document: DOC,
    history: [],
    message: '把第二句改短',
    mode: 'edit',
    uiLanguage: 'zh',
    transport,
    ...overrides,
  }
}

/** 一个立刻答复的 transport。 */
function replying(step: StepResult): StepTransport {
  return (_payload, callbacks) => {
    queueMicrotask(() => callbacks.onStep(step))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
}

/** 等到事件里出现 `done` 或 `error`，或超时。 */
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

// ------------------------------------------------------------------ 收尾

test('一次答复结束会报 done，带回复文本', async () => {
  const events: ChatEvent[] = []
  runChat(request(replying({ kind: 'done', text: '改好了。' })), (event) => events.push(event))
  await settled(events)

  const done = events.find((event) => event.type === 'done')
  assert.ok(done && done.type === 'done')
  assert.equal(done.type === 'done' ? done.reply : '', '改好了。')
})

test('传输报错时会报 error，循环停下', async () => {
  const events: ChatEvent[] = []
  const failing: StepTransport = (_payload, callbacks) => {
    queueMicrotask(() => callbacks.onError('boom'))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
  runChat(request(failing), (event) => events.push(event))
  await settled(events)

  const error = events.find((event) => event.type === 'error')
  assert.ok(error && error.type === 'error')
  assert.equal(error.type === 'error' ? error.message : '', 'boom')
})

// ------------------------------------------------------------------ 取消

test('取消一定报一次 cancelled，不会让界面永远转圈', async () => {
  // 这个 transport 永不回应 —— 就像模型卡住了。
  const hang: StepTransport = () => ({
    requestId: 'x',
    cancel: () => {},
    dispose: () => {},
  })
  const events: ChatEvent[] = []
  const handle = runChat(request(hang), (event) => events.push(event))

  // 让循环跑到「等 transport」这一步再取消。
  await new Promise((resolve) => setTimeout(resolve, 20))
  handle.cancel()
  await settled(events)

  const last = events[events.length - 1]
  assert.equal(last.type, 'error')
  assert.equal(last.type === 'error' ? last.message : '', 'cancelled')
})

test('取消只报一次，重复取消不会重复收尾', async () => {
  const hang: StepTransport = () => ({
    requestId: 'x',
    cancel: () => {},
    dispose: () => {},
  })
  const events: ChatEvent[] = []
  const handle = runChat(request(hang), (event) => events.push(event))
  await new Promise((resolve) => setTimeout(resolve, 20))
  handle.cancel()
  handle.cancel()
  handle.dispose()
  await settled(events)
  await new Promise((resolve) => setTimeout(resolve, 30))

  assert.equal(
    events.filter((event) => event.type === 'error' || event.type === 'done').length,
    1,
    `收尾事件该只有一个，实际 ${events.filter((e) => e.type === 'done' || e.type === 'error').length}`,
  )
})

test('取消会停掉 transport，不只是置个标志', async () => {
  let stopped = false
  const hang: StepTransport = () => ({
    requestId: 'x',
    cancel: () => {
      stopped = true
    },
    dispose: () => {
      stopped = true
    },
  })
  const events: ChatEvent[] = []
  const handle = runChat(request(hang), (event) => events.push(event))
  await new Promise((resolve) => setTimeout(resolve, 20))
  handle.cancel()
  await settled(events)

  assert.ok(stopped, 'transport 该被停掉，否则监听与计时器会留到超时')
})

test('已经答完之后再取消，不会多报一个 error', async () => {
  const events: ChatEvent[] = []
  const handle = runChat(
    request(replying({ kind: 'done', text: '答完了。' })),
    (event) => events.push(event),
  )
  await settled(events)
  handle.cancel()
  await new Promise((resolve) => setTimeout(resolve, 30))

  assert.equal(
    events.filter((event) => event.type === 'error' || event.type === 'done').length,
    1,
  )
})

// ------------------------------------------------------------------ 工具与提议

test('模型调 propose_edit 时会报 toolStart、toolResult 和 proposal', async () => {
  const blockId = DOC.blocks[1].id
  let call = 0
  // 第一步提议改第二句；第二步什么也不做，直接答复。
  const scripted: StepTransport = (_payload, callbacks) => {
    if (call++ === 0) {
      queueMicrotask(() =>
        callbacks.onStep({
          kind: 'toolCalls',
          turns: [
            {
              kind: 'toolCall',
              callId: 'c1',
              name: 'propose_edit',
              arguments: JSON.stringify({
                edits: [
                  {
                    action: 'replace',
                    block: blockId,
                    sentences: [{ id: `${blockId}.2`, text: '短的第二句。' }],
                  },
                ],
              }),
            },
            { kind: 'assistant', text: '把第二句改短了。' },
          ],
        }),
      )
    } else {
      queueMicrotask(() => callbacks.onStep({ kind: 'done', text: '' }))
    }
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(request(scripted), (event) => events.push(event))
  await settled(events)

  const kinds = events.map((event) => event.type)
  assert.ok(kinds.includes('toolStart'), `缺 toolStart：${kinds.join(',')}`)
  assert.ok(kinds.includes('toolResult'), `缺 toolResult：${kinds.join(',')}`)

  const proposal = events.find((event) => event.type === 'proposal')
  assert.ok(proposal, `缺 proposal：${kinds.join(',')}`)
  if (proposal?.type === 'proposal') {
    assert.equal(proposal.edit.status, 'pending')
    assert.equal(proposal.edit.reason, undefined)
    assert.ok(proposal.edit.hunks.some((hunk) => hunk.kind === 'change'))
  }
})

test('只读模式下调 propose_edit 会被工具拒绝，不产生提议', async () => {
  const blockId = DOC.blocks[1].id
  let call = 0
  const scripted: StepTransport = (_payload, callbacks) => {
    if (call++ === 0) {
      queueMicrotask(() =>
        callbacks.onStep({
          kind: 'toolCalls',
          turns: [
            {
              kind: 'toolCall',
              callId: 'c1',
              name: 'propose_edit',
              arguments: JSON.stringify({
                edits: [{ action: 'replace', block: blockId, text: '新内容。' }],
              }),
            },
            { kind: 'assistant', text: '这里不能改。' },
          ],
        }),
      )
    } else {
      queueMicrotask(() => callbacks.onStep({ kind: 'done', text: '' }))
    }
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(
    request(scripted, { mode: 'ask', message: '第一句怎么样？第二句呢？' }),
    (event) => events.push(event),
  )
  await settled(events)

  assert.ok(
    !events.some((event) => event.type === 'proposal'),
    '只读模式不该产出提议',
  )
  const result = events.find((event) => event.type === 'toolResult')
  assert.equal(result?.type === 'toolResult' ? result.refused : undefined, true)
})

test('写编辑时按参数长度报进度，连续两次不重复收尾', async () => {
  const blockId = DOC.blocks[1].id
  let call = 0
  const scripted: StepTransport = (_payload, callbacks) => {
    if (call++ === 0) {
      queueMicrotask(() => {
        // 工具开了头，参数分三段到。
        callbacks.onToolStart(0, 'propose_edit')
        callbacks.onToolArgs(0, '{"edits":')
        callbacks.onToolArgs(0, '[{"action":')
        callbacks.onToolArgs(0, '"replace"}]}')
        callbacks.onStep({
          kind: 'toolCalls',
          turns: [
            {
              kind: 'toolCall',
              callId: 'c1',
              name: 'propose_edit',
              arguments: JSON.stringify({
                edits: [{ action: 'replace', block: blockId, text: '换新的内容。' }],
              }),
            },
            { kind: 'assistant', text: '改好了。' },
          ],
        })
      })
    } else {
      queueMicrotask(() => callbacks.onStep({ kind: 'done', text: '' }))
    }
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(request(scripted), (event) => events.push(event))
  await settled(events)

  const progress = events.filter((event) => event.type === 'toolProgress')
  assert.equal(progress.length, 3, '三段参数各报一次进度')
  assert.deepEqual(
    progress.map((event) => (event.type === 'toolProgress' ? event.characters : 0)),
    [9, 20, 32],
    '字符数该累加',
  )
})

test('读文档时不报进度 —— 参数就几个字，报了反而吵', async () => {
  let call = 0
  const scripted: StepTransport = (_payload, callbacks) => {
    if (call++ === 0) {
      queueMicrotask(() => {
        callbacks.onToolStart(0, 'read_document')
        callbacks.onToolArgs(0, '{"heading":"x"}')
        callbacks.onStep({
          kind: 'toolCalls',
          turns: [
            {
              kind: 'toolCall',
              callId: 'c1',
              name: 'read_document',
              arguments: '{"heading":"x"}',
            },
            { kind: 'assistant', text: '读完了。' },
          ],
        })
      })
    } else {
      queueMicrotask(() => callbacks.onStep({ kind: 'done', text: '' }))
    }
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(request(scripted), (event) => events.push(event))
  await settled(events)

  assert.equal(
    events.filter((event) => event.type === 'toolProgress').length,
    0,
    '读文档不该有进度事件',
  )
})

test('多步请求会报「第几步」，第一步不报', async () => {
  const blockId = DOC.blocks[1].id
  let call = 0
  const scripted: StepTransport = (_payload, callbacks) => {
    if (call++ === 0) {
      // 第一次提议故意不合法：句子序号越界。
      queueMicrotask(() =>
        callbacks.onStep({
          kind: 'toolCalls',
          turns: [
            {
              kind: 'toolCall',
              callId: 'c1',
              name: 'propose_edit',
              arguments: JSON.stringify({
                edits: [
                  {
                    action: 'replace',
                    block: blockId,
                    sentences: [{ id: `${blockId}.99`, text: '甲。' }],
                  },
                ],
              }),
            },
            { kind: 'assistant', text: '改一下。' },
          ],
        }),
      )
    } else if (call === 2) {
      queueMicrotask(() =>
        callbacks.onStep({
          kind: 'toolCalls',
          turns: [
            {
              kind: 'toolCall',
              callId: 'c2',
              name: 'propose_edit',
              arguments: JSON.stringify({
                edits: [{ action: 'replace', block: blockId, text: '新的内容。' }],
              }),
            },
            { kind: 'assistant', text: '改好了。' },
          ],
        }),
      )
    } else {
      queueMicrotask(() => callbacks.onStep({ kind: 'done', text: '' }))
    }
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(request(scripted), (event) => events.push(event))
  await settled(events)

  const steps = events.filter((event) => event.type === 'step')
  assert.deepEqual(
    steps.map((event) => (event.type === 'step' ? event.index : 0)),
    [1, 2],
    '两步都要报，第一步界面自己决定不显示',
  )
  assert.equal(steps[0].type === 'step' ? steps[0].max : 0, 20)
})

test('工具被拒绝时报 refused，且拒绝理由不重复前缀', async () => {
  const blockId = DOC.blocks[1].id
  let call = 0
  const scripted: StepTransport = (_payload, callbacks) => {
    if (call++ === 0) {
      queueMicrotask(() =>
        callbacks.onStep({
          kind: 'toolCalls',
          turns: [
            {
              kind: 'toolCall',
              callId: 'c1',
              name: 'propose_edit',
              arguments: JSON.stringify({
                edits: [
                  {
                    action: 'replace',
                    block: blockId,
                    sentences: [{ id: `${blockId}.99`, text: '甲。' }],
                  },
                ],
              }),
            },
            { kind: 'assistant', text: '改一下。' },
          ],
        }),
      )
    } else {
      queueMicrotask(() => callbacks.onStep({ kind: 'done', text: '' }))
    }
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(request(scripted), (event) => events.push(event))
  await settled(events)

  const refused = events.find((event) => event.type === 'refused')
  assert.ok(refused, '被拒绝时该报 refused')
  if (refused?.type === 'refused') {
    assert.match(refused.text, /names no sentence/)
    assert.ok(
      !refused.text.includes('Not applied: Not applied:'),
      `拒绝理由不该有重复前缀：${refused.text}`,
    )
  }
})

test('流式文本会按到达顺序报出来', async () => {  const streamy: StepTransport = (_payload, callbacks) => {
    queueMicrotask(() => {
      callbacks.onChunk('一')
      callbacks.onChunk('二')
      callbacks.onChunk('三')
      callbacks.onStep({ kind: 'done', text: '一二三' })
    })
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
  const events: ChatEvent[] = []
  runChat(request(streamy), (event) => events.push(event))
  await settled(events)

  const text = events
    .filter((event) => event.type === 'stepText')
    .map((event) => (event.type === 'stepText' ? event.text : ''))
    .join('')
  assert.equal(text, '一二三')
})

test('缓存友好：前面的读取原样保留，system 全程不变', async () => {
  // 一节足够长：一次读取就超过「短结果」阈值（600 字符）。
  const long = '这是一段需要核对的长文。'.repeat(150)
  const doc = documentOfMarkdown(
    `# 标题\n\n## 第一节\n\n${long}\n\n## 第二节\n\n短。`,
  )
  const payloads: Parameters<StepTransport>[0][] = []
  let at = 0
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    at++
    const step: StepResult =
      at === 1
        ? {
            kind: 'toolCalls',
            turns: ['a', 'b'].map((id) => ({
              kind: 'toolCall' as const,
              callId: id,
              name: 'read_document',
              arguments: JSON.stringify({ heading: '第一节' }),
            })),
          }
        : at === 2
          ? {
              kind: 'toolCalls',
              turns: [
                {
                  kind: 'toolCall',
                  callId: 'f1',
                  name: 'record_finding',
                  arguments: JSON.stringify({
                    claim: '第一节需要核对',
                    verdict: 'unverifiable',
                  }),
                },
              ],
            }
          : at === 3
            ? {
                kind: 'toolCalls',
                turns: [
                  {
                    kind: 'toolCall',
                    callId: 'u1',
                    name: 'update_plan',
                    arguments: JSON.stringify({
                      steps: [
                        { title: '第一节', status: 'done', doneWhen: '第一节读完' },
                        { title: '第二节', status: 'done', doneWhen: '第二节读完' },
                      ],
                    }),
                  },
                ],
              }
            : { kind: 'done', text: '完成。' }
    queueMicrotask(() => callbacks.onStep(step))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(
    { ...request(transport), document: doc, message: '核对第一节和第二节' },
    (event) => events.push(event),
  )
  await settled(events)

  // system 是缓存前缀的开头：执行步之间必须逐字相同。
  assert.equal(payloads[1].system, payloads[2].system)
  assert.equal(payloads[2].system, payloads[3].system)

  // 前面读过的长文原样保留（不做运行中裁剪），前缀才能继续命中缓存。
  const kept = (payloads[3].turns ?? []).filter(
    (turn) => turn.kind === 'toolResult' && turn.output.includes('需要核对的长文'),
  )
  assert.equal(kept.length, 2)

  // 结论在 record_finding 的结果里（追加流的一部分），不做逐步摘要注入。
  const results = (payloads[3].turns ?? []).filter(
    (turn) => turn.kind === 'toolResult',
  )
  assert.ok(results.some((turn) => turn.kind === 'toolResult' && turn.output.includes('第一节需要核对')))
  assert.ok(
    results.every(
      (turn) => turn.kind === 'toolResult' && !turn.output.includes('Findings recorded so far'),
    ),
  )

  const done = events.find((event) => event.type === 'done')
  assert.equal(done?.type === 'done' ? done.reply : '', '完成。')
})

test('模型把 propose_edit 写成正文 XML（LongCat）时仍能解析为工具调用并产生提议', async () => {
  const blockId = DOC.blocks[1].id
  let call = 0
  const scripted: StepTransport = (_payload, callbacks) => {
    if (call++ === 0) {
      queueMicrotask(() => callbacks.onStep({
        kind: 'done',
        text: `准备修改。
<longcat_tool_call>propose_edit
<longcat_arg_key>edits</longcat_arg_key>
<longcat_arg_value>[{"action":"replace","block":"${blockId}","sentences":[{"id":"${blockId}.2","text":"短的第二句。"}]}]</longcat_arg_value>
</longcat_tool_call>`,
      }))
    } else {
      queueMicrotask(() => callbacks.onStep({ kind: 'done', text: '已经改好了。' }))
    }
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(request(scripted), (event) => events.push(event))
  await settled(events)

  const kinds = events.map((event) => event.type)
  assert.ok(kinds.includes('toolStart'), `缺 toolStart：${kinds.join(',')}`)
  const proposal = events.find((event) => event.type === 'proposal')
  assert.ok(proposal, `缺 proposal：${kinds.join(',')}`)
  const done = events.find((event) => event.type === 'done')
  // propose_edit 是 settled 工具：工具执行完就用同一步的正文收尾，不再多跑一步。
  assert.equal(done?.type === 'done' ? done.reply : '', '准备修改。')
  assert.ok(!events.some((event) => event.type === 'stepText' && event.text.includes('longcat_tool_call')))
})
