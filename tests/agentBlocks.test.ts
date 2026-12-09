/**
 * 块模型：切分、ID、front matter、兜底路径。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BLOCK_NODE_NAMES,
  blockIds,
  blockKindOf,
  blocksFromMarkdown,
  blocksOf,
  cleanId,
  findBlock,
  frontMatterEnd,
  hashId,
  kindFromMarkdown,
  paragraphs,
  parseUnitId,
  runOf,
} from '../src/agent/document/blocks.ts'

// ------------------------------------------------------------------ 哈希与 ID

test('ID 是 4 位 base-36，同样的原文得同样的 ID', () => {
  const id = hashId('Hello, world.')
  assert.match(id, /^[0-9a-z]{4}$/)
  assert.equal(hashId('Hello, world.'), id)
  assert.notEqual(hashId('Hello, world!'), id)
})

test('同样的原文第二次起加 -2、-3', () => {
  assert.deepEqual(blockIds(['a', 'b', 'a', 'a']), [
    hashId('a'),
    hashId('b'),
    `${hashId('a')}-2`,
    `${hashId('a')}-3`,
  ])
})

test('中文与 emoji 都按 UTF-8 字节算，不出错也不碰撞', () => {
  const ids = blockIds(['中文段落。', '中文段落。', 'emoji 🎉 在这里'])
  assert.equal(ids[0], ids[1].replace('-2', ''))
  assert.notEqual(ids[0], ids[2])
})

// ------------------------------------------------------------------ ID 解析

test('模型可能写的几种 ID 形状都认', () => {
  for (const raw of ['k3f9', '#k3f9', '[#k3f9]', '  k3f9  ']) {
    assert.deepEqual(parseUnitId(raw), { block: 'k3f9', unit: null }, raw)
  }
})

test('句子 ID 拆成块 ID 与序号', () => {
  assert.deepEqual(parseUnitId('k3f9.2'), { block: 'k3f9', unit: 2 })
  assert.deepEqual(parseUnitId('[#k3f9.10]'), { block: 'k3f9', unit: 10 })
})

test('带 -2 的重复块 ID 也能解析', () => {
  assert.deepEqual(parseUnitId('k3f9-2'), { block: 'k3f9-2', unit: null })
  assert.deepEqual(parseUnitId('k3f9-2.3'), { block: 'k3f9-2', unit: 3 })
})

test('序号不合法时当作块 ID', () => {
  assert.deepEqual(parseUnitId('k3f9.0'), { block: 'k3f9.0', unit: null })
  assert.deepEqual(parseUnitId('k3f9.x'), { block: 'k3f9.x', unit: null })
})

test('cleanId 去掉方括号与井号', () => {
  assert.equal(cleanId('[#abc1]'), 'abc1')
  assert.equal(cleanId('  #abc1 '), 'abc1')
})

// ------------------------------------------------------------------ front matter

test('开头的 front matter 被认出', () => {
  const text = '---\ntitle: 测试\n---\n\n正文第一段。\n'
  assert.equal(text.slice(0, frontMatterEnd(text)), '---\ntitle: 测试\n---\n')
})

test('front matter 用 ... 结尾也认', () => {
  const text = '---\ntitle: x\n...\n\n正文。'
  assert.equal(text.slice(0, frontMatterEnd(text)), '---\ntitle: x\n...\n')
})

test('没有 front matter 时是 0', () => {
  assert.equal(frontMatterEnd('# 标题\n\n正文。'), 0)
})

test('只有开头的 --- 没有结尾，不算 front matter', () => {
  assert.equal(frontMatterEnd('---\n这是一段破折号开头的正文。'), 0)
})

test('front matter 不进块切分', () => {
  const text = '---\ntitle: 测试\n---\n\n第一段。\n\n第二段。'
  const blocks = blocksFromMarkdown(text)
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].markdown, '第一段。')
  assert.ok(!blocks.some((block) => block.markdown.includes('title:')))
})

// ------------------------------------------------------------------ 按空行切分

test('按空行切段，段落边界正确', () => {
  const spans = paragraphs('一。\n\n二。\n\n三。')
  assert.deepEqual(
    spans.map((span) => '一。二。三。'.length >= 0 && span),
    [
      { start: 0, end: 2 },
      { start: 4, end: 6 },
      { start: 8, end: 10 },
    ],
  )
})

test('围栏代码块里的空行不切段', () => {
  const text = '```js\nconst a = 1\n\nconst b = 2\n```\n\n后面的段落。'
  const spans = paragraphs(text)
  assert.equal(spans.length, 2, '代码块是一段，后面是另一段')
  assert.ok(text.slice(spans[0].start, spans[0].end).includes('const b = 2'))
})

test('多个连续空行算一个分隔', () => {
  assert.equal(paragraphs('一。\n\n\n\n二。').length, 2)
})

test('空文档切出 0 段', () => {
  assert.deepEqual(paragraphs(''), [])
})

test('只有空白的文档切出 0 段', () => {
  assert.deepEqual(paragraphs('\n\n   \n\n'), [])
})

test('末尾的空白不留在最后一段里', () => {
  const spans = paragraphs('正文。\n\n\n')
  assert.equal(spans.length, 1)
  assert.equal('正文。\n\n\n'.slice(spans[0].start, spans[0].end), '正文。')
})

// ------------------------------------------------------------------ 兜底切分的类型

test('兜底切分认出常见块类型', () => {
  assert.equal(kindFromMarkdown('# 标题'), 'heading')
  assert.equal(kindFromMarkdown('```js\ncode\n```'), 'code')
  assert.equal(kindFromMarkdown('> 引用'), 'quote')
  assert.equal(kindFromMarkdown('- 列表项'), 'list')
  assert.equal(kindFromMarkdown('1. 有序项'), 'list')
  assert.equal(kindFromMarkdown('| a | b |'), 'table')
  assert.equal(kindFromMarkdown('<div>x</div>'), 'html')
  assert.equal(kindFromMarkdown('![图](a.png)'), 'picture')
  assert.equal(kindFromMarkdown('[x]: https://a.b'), 'definition')
  assert.equal(kindFromMarkdown('普通段落。'), 'paragraph')
  assert.equal(kindFromMarkdown('---'), 'rule')
})

test('lezer 的节点名映射到块类型', () => {
  assert.equal(blockKindOf('Paragraph'), 'paragraph')
  assert.equal(blockKindOf('ATXHeading3'), 'heading')
  assert.equal(blockKindOf('FencedCode'), 'code')
  assert.equal(blockKindOf('BulletList'), 'list')
  assert.equal(blockKindOf('Table'), 'table')
  assert.equal(blockKindOf('未知节点'), 'other')
})

test('块节点集合包含了 lezer 的顶层节点', () => {
  for (const name of ['Paragraph', 'ATXHeading1', 'FencedCode', 'Table', 'Blockquote', 'HorizontalRule']) {
    assert.ok(BLOCK_NODE_NAMES.has(name), name)
  }
  assert.ok(!BLOCK_NODE_NAMES.has('Document'), 'Document 本身不是块')
})

// ------------------------------------------------------------------ 查找

const sample = blocksOf([
  { markdown: '第一段。', kind: 'paragraph' },
  { markdown: '# 标题', kind: 'heading' },
  { markdown: '第三段。', kind: 'paragraph' },
])

test('块 ID 能定位到索引', () => {
  assert.equal(findBlock(sample, sample[1].id), 1)
  assert.equal(findBlock(sample, 'nope'), -1)
})

test('runOf 给出连续块的范围', () => {
  assert.deepEqual(runOf(sample, sample[0].id, sample[2].id), { first: 0, last: 2 })
  assert.deepEqual(runOf(sample, sample[1].id), { first: 1, last: 1 })
})

test('runOf 拒绝倒序与不存在的块', () => {
  assert.equal(runOf(sample, sample[2].id, sample[0].id), null)
  assert.equal(runOf(sample, 'nope'), null)
  assert.equal(runOf(sample, sample[0].id, 'nope'), null)
})

test('句子 ID 也能定位到它的块', () => {
  assert.equal(findBlock(sample, `${sample[2].id}.2`), 2)
})
