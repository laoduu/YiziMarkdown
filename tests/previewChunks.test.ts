/**
 * 分块预览的切分：优先标题、避开代码围栏、行号正确。
 *
 * 大文档不能一次性 markdown-it.render，这一段逻辑决定了每块的起点。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { splitPreviewChunks } from '../src/lib/previewChunks.ts'

test('空文档没有块', () => {
  assert.deepEqual(splitPreviewChunks(''), [])
})

test('短文档就是一块，从第 0 行开始', () => {
  const chunks = splitPreviewChunks('# 标题\n\n第一段。')
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].lineOffset, 0)
  assert.equal(chunks[0].text, '# 标题\n\n第一段。')
})

test('够大时在标题前切，第二块的起始行正确', () => {
  const first = '# 第一节\n\n' + '甲'.repeat(40_000)
  const second = '# 第二节\n\n' + '乙'.repeat(40_000)
  const content = `${first}\n${second}`
  const chunks = splitPreviewChunks(content, 20_000)

  assert.equal(chunks.length, 2)
  assert.equal(chunks[0].lineOffset, 0)
  assert.match(chunks[0].text, /甲/)
  assert.equal(chunks[1].lineOffset, chunks[0].text.split('\n').length)
  assert.match(chunks[1].text, /^# 第二节/)
})

test('代码围栏里的 # 不算标题', () => {
  const fence = '```\n# 不是标题\n' + 'x'.repeat(30_000) + '\n```'
  const content = `${fence}\n## 真正的标题\n正文`
  const chunks = splitPreviewChunks(content, 10_000)

  assert.equal(chunks.length, 2)
  assert.match(chunks[0].text, /# 不是标题/)
  assert.match(chunks[1].text, /^## 真正的标题/)
})

test('没有标题时在空行处切，拼回来仍是原文', () => {
  const paragraph = '甲'.repeat(18_000) + '\n\n'
  const content = paragraph.repeat(3)
  const chunks = splitPreviewChunks(content, 20_000)

  assert.ok(chunks.length > 1)
  assert.equal(chunks.map((chunk) => chunk.text).join('\n'), content)
  for (const chunk of chunks) assert.equal(chunk.lineOffset >= 0, true)
})
