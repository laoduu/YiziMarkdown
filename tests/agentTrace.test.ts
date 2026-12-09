/**
 * 执行轨迹的状态机：事件怎么落到「第几步、做了什么」上。
 *
 * 这条是面板的核心逻辑 —— 之前散在十几个 setState 里，现在是一个纯函数，
 * 所以能把「工具开始→涨字符数→出结果→被拒绝」这类顺序全测掉。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyChatEvent,
  applyTo,
  emptyReply,
  stepActivity,
  toolTextKey,
  type ChatStep,
} from '../src/agent/panel-steps.ts'
import type { ChatMessage } from '../src/agent/panel-helpers.ts'

const reply = (): ChatMessage => emptyReply()

/** 依次应用一串事件。 */
function run(events: Parameters<typeof applyTo>[1][]): ChatMessage {
  let message = reply()
  for (const event of events) message = applyTo(message, event)
  return message
}

const stepsOf = (message: ChatMessage): ChatStep[] => message.steps ?? []

// ------------------------------------------------------------------ 步

test('思考自动开出第一步', () => {
  const message = run([{ type: 'thinking', text: '想一下。' }])
  assert.equal(stepsOf(message).length, 1)
  assert.equal(stepsOf(message)[0].index, 1)
  assert.equal(stepsOf(message)[0].thinking, '想一下。')
})

test('思考在同一歩里累积', () => {
  const message = run([
    { type: 'thinking', text: '想' },
    { type: 'thinking', text: '一下' },
  ])
  assert.equal(stepsOf(message).length, 1)
  assert.equal(stepsOf(message)[0].thinking, '想一下')
})

test('第二步的事件开新一步，思考不串到上一歩', () => {
  const message = run([
    { type: 'thinking', text: '第一步想' },
    { type: 'step', index: 2, max: 12 },
    { type: 'thinking', text: '第二步想' },
  ])
  assert.equal(stepsOf(message).length, 2)
  assert.equal(stepsOf(message)[0].thinking, '第一步想')
  assert.equal(stepsOf(message)[1].thinking, '第二步想')
})

test('重复报同一步不会多开', () => {
  const message = run([
    { type: 'step', index: 1, max: 12 },
    { type: 'step', index: 1, max: 12 },
    { type: 'step', index: 2, max: 12 },
  ])
  assert.equal(stepsOf(message).length, 2)
})

// ------------------------------------------------------------------ 工具

test('工具开始时记下名字，字符数从 0 起', () => {
  const message = run([{ type: 'toolStart', index: 0, name: 'propose_edit' }])
  const tools = stepsOf(message)[0].tools
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'propose_edit')
  assert.equal(tools[0].characters, 0)
})

test('字符数跟着参数流涨', () => {
  const message = run([
    { type: 'toolStart', index: 0, name: 'propose_edit' },
    { type: 'toolProgress', index: 0, name: 'propose_edit', characters: 10 },
    { type: 'toolProgress', index: 0, name: 'propose_edit', characters: 240 },
  ])
  assert.equal(stepsOf(message)[0].tools[0].characters, 240)
})

test('工具结果落在最后一个还没结果的工具上', () => {
  const message = run([
    { type: 'toolStart', index: 0, name: 'search_document' },
    { type: 'toolResult', name: 'search_document', text: '3 matches', refused: false },
  ])
  assert.equal(stepsOf(message)[0].tools[0].result, '3 matches')
  assert.equal(stepsOf(message)[0].tools[0].refused, false)
})

test('被拒绝的工具记下 refused 和原因', () => {
  const message = run([
    { type: 'toolStart', index: 0, name: 'propose_edit' },
    {
      type: 'refused',
      name: 'propose_edit',
      text: 'two items name the same sentence. Give each sentence once.',
    },
  ])
  const tool = stepsOf(message)[0].tools[0]
  assert.equal(tool.refused, true)
  assert.match(tool.result ?? '', /two items name the same sentence/)
})

test('同一步里两个工具，结果分别对号', () => {
  const message = run([
    { type: 'toolStart', index: 0, name: 'read_document' },
    { type: 'toolStart', index: 0, name: 'search_document' },
    { type: 'toolResult', name: 'read_document', text: 'first', refused: false },
    { type: 'toolResult', name: 'search_document', text: 'second', refused: false },
  ])
  const tools = stepsOf(message)[0].tools
  assert.equal(tools[0].result, 'first')
  assert.equal(tools[1].result, 'second')
})

// ------------------------------------------------------------------ 提议

test('提议标记在它那一歩上', () => {
  const message = run([
    { type: 'step', index: 1, max: 12 },
    { type: 'proposal', edit: { callId: 'c1', status: 'pending' } as never },
    { type: 'step', index: 2, max: 12 },
  ])
  assert.equal(stepsOf(message)[0].proposed, true)
  assert.equal(stepsOf(message)[1].proposed, false)
})

// ------------------------------------------------------------------ 文本

test('中间输出归到那一步，不混进最终正文', () => {
  const message = run([
    { type: 'stepText', text: '第一步结论。' },
    { type: 'step', index: 2, max: 20 },
    { type: 'stepText', text: '第二步结论。' },
  ])
  assert.equal(message.content, '', '中间输出不该进最终气泡')
  assert.equal(stepsOf(message)[0].output, '第一步结论。')
  assert.equal(stepsOf(message)[1].output, '第二步结论。')
})

test('正文只进 content，不进轨迹', () => {
  const message = run([
    { type: 'thinking', text: '想' },
    { type: 'text', text: '答' },
    { type: 'text', text: '案' },
  ])
  assert.equal(message.content, '答案')
  assert.equal(stepsOf(message)[0].thinking, '想')
})

// ------------------------------------------------------------------ 整条

test('applyChatEvent 只动最后一条助手消息', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: '问' },
    { role: 'assistant', content: '', steps: [] },
  ]
  const next = applyChatEvent(messages, { type: 'text', text: '答' })
  assert.equal(next.length, 2)
  assert.equal(next[0].content, '问', '用户消息不该被改')
  assert.equal(next[1].content, '答')
})

test('最后一条是用户消息时什么都不做', () => {
  const messages: ChatMessage[] = [{ role: 'user', content: '问' }]
  assert.deepEqual(applyChatEvent(messages, { type: 'text', text: '答' }), messages)
})

test('done / error 不改消息本身', () => {
  const message = run([{ type: 'thinking', text: '想' }])
  assert.deepEqual(applyTo(message, { type: 'done', turns: [], reply: '' }), message)
  assert.deepEqual(applyTo(message, { type: 'error', message: 'x' }), message)
})

// ------------------------------------------------------------------ 标题

test('一步在做什么：起始、思考、用工具、重试、已提议', () => {
  assert.equal(stepActivity({ index: 1, thinking: '', tools: [], proposed: false }).kind, 'starting')
  assert.equal(stepActivity({ index: 1, thinking: '想', tools: [], proposed: false }).kind, 'thinking')

  const using = stepActivity({
    index: 1,
    thinking: '',
    tools: [{ name: 'read_document', characters: 12 }],
    proposed: false,
  })
  assert.equal(using.kind, 'using')
  assert.equal(using.kind === 'using' ? using.tool : '', 'read_document')
  assert.equal(using.kind === 'using' ? using.characters : 0, 12)

  assert.equal(
    stepActivity({
      index: 1,
      thinking: '',
      tools: [{ name: 'propose_edit', characters: 40, refused: true }],
      proposed: false,
    }).kind,
    'retrying',
  )

  assert.equal(
    stepActivity({
      index: 1,
      thinking: '',
      tools: [{ name: 'propose_edit', characters: 40 }],
      proposed: true,
    }).kind,
    'proposed',
  )
})

test('工具名映射到界面文案的键', () => {
  assert.equal(toolTextKey('read_document'), 'ai.toolRead')
  assert.equal(toolTextKey('search_document'), 'ai.toolSearch')
  assert.equal(toolTextKey('propose_edit'), 'ai.toolEdit')
  assert.equal(toolTextKey('some_future_tool'), 'ai.toolOther')
})
