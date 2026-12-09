/**
 * 「多件事」的识别与计划门：模型不能一边想、一边把所有事做完。
 *
 * 这条测试锁住三件事：
 *   1. 多问题的消息会被识别成需要计划；
 *   2. 计划出来之前，任何别的工具都被挡回；
 *   3. 多步计划里，一步只允许提交一条 propose_edit。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { needsPlan } from '../src/agent/planning.ts'
import { runChat, type ChatEvent, type ChatRequest, type StepTransport } from '../src/agent/chat.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import type { AgentTurn, StepResult } from '../src/agent/types.ts'

// ------------------------------------------------------------------ 识别

test('两个以上的问题需要计划', () => {
  assert.equal(needsPlan('第一段写的是什么？第二段又写的是什么？'), true)
})

test('编号列表需要计划', () => {
  assert.equal(needsPlan('请做两件事：\n1. 核实日期\n2. 核实作者'), true)
})

test('明确的分步/逐项说法需要计划', () => {
  assert.equal(needsPlan('先读第一节，再改第二节'), true)
  assert.equal(needsPlan('把每段的空话都删掉'), true)
  assert.equal(needsPlan('分别改「本周进展」和「下周计划」'), true)
})

test('通篇核查需要计划', () => {
  assert.equal(needsPlan('为我仔细检查文章，核实每一个时间、人物、情节的真实性。'), true)
  assert.equal(needsPlan('核对全文的日期和人物'), true)
  // 整篇改写也值得先分解。
  assert.equal(needsPlan('把整篇文章改得更简洁'), true)
})

test('单段改写不需要计划', () => {
  assert.equal(needsPlan('把这段写得更简洁一些'), false)
  assert.equal(needsPlan('把这段改得更简洁并且保留语气'), false)
})

test('查一个事实不需要计划', () => {
  assert.equal(needsPlan('查一下 MiMo 2.6 什么时候发布'), false)
})

// ------------------------------------------------------------------ 计划门

const DOC = documentOfMarkdown('# 标题\n\n第一句。第二句。第三句。')
const BLOCK = DOC.blocks[1].id

function request(transport: StepTransport): ChatRequest {
  return {
    provider: 'fake',
    model: 'fake',
    document: DOC,
    history: [],
    message: '分别改第一段和第二段，各写一句',
    mode: 'edit',
    uiLanguage: 'zh',
    transport,
  }
}

function scripted(steps: StepResult[], seen: AgentTurn[][]): StepTransport {
  let at = 0
  return (payload, callbacks) => {
    seen.push([...payload.turns])
    const step = steps[Math.min(at++, steps.length - 1)]
    queueMicrotask(() => {
      // 模拟流式正文：计划门那一步的正文必须被压掉。
      if (step.kind === 'done' && step.text) callbacks.onChunk(step.text)
      callbacks.onStep(step)
    })
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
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

const plan = (first: string, second: string): string =>
  JSON.stringify({
    steps: [
      { title: first, status: 'in_progress' },
      { title: second, status: 'pending' },
    ],
  })

const edit = (callId: string, text: string) => ({
  kind: 'toolCall' as const,
  callId,
  name: 'propose_edit',
  arguments: JSON.stringify({
    edits: [{ action: 'replace', block: BLOCK, text }],
  }),
})

test('计划出来之前挡回别的工具；计划当步也不能顺手做事', async () => {
  const seen: AgentTurn[][] = []
  const transport = scripted(
    [
      // 第 1 步：还没计划就想读和改。
      {
        kind: 'toolCalls',
        turns: [
          { kind: 'toolCall', callId: 'r1', name: 'read_document', arguments: '{}' },
          edit('p1', '第一次改。'),
        ],
      },
      // 第 2 步：出了计划，但同一歩还想顺手改。
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'u1',
            name: 'update_plan',
            arguments: plan('改第一段', '改第二段'),
          },
          edit('p2', '第二次改。'),
        ],
      },
      // 第 3 步：一条提议成功，第二条该被「一步一件事」挡回。
      { kind: 'toolCalls', turns: [edit('p3', '第三次改。'), edit('p4', '第四次改。')] },
      // 第 4 步：计划做完。
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'u2',
            name: 'update_plan',
            arguments: JSON.stringify({
              steps: [
                { title: '改第一段', status: 'done' },
                { title: '改第二段', status: 'done' },
              ],
            }),
          },
        ],
      },
      { kind: 'done', text: '都改好了。' },
    ],
    seen,
  )

  const events: ChatEvent[] = []
  runChat(request(transport), (event) => events.push(event))
  await settled(events)

  const refused = events.filter((event) => event.type === 'refused')
  const texts = refused.map((event) => (event.type === 'refused' ? event.text : ''))
  assert.equal(texts.filter((text) => /Call update_plan first/.test(text)).length, 3)
  assert.equal(texts.filter((text) => /one plan step at a time/.test(text)).length, 1)

  const firstPlan = events.findIndex((event) => event.type === 'plan')
  const firstProposal = events.findIndex((event) => event.type === 'proposal')
  assert.ok(firstPlan !== -1, '该有计划事件')
  assert.ok(firstProposal !== -1, '该有提议事件')
  assert.ok(firstPlan < firstProposal, '提议必须出现在计划之后')

  const done = events.find((event) => event.type === 'done')
  assert.equal(done?.type === 'done' ? done.reply : '', '都改好了。')
})

test('还没计划就直接回答，会被挡回并要求先出计划', async () => {
  const seen: AgentTurn[][] = []
  const transport = scripted(
    [
      // 第 1 步：想直接把所有问题答完。
      { kind: 'done', text: '直接回答全部问题。' },
      // 第 2 步：出计划（一步，直接标完成，便于收尾）。
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'u1',
            name: 'update_plan',
            arguments: JSON.stringify({
              steps: [{ title: '回答两个问题', status: 'done' }],
            }),
          },
        ],
      },
      { kind: 'done', text: '最终回答。' },
    ],
    seen,
  )

  const events: ChatEvent[] = []
  runChat(request(transport), (event) => events.push(event))
  await settled(events)

  const done = events.find((event) => event.type === 'done')
  assert.equal(done?.type === 'done' ? done.reply : '', '最终回答。')
  const streamed = events
    .filter((event) => event.type === 'stepText')
    .map((event) => (event.type === 'stepText' ? event.text : ''))
    .join('')
  assert.ok(!streamed.includes('直接回答'), '被拒掉的答案不该先显示出来')
  assert.ok(streamed.includes('最终回答'))
  const lastUser = seen[1][seen[1].length - 1]
  assert.equal(lastUser?.kind, 'user')
  assert.match(
    lastUser?.kind === 'user' ? lastUser.text : '',
    /call update_plan first/,
    '第二次请求要明确要求先出计划',
  )
})

test('计划步只发 update_plan 和短提纲，不带完整系统提示', async () => {
  const payloads: Parameters<StepTransport>[0][] = []
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    const step: StepResult =
      payloads.length === 1
        ? {
            kind: 'toolCalls',
            turns: [
              {
                kind: 'toolCall',
                callId: 'u1',
                name: 'update_plan',
                arguments: JSON.stringify({
                  steps: [{ title: '回答两个问题', status: 'done' }],
                }),
              },
            ],
          }
        : { kind: 'done', text: '回答。' }
    queueMicrotask(() => callbacks.onStep(step))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(request(transport), (event) => events.push(event))
  await settled(events)

  assert.deepEqual(
    payloads[0].tools?.map((tool) => tool.name),
    ['update_plan'],
    '计划步只该看到计划工具',
  )
  assert.match(payloads[0].system ?? '', /only job/)
  assert.match(payloads[0].system ?? '', /Document outline/)
  assert.ok(
    (payloads[1].tools?.length ?? 0) > 1,
    '执行步要把全部工具还给模型',
  )
  assert.match(payloads[1].system ?? '', /Using the tools/)
})

test('MiMo 的计划步关掉思考，执行步恢复默认', async () => {
  const payloads: Parameters<StepTransport>[0][] = []
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    const step: StepResult =
      payloads.length === 1
        ? {
            kind: 'toolCalls',
            turns: [
              {
                kind: 'toolCall',
                callId: 'u1',
                name: 'update_plan',
                arguments: JSON.stringify({
                  steps: [{ title: '回答', status: 'done' }],
                }),
              },
            ],
          }
        : { kind: 'done', text: '好。' }
    queueMicrotask(() => callbacks.onStep(step))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }

  const events: ChatEvent[] = []
  runChat(
    {
      ...request(transport),
      provider: 'mimo',
      model: 'mimo-v2.6-flash',
      serverTools: [{ type: 'web_search' }],
      extraBody: { enable_search: true },
    },
    (event) => events.push(event),
  )
  await settled(events)

  assert.deepEqual(payloads[0].extraBody?.thinking, { type: 'disabled' })
  assert.equal(payloads[0].extraBody?.enable_search, undefined, '计划步不该带联网')
  assert.equal(payloads[0].serverTools?.length, 0, '计划步不该带服务端搜索工具')
  assert.equal(payloads[1].extraBody?.thinking, undefined, '执行步不该继续关思考')
  assert.equal(payloads[1].extraBody?.enable_search, true, '执行步恢复联网')
  assert.equal(payloads[1].serverTools?.length, 1, '执行步恢复服务端搜索工具')
})

test('单段改写不会被计划门拦住', async () => {
  const seen: AgentTurn[][] = []
  const transport = scripted(
    [
      { kind: 'toolCalls', turns: [edit('p1', '改好了。')] },
      { kind: 'done', text: '改好了。' },
    ],
    seen,
  )
  const events: ChatEvent[] = []
  runChat({ ...request(transport), message: '把这段写得更简洁' }, (event) => events.push(event))
  await settled(events)

  assert.equal(
    events.filter((event) => event.type === 'refused').length,
    0,
    '单段改写不该被挡',
  )
  assert.equal(events.filter((event) => event.type === 'plan').length, 0)
})
