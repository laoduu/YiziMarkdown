/**
 * 一次请求的测量：步数、思考字数、重复读取、被拒次数。
 *
 * 这些数字是评价 agent 的唯一依据 —— 「感觉好多了」不能验收，
 * 「同一个标题读了三次」可以。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  metricsOf,
  newTrace,
  promptChars,
  pushStep,
  toolTarget,
  type TraceStep,
  type TraceTool,
} from '../src/agent/trace.ts'
import { runChat, type ChatEvent, type StepTransport } from '../src/agent/chat.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import type { AgentTurn } from '../src/agent/types.ts'

function tool(patch: Partial<TraceTool> = {}): TraceTool {
  return {
    name: 'read_document',
    target: '',
    argumentsChars: 20,
    resultChars: 100,
    refused: false,
    ms: 5,
    ...patch,
  }
}

function step(patch: Partial<TraceStep> = {}): TraceStep {
  return {
    index: 1,
    phase: 'step',
    promptChars: 1000,
    thinkingChars: 200,
    outputChars: 10,
    outcome: 'done',
    tools: [],
    ms: 900,
    ...patch,
  }
}

// ------------------------------------------------------------------ 提示词大小

test('一步的提示词字数 = system + 每条历史', () => {
  const turns: AgentTurn[] = [
    { kind: 'user', text: '改一下' },
    { kind: 'assistant', text: '好' },
    { kind: 'toolCall', callId: 'c1', name: 'read_document', arguments: '{"heading":"安装"}' },
    { kind: 'toolResult', callId: 'c1', output: '正文' },
  ]
  // 3 + 1 + (13 + 16) + 2
  assert.equal(promptChars('sys', turns), 3 + 3 + 1 + (13 + 16) + 2)
})

// ------------------------------------------------------------------ 目标识别

test('读、搜、抓都能认出目标；参数坏了不报错', () => {
  assert.equal(toolTarget('read_document', '{"heading":" 安装 "}'), 'heading:安装')
  assert.equal(toolTarget('read_document', '{"start_line":3}'), 'lines:3-3')
  assert.equal(toolTarget('read_document', '{"start_line":3,"end_line":9}'), 'lines:3-9')
  assert.equal(toolTarget('search_document', '{"query":"1259"}'), 'query:1259')
  assert.equal(toolTarget('fetch_url', '{"url":"https://a.example/x"}'), 'url:https://a.example/x')
  assert.equal(toolTarget('read_document', 'not json'), '')
  assert.equal(toolTarget('propose_edit', '{"edits":[]}'), '')
  assert.equal(toolTarget('search_document', '{"query":""}'), '')
})

// ------------------------------------------------------------------ 汇总

test('汇总按工具计数，重复读同一节算重复工作', () => {
  const trace = newTrace(1000)
  pushStep(
    trace,
    step({
      tools: [
        tool({ target: 'heading:第一节' }),
        tool({ target: 'heading:第一节' }),
        tool({ name: 'search_document', target: 'query:年份' }),
      ],
    }),
  )
  pushStep(
    trace,
    step({
      index: 2,
      promptChars: 5000,
      thinkingChars: 900,
      tools: [tool({ target: 'heading:第一节' }), tool({ refused: true })],
    }),
  )
  trace.retries = 1

  const metrics = metricsOf(trace, 61_000)
  assert.equal(metrics.elapsedMs, 60_000)
  assert.equal(metrics.steps, 2)
  assert.equal(metrics.toolCalls, 5)
  assert.deepEqual(metrics.byTool, { read_document: 4, search_document: 1 })
  assert.equal(metrics.thinkingChars, 1100)
  assert.equal(metrics.maxStepThinkingChars, 900)
  assert.equal(metrics.firstPromptChars, 1000)
  assert.equal(metrics.lastPromptChars, 5000)
  assert.equal(metrics.refused, 1)
  // 第一节读了 3 次：多出来 2 次。被拒的那条没有目标，不算。
  assert.equal(metrics.repeatedWork, 2)
  assert.equal(metrics.retries, 1)
})

test('上下文到顶的提前收尾会记录在指标里', () => {
  const trace = newTrace(0)
  trace.forced = true
  const metrics = metricsOf(trace, 10)
  assert.equal(metrics.forcedDelivery, true)
  assert.equal(newTrace(0).forced, false)
})

test('空请求的汇总是零，不是 NaN', () => {
  const metrics = metricsOf(newTrace(500), 500)
  assert.equal(metrics.elapsedMs, 0)
  assert.equal(metrics.steps, 0)
  assert.equal(metrics.toolCalls, 0)
  assert.equal(metrics.maxStepThinkingChars, 0)
  assert.equal(metrics.repeatedWork, 0)
  assert.deepEqual(metrics.byTool, {})
  assert.equal(metrics.cacheHitRate, 0)
})

test('token 用量与缓存命中按步累加，没报 usage 的步不计', () => {
  const trace = newTrace(0)
  pushStep(
    trace,
    step({
      usage: {
        inputTokens: 1000,
        outputTokens: 100,
        cachedTokens: 800,
        cacheWriteTokens: 0,
      },
    }),
  )
  pushStep(
    trace,
    step({
      index: 2,
      usage: {
        inputTokens: 2000,
        outputTokens: 200,
        cachedTokens: 1000,
        cacheWriteTokens: 50,
      },
    }),
  )
  pushStep(trace, step({ index: 3 }))

  const metrics = metricsOf(trace, 1000)
  assert.equal(metrics.inputTokens, 3000)
  assert.equal(metrics.outputTokens, 300)
  assert.equal(metrics.cachedTokens, 1800)
  assert.equal(metrics.cacheWriteTokens, 50)
  assert.ok(Math.abs(metrics.cacheHitRate - 0.6) < 1e-9, String(metrics.cacheHitRate))
})

// ------------------------------------------------------------------ 接线

/** 一个先思考、再答复的传输。 */
function thinkingThenDone(text: string, thinking: string): StepTransport {
  return (_payload, callbacks) => {
    queueMicrotask(() => {
      callbacks.onThinking(thinking)
      callbacks.onStep({ kind: 'done', text })
    })
    return { requestId: 'x', cancel: () => {}, dispose: () => {} }
  }
}

/** 等到 done / error 出现，或超时。 */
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

test('一次请求结束时先报测量，再报 done', async () => {
  const events: ChatEvent[] = []
  runChat(
    {
      provider: 'fake',
      model: 'fake',
      document: documentOfMarkdown('# 标题\n\n第一句。第二句。'),
      history: [],
      message: '把第二句改短',
      mode: 'edit',
      uiLanguage: 'zh',
      transport: thinkingThenDone('改好了。', '想一想。'),
    },
    (event) => events.push(event),
  )
  await settled(events)

  const traceAt = events.findIndex((event) => event.type === 'trace')
  const doneAt = events.findIndex((event) => event.type === 'done')
  assert.ok(traceAt !== -1, 'no trace event')
  assert.ok(doneAt !== -1, 'no done event')
  assert.ok(traceAt < doneAt, 'trace must come before done')

  const trace = events[traceAt]
  assert.ok(trace.type === 'trace')
  if (trace.type !== 'trace') return
  assert.equal(trace.metrics.steps, 1)
  assert.equal(trace.metrics.thinkingChars, '想一想。'.length)
  assert.equal(trace.metrics.toolCalls, 0)
})
