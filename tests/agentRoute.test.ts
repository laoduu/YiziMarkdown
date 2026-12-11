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

test('route 工具 schema 的 required 在对象层', () => {
  const spec = routeSpec()
  assert.equal(spec.name, ROUTE_TOOL)
  const parameters = spec.parameters as {
    required?: string[]
    properties: Record<string, unknown>
  }
  assert.deepEqual(parameters.required, ['mode'])
  assert.equal(parameters.properties.required, undefined)
})

test('路由提示词带提纲与三种模式，不塞全文工具规则', () => {
  const prompt = buildRoutingPrompt(DOC)
  assert.match(prompt, /direct/)
  assert.match(prompt, /plan_fast/)
  assert.match(prompt, /Document outline/)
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
