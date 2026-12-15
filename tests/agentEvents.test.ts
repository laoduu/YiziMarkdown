/**
 * 阶段 D：流式事件按帧合并、步骤预算与已知错误文案本地化。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatEvent } from '../src/agent/chat.ts'
import { applyChatEvent, coalesceChatEvents } from '../src/agent/panel-steps.ts'
import { finishError, type ChatMessage } from '../src/agent/panel-helpers.ts'
import { presetModels, providerById } from '../src/lib/ai-providers.ts'

test('同一帧内相邻的文本/思考/写入合并成一次更新，其它事件保持顺序', () => {
  const events: ChatEvent[] = [
    { type: 'thinking', text: '先想' },
    { type: 'thinking', text: '一下' },
    { type: 'toolStart', index: 0, name: 'read_document' },
    { type: 'toolProgress', index: 0, name: 'read_document', characters: 3 },
    { type: 'toolProgress', index: 0, name: 'read_document', characters: 8 },
    { type: 'text', text: '你' },
    { type: 'text', text: '好' },
    { type: 'write', text: '第一段' },
    { type: 'write', text: '第二段' },
    { type: 'toolStart', index: 1, name: 'search_document' },
    { type: 'text', text: '！' },
  ]
  const merged = coalesceChatEvents(events)
  assert.deepEqual(
    merged.map((event) => event.type),
    ['thinking', 'toolStart', 'toolProgress', 'text', 'write', 'toolStart', 'text'],
  )
  assert.equal(merged[0].type === 'thinking' ? merged[0].text : '', '先想一下')
  assert.equal(
    merged[2].type === 'toolProgress' ? merged[2].characters : 0,
    8,
  )
  assert.equal(merged[3].type === 'text' ? merged[3].text : '', '你好')
  assert.equal(merged[4].type === 'write' ? merged[4].text : '', '第一段第二段')
  assert.equal(merged[5].type === 'toolStart' ? merged[5].name : '', 'search_document')
  assert.equal(merged[6].type === 'text' ? merged[6].text : '', '！')
})

test('step 事件记录步骤预算，供 TaskHeader 展示第几步', () => {
  let messages: ChatMessage[] = [{ role: 'assistant', content: '', steps: [] }]
  messages = applyChatEvent(messages, { type: 'step', index: 1, max: 20 })
  messages = applyChatEvent(messages, { type: 'step', index: 2, max: 20 })
  messages = applyChatEvent(messages, { type: 'step', index: 3, max: 20 })
  assert.deepEqual(messages[0].stepProgress, { index: 3, max: 20 })
  assert.equal(messages[0].steps?.length, 3)
})

test('头部模型切换的预设列表：当前模型在前、默认与提示模型去重', () => {
  const provider = providerById('deepseek')
  const models = presetModels(provider, 'custom-model')
  assert.equal(models[0], 'custom-model')
  assert.ok(models.includes('deepseek-v4-pro'))
  assert.ok(models.includes('deepseek-v4-flash'))
  assert.equal(new Set(models).size, models.length)
  assert.deepEqual(presetModels(undefined, 'only'), ['only'])
})

test('已知内部错误转成界面语言，未知错误保持原文', () => {
  const t = (key: string, values?: Record<string, string>) =>
    key === 'ai.error' ? `E:${values?.msg}` : `${key}`
  const run = (message: string, translate = t) => {
    let messages: ChatMessage[] = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', steps: [] },
    ]
    finishError(
      (update) => (messages = update(messages)),
      () => {},
      message,
      translate,
      'error',
    )
    return messages[1].errorMessage ?? ''
  }
  assert.equal(run('timeout after 20 minutes'), 'E:ai.errorTimeout')
  assert.equal(
    run('The model tried to call a tool in a direct request.'),
    'E:ai.errorUnexpectedTool',
  )
  assert.equal(run('The model returned an empty section.'), 'E:ai.errorEmptyReply')
  assert.equal(run('Could not find section "引言" in the document.'), 'E:ai.errorSectionNotFound')
  assert.equal(run('This request is too large for one run: it asks for 1000 chapters. One run...'), 'E:ai.errorTooLarge')
  assert.equal(run('Provider 500: something'), 'E:Provider 500: something')
})
