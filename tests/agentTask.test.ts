/**
 * 任务约定：先判断产出什么、落在哪、何时生效，再决定执行通道。
 *
 * 这些规则决定「空白文档写短文案直接进文档」「改写走修订」「问答流式进气泡」，
 * 判错会把内容放进错误的位置，所以每条分支都要锁住。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyTask, contractFromDecision, isLongForm, usesDirectChannel } from '../src/agent/task.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import { endInsertionPrefix, IdStripper, stripBlockIds, writeTargetOf } from '../src/agent/writeSink.ts'
import { buildComposePrompt } from '../src/agent/prompt.ts'

const EMPTY = documentOfMarkdown('')
const DOC = documentOfMarkdown('# 标题\n\n第一段内容。\n\n第二段内容。')

const task = (message: string, mode: 'ask' | 'edit' = 'edit', document = DOC) =>
  classifyTask({ message, mode, document })

// ------------------------------------------------------------------ 分类

test('空白文档写短文案：直接写入，单步直出', () => {
  const contract = task('写一段产品介绍文案，80 字左右', 'edit', EMPTY)
  assert.equal(contract.kind, 'compose')
  assert.equal(contract.style, 'direct')
  assert.equal(contract.target, 'document')
  assert.equal(contract.scale, 'single')
  assert.equal(contract.outlineFirst, false)
  assert.equal(usesDirectChannel(contract), true)
})

test('已有文本改写：保留修订，不走直接写入', () => {
  const contract = task('把第二段润色一下')
  assert.equal(contract.kind, 'revise')
  assert.equal(contract.style, 'review')
  assert.equal(contract.outlineFirst, false)
  assert.equal(usesDirectChannel(contract), false)
})

test('简单问答：对话回复，走带只读工具的 agent 循环', () => {
  const contract = task('这段写得怎么样？')
  assert.equal(contract.kind, 'answer')
  assert.equal(contract.style, 'reply')
  assert.equal(contract.target, 'chat')
  assert.equal(contract.scale, 'single')
  assert.equal(usesDirectChannel(contract), false)
})

test('只读模式永远不写文档', () => {
  const contract = task('把第二段润色一下', 'ask')
  assert.equal(contract.kind, 'answer')
  assert.equal(contract.style, 'reply')
  assert.equal(usesDirectChannel(contract), false)
})

test('空白文档写长篇论文（含文献引用）：是创作而非核查，先出提纲', () => {
  const message =
    '撰写一篇5000字论文，主题为：镀锡软钎焊的可焊性提升研究。要有中英文摘要，以及文献引用。'
  const contract = task(message, 'edit', EMPTY)
  assert.equal(contract.kind, 'compose')
  assert.equal(contract.style, 'direct')
  assert.equal(contract.target, 'document')
  assert.equal(contract.outlineFirst, true)
  assert.equal(usesDirectChannel(contract), false)
})

test('带链接或核查措辞：走需要工具的通道', () => {
  for (const message of ['核实文中的年份', '读一下这个链接 https://example.org/a']) {
    const contract = task(message, 'ask')
    assert.equal(contract.kind, 'research', message)
    assert.equal(contract.style, 'reply', message)
    assert.equal(contract.scale, 'multi', message)
    assert.equal(usesDirectChannel(contract), false, message)
  }
})

test('多章节长篇：标记为先定提纲，不走单步直出', () => {
  const contract = task('写一部 10 章的长篇小说，先列提纲', 'edit', EMPTY)
  assert.equal(contract.kind, 'compose')
  assert.equal(contract.scale, 'multi')
  assert.equal(contract.outlineFirst, true)
  assert.equal(usesDirectChannel(contract), false)
})

test('续写/文末追加：目标在文末', () => {
  const contract = task('在文末续写一段结尾')
  assert.equal(contract.kind, 'compose')
  assert.equal(contract.style, 'direct')
  assert.equal(contract.target, 'end')
})

test('长篇判定：明确章节/大字数/提纲才触发，短文案不触发', () => {
  assert.equal(isLongForm('写一段 80 字的产品文案'), false)
  assert.equal(isLongForm('写一篇 2000 字的文章'), true)
  assert.equal(isLongForm('写一部 10 章的小说'), true)
  assert.equal(isLongForm('先给我一个提纲'), true)
})

test('greeting / 普通聊天不会被当作文档生成', () => {
  const contract = task('你好', 'edit', EMPTY)
  assert.equal(contract.kind, 'answer')
  assert.equal(contract.style, 'reply')
})

test('多件事的问答仍走原来的多步通道', () => {
  const contract = task('第一句怎么样？第二句呢？')
  assert.equal(contract.kind, 'answer')
  assert.equal(contract.scale, 'multi')
  assert.equal(usesDirectChannel(contract), false)
})

// ------------------------------------------------------------------ 直接写入的拼接

test('文末追加的分隔按结尾换行数决定', () => {
  assert.equal(endInsertionPrefix(''), '')
  assert.equal(endInsertionPrefix('abc'), '\n\n')
  assert.equal(endInsertionPrefix('abc\n'), '\n')
  assert.equal(endInsertionPrefix('abc\n\n'), '')
})

test('写入目标只有文末与光标两种', () => {
  assert.equal(writeTargetOf('end'), 'end')
  assert.equal(writeTargetOf('cursor'), 'cursor')
  assert.equal(writeTargetOf('document'), 'cursor')
  assert.equal(writeTargetOf('selection'), 'cursor')
  assert.equal(writeTargetOf('chat'), 'cursor')
})

// ------------------------------------------------------------------ 块编号清理

test('整段清理：去掉行首的块/句子编号，不动正文里的普通方括号', () => {
  assert.equal(stripBlockIds('[#p4km] 第一段。'), '第一段。')
  assert.equal(stripBlockIds('[#p4km.2] 第二句。\n[#x1] 下一段'), '第二句。\n下一段')
  assert.equal(stripBlockIds('正文 [不是编号] 继续'), '正文 [不是编号] 继续')
  assert.equal(stripBlockIds('[#p4km]\n正文'), '\n正文')
})

test('流式清理：编号被切在两个 chunk 之间也能去掉', () => {
  const stripper = new IdStripper()
  const parts = ['[#p4', 'km] 第一段', '内容。', '\n[#ab', '12.3] 第二段']
  const out = parts.map((part) => stripper.push(part)).join('') + stripper.flush()
  assert.equal(out, '第一段内容。\n第二段')
})

test('流式清理：普通方括号内容不会被误删', () => {
  const stripper = new IdStripper()
  const out = '[注] 这是正文' + stripper.push('') + stripper.flush()
  assert.equal(out, '[注] 这是正文')
  const stripper2 = new IdStripper()
  const merged = stripper2.push('[注] 这') + stripper2.push('是正文') + stripper2.flush()
  assert.equal(merged, '[注] 这是正文')
})

test('写作提示词给模型的是不带块编号的纯文档', () => {
  const id = DOC.blocks[1].id
  const prompt = buildComposePrompt(DOC, 'zh', 100000)
  assert.ok(prompt.includes('第一段内容。'))
  assert.ok(!prompt.includes(`[#${id}]`), '实际块编号不该出现在写作提示里')
})

test('新建文档写入：目标为新文档，必须走工具循环（不能走无工具的直写通道）', () => {
  const short = task('新建一个文档，写一段产品介绍', 'edit', DOC)
  assert.equal(short.kind, 'compose')
  assert.equal(short.style, 'direct')
  assert.equal(short.target, 'new_document')
  assert.equal(short.scale, 'single')
  assert.equal(usesDirectChannel(short), false)
  assert.equal(writeTargetOf(short.target), 'new_document')

  const long = task('新建一个文档，写一篇 3000 字的论文', 'edit', DOC)
  assert.equal(long.target, 'new_document')
  assert.equal(long.outlineFirst, true)
  assert.equal(usesDirectChannel(long), false)

  // 「写到文档末尾」不能被误判成新建文档
  const append = task('写到文档末尾', 'edit', DOC)
  assert.equal(append.target, 'end')
})

test('路由模型决定文档列表问题走工具循环，contractFromDecision 不再用关键词改写', () => {
  // 模型选择 plan：contract.scale 跟随 mode 变成 multi，进入带工具的循环。
  const routed = contractFromDecision(
    {
      mode: 'plan',
      reason: '需要先列出已打开文档',
      contract: { kind: 'answer', style: 'reply', target: 'chat', outlineFirst: false },
    },
    { message: '列出我打开的文档', mode: 'edit', document: DOC },
  )
  assert.equal(routed.scale, 'multi')
  assert.equal(usesDirectChannel(routed), false)

  // 模型选 direct 时保持 direct，不再由本地关键词强制改成 multi。
  const direct = contractFromDecision(
    {
      mode: 'direct',
      reason: '直接回答',
      contract: { kind: 'answer', style: 'reply', target: 'chat', outlineFirst: false },
    },
    { message: '列出我打开的文档', mode: 'edit', document: DOC },
  )
  assert.equal(direct.scale, 'single')
})

test('新文档目标由路由模型给出，contractFromDecision 原样采用', () => {
  const routed = contractFromDecision(
    {
      mode: 'direct',
      reason: '用户要求以新文档写回忆文章',
      contract: { kind: 'compose', style: 'direct', target: 'new_document', outlineFirst: false },
    },
    { message: '以新文档，写一篇回忆老宅的文章', mode: 'edit', document: DOC },
  )
  assert.equal(routed.kind, 'compose')
  assert.equal(routed.style, 'direct')
  assert.equal(routed.target, 'new_document')

  const long = contractFromDecision(
    {
      mode: 'plan',
      reason: '长篇先出提纲',
      contract: { kind: 'compose', style: 'direct', target: 'new_document', outlineFirst: true },
    },
    { message: '以新文档，写一篇 3000 字论文', mode: 'edit', document: DOC },
  )
  assert.equal(long.target, 'new_document')
  assert.equal(long.outlineFirst, true)
  assert.equal(usesDirectChannel(long), false)
})
