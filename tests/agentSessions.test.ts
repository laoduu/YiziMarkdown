/**
 * AI 会话持久化：按文档、多会话、恢复时整理中断状态、保存/另存迁移与导出。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatMessage } from '../src/agent/panel-helpers.ts'
import type { ChatEvent } from '../src/agent/chat.ts'
import { applyChatEvent } from '../src/agent/panel-steps.ts'
import {
  SESSIONS_STORAGE_KEY,
  conversationTitle,
  deleteConversation,
  emptySessionStore,
  exportConversation,
  listConversations,
  loadSessionStore,
  migrateSessions,
  newConversationId,
  sanitizeConversation,
  saveSessionStore,
  sessionDocKey,
  setActiveConversation,
  upsertConversation,
  type AgentConversation,
  type SessionKVStorage,
} from '../src/agent/sessions.ts'

class MemoryStorage implements SessionKVStorage {
  data = new Map<string, string>()
  getItem(key: string) {
    return this.data.get(key) ?? null
  }
  setItem(key: string, value: string) {
    this.data.set(key, value)
  }
}

function conv(id: string, messages: ChatMessage[], updatedAt = 1000): AgentConversation {
  return {
    id,
    title: conversationTitle(messages),
    createdAt: updatedAt,
    updatedAt,
    messages,
  }
}

test('会话键：无文档归通用会话，有文档按 remote/path/tab 区分', () => {
  assert.equal(sessionDocKey(null), 'general')
  assert.equal(sessionDocKey({ id: 't1', filePath: null }), 'tab:t1')
  assert.equal(sessionDocKey({ id: 't1', filePath: 'E:/a.md' }), 'path:E:/a.md')
  assert.equal(
    sessionDocKey({ id: 't1', filePath: 'E:/a.md', remote: { path: '/notes/a.md' } }),
    'remote:/notes/a.md',
  )
})

test('按文档保存多条会话，标题取第一条用户消息，列表按更新时间倒序', () => {
  let store = emptySessionStore()
  const first = conv('a', [
    { role: 'user', content: '帮我写一篇关于  镀锡软钎焊的论文，要有中英文摘要和文献引用' },
    { role: 'assistant', content: '好的' },
  ], 100)
  const second = conv('b', [{ role: 'user', content: '第二段润色一下' }], 200)
  store = upsertConversation(store, 'tab:t1', first)
  store = upsertConversation(store, 'tab:t1', second)
  const storage = new MemoryStorage()
  assert.equal(saveSessionStore(store, storage), true)
  const loaded = loadSessionStore(storage)
  const list = listConversations(loaded, 'tab:t1')
  assert.deepEqual(list.map((item) => item.id), ['b', 'a'])
  assert.match(list[1].title, /^帮我写一篇关于 镀锡/)
  assert.ok(list[1].title.length <= 29)
  assert.deepEqual(listConversations(loaded, 'general'), [])
})

test('刷新恢复：中断消息把最后一步的中间输出提升为正文', () => {
  const restored = sanitizeConversation(conv('x', [
    { role: 'user', content: '帮我编排 30 分钟视频结构' },
    {
      role: 'assistant',
      content: '',
      plan: [{ title: '编排低门槛组', scope: '一至五', doneWhen: '写出时长与过渡', status: 'in_progress', evidence: [] }],
      steps: [
        { index: 1, thinking: '先看文档', output: '', tools: [], proposed: false },
        { index: 2, thinking: '开始编排', output: '这是中断前写出的草稿正文', tools: [], proposed: false },
      ],
    },
  ]))
  const assistant = restored.messages[1]
  assert.equal(assistant.status, 'stopped')
  assert.equal(assistant.content, '这是中断前写出的草稿正文')
})

test('刷新恢复：运行中的助手消息收成 stopped，运行中的批量单元标 stopped 可继续，空占位丢弃', () => {
  let messages: ChatMessage[] = [
    { role: 'user', content: '逐节润色全文' },
    { role: 'assistant', content: '', steps: [] },
  ]
  const events: ChatEvent[] = [
    {
      type: 'contract',
      contract: {
        kind: 'revise',
        style: 'review',
        target: 'document',
        scale: 'multi',
        outlineFirst: false,
        reason: 'x',
      },
    },
    {
      type: 'batch',
      state: {
        id: 'b1',
        op: 'polish',
        instruction: '逐节润色全文',
        units: [
          { id: 'u1', index: 0, title: '第一节', status: 'done' },
          { id: 'u2', index: 1, title: '第二节', status: 'running' },
          { id: 'u3', index: 2, title: '第三节', status: 'pending' },
        ],
        current: 1,
        currentChars: 54,
        status: 'running',
      },
    },
    { type: 'write', text: '半截内容' },
    { type: 'plan', steps: [] },
  ]
  for (const event of events) messages = applyChatEvent(messages, event)
  assert.equal(messages[1].status, undefined, '流式中还没有最终状态')

  const restored = sanitizeConversation(conv('c', messages))
  assert.equal(restored.messages.length, 2)
  assert.equal(restored.messages[1].status, 'stopped')
  assert.equal(restored.messages[1].batch?.status, 'stopped')
  assert.equal(restored.messages[1].batch?.currentChars, 0)
  assert.equal(restored.messages[1].batch?.units[0].status, 'done')
  assert.equal(restored.messages[1].batch?.units[1].status, 'stopped')
  assert.equal(restored.messages[1].batch?.units[2].status, 'pending')

  const placeholderOnly = sanitizeConversation(
    conv('d', [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '', steps: [] },
    ]),
  )
  assert.equal(placeholderOnly.messages.length, 1)

  // 修订批量里待确认的单元不跨重启保留：退回 stopped，可继续重新生成。
  const pendingRevise: ChatMessage = {
    role: 'assistant',
    content: '',
    status: 'done',
    batch: {
      id: 'b2',
      op: 'polish',
      instruction: '逐节润色',
      units: [
        { id: 'u1', index: 0, title: '第一节', status: 'awaiting_review' },
        { id: 'u2', index: 1, title: '第二节', status: 'done' },
      ],
      current: -1,
      currentChars: 0,
      status: 'done',
    },
    plan: [
      { title: '第一节', scope: '', doneWhen: '', status: 'done', evidence: [], awaitingReview: true },
      { title: '第二节', scope: '', doneWhen: '', status: 'done', evidence: [] },
    ],
  }
  const restoredRevise = sanitizeConversation(conv('e', [pendingRevise])).messages[0]
  assert.equal(restoredRevise.status, 'stopped')
  assert.equal(restoredRevise.batch?.status, 'stopped')
  assert.equal(restoredRevise.batch?.units[0].status, 'stopped')
  assert.equal(restoredRevise.batch?.units[1].status, 'done')
  assert.equal(restoredRevise.plan?.[0].awaitingReview, false)
})

test('保存/另存迁移：会话合并到新文档键，原键删除，活动会话跟着走', () => {
  let store = emptySessionStore()
  store = upsertConversation(store, 'tab:t1', conv('c1', [{ role: 'user', content: '旧会话' }], 1))
  store = upsertConversation(store, 'path:E:/new.md', conv('c2', [{ role: 'user', content: '已有会话' }], 2))
  store = setActiveConversation(store, 'tab:t1', 'c1')
  const migrated = migrateSessions(store, 'tab:t1', 'path:E:/new.md')
  assert.equal(migrated.docs['tab:t1'], undefined)
  assert.deepEqual(
    migrated.docs['path:E:/new.md'].map((item) => item.id),
    ['c2', 'c1'],
  )
  assert.equal(migrated.active['path:E:/new.md'], 'c1')
  assert.equal(migrated.active['tab:t1'], undefined)
})

test('删除会话与导出：删除后活动会话回落到剩余最近一条；导出含诊断与计划状态', () => {
  let store = emptySessionStore()
  const a = conv('a', [{ role: 'user', content: 'A' }], 1)
  const b = conv('b', [{ role: 'user', content: 'B' }], 2)
  store = upsertConversation(store, 'general', a)
  store = upsertConversation(store, 'general', b)
  store = setActiveConversation(store, 'general', 'b')
  const deleted = deleteConversation(store, 'general', 'b')
  assert.equal(deleted.active['general'], 'a')
  assert.deepEqual(listConversations(deleted, 'general').map((item) => item.id), ['a'])

  const withTrace: AgentConversation = {
    ...a,
    messages: [
      { role: 'user', content: 'A' },
      {
        role: 'assistant',
        content: '完成',
        status: 'done',
        trace: {
          steps: 1,
          toolCalls: 0,
          thinkingChars: 0,
          elapsedMs: 100,
          firstPromptChars: 10,
          lastPromptChars: 10,
          repeatedWork: 0,
          refused: 0,
          retries: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheHitRate: 0,
          forcedDelivery: false,
        },
      },
    ],
  }
  const exported = JSON.parse(exportConversation(withTrace, 'general')) as {
    app: string
    docKey: string
    conversation: AgentConversation
  }
  assert.equal(exported.app, 'YiziMarkdown')
  assert.equal(exported.docKey, 'general')
  assert.equal(exported.conversation.messages[1].trace?.steps, 1)
})

test('损坏的本地存储安全回退为空会话库，新会话 ID 不重复', () => {
  const storage = new MemoryStorage()
  storage.setItem(SESSIONS_STORAGE_KEY, '{not json')
  assert.deepEqual(loadSessionStore(storage), emptySessionStore())
  assert.notEqual(newConversationId(), newConversationId())
})
