/**
 * 路由步：先判断「直接做 / 计划 / 快速计划」，再进入对应的流程。
 *
 * 这是用一次轻量模型调用代替关键词猜测；测试锁住路由工具、请求形状，
 * 以及三种模式对后续步骤的影响。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildRoutingPrompt,
  parseRouteArguments,
  ROUTE_TOOL,
  routeSpec,
} from '../src/agent/route.ts'
import { runChat, type ChatEvent, type ChatRequest, type StepTransport } from '../src/agent/chat.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import type { AgentTurn, StepResult } from '../src/agent/types.ts'

const DOC = documentOfMarkdown('# 标题\n\n第一句。第二句。第三句。')
const BLOCK = DOC.blocks[1].id

// ------------------------------------------------------------------ 解析

test('route 参数只接受三种模式', () => {
  assert.deepEqual(parseRouteArguments('{"mode":"direct"}'), {
    mode: 'direct',
    reason: '',
  })
  assert.equal(parseRouteArguments('{"mode":"plan_fast","reason":"x"}')?.mode, 'plan_fast')
  assert.equal(parseRouteArguments('{"mode":"rewrite"}'), null)
  assert.equal(parseRouteArguments('not json'), null)
})

test('route 参数带任务约定：解析出 kind/style/target/outline_first', () => {
  const decision = parseRouteArguments(
    JSON.stringify({
      mode: 'plan',
      kind: 'compose',
      style: 'direct',
      target: 'document',
      outline_first: true,
      reason: 'long paper',
    }),
  )
  assert.deepEqual(decision, {
    mode: 'plan',
    reason: 'long paper',
    contract: {
      kind: 'compose',
      style: 'direct',
      target: 'document',
      outlineFirst: true,
    },
  })
  // 字段不全时退回本地规则，不生成半截约定。
  assert.equal(parseRouteArguments('{"mode":"direct","kind":"compose"}')?.contract, undefined)
})

test('route 参数可带澄清问题与结构化选项（含工具配置）；旧字符串选项兼容', () => {
  const decision = parseRouteArguments(
    JSON.stringify({
      mode: 'direct',
      needs_clarification: true,
      question: '你想处理哪一部分？',
      options: [
        {
          label: '新建文档写',
          mode: 'direct',
          kind: 'compose',
          style: 'direct',
          target: 'new_document',
          outline_first: false,
          reason: '用户想新开文档',
        },
        '润色第二段',
        '  ',
        3,
      ],
    }),
  )
  assert.deepEqual(decision?.clarify, {
    question: '你想处理哪一部分？',
    options: [
      {
        label: '新建文档写',
        mode: 'direct',
        kind: 'compose',
        style: 'direct',
        target: 'new_document',
        outlineFirst: false,
        reason: '用户想新开文档',
      },
      { label: '润色第二段' },
    ],
  })
  const silent = parseRouteArguments('{"mode":"direct","needs_clarification":true}')
  assert.equal(silent?.clarify, undefined)
})

test('route 工具 schema 的 required 在对象层', () => {
  const spec = routeSpec()
  assert.equal(spec.name, ROUTE_TOOL)
  const parameters = spec.parameters as {
    required?: string[]
    properties: Record<string, unknown>
  }
  assert.deepEqual(parameters.required, [
    'mode',
    'kind',
    'style',
    'target',
    'outline_first',
    'needs_clarification',
    'use_outline',
  ])
  assert.equal(parameters.properties.required, undefined)
})

test('路由提示词带提纲、可用工具与已打开文档，由模型判断而不是关键词', () => {
  const prompt = buildRoutingPrompt(DOC, {
    canEdit: true,
    uiLanguage: 'zh-CN',
    tools: ['read_document', 'search_document', 'list_documents', 'propose_edit', 'write_document', 'create_document'],
    documents: [
      { id: 'doc1', name: '当前.md', active: true, headings: ['标题'] },
      { id: 'doc2', name: '另一篇.md', active: false, headings: ['另一篇'] },
    ],
  })
  assert.match(prompt, /direct/)
  assert.match(prompt, /plan_fast/)
  assert.match(prompt, /Current document outline/)
  assert.match(prompt, /Available tools in the execution step: .*list_documents/)
  assert.match(prompt, /id=doc2 name="另一篇\.md"/)
  assert.match(prompt, /new_document/)
  assert.match(prompt, /without another routing guess/)
  assert.match(prompt, /Classify the LATEST user message/)
  assert.match(prompt, /Never choose target=new_document for a follow-up question/)
  assert.ok(!prompt.includes('Using the tools'))
})

// ------------------------------------------------------------------ 接线

function request(transport: StepTransport): ChatRequest {
  return {
    provider: 'mimo',
    model: 'mimo-v2.6-flash',
    document: DOC,
    history: [],
    message: '分别改第一节和第二节',
    mode: 'edit',
    uiLanguage: 'zh',
    router: true,
    transport,
  }
}

function scripted(steps: StepResult[], seen: AgentTurn[][]): StepTransport {
  let at = 0
  return (payload, callbacks) => {
    seen.push([...payload.turns])
    const step = steps[Math.min(at++, steps.length - 1)]
    queueMicrotask(() => callbacks.onStep(step))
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

const route = (mode: string): StepResult => ({
  kind: 'toolCalls',
  turns: [
    {
      kind: 'toolCall',
      callId: 'r1',
      name: ROUTE_TOOL,
      arguments: JSON.stringify({ mode, reason: 'test' }),
    },
  ],
})

const plan = (first: string, second: string): string =>
  JSON.stringify({
    steps: [
      { title: first, status: 'in_progress', doneWhen: `${first}改完` },
      { title: second, status: 'pending', doneWhen: `${second}改完` },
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

test('plan_fast：路由步关思考，计划步也只带 update_plan', async () => {
  const seen: AgentTurn[][] = []
  const payloads: Parameters<StepTransport>[0][] = []
  const inner = scripted(
    [
      route('plan_fast'),
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'u1',
            name: 'update_plan',
            arguments: plan('第一节：日期', '第二节：人物'),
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
                { title: '第一节：日期', status: 'done' },
                { title: '第二节：人物', status: 'done' },
              ],
            }),
          },
        ],
      },
      { kind: 'done', text: '完成。' },
    ],
    seen,
  )
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    return inner(payload, callbacks)
  }

  const events: ChatEvent[] = []
  runChat(request(transport), (event) => events.push(event))
  await settled(events)

  const routed = events.find((event) => event.type === 'route')
  assert.ok(routed && routed.type === 'route')
  assert.equal(routed.type === 'route' ? routed.mode : '', 'plan_fast')

  assert.deepEqual(payloads[0].tools?.map((tool) => tool.name), [ROUTE_TOOL])
  assert.deepEqual(payloads[0].extraBody?.thinking, { type: 'disabled' })
  assert.equal(payloads[0].serverTools?.length, 0)

  assert.deepEqual(payloads[1].tools?.map((tool) => tool.name), ['update_plan'])
  assert.deepEqual(payloads[1].extraBody?.thinking, { type: 'disabled' }, '快速计划步不思考')

  assert.ok(
    (payloads[2].tools?.length ?? 0) > 1,
    '执行步要恢复全部工具',
  )
  assert.equal(payloads[2].extraBody, undefined, '执行步不关思考')
  assert.ok(events.some((event) => event.type === 'plan'), '该有完整计划')
  const firstPlan = events.findIndex((event) => event.type === 'plan')
  assert.ok(firstPlan > 0)
})

test('direct：不进入计划，直接做一步', async () => {
  const seen: AgentTurn[][] = []
  const payloads: Parameters<StepTransport>[0][] = []
  const inner = scripted(
    [
      route('direct'),
      { kind: 'toolCalls', turns: [edit('p1', '改好了。')] },
      { kind: 'done', text: '改好了。' },
    ],
    seen,
  )
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    return inner(payload, callbacks)
  }

  const events: ChatEvent[] = []
  runChat({ ...request(transport), message: '把这一段写短' }, (event) => events.push(event))
  await settled(events)

  assert.equal(events.filter((event) => event.type === 'plan').length, 0)
  assert.equal(events.filter((event) => event.type === 'refused').length, 0)
  assert.ok(events.some((event) => event.type === 'proposal'))
  assert.ok((payloads[1].tools?.length ?? 0) > 1, '直接模式该拿到全部工具')
  assert.ok(!(payloads[1].system ?? '').includes('Current plan step'))
})

test('模型路由决定任务约定：关键词判错的请求也按模型判断走', async () => {
  // 这句话按本地关键词很容易误判；路由步明确说是「对话回答」。
  const seen: AgentTurn[][] = []
  const payloads: Parameters<StepTransport>[0][] = []
  const inner = scripted(
    [
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'r1',
            name: ROUTE_TOOL,
            arguments: JSON.stringify({
              mode: 'direct',
              kind: 'answer',
              style: 'reply',
              target: 'chat',
              outline_first: false,
              reason: 'user wants an explanation, not a draft',
            }),
          },
        ],
      },
      { kind: 'done', text: '这是解释。' },
    ],
    seen,
  )
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    return inner(payload, callbacks)
  }
  const events: ChatEvent[] = []
  runChat(
    {
      ...request(transport),
      document: documentOfMarkdown(''),
      message: '撰写一段产品文案的写法是什么？',
    },
    (event) => events.push(event),
  )
  await settled(events)

  const contract = events.find((event) => event.type === 'contract')
  assert.ok(contract && contract.type === 'contract')
  assert.equal(contract.type === 'contract' ? contract.contract.kind : '', 'answer')
  assert.equal(contract.type === 'contract' ? contract.contract.style : '', 'reply')
  assert.equal(events.some((event) => event.type === 'write'), false)
  const done = events.find((event) => event.type === 'done')
  assert.equal(done?.type === 'done' ? done.reply : '', '这是解释。')
  // 路由步之后走带只读工具的回答步骤（同样一次模型调用），但不再是无工具直答。
  assert.equal(payloads.length, 2)
  const toolNames = (payloads[1].tools ?? []).map((tool) => tool.name)
  assert.ok(toolNames.includes('read_document'))
  assert.ok(!toolNames.includes('propose_edit'))
  assert.ok(!toolNames.includes('write_document'))
})

test('模型路由说长篇先出提纲：即使消息本身没有关键词也走提纲流程', async () => {
  const seen: AgentTurn[][] = []
  const payloads: Parameters<StepTransport>[0][] = []
  const inner = scripted(
    [
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'r1',
            name: ROUTE_TOOL,
            arguments: JSON.stringify({
              mode: 'direct',
              kind: 'compose',
              style: 'direct',
              target: 'document',
              outline_first: true,
              reason: 'structured multi-section request',
            }),
          },
        ],
      },
      { kind: 'done', text: '# 提纲\n\n## 一\n背景' },
    ],
    seen,
  )
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    return inner(payload, callbacks)
  }
  const events: ChatEvent[] = []
  runChat(
    {
      ...request(transport),
      document: documentOfMarkdown(''),
      // 消息故意不带论文/章节等关键词，只由路由模型判断。
      message: '帮我准备一份可发表的东西，分几块讲清楚来龙去脉。',
    },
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
  const done = events.find((event) => event.type === 'done')
  assert.ok(done && done.type === 'done')
  assert.equal(done.type === 'done' ? done.outline : false, true)
  assert.equal(payloads.length, 2)
  assert.match(payloads[1].system, /OUTLINE first/)
  assert.deepEqual(payloads[1].tools, [])
  assert.equal(events.some((event) => event.type === 'write'), false)
})

test('需求不清晰：路由步先向用户提问并给选项，不执行写作/工具', async () => {
  const payloads: Parameters<StepTransport>[0][] = []
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    queueMicrotask(() => {
      callbacks.onStep({
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'r1',
            name: ROUTE_TOOL,
            arguments: JSON.stringify({
              mode: 'direct',
              kind: 'compose',
              style: 'direct',
              target: 'document',
              outline_first: false,
              needs_clarification: true,
              question: '你想让我写什么主题、给谁看？',
              options: ['产品介绍（面向客户）', '内部周报'],
              reason: 'topic and audience are missing',
            }),
          },
        ],
      })
    })
    return { requestId: 'c', cancel: () => {}, dispose: () => {} }
  }
  const events: ChatEvent[] = []
  runChat(
    {
      ...request(transport),
      document: documentOfMarkdown(''),
      message: '帮我写点东西',
    },
    (event) => events.push(event),
  )
  await settled(events)

  assert.equal(payloads.length, 1, '只做了路由判断，没有调用写作模型')
  assert.equal(events.some((event) => event.type === 'write'), false)
  assert.equal(events.some((event) => event.type === 'proposal'), false)
  assert.equal(events.some((event) => event.type === 'contract'), false)
  const done = events.find((event) => event.type === 'done')
  assert.ok(done && done.type === 'done')
  assert.equal(done.type === 'done' ? done.reply : '', '你想让我写什么主题、给谁看？')
  assert.deepEqual(done.type === 'done' ? done.clarify : undefined, {
    question: '你想让我写什么主题、给谁看？',
    options: [{ label: '产品介绍（面向客户）' }, { label: '内部周报' }],
  })
  assert.equal(done.type === 'done' ? done.turns.length : 0, 2)
})

test('用户直接打字确认历史里的提纲：路由判定 use_outline 后转逐节写入文档，而非对话回答', async () => {
  const outline = '# 镀锌软钎焊研究\n\n## 摘要\n写摘要要点。\n\n## 引言\n写引言要点。'
  const seen: AgentTurn[][] = []
  const payloads: Parameters<StepTransport>[0][] = []
  const inner = scripted(
    [
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'r1',
            name: ROUTE_TOOL,
            arguments: JSON.stringify({
              mode: 'plan_fast',
              kind: 'compose',
              style: 'direct',
              target: 'document',
              outline_first: false,
              needs_clarification: false,
              use_outline: true,
              reason: 'user confirms outline',
            }),
          },
        ],
      },
      { kind: 'done', text: '## 摘要\n\n摘要正文。' },
      { kind: 'done', text: '## 引言\n\n引言正文。' },
    ],
    seen,
  )
  const transport: StepTransport = (payload, callbacks) => {
    payloads.push(payload)
    return inner(payload, callbacks)
  }
  const events: ChatEvent[] = []
  runChat(
    {
      ...request(transport),
      document: documentOfMarkdown(''),
      message: '确认，按这个写吧',
      outlineContext: { text: outline, request: '写一篇关于镀锌软钎焊的论文' },
    },
    (event) => events.push(event),
  )
  await settled(events)

  const contract = events.find((event) => event.type === 'contract')
  assert.ok(contract && contract.type === 'contract')
  assert.equal(contract.type === 'contract' ? contract.contract.kind : '', 'compose')
  assert.equal(contract.type === 'contract' ? contract.contract.style : '', 'direct')
  assert.equal(contract.type === 'contract' ? contract.contract.target : '', 'document')
  assert.equal(payloads.length, 3, '一次路由 + 两节生成')
  assert.match(payloads[1].system ?? '', /Confirmed outline/)
  const plans = events.filter((event) => event.type === 'plan')
  assert.ok(plans.length >= 1)
  const firstPlan = plans[0]
  assert.equal(firstPlan.type === 'plan' ? firstPlan.steps.length : 0, 2)
  const writes = events
    .filter((event) => event.type === 'write')
    .map((event) => (event.type === 'write' ? event.text : ''))
    .join('')
  assert.match(writes, /## 摘要/)
  assert.match(writes, /## 引言/)
  assert.equal(events.some((event) => event.type === 'text'), false, '内容不应写进对话气泡')
  const done = events.find((event) => event.type === 'done')
  assert.ok(done && done.type === 'done')
  assert.equal(done.type === 'done' ? done.reply : '', '', '正文由气泡小结替代')
  const finalBatch = [...events].reverse().find((event) => event.type === 'batch')
  assert.equal(
    finalBatch?.type === 'batch' ? finalBatch.state.status : '',
    'done',
  )
})

test('路由无效时退回关键词判断', async () => {
  const seen: AgentTurn[][] = []
  const transport = scripted(
    [
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'r1',
            name: ROUTE_TOOL,
            arguments: JSON.stringify({ mode: 'not-a-mode' }),
          },
        ],
      },
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'u1',
            name: 'update_plan',
            arguments: JSON.stringify({
              steps: [{ title: '第一节：日期', status: 'done' }],
            }),
          },
        ],
      },
      { kind: 'done', text: '完成。' },
    ],
    seen,
  )

  const events: ChatEvent[] = []
  runChat(request(transport), (event) => events.push(event))
  await settled(events)

  const routed = events.find((event) => event.type === 'route')
  assert.equal(
    routed?.type === 'route' ? routed.mode : '',
    'plan',
    '多件事的消息退回关键词判断，应判为 plan',
  )
})

test('路由 target 支持 new_document，提示词说明新文档目标', () => {
  const decision = parseRouteArguments(JSON.stringify({
    mode: 'direct', kind: 'compose', style: 'direct', target: 'new_document',
    outline_first: false, needs_clarification: false, use_outline: false,
    reason: '用户要求新建文档写',
  }))
  assert.equal(decision?.contract?.target, 'new_document')
  const spec = routeSpec()
  const target = (spec.parameters as any).properties.target
  assert.ok(target.enum.includes('new_document'))
  assert.match(buildRoutingPrompt(DOC), /new_document/)
})
