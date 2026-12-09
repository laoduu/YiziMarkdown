/**
 * 上下文预算：窗口估算、单位计数、文档与历史的裁剪。
 *
 * 这层的目标不是精确，是**别让真实文档把请求撑爆**。所以测试重点在
 * 「超预算时一定被裁」，而不是裁得恰好。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DOCUMENT_MOST,
  HISTORY_MOST,
  UNKNOWN_WINDOW,
  UNITS_PER_TOKEN,
  fitDocument,
  fitHistory,
  roomOfWindow,
  unitsOf,
  windowFor,
} from '../src/agent/room.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import type { AgentTurn } from '../src/agent/types.ts'

// ------------------------------------------------------------------ 单位

test('英文按字符算，CJK 每个算 3', () => {
  assert.equal(unitsOf('abcdef'), 6)
  assert.equal(unitsOf('中文'), 6)
  assert.equal(unitsOf('ab中'), 1 + 1 + 3)
  assert.equal(unitsOf(''), 0)
})

test('emoji 按 1 算（不占 3）', () => {
  assert.equal(unitsOf('🎉'), 1)
})

// ------------------------------------------------------------------ 窗口

test('常见模型家族能认出来', () => {
  assert.ok(windowFor('gemini-3.1-pro') >= 1_000_000)
  assert.equal(windowFor('claude-sonnet-4-6'), 200_000)
  assert.equal(windowFor('gpt-5.6'), 128_000)
  assert.equal(windowFor('deepseek-v4-pro'), 128_000)
  assert.equal(windowFor('qwen-plus'), 131_072)
})

test('认不出的模型按最小窗口算 —— 宁可多读几次', () => {
  assert.equal(windowFor('some-local-model'), UNKNOWN_WINDOW)
  assert.equal(windowFor(''), UNKNOWN_WINDOW)
})

test('前缀匹配不误伤：gpt-4.1 的窗口与 gpt 家族不同', () => {
  assert.equal(windowFor('gpt-4.1-mini'), 1_000_000)
  assert.equal(windowFor('gpt-5.6'), 128_000)
})

// ------------------------------------------------------------------ 预算

test('窗口切成文档四分之一、历史一半，再受硬上限约束', () => {
  // 32K 窗口：32_000/4*4 = 32_000 文档，32_000/2*4 = 64_000 历史 —— 都没到上限。
  const small = roomOfWindow(32_768)
  assert.equal(small.document, (32_768 / 4) * UNITS_PER_TOKEN)
  assert.equal(small.history, (32_768 / 2) * UNITS_PER_TOKEN)

  // 128K 窗口：文档算出来 128_000，被 120_000 的硬上限截住。
  const large = roomOfWindow(128_000)
  assert.equal(large.document, DOCUMENT_MOST)
  assert.equal(large.history, HISTORY_MOST)
})

test('再大的窗口也有硬上限', () => {
  const room = roomOfWindow(10_000_000)
  assert.equal(room.document, DOCUMENT_MOST)
  assert.equal(room.history, HISTORY_MOST)
})

test('小窗口不会被算成 0', () => {
  const room = roomOfWindow(4_000)
  assert.ok(room.document > 0)
  assert.ok(room.history > 0)
})

// ------------------------------------------------------------------ 文档裁剪

const SHORT = documentOfMarkdown('# 标题\n\n第一句。第二句。\n\n## 节\n\n内容。')

test('在预算内时整篇发，不附提纲', () => {
  const fitted = fitDocument(SHORT, 100_000)
  assert.equal(fitted.before, 0)
  assert.equal(fitted.after, 0)
  assert.equal(fitted.from, 0)
  assert.equal(fitted.blocks.length, SHORT.blocks.length)
  assert.equal(fitted.outline, '')
})

test('超预算时只发能放下的，剩下的给提纲', () => {
  const long = documentOfMarkdown(
    ['# 一', '段落一。', '## 二', '段落二。', '## 三', '段落三。'].join('\n\n'),
  )
  const fitted = fitDocument(long, 10)
  assert.ok(fitted.before + fitted.after > 0, '该裁掉一些块')
  assert.ok(fitted.blocks.length < long.blocks.length)
  // 提纲里有没发出去那些标题与它们的块号。
  assert.match(fitted.outline, /二|三/)
  assert.match(fitted.outline, /block \d+/)
})

test('发出去的块加起来不超过预算', () => {
  const long = documentOfMarkdown(
    Array.from({ length: 30 }, (_, i) => `## 第${i}节\n\n这是第${i}节的内容，写了不少字。`).join('\n\n'),
  )
  const budget = 200
  const fitted = fitDocument(long, budget)
  const used = fitted.blocks.reduce((sum, block) => sum + unitsOf(block.markdown), 0)
  assert.ok(used <= budget + 3, `用了 ${used} 单位，预算 ${budget}`)
})

test('预算再小也至少给一块', () => {
  const doc = documentOfMarkdown('# 一个很长的标题\n\n正文。')
  const fitted = fitDocument(doc, 1)
  assert.equal(fitted.blocks.length, 1, '空文档比截断的半块更难用')
})

test('超预算时以光标所在块为中心，光标附近一定在里面', () => {
  const long = documentOfMarkdown(
    Array.from({ length: 80 }, (_, i) => `## 第${i}节\n\n第${i}节正文。`).join('\n\n'),
  )
  const focus = 120 // 靠后的一块
  const fitted = fitDocument(long, 300, focus)
  assert.ok(fitted.from <= focus, '窗口起点该在光标之前')
  assert.ok(
    fitted.from + fitted.blocks.length - 1 >= focus,
    '窗口该盖住光标那一块',
  )
  assert.ok(fitted.before > 0, '前面该有被裁掉的')
})

test('光标在开头时不会越界', () => {
  const long = documentOfMarkdown(
    Array.from({ length: 40 }, (_, i) => `## 第${i}节\n\n第${i}节正文。`).join('\n\n'),
  )
  const fitted = fitDocument(long, 120, 0)
  assert.equal(fitted.from, 0)
  assert.equal(fitted.before, 0)
})

test('空文档不崩', () => {
  const fitted = fitDocument(documentOfMarkdown(''), 100)
  assert.equal(fitted.blocks.length, 0)
  assert.equal(fitted.before + fitted.after, 0)
})

// ------------------------------------------------------------------ 历史裁剪

const turn = (text: string): AgentTurn => ({ kind: 'user', text })

test('历史在预算内时原样保留', () => {
  const history = [turn('一'), turn('二')]
  const fitted = fitHistory(history, 100)
  assert.equal(fitted.dropped, 0)
  assert.deepEqual(fitted.history, history)
})

test('超预算时丢掉最早的，保留最近的', () => {
  const history = [turn('最老的一条'), turn('中间'), turn('最新')]
  const fitted = fitHistory(history, 8)
  assert.ok(fitted.dropped > 0)
  assert.deepEqual(fitted.history.at(-1), turn('最新'))
})

test('不会让对话从半句答复开始', () => {
  const history: AgentTurn[] = [
    { kind: 'user', text: '第一问' },
    { kind: 'assistant', text: '第一答，写得比较长一些。' },
    { kind: 'user', text: '第二问' },
    { kind: 'assistant', text: '第二答。' },
    { kind: 'user', text: '第三问' },
  ]
  // 预算刚好只容得下最后一两条 —— 起点要落在 user 上。
  const fitted = fitHistory(history, 40)
  assert.equal(fitted.history[0].kind, 'user', '不该从一条没有前因的答复开始')
})

test('空历史不崩', () => {
  assert.deepEqual(fitHistory([], 100), { history: [], dropped: 0 })
})

test('工具结果也计入预算', () => {
  const history: AgentTurn[] = [
    { kind: 'user', text: '问' },
    { kind: 'toolCall', callId: 'c1', name: 'read_document', arguments: '{}' },
    { kind: 'toolResult', callId: 'c1', output: 'x'.repeat(500) },
  ]
  const fitted = fitHistory(history, 100)
  assert.ok(fitted.dropped > 0, '五百字的工具结果该把预算撑爆')
})
