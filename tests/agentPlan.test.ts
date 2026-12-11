/**
 * 计划工具与「计划没做完就不结束」的循环行为。
 *
 * 这两件事合起来才是通用 agent 的骨架：模型先列步骤，循环按步骤推进，
 * 界面逐项打勾。单独测，不碰网络与 Tauri。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  newPlanState,
  nextPlanItem,
  planProgress,
  planUnfinished,
  updatePlan,
} from '../src/agent/tools/plan.ts'
import { executeTool, howToRun, newToolEnv, toolSpecs } from '../src/agent/tools/index.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import { CONTINUE_PLAN, runAgentLoop } from '../src/agent/loop.ts'
import { runChat, type ChatEvent, type ChatRequest, type StepTransport } from '../src/agent/chat.ts'
import type { AgentTurn, StepResult } from '../src/agent/types.ts'

// ------------------------------------------------------------------ 解析

test('完整计划原样收下，并报出进度', () => {
  const plan = newPlanState()
  const output = updatePlan(
    plan,
    JSON.stringify({
      steps: [
        { title: '读第一节', status: 'done', doneWhen: '第一节读完' },
        { title: '改第一节', status: 'in_progress', doneWhen: '第一节改完' },
        { title: '改第二节', status: 'pending', doneWhen: '第二节改完' },
      ],
    }),
  )

  assert.ok(!output.refused, output.text)
  assert.equal(plan.items.length, 3)
  assert.equal(plan.revision, 1)
  assert.match(output.text, /1\/3 done/)
  assert.match(output.text, /Current step: "改第一节"/)
  assert.equal(nextPlanItem(plan)?.title, '改第一节')
  assert.equal(planUnfinished(plan), true)
})

test('没有进行中的步骤时，自动把第一个待做标成进行中', () => {
  const plan = newPlanState()
  updatePlan(
    plan,
    JSON.stringify({
      steps: [
        { title: '一', status: 'done', doneWhen: '第一节改完' },
        { title: '二', status: 'pending', doneWhen: '第二节改完' },
        { title: '三', status: 'pending', doneWhen: '第三节改完' },
      ],
    }),
  )
  assert.equal(plan.items[1].status, 'in_progress')
  assert.equal(plan.items[2].status, 'pending')
})

test('多个进行中只留第一个，其余退回待做', () => {
  const plan = newPlanState()
  updatePlan(
    plan,
    JSON.stringify({
      steps: [
        { title: '一', status: 'in_progress', doneWhen: '第一节改完' },
        { title: '二', status: 'in_progress', doneWhen: '第二节改完' },
      ],
    }),
  )
  assert.equal(plan.items[0].status, 'in_progress')
  assert.equal(plan.items[1].status, 'pending')
})

test('全部做完时明确让模型收尾', () => {
  const plan = newPlanState()
  const output = updatePlan(
    plan,
    JSON.stringify({
      steps: [
        { title: '一', status: 'done', doneWhen: '第一节改完' },
        { title: '二', status: 'done', doneWhen: '第二节改完' },
      ],
    }),
  )
  assert.match(output.text, /all 2 steps done/)
  assert.equal(planUnfinished(plan), false)
  assert.equal(planProgress(plan).remaining, 0)
})

test('计划为空、过长、缺标题都拒绝，并说清原因', () => {
  const plan = newPlanState()

  const empty = updatePlan(plan, JSON.stringify({ steps: [] }))
  assert.equal(empty.refused, true)
  assert.match(empty.text, /`steps` is empty/)

  const many = updatePlan(
    plan,
    JSON.stringify({ steps: Array.from({ length: 11 }, (_, i) => ({ title: `第${i}步`, status: 'pending' })) }),
  )
  assert.equal(many.refused, true)
  assert.match(many.text, /10 or fewer/)

  const untitled = updatePlan(plan, JSON.stringify({ steps: [{ status: 'pending' }] }))
  assert.equal(untitled.refused, true)
  assert.match(untitled.text, /no `title`/)

  const broken = updatePlan(plan, '{not json')
  assert.equal(broken.refused, true)
  assert.match(broken.text, /not valid JSON/)
})

test('计划项太宽会被拒绝，要求按节命名', () => {
  const plan = newPlanState()
  const broad = updatePlan(
    plan,
    JSON.stringify({
      steps: [{ title: '通读全文，梳理所有时间、人物与情节', status: 'pending' }],
    }),
  )
  assert.equal(broad.refused, true)
  assert.match(broad.text, /too broad/)
  assert.match(broad.text, /ONE section or bounded passage/)

  const fine = updatePlan(
    plan,
    JSON.stringify({
      steps: [{ title: '第一节：核查日期与人物', status: 'pending' }],
    }),
  )
  assert.ok(!fine.refused, fine.text)
})

test('多步计划缺完成标准：先拒一次并给出例子，再放行', () => {
  const plan = newPlanState()
  const steps = [
    { title: '第一节：核查日期', status: 'in_progress' },
    { title: '第二节：核查人物', status: 'pending' },
  ]
  const first = updatePlan(plan, JSON.stringify({ steps }))
  assert.equal(first.refused, true)
  assert.match(first.text, /needs a `doneWhen`/)
  assert.match(first.text, /Example:/)
  assert.equal(plan.items.length, 0)

  // 同一个请求里只拒一次：再撞同一堵墙只会把步数烧在计划上。
  const second = updatePlan(plan, JSON.stringify({ steps }))
  assert.ok(!second.refused, second.text)
  assert.equal(plan.items.length, 2)
  assert.match(second.text, /Accepted this time/)
})

test('「检查完毕」这种空话完成标准被拒，换成可检查的才收下', () => {
  const plan = newPlanState()
  const vague = updatePlan(
    plan,
    JSON.stringify({
      steps: [
        { title: '第一节：核查日期', status: 'in_progress', doneWhen: '检查完毕' },
        { title: '第二节：核查人物', status: 'pending', doneWhen: '确认无误' },
      ],
    }),
  )
  assert.equal(vague.refused, true)
  assert.match(vague.text, /too vague/)

  const good = updatePlan(
    plan,
    JSON.stringify({
      steps: [
        {
          title: '第一节：核查日期',
          status: 'in_progress',
          scope: '第一节 早年',
          doneWhen: '这一节每个年份都能在引用的来源里找到',
        },
        {
          title: '第二节：核查人物',
          status: 'pending',
          scope: '第二节 晚年',
          doneWhen: '这一节每个人物都能在引用的来源里找到',
        },
      ],
    }),
  )
  assert.ok(!good.refused, good.text)
  assert.equal(plan.items[0].scope, '第一节 早年')
  assert.match(good.text, /done when: 这一节每个年份/)
})

test('单步计划不必写完成标准', () => {
  const plan = newPlanState()
  const output = updatePlan(
    plan,
    JSON.stringify({ steps: [{ title: '改这一句', status: 'in_progress' }] }),
  )
  assert.ok(!output.refused, output.text)
})

test('未知状态按待做算，不整条失败', () => {
  const plan = newPlanState()
  const output = updatePlan(
    plan,
    JSON.stringify({ steps: [{ title: '一', status: 'finished' }] }),
  )
  assert.ok(!output.refused)
  // 未知状态当成待做；只有一步时自动变成进行中。
  assert.equal(plan.items[0].status, 'in_progress')
})

// ------------------------------------------------------------------ 工具表

test('计划工具在两种模式下都有，schema 的 required 在对象层', () => {
  for (const canEdit of [true, false]) {
    const spec = toolSpecs(canEdit).find((candidate) => candidate.name === 'update_plan')!
    assert.ok(spec, 'update_plan 该在工具表里')
    const parameters = spec.parameters as {
      required?: string[]
      properties: {
        steps: {
          items: { required?: string[]; properties: Record<string, unknown> }
        }
      }
    }
    assert.deepEqual(parameters.required, ['steps'])
    assert.equal(parameters.properties.required, undefined, 'required 不该落进 properties')
    assert.deepEqual(parameters.properties.steps.items.required, ['title', 'status'])
    assert.equal(parameters.properties.steps.items.properties.required, undefined)
  }
  assert.equal(howToRun('update_plan'), 'inOrder')
})

test('计划工具在只读模式下也能用', async () => {
  const env = newToolEnv(documentOfMarkdown('第一句。'), false)
  const output = await executeTool(env, {
    callId: 'c1',
    name: 'update_plan',
    arguments: JSON.stringify({ steps: [{ title: '查资料', status: 'in_progress' }] }),
  })
  assert.ok(!output.refused, output.text)
  assert.equal(env.plan.items.length, 1)
})

// ------------------------------------------------------------------ 循环

/** 一个按剧本走的 transport：每次被调用取下一项。 */
function scripted(steps: StepResult[], seen: AgentTurn[][]): StepTransport {
  let at = 0
  return (_payload, callbacks) => {
    seen.push([..._payload.turns])
    const step = steps[Math.min(at++, steps.length - 1)]
    queueMicrotask(() => callbacks.onStep(step))
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
}

/** 等到事件里出现 done / error。 */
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

const DOC = documentOfMarkdown('# 标题\n\n第一句。第二句。第三句。')

function request(transport: StepTransport): ChatRequest {
  return {
    provider: 'fake',
    model: 'fake',
    document: DOC,
    history: [],
    message: '把两节都改短',
    mode: 'edit',
    uiLanguage: 'zh',
    transport,
  }
}

test('计划没做完时，模型说「完成」也会被推着继续', async () => {
  let open = true
  let calls = 0
  const texts: string[] = []
  const seen: AgentTurn[][] = []

  const added = await runAgentLoop({
    history: [],
    userTurn: { kind: 'user', text: '把两节都改短' },
    maxSteps: 5,
    step: async (turns) => {
      seen.push([...turns])
      calls++
      if (calls === 1) {
        texts.push('第一节做完了。')
        return { kind: 'done', text: '第一节做完了。' }
      }
      open = false
      texts.push('全部做完了。')
      return { kind: 'done', text: '全部做完了。' }
    },
    executeTool: async () => ({ text: '', settled: true }),
    howToRun: () => 'inOrder',
    onEvent: () => {},
    unfinished: () => open,
  })

  assert.equal(calls, 2, '该走到第二步')
  assert.deepEqual(texts, ['第一节做完了。', '全部做完了。'])
  assert.ok(
    !added.some((turn) => turn.kind === 'user' && turn.text.includes('plan')),
    '续做的提示不该作为用户消息出现在界面上',
  )
  // 第二次请求能看到「继续」的提示。
  assert.ok(seen[1].some((turn) => turn.kind === 'user' && turn.text === CONTINUE_PLAN))
})

test('工具步已 settled 但计划没完：附一条继续提示再走一步', async () => {
  let open = true
  let calls = 0
  const seen: AgentTurn[][] = []

  const added = await runAgentLoop({
    history: [],
    userTurn: { kind: 'user', text: 'x' },
    maxSteps: 5,
    step: async (turns) => {
      seen.push([...turns])
      calls++
      if (calls === 1) {
        return {
          kind: 'toolCalls',
          turns: [
            { kind: 'toolCall', callId: 'c1', name: 'read_document', arguments: '{}' },
            { kind: 'assistant', text: '读完了第一节。' },
          ],
        }
      }
      open = false
      return { kind: 'done', text: '好。' }
    },
    executeTool: async () => ({ text: '第一节内容', settled: true }),
    howToRun: () => 'concurrent',
    onEvent: () => {},
    unfinished: () => open,
  })

  assert.equal(calls, 2)
  // 第二次请求的最后一条是续做提示，前面是模型自己的那句话。
  const second = seen[1]
  assert.equal(second[second.length - 1].kind, 'user')
  assert.equal(second[second.length - 2].kind, 'assistant')
  assert.ok(!added.some((turn) => turn.kind === 'user' && turn.text === CONTINUE_PLAN))
})

test('计划事件会送到面板，并在全部做完后收尾', async () => {
  const seen: AgentTurn[][] = []
  const transport = scripted(
    [
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'c1',
            name: 'update_plan',
            arguments: JSON.stringify({
              steps: [
                { title: '第一节', status: 'in_progress', doneWhen: '第一节改完' },
                { title: '第二节', status: 'pending', doneWhen: '第二节改完' },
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
            callId: 'c2',
            name: 'update_plan',
            arguments: JSON.stringify({
              steps: [
                { title: '第一节', status: 'done' },
                { title: '第二节', status: 'done' },
              ],
            }),
          },
        ],
      },
      { kind: 'done', text: '两节都改好了。' },
    ],
    seen,
  )

  const events: ChatEvent[] = []
  runChat(request(transport), (event) => events.push(event))
  await settled(events)

  const plans = events.filter((event) => event.type === 'plan')
  assert.equal(plans.length, 2, '两次更新各报一次')
  if (plans[0].type === 'plan') {
    assert.equal(plans[0].steps[0].status, 'in_progress')
  }
  if (plans[1].type === 'plan') {
    assert.ok(plans[1].steps.every((item) => item.status === 'done'))
  }
  const done = events.find((event) => event.type === 'done')
  assert.equal(done?.type === 'done' ? done.reply : '', '两节都改好了。')
  assert.equal(seen.length, 3, '两次计划 + 一次收尾')
})
