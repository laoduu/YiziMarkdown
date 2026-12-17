/**
 * 连续对话的历史：上一轮的工具调用与结果也要带上。
 *
 * 回归的是「只发一个『？』，模型把整件事重做一遍」：界面只保留结论时，
 * 它看不到自己读过什么、提过什么，只能从头再来。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { historyFromMessages } from '../src/agent/panel-history.ts'
import type { ChatMessage } from '../src/agent/panel-helpers.ts'
import type { AgentTurn } from '../src/agent/types.ts'

const user = (text: string): AgentTurn => ({ kind: 'user', text })
const say = (text: string): AgentTurn => ({ kind: 'assistant', text })

/** 一轮带工具调用的完整记录。 */
const runTurns: AgentTurn[] = [
  user('核对第二节'),
  { kind: 'toolCall', callId: 'c1', name: 'read_document', arguments: '{"heading":"第二节"}' },
  { kind: 'toolResult', callId: 'c1', output: '第二节正文' },
  say('第二节核对完了。'),
]

// ------------------------------------------------------------------ 回放

test('助手带 turns 时整段回放，用户消息不会出现两遍', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: '核对第二节' },
    { role: 'assistant', content: '第二节核对完了。', turns: runTurns },
  ]
  const history = historyFromMessages(messages, 5)
  assert.deepEqual(history, runTurns)
  assert.equal(history.filter((turn) => turn.kind === 'user').length, 1)
})

test('旧消息没有 turns 时退回 role + content', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好，有什么要改的？' },
  ]
  assert.deepEqual(historyFromMessages(messages, 5), [user('你好'), say('你好，有什么要改的？')])
})

test('出错的助手消息不回放，连续的两条用户消息合并', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '错误: boom', error: true },
    { role: 'user', content: '第二问' },
    { role: 'assistant', content: '答。' },
  ]
  assert.deepEqual(historyFromMessages(messages, 5), [
    user('第一问\n\n第二问'),
    say('答。'),
  ])
})

test('结尾是没得到回答的用户消息时丢掉：新的提问会接上', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: '上一问' },
    { role: 'assistant', content: '上一答。' },
    { role: 'user', content: '这一问还没答' },
  ]
  assert.deepEqual(historyFromMessages(messages, 5), [user('上一问'), say('上一答。')])
})

test('轮数为 0 时不带历史', () => {
  assert.deepEqual(
    historyFromMessages([{ role: 'user', content: 'x' }], 0),
    [],
  )
})

test('按轮数只取最近的消息，展开后仍是完整的一轮', () => {
  const older: ChatMessage[] = [
    { role: 'user', content: '很久以前' },
    { role: 'assistant', content: '很久以前的回答' },
  ]
  const messages: ChatMessage[] = [
    ...older,
    { role: 'user', content: '核对第二节' },
    { role: 'assistant', content: '第二节核对完了。', turns: runTurns },
  ]
  assert.deepEqual(historyFromMessages(messages, 1), runTurns)
})

test('空消息列表不崩', () => {
  assert.deepEqual(historyFromMessages([], 5), [])
})

test('上一轮助手被中断且没有正文时，保留用户请求并用计划摘要作为助手上下文', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: '帮我编排 30 分钟视频结构' },
    {
      role: 'assistant',
      content: '',
      status: 'stopped',
      plan: [
        { title: '编排低门槛组', scope: '一至五', doneWhen: '写出时长', status: 'done', evidence: [] },
        { title: '编排流量组', scope: '二三四', doneWhen: '写出时长', status: 'in_progress', evidence: [] },
      ],
    },
  ]
  const history = historyFromMessages(messages, 5)
  assert.equal(history.length, 2)
  assert.deepEqual(history[0], user('帮我编排 30 分钟视频结构'))
  assert.equal(history[1].kind, 'assistant')
  assert.match(history[1].kind === 'assistant' ? history[1].text : '', /Previous task was interrupted/)
  assert.match(history[1].kind === 'assistant' ? history[1].text : '', /编排低门槛组/)
  assert.match(history[1].kind === 'assistant' ? history[1].text : '', /in progress: 编排流量组/)
})
