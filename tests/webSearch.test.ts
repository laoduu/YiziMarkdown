/**
 * 供应商原生联网的请求片段。
 *
 * 每家文档的开启方式不同，这里锁住「哪个 provider + model 会带什么」，
 * 避免把不支持联网的模型也塞上服务端工具导致 400。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { webSearchFor } from '../src/lib/webSearch.ts'

test('MiMo v2.6 带服务端 web_search 工具', () => {
  const config = webSearchFor('mimo', 'mimo-v2.6-flash')
  assert.ok(config?.serverTools, 'v2.6 该有 serverTools')
  assert.deepEqual(config?.serverTools?.[0], {
    type: 'web_search',
    max_keyword: 3,
    limit: 5,
  })
})

test('MiMo v2.5 不带：文档写明只有 v2.6 支持', () => {
  assert.equal(webSearchFor('mimo', 'mimo-v2.5'), null)
})

test('DeepSeek flash 带搜索与阅读链接两个服务端工具', () => {
  const config = webSearchFor('deepseek', 'deepseek-v4.1-flash')
  assert.deepEqual(config?.serverTools, [
    { type: 'deepseek_web_search' },
    { type: 'deepseek_read_url' },
  ])
})

test('DeepSeek 非 flash 不带', () => {
  assert.equal(webSearchFor('deepseek', 'deepseek-v4-pro'), null)
})

test('Qwen 与火山方舟用顶层字段', () => {
  assert.deepEqual(webSearchFor('qwen', 'qwen-plus'), {
    extraBody: { enable_search: true },
  })
  assert.deepEqual(webSearchFor('volcengine', 'doubao-seed-2.1-pro'), {
    extraBody: { web_search_options: {} },
  })
})

test('OpenAI 只有搜索模型带 web_search_options', () => {
  assert.deepEqual(webSearchFor('openai', 'gpt-5-search-api'), {
    extraBody: { web_search_options: {} },
  })
  assert.equal(webSearchFor('openai', 'gpt-5.6'), null)
})

test('没有内置联网的 provider 返回 null', () => {
  for (const provider of ['glm', 'kimi', 'gemini', 'openrouter', 'ollama', 'custom']) {
    assert.equal(webSearchFor(provider, 'any-model'), null, provider)
  }
})
