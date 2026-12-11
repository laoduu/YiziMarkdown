/**
 * 核查结论：记一条、更新一条、摘要怎么排。
 *
 * 这些测试锁住的是「没查不许写成确认」：confirmed / contradicted 必须有
 * 来源，否则工具会拒绝；摘要按「需要行动的优先」排列，超预算只报数量。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  countsLine,
  findingsDigest,
  newFindingState,
  recordFinding,
} from '../src/agent/findings.ts'
import { newPlanState, updatePlan } from '../src/agent/tools/plan.ts'
import { executeTool, howToRun, newToolEnv, toolSpecs } from '../src/agent/tools/index.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import { runChat, type ChatEvent, type StepTransport } from '../src/agent/chat.ts'
import type { AgentTurn, StepResult } from '../src/agent/types.ts'

/** 一个只有一步的计划，当前项是「第一节」。 */
function planWithStep() {
  const plan = newPlanState()
  updatePlan(
    plan,
    JSON.stringify({
      steps: [
        { title: '第一节：核查日期', status: 'in_progress', doneWhen: '每个年份都有来源' },
      ],
    }),
  )
  return plan
}

const record = (args: unknown) =>
  recordFinding(newFindingState(), newPlanState(), JSON.stringify(args))

// ------------------------------------------------------------------ 校验

test('没来源的 confirmed 被拒绝，状态不变', () => {
  const state = newFindingState()
  const output = recordFinding(
    state,
    newPlanState(),
    JSON.stringify({ claim: '蒙哥死于 1259 年', verdict: 'confirmed' }),
  )
  assert.equal(output.refused, true)
  assert.match(output.text, /needs a `source`/)
  assert.equal(state.items.length, 0)
})

test('verdict 缺失或拼错被拒绝', () => {
  const output = record({ claim: '某件事', verdict: 'true' })
  assert.equal(output.refused, true)
  assert.match(output.text, /must be `confirmed`/)
})

test('claim 为空被拒绝', () => {
  const output = record({ verdict: 'unverifiable' })
  assert.equal(output.refused, true)
  assert.match(output.text, /`claim` is required/)
})

test('坏的 JSON 被拒绝，不是抛错', () => {
  const output = recordFinding(newFindingState(), newPlanState(), '{oops')
  assert.equal(output.refused, true)
  assert.match(output.text, /not valid JSON/)
})

// ------------------------------------------------------------------ 记录

test('有来源的结论被记下，编号稳定，并落到当前计划项的证据里', () => {
  const state = newFindingState()
  const plan = planWithStep()
  const output = recordFinding(
    state,
    plan,
    JSON.stringify({
      claim: '蒙哥死于 1259 年',
      verdict: 'confirmed',
      source: 'https://example.org/mongke',
      confidence: 'high',
    }),
  )
  assert.ok(!output.refused, output.text)
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0].id, 'f1')
  assert.equal(state.items[0].confidence, 'high')
  assert.match(output.text, /Recorded f1 \[confirmed\]/)
  assert.deepEqual(plan.items[0].evidence, ['f1'])
})

test('无法证实的结论不需要来源', () => {
  const state = newFindingState()
  const output = recordFinding(
    state,
    newPlanState(),
    JSON.stringify({ claim: '他年轻时写过一个剧本', verdict: 'unverifiable' }),
  )
  assert.ok(!output.refused, output.text)
  assert.equal(state.items[0].verdict, 'unverifiable')
  assert.equal(state.items[0].source, '')
})

test('同一条 claim 再记一次是更新，不是追加', () => {
  const state = newFindingState()
  const args = { claim: '蒙哥死于 1259 年', verdict: 'unverifiable' }
  recordFinding(state, newPlanState(), JSON.stringify(args))
  const output = recordFinding(
    state,
    newPlanState(),
    JSON.stringify({
      claim: '蒙哥死于  1259 年',
      verdict: 'confirmed',
      source: 'https://example.org/mongke',
    }),
  )
  assert.equal(state.items.length, 1)
  assert.match(output.text, /Updated f1 \[confirmed\]/)
  assert.equal(state.items[0].verdict, 'confirmed')
  assert.equal(state.revision, 2)
})

// ------------------------------------------------------------------ 摘要

test('摘要先报计数，矛盾排在确认之前', () => {
  const state = newFindingState()
  const plan = newPlanState()
  recordFinding(state, plan, JSON.stringify({ claim: 'A', verdict: 'unverifiable' }))
  recordFinding(
    state,
    plan,
    JSON.stringify({ claim: 'B', verdict: 'confirmed', source: 'src-1' }),
  )
  recordFinding(
    state,
    plan,
    JSON.stringify({ claim: 'C', verdict: 'contradicted', source: 'src-2' }),
  )

  const digest = findingsDigest(state)
  assert.match(digest, /^3 findings: 1 confirmed, 1 contradicted, 1 unverifiable/)
  const at = (text: string) => digest.indexOf(text)
  assert.ok(at('[contradicted]') < at('[unverifiable]'))
  assert.ok(at('[unverifiable]') < at('[confirmed]'))
  assert.match(digest, /\[contradicted\] C — src-2/)
})

test('摘要超预算时压成数量，不静默丢内容', () => {
  const state = newFindingState()
  const plan = newPlanState()
  for (let index = 0; index < 20; index++) {
    recordFinding(
      state,
      plan,
      JSON.stringify({ claim: `第 ${index} 条很长的结论`, verdict: 'unverifiable' }),
    )
  }
  const digest = findingsDigest(state, 200)
  assert.match(digest, /more recorded; ask only if you need them/)
  assert.ok(digest.length < 400, String(digest.length))
})

test('计数行单复数正确', () => {
  const state = newFindingState()
  assert.equal(countsLine(state), '0 findings: 0 confirmed, 0 contradicted, 0 unverifiable')
  recordFinding(state, newPlanState(), JSON.stringify({ claim: 'A', verdict: 'unverifiable' }))
  assert.match(countsLine(state), /^1 finding: /)
})

// ------------------------------------------------------------------ 工具表

test('record_finding 在两种模式下都可用，串行执行', async () => {
  for (const canEdit of [true, false]) {
    const names = toolSpecs(canEdit).map((spec) => spec.name)
    assert.ok(names.includes('record_finding'), names.join(','))
  }
  assert.equal(howToRun('record_finding'), 'inOrder')

  const env = newToolEnv(documentOfMarkdown('第一句。'), false)
  const output = await executeTool(env, {
    callId: 'c1',
    name: 'record_finding',
    arguments: JSON.stringify({ claim: 'A', verdict: 'unverifiable' }),
  })
  assert.ok(!output.refused, output.text)
  assert.equal(env.findings.items.length, 1)
})

// ------------------------------------------------------------------ 接线

/** 按剧本走的传输，记录每次请求的 turns。 */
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
        reject(new Error(`no settling event; got ${events.map((event) => event.type).join(',')}`))
        return
      }
      setTimeout(tick, 10)
    }
    tick()
  })
}

test('记下的结论会送到界面，并出现在下一步的提示里', async () => {
  const seen: AgentTurn[][] = []
  const transport = scripted(
    [
      {
        kind: 'toolCalls',
        turns: [
          {
            kind: 'toolCall',
            callId: 'c1',
            name: 'record_finding',
            arguments: JSON.stringify({
              claim: '蒙哥死于 1259 年',
              verdict: 'confirmed',
              source: 'https://example.org/mongke',
            }),
          },
        ],
      },
      { kind: 'done', text: '查完了。' },
    ],
    seen,
  )

  const payloads: Parameters<StepTransport>[0][] = []
  const inner = transport
  const events: ChatEvent[] = []
  runChat(
    {
      provider: 'fake',
      model: 'fake',
      document: documentOfMarkdown('# 标题\n\n第一句。'),
      history: [],
      message: '核实这条：蒙哥死于 1259 年',
      mode: 'ask',
      uiLanguage: 'zh',
      transport: (payload, callbacks) => {
        payloads.push(payload)
        return inner(payload, callbacks)
      },
    },
    (event) => events.push(event),
  )
  await settled(events)

  const findings = events.find((event) => event.type === 'findings')
  assert.ok(findings && findings.type === 'findings', 'no findings event')
  assert.equal(findings.type === 'findings' ? findings.findings.length : 0, 1)
  // 结论以 record_finding 的结果留在对话里；system 不变（缓存前缀）。
  const results = (payloads[1].turns ?? []).filter((turn) => turn.kind === 'toolResult')
  assert.ok(
    results.some(
      (turn) => turn.kind === 'toolResult' && turn.output.includes('蒙哥死于 1259 年'),
    ),
  )
  assert.ok(!(payloads[1].system ?? '').includes('Findings recorded so far'))
})
