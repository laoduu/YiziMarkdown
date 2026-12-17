/**
 * 三个工具：读、搜、提议。
 *
 * 这些测试是「模型会说什么」到「文档会变成什么」的契约 ——
 * 校验的每一条拒绝理由，都对应一个真实会发生的模型失误。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import { executeTool, howToRun, newToolEnv, toolSpecs } from '../src/agent/tools/index.ts'
import { composedText } from '../src/agent/document/compose.ts'

const DOC = [
  '# 指南',
  '',
  '第一句。第二句。第三句。',
  '',
  '## 安装',
  '',
  '装好之后打开。然后配置。',
  '',
  '## 使用',
  '',
  '打开文件就能写。',
].join('\n')

/** 建一个环境，跑一次工具，返回结果与提议。 */
async function run(markdown: string, name: string, args: unknown, canEdit = true) {
  const document = documentOfMarkdown(markdown)
  const env = newToolEnv(document, canEdit)
  const output = await executeTool(env, {
    callId: 'c1',
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  })
  return { output, env, document }
}

/** 文档里第一个指定类型的块。 */
function idOf(document: ReturnType<typeof documentOfMarkdown>, kind: string, nth = 0): string {
  const found = document.blocks.filter((block) => block.kind === kind)
  return found[nth].id
}

/** 第一个段落块（样本里的那段三句）。 */
function paragraphOf(document: ReturnType<typeof documentOfMarkdown>) {
  return document.blocks.find((block) => block.kind === 'paragraph')!
}

/** 最后一个段落块。 */
function lastParagraphOf(document: ReturnType<typeof documentOfMarkdown>) {
  const paragraphs = document.blocks.filter((block) => block.kind === 'paragraph')
  return paragraphs[paragraphs.length - 1]
}

// ------------------------------------------------------------------ 清单

test('只读模式下没有 propose_edit，但有核查与计划工具', async () => {
  const names = toolSpecs(false).map((spec) => spec.name)
  assert.deepEqual(names, [
    'read_document',
    'search_document',
    'record_finding',
    'fetch_url',
    'update_plan',
  ])
})

test('可编辑模式下五个工具都在，schema 是对象', async () => {
  const specs = toolSpecs(true)
  assert.deepEqual(
    specs.map((spec) => spec.name),
    ['read_document', 'search_document', 'record_finding', 'fetch_url', 'propose_edit', 'update_plan'],
  )
  for (const spec of specs) {
    assert.equal((spec.parameters as { type: string }).type, 'object', spec.name)
    assert.ok(spec.description.length > 40, `${spec.name} 的描述太短，模型会看不懂`)
  }
})

test('并发策略：读与搜并发，提议串行', async () => {
  assert.equal(howToRun('read_document'), 'concurrent')
  assert.equal(howToRun('search_document'), 'concurrent')
  assert.equal(howToRun('propose_edit'), 'inOrder')
  assert.equal(howToRun('没这个工具'), 'inOrder')
})

// ------------------------------------------------------------------ schema 形状

test('每个 schema 的 required 都在对象这一层，不在 properties 里面', async () => {
  // 这条是实机测试换来的：`required` 曾经因为缩进算错落进了 `properties`，
  // 真实的 MiMo 接口直接 400，而其他断言全过 —— 结构错了也能测绿。
  for (const spec of toolSpecs(true)) {
    const parameters = spec.parameters as Record<string, unknown>
    assert.equal(parameters.type, 'object', spec.name)
    assert.ok(parameters.properties, `${spec.name} 缺 properties`)
    assert.equal(
      (parameters.properties as Record<string, unknown>).required,
      undefined,
      `${spec.name} 的 required 落进了 properties 里`,
    )
    if (parameters.required !== undefined) {
      assert.ok(Array.isArray(parameters.required), `${spec.name} 的 required 不是数组`)
    }
  }
})

test('每个 required 都指向 properties 里真有的字段', async () => {
  for (const spec of toolSpecs(true)) {
    const parameters = spec.parameters as {
      properties: Record<string, unknown>
      required?: string[]
    }
    for (const key of parameters.required ?? []) {
      assert.ok(
        key in parameters.properties,
        `${spec.name} 的 required 里有 ${key}，但 properties 里没有`,
      )
    }
  }
})

test('嵌套的 required 也在它自己的对象层', async () => {
  const spec = toolSpecs(true).find((s) => s.name === 'propose_edit')!
  const item = (spec.parameters as {
    properties: { edits: { items: { properties: Record<string, unknown>; required?: string[] } } }
  }).properties.edits.items
  assert.deepEqual(item.required, ['action'])
  assert.equal(item.properties.required, undefined)

  const sentences = item.properties.sentences as {
    items: { properties: Record<string, unknown>; required?: string[] }
  }
  assert.deepEqual(sentences.items.required, ['id', 'text'])
  assert.equal(sentences.items.properties.required, undefined)
})

test('propose_edit 顶层 required 是 edits', async () => {
  const spec = toolSpecs(true).find((s) => s.name === 'propose_edit')!
  const parameters = spec.parameters as { required?: string[] }
  assert.deepEqual(parameters.required, ['edits'])
})

test('不认识的工具如实告诉模型', async () => {
  const { output } = await run(DOC, 'no_such_tool', {})
  assert.equal(output.refused, true)
  assert.match(output.text, /Unknown tool/)
})

// ------------------------------------------------------------------ read_document

test('按标题读整节，含子节', async () => {
  const document = documentOfMarkdown(DOC)
  const { output } = await run(DOC, 'read_document', { heading: '指南' })
  assert.match(output.text, /第一句/)
  assert.match(output.text, /装好之后/)
  assert.match(output.text, /打开文件/)
  // 每块前面都有 ID。
  assert.match(output.text, new RegExp(`\\[#${document.blocks[0].id}\\]`))
})

test('读子节只到下一个同级标题之前', async () => {
  const { output } = await run(DOC, 'read_document', { heading: '安装' })
  assert.match(output.text, /装好之后/)
  assert.ok(!output.text.includes('打开文件就能写'), '不该越到下一节')
})

test('标题部分匹配、大小写不敏感', async () => {
  const { output } = await run(DOC, 'read_document', { heading: '安' })
  assert.ok(!output.refused)
  assert.match(output.text, /装好之后/)
})

test('标题不存在时列出全部标题', async () => {
  const { output } = await run(DOC, 'read_document', { heading: '不存在的标题' })
  assert.equal(output.refused, true)
  assert.match(output.text, /指南/)
  assert.match(output.text, /安装/)
})

test('按行范围读', async () => {
  const { output } = await run(DOC, 'read_document', { start_line: 3, end_line: 3 })
  assert.match(output.text, /第一句/)
})

test('行号越界时说明文档有多少行', async () => {
  const { output } = await run(DOC, 'read_document', { start_line: 999 })
  assert.equal(output.refused, true)
  assert.match(output.text, /\d+ lines/)
})

test('什么都不给时返回提纲', async () => {
  const { output } = await run(DOC, 'read_document', {})
  assert.match(output.text, /guide|指南/)
  assert.match(output.text, /安装/)
})

test('参数不是 JSON 时给出可读错误', async () => {
  const { output } = await run(DOC, 'read_document', 'not json')
  assert.equal(output.refused, true)
  assert.match(output.text, /valid JSON/)
})

// ------------------------------------------------------------------ search_document

test('搜索给出块与句子 ID', async () => {
  const { output, document } = await run(DOC, 'search_document', { query: '第二句' })
  assert.match(output.text, /1 match/)
  // 第三块是第一段（index 2）。
  const paragraph = paragraphOf(document)
  assert.match(output.text, new RegExp(`\\[#${paragraph.id}\\.2\\]`))
})

test('搜索给出行号与摘录', async () => {
  const { output } = await run(DOC, 'search_document', { query: '打开' })
  assert.match(output.text, /line \d+:\d+/)
  assert.match(output.text, /…|打开/)
})

test('搜不到时明确说没有', async () => {
  const { output } = await run(DOC, 'search_document', { query: '完全不存在的词' })
  assert.match(output.text, /No match/)
})

test('没有 query 时说明要什么', async () => {
  const { output } = await run(DOC, 'search_document', {})
  assert.equal(output.refused, true)
  assert.match(output.text, /query/)
})

test('搜索大小写不敏感', async () => {
  const { output } = await run('# Guide\n\nSome Text here.', 'search_document', { query: 'some text' })
  assert.match(output.text, /1 match/)
})

// ------------------------------------------------------------------ propose_edit：成功路径

test('句子级替换只改那一句，其余原样', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { output, env } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'replace',
        block: paragraph.id,
        sentences: [{ id: `${paragraph.id}.2`, text: '换掉的第二句。' }],
        reason: '收紧措辞',
      },
    ],
  })

  assert.ok(!output.refused, output.text)
  assert.equal(output.settled, true)
  assert.equal(env.proposals.length, 1)
  const proposal = env.proposals[0]
  // 提议只覆盖改到的句子：这样同一段里另一句的提议不会和它互斥。
  assert.equal(composedText(proposal.hunks), '换掉的第二句。')
  assert.equal(proposal.expected, '第二句。')
  assert.equal(proposal.reason, '收紧措辞')
  assert.equal(proposal.action, 'replace')
})

test('整块替换', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { env } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'replace', block: paragraph.id, text: '完全新的段落。' }],
  })
  assert.equal(composedText(env.proposals[0].hunks), '完全新的段落。')
})

test('跨块改动用 last_block', async () => {
  const document = documentOfMarkdown(DOC)
  const first = paragraphOf(document)
  const last = document.blocks.find((block) => block.kind === 'heading' && block.markdown.includes('使用'))!
  const { env, output } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'replace',
        block: first.id,
        last_block: last.id,
        text: '这两段合成一段。',
      },
    ],
  })
  assert.ok(!output.refused, output.text)
  assert.equal(env.proposals[0].lastBlock, last.id)
  // 差异覆盖的是从第一段到最后那个标题之间的整段。
  assert.equal(composedText(env.proposals[0].hunks), '这两段合成一段。')
  assert.ok(env.proposals[0].expected.includes('装好之后'), 'expected 覆盖整段')
})

test('删除一块', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { env } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'delete', block: paragraph.id }],
  })
  assert.equal(composedText(env.proposals[0].hunks), '')
})

test('append 接在文末', async () => {
  const { env, output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'append', text: '新增的一段。' }],
  })
  assert.ok(!output.refused, output.text)
  assert.match(env.proposals[0].text, /新增的一段/)
})

test('insert_after 用块 ID 时另起一块', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { env } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'insert_after',
        block: paragraph.id,
        text: '补充一句。',
      },
    ],
  })
  // 「在这块之后」= 在这块末尾另起一段，不是拼进最后一句。
  // 提议只覆盖末句：接受时把末句换成「末句 + 新段」。
  assert.equal(composedText(env.proposals[0].hunks), '第三句。\n\n补充一句。')
})

test('insert_after 用句子 ID 时接在那句后面', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { env } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'insert_after',
        block: `${paragraph.id}.1`,
        text: '补充一句。',
      },
    ],
  })
  assert.equal(composedText(env.proposals[0].hunks), '第一句。补充一句。')
})

test('一次提交多条编辑', async () => {
  const document = documentOfMarkdown(DOC)
  const [first, second] = [paragraphOf(document), lastParagraphOf(document)]
  const { env, output } = await run(DOC, 'propose_edit', {
    edits: [
      { action: 'replace', block: first.id, text: '改第一段。' },
      { action: 'replace', block: second.id, text: '改第二段。' },
    ],
  })
  assert.ok(!output.refused, output.text)
  assert.equal(env.proposals.length, 2)
})

// ------------------------------------------------------------------ propose_edit：拒绝

test('块 ID 不存在时告诉模型用现在的 ID', async () => {
  const { output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'replace', block: 'nosuch', text: 'x' }],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /no block has the id/)
  assert.match(output.text, /changed since you saw it/)
})

test('动作不认识时列出可用动作', async () => {
  const { output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'rewrite_everything', text: 'x' }],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /replace/)
  assert.match(output.text, /insert_after/)
})

test('需要 text 的动作没给 text', async () => {
  const document = documentOfMarkdown(DOC)
  const { output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'replace', block: paragraphOf(document).id }],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /needs `text`/)
})

test('缺 block 时说明要哪个', async () => {
  const { output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'replace', text: 'x' }],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /needs `block`/)
})

test('正文里带 [#id] 被拒绝', async () => {
  const document = documentOfMarkdown(DOC)
  const { output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'replace', block: paragraphOf(document).id, text: '带 [#k3f9] 的正文。' }],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /id in it/)
})

test('句子序号越界时说明这块有几句', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { output } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'replace',
        block: paragraph.id,
        sentences: [{ id: `${paragraph.id}.99`, text: 'x' }],
      },
    ],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /names no sentence/)
})

test('sentences 配 delete 被拒绝', async () => {
  const document = documentOfMarkdown(DOC)
  const { output } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'delete',
        block: paragraphOf(document).id,
        sentences: [{ id: `${paragraphOf(document).id}.2`, text: '' }],
      },
    ],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /goes with `replace`/)
})

test('sentences 为空被拒绝', async () => {
  const document = documentOfMarkdown(DOC)
  const { output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'replace', block: paragraphOf(document).id, sentences: [] }],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /`sentences` is empty/)
})

test('内容没变时说「这段已经是了」', async () => {
  const document = documentOfMarkdown(DOC)
  const { output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'replace', block: paragraphOf(document).id, text: '第一句。第二句。第三句。' }],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /nothing would change/)
})

test('同一段第二次提议被拒绝（整批只剩它时）', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const env = newToolEnv(document, true)
  const first = await executeTool(env, {
    callId: 'c1',
    name: 'propose_edit',
    arguments: JSON.stringify({
      edits: [{ action: 'replace', block: paragraph.id, text: '第一次改。' }],
    }),
  })
  assert.ok(!first.refused, first.text)

  const second = await executeTool(env, {
    callId: 'c2',
    name: 'propose_edit',
    arguments: JSON.stringify({
      edits: [{ action: 'replace', block: paragraph.id, text: '第二次改。' }],
    }),
  })
  assert.equal(second.refused, true)
  assert.match(second.text, /covers a passage|overlapping/)
})

// ------------------------------------------------------------------ 句子 ID 的语义
//
// 文档里段落的第一句就用块 ID 标（`[#k3f9] 第一句。`），模型照抄会在
// `sentences` 里写 `k3f9`。它必须指「第一句」，不能指整块 —— 否则会和
// 同一批里的 `k3f9.2` 重叠，整批被拒。这是「频繁被拒」最主要的来源。

test('sentences 里的块 ID 指第一句，不指整块', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { output, env } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'replace',
        block: paragraph.id,
        sentences: [
          { id: paragraph.id, text: '新的第一句。' },
          { id: `${paragraph.id}.2`, text: '新的第二句。' },
        ],
      },
    ],
  })

  assert.ok(!output.refused, output.text)
  assert.equal(env.proposals.length, 1)
  assert.equal(env.proposals[0].expected, '第一句。第二句。')
  assert.equal(composedText(env.proposals[0].hunks), '新的第一句。新的第二句。')
})

test('同一句列了两次时取后一条，不整批拒绝', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { output, env } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'replace',
        block: paragraph.id,
        sentences: [
          { id: `${paragraph.id}.2`, text: '第一次写的第二句。' },
          { id: `${paragraph.id}.2`, text: '改主意后的第二句。' },
        ],
      },
    ],
  })

  assert.ok(!output.refused, output.text)
  assert.equal(composedText(env.proposals[0].hunks), '改主意后的第二句。')
})

test('同一段的两句拆成两条 edits 时两条都落地', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { output, env } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'replace',
        block: paragraph.id,
        sentences: [{ id: paragraph.id, text: '新的第一句。' }],
      },
      {
        action: 'replace',
        block: paragraph.id,
        sentences: [{ id: `${paragraph.id}.2`, text: '新的第二句。' }],
      },
    ],
  })

  assert.ok(!output.refused, output.text)
  assert.equal(env.proposals.length, 2, '两句各是一条提议，不该互相顶掉')
  assert.deepEqual(
    env.proposals.map((proposal) => proposal.expected),
    ['第一句。', '第二句。'],
  )
})

test('跨块提议只改第一块时，不挡住第二块的提议', async () => {
  // 实机里模型常见的一种写法：`block` 到 `last_block` 是一个大范围，
  // 但 `sentences` 只改其中一块的句子；另一条提议改后面那块。
  const document = documentOfMarkdown(DOC)
  const paragraphs = document.blocks.filter((block) => block.kind === 'paragraph')
  const first = paragraphs[0]
  const second = paragraphs[1]
  const { output, env } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'replace',
        block: first.id,
        last_block: second.id,
        sentences: [{ id: first.id, text: '新的第一句。' }],
      },
      {
        action: 'replace',
        block: second.id,
        sentences: [{ id: `${second.id}.2`, text: '新的然后配置。' }],
      },
    ],
  })

  assert.ok(!output.refused, output.text)
  assert.equal(env.proposals.length, 2)
  assert.equal(env.proposals[0].expected, '第一句。')
  assert.equal(env.proposals[1].expected, '然后配置。')
})

// ------------------------------------------------------------------ 批内重叠与账本回滚
//
// 这一组是「12 步全废」那个 bug 的回归测试：一次发五条、第五条与前面重叠，
// 当时整批失败但账本已经记下了前四条，重试时第一条就撞上幽灵记录，
// 于是永远失败。

test('批内重叠只跳过那一条，其余照常落地', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const { output, env } = await run(DOC, 'propose_edit', {
    edits: [
      { action: 'replace', block: paragraph.id, text: '全新的段落内容。' },
      // 同一条又写成句子级：与前一条重叠。
      {
        action: 'replace',
        block: paragraph.id,
        sentences: [{ id: `${paragraph.id}.2`, text: '换掉的第二句。' }],
      },
    ],
  })

  assert.ok(!output.refused, output.text)
  assert.equal(env.proposals.length, 1, '只有不重叠的那一条落地')
  assert.match(output.text, /Edit 2 was left out/, '要告诉模型哪条被跳过')
  assert.match(output.text, /don't send it again/, '也要说清别再发')
})

test('批内重叠之后，模型能正常重试（账本没被污染）', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const env = newToolEnv(document, true)

  // 第一次：两条，第二条与第一条重叠 → 只落第一条，但整批算成功。
  const first = await executeTool(env, {
    callId: 'c1',
    name: 'propose_edit',
    arguments: JSON.stringify({
      edits: [
        { action: 'replace', block: paragraph.id, text: '全新的段落内容。' },
        { action: 'replace', block: paragraph.id, text: '又一版。' },
      ],
    }),
  })
  assert.ok(!first.refused, first.text)
  assert.equal(env.proposals.length, 1)

  // 第二次换别的块：不该被上一轮的幽灵记录挡住。
  const other = document.blocks.filter((block) => block.kind === 'paragraph')[1]
  const second = await executeTool(env, {
    callId: 'c2',
    name: 'propose_edit',
    arguments: JSON.stringify({
      edits: [{ action: 'replace', block: other.id, text: '另一段的新内容。' }],
    }),
  })
  assert.ok(!second.refused, `第二次该成功，实际：${second.text}`)
  assert.equal(env.proposals.length, 2)
})

test('整批失败时账本回滚，重试不会撞上自己', async () => {
  const document = documentOfMarkdown(DOC)
  const paragraph = paragraphOf(document)
  const env = newToolEnv(document, true)

  // 第一次：好的一条 + 坏的一条（块 ID 不存在）→ 整批失败。
  const failed = await executeTool(env, {
    callId: 'c1',
    name: 'propose_edit',
    arguments: JSON.stringify({
      edits: [
        { action: 'replace', block: paragraph.id, text: '第一次想改的内容。' },
        { action: 'replace', block: 'nosuchblock', text: '坏的。' },
      ],
    }),
  })
  assert.equal(failed.refused, true)
  assert.equal(env.proposals.length, 0, '失败的批次不该留下提议')

  // 第二次重试同一条：账本里不该还留着上一轮那半条记录。
  const retried = await executeTool(env, {
    callId: 'c2',
    name: 'propose_edit',
    arguments: JSON.stringify({
      edits: [{ action: 'replace', block: paragraph.id, text: '第一次想改的内容。' }],
    }),
  })
  assert.ok(!retried.refused, `重试该成功，实际：${retried.text}`)
  assert.equal(env.proposals.length, 1)
})

test('一条坏就整批不落地', async () => {
  const document = documentOfMarkdown(DOC)
  const { env, output } = await run(DOC, 'propose_edit', {
    edits: [
      { action: 'replace', block: paragraphOf(document).id, text: '好的改动。' },
      { action: 'replace', block: 'nosuch', text: '坏的改动。' },
    ],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /Edit 2 of 2/)
  assert.equal(env.proposals.length, 0, '一条失败时不该留下半批提议')
})

test('last_block 在 block 之前时被拒绝', async () => {
  const document = documentOfMarkdown(DOC)
  const { output } = await run(DOC, 'propose_edit', {
    edits: [
      {
        action: 'replace',
        block: lastParagraphOf(document).id,
        last_block: paragraphOf(document).id,
        text: 'x',
      },
    ],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /comes before/)
})

test('文本编辑不许删掉图片', async () => {
  const withPicture = '# 图\n\n![一只猫](cat.png)\n\n说明文字。'
  const document = documentOfMarkdown(withPicture)
  const picture = document.blocks.find((block) => block.kind === 'picture')
  assert.ok(picture, '样本里该有图片块')
  const { output } = await run(withPicture, 'propose_edit', {
    edits: [{ action: 'replace', block: picture.id, text: '这里换成文字。' }],
  })
  assert.equal(output.refused, true)
  assert.match(output.text, /never changes or removes a picture/)
})

test('保留图片地址的改写不算动图片', async () => {
  const withPicture = '# 图\n\n![一只猫](cat.png)\n\n说明文字。'
  const document = documentOfMarkdown(withPicture)
  const picture = document.blocks.find((block) => block.kind === 'picture')
  // 改写图片的说明文字（alt），地址不动 —— 不是文本编辑该做的事，
  // 但至少不能报「动了图片」。这里只验证校验不误判。
  const { output } = await run(withPicture, 'propose_edit', {
    edits: [
      {
        action: 'replace',
        block: picture.id,
        text: '![一只橘猫](cat.png)',
      },
    ],
  })
  assert.ok(!output.refused, output.text)
})

test('只读模式下调用 propose_edit 被拒', async () => {
  const document = documentOfMarkdown(DOC)
  const { output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'replace', block: paragraphOf(document).id, text: 'x' }],
  }, false)
  assert.equal(output.refused, true)
  assert.match(output.text, /cannot change the document/)
})

test('args 不是 JSON 时给出可读错误', async () => {
  const { output } = await run(DOC, 'propose_edit', 'not json')
  assert.equal(output.refused, true)
  assert.match(output.text, /not valid JSON/)
})

test('edits 为空被拒绝', async () => {
  const { output } = await run(DOC, 'propose_edit', { edits: [] })
  assert.equal(output.refused, true)
  assert.match(output.text, /empty/)
})

// ------------------------------------------------------------------ 成功后的输出

test('成功的输出里带改动大小，且写「不要再说一遍」', async () => {
  const document = documentOfMarkdown(DOC)
  const { output } = await run(DOC, 'propose_edit', {
    edits: [{ action: 'replace', block: paragraphOf(document).id, text: '短。' }],
  })
  assert.match(output.text, /Edit proposed/)
  assert.match(output.text, /characters|words/)
  assert.match(output.text, /don't send another one/)
})

// ------------------------------------------------------------------ 多文档工作区

test('工作区工具：列文档、读指定文档、直接写入与新建文档', async () => {
  const other = documentOfMarkdown('# 另一篇\n\n另一篇正文。')
  const writes: Array<{ query: string | null; text: string; position: string }> = []
  const created: Array<{ title?: string; content?: string }> = []
  const workspace = {
    listDocuments: () => [
      { id: 'doc1', name: '当前.md', active: true, saved: true, chars: 10, headings: ['指南'] },
      { id: 'doc2', name: '另一篇.md', active: false, saved: false, chars: 12, headings: ['另一篇'] },
    ],
    readDocument: (query: string) => (query === 'doc2' || query === '另一篇.md' ? other : null),
    writeDocument: (query: string | null, text: string, position: 'cursor' | 'end') => {
      writes.push({ query, text, position })
      return { ok: true, message: `wrote to ${query ?? 'active'}` }
    },
    createDocument: (input: { title?: string; content?: string }) => {
      created.push(input)
      return { ok: true, id: 'new1', name: input.title || 'AI 生成文档', message: 'created id=new1' }
    },
  }
  const env = newToolEnv(documentOfMarkdown(DOC), true, workspace)
  const specs = toolSpecs(true, { directWrite: true, workspace: true }).map((s) => s.name)
  assert.ok(specs.includes('list_documents'))
  assert.ok(specs.includes('write_document'))
  assert.ok(specs.includes('create_document'))
  assert.equal(howToRun('list_documents'), 'concurrent')
  assert.equal(howToRun('write_document'), 'inOrder')

  const list = await executeTool(env, { callId: 'c1', name: 'list_documents', arguments: '{}' })
  assert.equal(list.refused, undefined)
  assert.match(list.text, /\[active\] id=doc1/)
  assert.match(list.text, /id=doc2 name="另一篇\.md"/)

  const read = await executeTool(env, {
    callId: 'c2', name: 'read_document', arguments: JSON.stringify({ document: 'doc2', heading: '另一篇' }),
  })
  assert.equal(read.refused, undefined)
  assert.match(read.text, /另一篇正文/)

  const missing = await executeTool(env, {
    callId: 'c3', name: 'read_document', arguments: JSON.stringify({ document: '不存在' }),
  })
  assert.equal(missing.refused, true)
  assert.match(missing.text, /list_documents/)

  const write = await executeTool(env, {
    callId: 'c4', name: 'write_document',
    arguments: JSON.stringify({ document: 'doc2', text: '追加一段', position: 'end' }),
  })
  assert.equal(write.refused, undefined)
  assert.deepEqual(writes[0], { query: 'doc2', text: '追加一段', position: 'end' })

  const create = await executeTool(env, {
    callId: 'c5', name: 'create_document',
    arguments: JSON.stringify({ title: '新文档', content: '# 新文档' }),
  })
  assert.equal(create.refused, undefined)
  assert.match(create.text, /id=new1/)
  assert.deepEqual(created[0], { title: '新文档', content: '# 新文档' })
  assert.equal(env.newDocumentId, 'new1')

  // 新建文档任务里 write_document 不传 document：默认继续写到刚创建的新文档
  env.taskTarget = 'new_document'
  const followUp = await executeTool(env, {
    callId: 'c6', name: 'write_document', arguments: JSON.stringify({ text: '续写' }),
  })
  assert.equal(followUp.refused, undefined)
  assert.deepEqual(writes[1], { query: 'new1', text: '续写', position: 'end' })
})

test('直接写入工具只给直接写入任务，修订任务仍只给 propose_edit', () => {
  const direct = toolSpecs(true, { directWrite: true, workspace: true }).map((s) => s.name)
  assert.ok(direct.includes('write_document'))
  assert.ok(direct.includes('create_document'))
  const review = toolSpecs(true, { directWrite: false, workspace: true }).map((s) => s.name)
  assert.ok(!review.includes('write_document'))
  assert.ok(!review.includes('create_document'))
  assert.ok(review.includes('propose_edit'))
})
