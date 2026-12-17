/**
 * 面板的几个纯函数，以及系统提示词的形状。
 *
 * 提示词不测措辞（那会一直变），只测**结构**：该有的段落都在、
 * 该模式才有工具规则、文档与界面语言都进去了。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendToReply,
  finishError,
  finishReply,
  toolLabel,
  type ChatMessage,
} from '../src/agent/panel-helpers.ts'
import { buildSystemPrompt, MODES } from '../src/agent/prompt.ts'
import { applyChatEvent, stepActivity } from '../src/agent/panel-steps.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import type { AgentTurn } from '../src/agent/types.ts'

/** 造一个 setMessages，按 React 的方式串起来。 */
function store(initial: ChatMessage[]) {
  let current = initial
  return {
    set: (update: (previous: ChatMessage[]) => ChatMessage[]) => {
      current = update(current)
    },
    get: () => current,
  }
}

const withReply = (content = ''): ChatMessage[] => [
  { role: 'user', content: '改一下' },
  { role: 'assistant', content },
]

// ------------------------------------------------------------------ 追加

test('文本片段追加到最后一条助手消息', () => {
  const s = store(withReply('开头。'))
  appendToReply(s.set, '又一段。')
  appendToReply(s.set, '再一段。')
  assert.equal(s.get()[1].content, '开头。又一段。再一段。')
})

test('用户消息不会被追加污染', () => {
  const s = store([{ role: 'user', content: '只这一条' }])
  appendToReply(s.set, '不该进去')
  assert.equal(s.get()[0].content, '只这一条')
})

test('思考片段落在当前这一步里，不混进正文', () => {
  const s = store(withReply('正文'))
  s.set((prev) => applyChatEvent(prev, { type: 'thinking', text: '想一想。' }))
  s.set((prev) => applyChatEvent(prev, { type: 'thinking', text: '再想。' }))
  assert.equal(s.get()[1].content, '正文')
  assert.equal(s.get()[1].steps?.[0].thinking, '想一想。再想。')
})

test('没有步时思考会开第一步', () => {
  const s = store(withReply('正文'))
  s.set((prev) => applyChatEvent(prev, { type: 'thinking', text: '第一段思考。' }))
  assert.equal(s.get()[1].steps?.length, 1)
  assert.equal(s.get()[1].steps?.[0].thinking, '第一段思考。')
})

// ------------------------------------------------------------------ 收尾

test('收尾以最终文本为准，覆盖掉流式累积的内容', () => {
  let done = false
  const s = store(withReply('流式累积的半截'))
  const finish = (update: (previous: ChatMessage[]) => ChatMessage[]) => {
    done = true
    s.set(update)
  }
  finishReply(finish, '后端给的完整文本。')
  assert.ok(done)
  assert.equal(s.get()[1].content, '后端给的完整文本。')
})

test('收尾时把这一轮的完整记录存进消息，供下一轮接着用', () => {
  const s = store(withReply('流式中'))
  const turns: AgentTurn[] = [
    { kind: 'user', text: '核对第二节' },
    { kind: 'toolCall', callId: 'c1', name: 'read_document', arguments: '{}' },
    { kind: 'toolResult', callId: 'c1', output: '正文' },
    { kind: 'assistant', text: '核对完了。' },
  ]
  finishReply((update) => s.set(update), '核对完了。', turns)
  assert.deepEqual(s.get()[1].turns, turns)
})

test('出错时显示错误文案并标红', () => {
  const s = store(withReply())
  const t = (key: string, values?: Record<string, string>) =>
    `${key}:${values?.msg ?? ''}`
  finishError(
    (update) => s.set(update),
    s.set,
    'network error',
    t,
  )
  assert.equal(s.get()[1].content, '')
  assert.equal(s.get()[1].errorMessage, 'ai.error:network error')
  assert.equal(s.get()[1].error, true)
  assert.equal(s.get()[1].status, 'error')
})

test('用户主动取消不算错误：留空、不标红', () => {
  const s = store(withReply())
  const t = (key: string) => key
  finishError((update) => s.set(update), s.set, 'cancelled', t)
  assert.equal(s.get()[1].content, '')
  assert.equal(s.get()[1].error, undefined)
  assert.equal(s.get()[1].errorMessage, undefined)
  assert.equal(s.get()[1].status, 'stopped')
})

test('停止在 agent 正文中途：步骤里的部分正文提升到气泡，状态 stopped', () => {
  const s = store([
    { role: 'user', content: '写一段' },
    {
      role: 'assistant',
      content: '',
      steps: [{ index: 1, thinking: '', output: '写了一半的正文', tools: [], proposed: false }],
    },
  ])
  finishError((update) => s.set(update), s.set, 'cancelled', (key) => key, 'stopped')
  const last = s.get()[1]
  assert.equal(last.content, '写了一半的正文')
  assert.equal(last.status, 'stopped')
  assert.equal(last.errorMessage, undefined)
})

test('出错时保留已生成正文，错误文案单独放 errorMessage', () => {
  const s = store([
    { role: 'user', content: '写一段' },
    { role: 'assistant', content: '已经写好的正文' },
  ])
  finishError((update) => s.set(update), s.set, 'network down', (key, v) => `${key}:${v?.msg}`, 'error')
  const last = s.get()[1]
  assert.equal(last.content, '已经写好的正文')
  assert.equal(last.errorMessage, 'ai.error:network down')
  assert.equal(last.status, 'error')
})

test('出错时保留已经跑出来的轨迹与用量', () => {
  const s = store([
    { role: 'user', content: '问' },
    {
      role: 'assistant',
      content: '',
      steps: [{ index: 1, thinking: '想了', output: '', tools: [], proposed: false }],
      trace: { steps: 1, inputTokens: 10, cacheHitRate: 0.5 } as never,
    },
  ])
  finishError((update) => s.set(update), s.set, 'boom', (key) => key)

  const last = s.get()[1]
  assert.equal(last.error, true)
  assert.equal(last.steps?.length, 1, '轨迹不该被错误文案顶掉')
  assert.deepEqual(last.trace, { steps: 1, inputTokens: 10, cacheHitRate: 0.5 })
})

// ------------------------------------------------------------------ 列表被清空

test('面板被清空后收尾不崩、也不复活旧消息', () => {
  // 用户在请求中途点了「清空」：之后 done/error 仍会到达。
  const s = store([])
  const t = (key: string) => key
  finishReply((update) => s.set(update), '迟到的完整文本')
  assert.deepEqual(s.get(), [], '清空就是清空，不该被迟到的收尾写回来')

  finishError((update) => s.set(update), s.set, 'network error', t)
  assert.deepEqual(s.get(), [])
})

test('面板被清空后追加片段不崩', () => {
  const s = store([])
  appendToReply(s.set, '迟到的片段')
  s.set((prev) => applyChatEvent(prev, { type: 'thinking', text: '迟到的思考' }))
  assert.deepEqual(s.get(), [])
})

// ------------------------------------------------------------------ 工具名

test('工具在界面上有用户能读的名字', () => {
  assert.match(toolLabel('read_document'), /Reading/)
  assert.match(toolLabel('search_document'), /Searching/)
  assert.match(toolLabel('propose_edit'), /change/i)
  assert.match(toolLabel('some_future_tool'), /Working/)
})

test('工具名里不出现下划线标识符', () => {
  for (const name of ['read_document', 'search_document', 'propose_edit']) {
    assert.ok(!toolLabel(name).includes('_'), name)
  }
})

// ------------------------------------------------------------------ 系统提示词

const DOC = documentOfMarkdown('# 标题\n\n第一句。第二句。\n\n## 节\n\n内容。')

/** 够放下这个小样本的预算（小样本几十个单位，这里给足）。 */
const ROOM = 120_000

test('编辑模式带上工具规则，问答模式不带', () => {
  const edit = buildSystemPrompt('edit', DOC, 'zh-CN', ROOM)
  const ask = buildSystemPrompt('ask', DOC, 'zh-CN', ROOM)
  assert.match(edit, /propose_edit/)
  assert.ok(!ask.includes('propose_edit'), '问答模式不该提改文档的工具')
  // 两种模式都要有「什么时候该改、什么时候该答」那段。
  assert.match(ask, /Judging a request/)
  assert.match(edit, /Judging a request/)
})

test('联网提示不把服务端搜索说成模型自己的工具', () => {
  const prompt = buildSystemPrompt('edit', DOC, 'en', ROOM, true)
  // 服务端搜索不是函数工具；说成「你有联网工具」会让模型在思考里
  // 发现自己没有 web_search，从而怀疑系统提示。
  assert.match(prompt, /provider's web search/)
  assert.ok(!prompt.includes('Web search is available'), '不能声称有一个可调用的联网工具')
  assert.ok(!prompt.includes('web_search tool'), '不能把服务端搜索描述成函数工具')
})

test('不联网时不出现联网提示', () => {
  const prompt = buildSystemPrompt('edit', DOC, 'en', ROOM)
  assert.ok(!prompt.includes("provider's web search"))
})

test('提示词里带着文档与块 ID', () => {
  const prompt = buildSystemPrompt('edit', DOC, 'zh-CN', ROOM)
  assert.ok(prompt.includes('[#'), '文档该带块 ID 一起进去')
  assert.match(prompt, /第一句/)
})

test('提示词里带着界面语言', () => {
  assert.match(buildSystemPrompt('edit', DOC, 'ja', ROOM), /ja/)
})

test('空文档时不硬塞一段空的标注', () => {
  const empty = documentOfMarkdown('')
  const prompt = buildSystemPrompt('edit', empty, 'en', ROOM)
  assert.match(prompt, /document is empty/i)
  // 工具规则里本来就有 `[#k3f9]` 这类示例，所以要检查的是「没有文档那一段」——
  // 空文档时不该出现标注用的引导语。
  assert.ok(!prompt.includes('The whole document follows'))
})

test('提示词说明用户直接看 Markdown 源码', () => {
  // 这条是本项目与所见即所得编辑器的关键差异：用户看得见 `##` 和 `**`。
  const prompt = buildSystemPrompt('edit', DOC, 'en', ROOM)
  assert.match(prompt, /Markdown source/)
})

test('提示词在超预算时给出提纲，并明确让模型去读', () => {
  // 一份明显超过给定额度的文档：提示词里不该塞全文，
  // 但要说清切片两侧各有多少块、它们的标题是什么。
  const big = documentOfMarkdown(
    Array.from({ length: 40 }, (_, i) => `## 第${i}节\n\n这是第${i}节的正文，写了一些内容。`).join('\n\n'),
  )
  const prompt = buildSystemPrompt('edit', big, 'zh-CN', 200)
  assert.match(prompt, /out of 80 in the whole document/)
  assert.match(prompt, /read_document/)
  assert.match(prompt, /Before what is shown|After what is shown/)
  // 末尾几节不该出现在提示词里。
  assert.ok(!prompt.includes('这是第39节的正文'), '超预算时不该塞全文')
})

test('超预算时以光标所在块为中心取窗口', () => {
  const big = documentOfMarkdown(
    Array.from({ length: 60 }, (_, i) => `## 第${i}节\n\n这是第${i}节的正文内容。`).join('\n\n'),
  )
  // 光标放在最后几块上：窗口该围到那儿，而不是从开头取。
  const focus = big.blocks.length - 3
  const prompt = buildSystemPrompt('edit', { ...big, focusBlock: focus }, 'en', 200)
  assert.ok(
    prompt.includes('这是第59节的正文内容'),
    '光标附近的块该被发出去',
  )
})

test('小文档在预算内时不加提纲那一段', () => {
  const prompt = buildSystemPrompt('edit', DOC, 'zh-CN', 120_000)
  assert.ok(!prompt.includes('more are not shown'))
  assert.match(prompt, /The whole document follows/)
})

test('模式表把编辑能力标对', () => {
  assert.equal(MODES.edit.canEdit, true)
  assert.equal(MODES.ask.canEdit, false)
})

test('系统提示词带上任务约定：修订必须 propose_edit，直接写入用 write_document，新文档用 create_document', () => {
  const baseContract = { scale: 'single' as const, outlineFirst: false, reason: '' }
  const review = buildSystemPrompt('edit', DOC, 'zh-CN', ROOM, false, {
    ...baseContract, kind: 'revise', style: 'review', target: 'document',
  })
  assert.match(review, /Current task contract: kind=revise, style=review, target=document/)
  assert.match(review, /MUST go through propose_edit/)
  assert.match(review, /Do not use write_document for revisions/)

  const append = buildSystemPrompt('edit', DOC, 'zh-CN', ROOM, false, {
    ...baseContract, kind: 'compose', style: 'direct', target: 'end',
  })
  assert.match(append, /use write_document/)
  assert.match(append, /append at the end of the document/)
  assert.match(append, /action `append`/)

  const fresh = buildSystemPrompt('edit', DOC, 'zh-CN', ROOM, false, {
    ...baseContract, kind: 'compose', style: 'direct', target: 'new_document',
  })
  assert.match(fresh, /create_document/)
  assert.match(fresh, /new document/)
})
