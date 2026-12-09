/**
 * annotate：发给模型的文本，块与句子前面带 ID。
 *
 * 关键性质：把 ID 标记全部去掉，剩下的一定是原文 —— 标注不能吃掉
 * 或改写任何正文。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  annotateBlock,
  annotateBlocksOnly,
  annotateDocument,
  annotateRun,
  documentForModel,
  plainDocument,
} from '../src/agent/document/annotate.ts'
import { blocksFromMarkdown, blocksOf, type SentBlock } from '../src/agent/document/blocks.ts'

/** 去掉 `[#id]` 标记与它带来的那一个空格，剩下的就是原文。 */
function stripMarkers(text: string): string {
  return text.replace(/\[#[0-9a-z-]+(?:\.\d+)?\] ?/g, '')
}

const blocks: SentBlock[] = blocksOf([
  { markdown: '第一句。第二句。', kind: 'paragraph' },
  { markdown: '## 标题', kind: 'heading' },
])

test('块首标块 ID', () => {
  const text = annotateBlock(blocks[1])
  assert.equal(text, `[#${blocks[1].id}] ## 标题`)
})

test('段落的第一句用块 ID，第二句起用 块ID.n', () => {
  const text = annotateBlock(blocks[0])
  assert.equal(text, `[#${blocks[0].id}] 第一句。[#${blocks[0].id}.2] 第二句。`)
})

test('去掉标记后是原文（所有块）', () => {
  assert.equal(stripMarkers(annotateDocument(blocks)), '第一句。第二句。## 标题'.replace('。##', '。\n\n##'))
})

test('块之间用空行分隔', () => {
  const text = annotateDocument(blocks)
  assert.ok(text.includes('\n\n'))
})

test('annotateBlocksOnly 只有块 ID，没有句子 ID', () => {
  const text = annotateBlocksOnly(blocks)
  assert.equal(text, `[#${blocks[0].id}] 第一句。第二句。\n\n[#${blocks[1].id}] ## 标题`)
  assert.ok(!text.includes('.2]'))
})

test('annotateRun 只取指定的块', () => {
  const text = annotateRun(blocks, 1, 1)
  assert.ok(!text.includes('第一句'))
  assert.ok(text.includes('## 标题'))
})

test('complex 文档：标注不改变字节', () => {
  const source = [
    '# 标题一',
    '',
    '第一段第一句。第一段第二句。',
    '',
    '- 列表项一',
    '- 列表项二',
    '',
    '```js',
    'const a = 1',
    '```',
    '',
    '> 引用',
  ].join('\n')
  const parsed = blocksFromMarkdown(source)
  const annotated = annotateDocument(parsed)
  // 拼回原文：块之间补空行。
  assert.equal(
    stripMarkers(annotated).split('\n\n').join('\n\n'),
    parsed.map((block) => block.markdown).join('\n\n'),
  )
})

test('plainDocument 去掉 front matter', () => {
  const text = '---\ntitle: x\n---\n\n正文。'
  // front matter 的结尾换行算在里面，剩下的从空行开始。
  assert.equal(plainDocument(text), '\n正文。')
})

test('没有 front matter 时 plainDocument 原样返回', () => {
  assert.equal(plainDocument('正文。'), '正文。')
})

test('documentForModel：全文时说清楚是全文', () => {
  const text = documentForModel(blocks)
  assert.match(text, /The whole document follows/)
  assert.ok(text.includes(`[#${blocks[0].id}]`))
})

test('documentForModel：一段时说清楚是第几块到第几块', () => {
  const text = documentForModel(blocks, { shownFrom: 1, shownTo: 1 })
  assert.match(text, /Blocks 2–2 of 2/)
  assert.ok(text.includes('## 标题'))
  assert.ok(!text.includes('第一句'))
})

test('documentForModel：说明文字里不含 ID', () => {
  const text = documentForModel(blocks)
  const [note] = text.split('\n\n')
  assert.ok(!note.includes('[#'), '说明里不该出现块标记')
})
