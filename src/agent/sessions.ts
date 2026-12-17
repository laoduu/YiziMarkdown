/**
 * AI 助手会话的本地持久化：按文档组织多条会话，没有文档时归入通用会话。
 *
 * 纯逻辑，不引 React/Tauri，localStorage 可注入，`node --test` 能直接跑。
 *
 * 约定：
 * - 文档身份与行内 AI 历史一致：`remote:path > path:path > tab:id`，无文档为 `general`。
 * - 流式中断/刷新后恢复：没有最终状态的助手消息标为 stopped；批量的 running
 *   状态改成 stopped，已完成单元保留，可继续/重试；**不恢复**文档里的待确认修订。
 * - 导出内容是整条会话的 JSON（含轨迹/诊断/计划状态）。
 */

import { resolveDocKey } from '../lib/inlineAIHistory.ts'
import type { ChatMessage } from './panel-helpers.ts'

export const SESSIONS_STORAGE_KEY = 'yizimarkdown-agent-sessions'
export const SESSIONS_SCHEMA_VERSION = 1
export const GENERAL_DOC_KEY = 'general'
export const MAX_CONVERSATIONS_PER_DOC = 20

export interface AgentConversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
}

export interface AgentSessionStore {
  v: number
  docs: Record<string, AgentConversation[]>
  /** 每个文档上次打开的是哪条会话。 */
  active: Record<string, string>
}

export interface SessionKVStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export function emptySessionStore(): AgentSessionStore {
  return { v: SESSIONS_SCHEMA_VERSION, docs: {}, active: {} }
}

/** 当前标签页对应的会话键；没有文档时归通用会话。 */
export function sessionDocKey(
  tab: { id: string; filePath: string | null; remote?: { path: string } } | null | undefined,
): string {
  if (!tab) return GENERAL_DOC_KEY
  return resolveDocKey(tab)
}

export function newConversationId(): string {
  const random = Math.random().toString(36).slice(2, 10)
  return `conv-${Date.now().toString(36)}-${random}`
}

/** 用第一条用户消息生成会话标题（最多 28 字）。 */
export function conversationTitle(messages: readonly ChatMessage[], fallback = ''): string {
  const first = messages.find((message) => message.role === 'user' && message.content.trim() !== '')
  if (!first) return fallback
  const text = first.content.replace(/\s+/g, ' ').trim()
  return text.length > 28 ? `${text.slice(0, 28)}…` : text
}

/** 恢复时整理一条消息：中断的运行态收成 stopped，未执行的批量可继续。 */
export function sanitizeMessageForRestore(message: ChatMessage): ChatMessage {
  if (message.role !== 'assistant') return message
  const next: ChatMessage = { ...message }
  const interrupted =
    next.status === undefined ||
    (next.batch !== undefined && next.batch.status === 'running')
  if (interrupted) {
    if (!next.status) next.status = 'stopped'
    if (next.batch) {
      next.batch = {
        ...next.batch,
        status: next.batch.status === 'running' ? 'stopped' : next.batch.status,
        currentChars: 0,
        units: next.batch.units.map((unit) =>
          unit.status === 'running' ? { ...unit, status: 'stopped' as const } : unit,
        ),
      }
    }
  }
  // 修订类批量产出的待确认卡片不跨重启保留：重启后没有可接受的提议，
  // 把这些单元退回 stopped 并允许继续重新生成，不能假装已经做完。
  if (next.batch && next.batch.op !== 'compose') {
    let lostPending = false
    const units = next.batch.units.map((unit) => {
      if (unit.status !== 'awaiting_review') return unit
      lostPending = true
      return { ...unit, status: 'stopped' as const }
    })
    if (lostPending) {
      next.batch = {
        ...next.batch,
        status: 'stopped',
        currentChars: 0,
        units,
      }
      if (!next.status || next.status === 'done') next.status = 'stopped'
      if (next.plan) {
        next.plan = next.plan.map((item) =>
          item.awaitingReview ? { ...item, awaitingReview: false } : item,
        )
      }
    }
  }
  // 运行中被刷新 / 重启打断时没有走到 finishError，中间步骤写出的正文只留在
  // step.output 里。恢复时提升到 content：界面能看到草稿，下一轮历史也能带上。
  if (
    next.content.trim() === '' &&
    (next.status === 'stopped' || next.status === 'limited' || next.status === 'timeout')
  ) {
    const partial = [...(next.steps ?? [])]
      .reverse()
      .map((step) => step.output)
      .find((output) => output.trim() !== '')
    if (partial) next.content = partial
  }
  return next
}

/** 一条会话从磁盘恢复：消息做状态整理，丢掉完全空的占位消息。 */
export function sanitizeConversation(conversation: AgentConversation): AgentConversation {
  const messages: ChatMessage[] = []
  for (const raw of conversation.messages) {
    if (!raw || (raw.role !== 'user' && raw.role !== 'assistant')) continue
    const message = sanitizeMessageForRestore(raw)
    const emptyAssistant =
      message.role === 'assistant' &&
      message.content.trim() === '' &&
      (message.steps?.length ?? 0) === 0 &&
      (message.plan?.length ?? 0) === 0 &&
      (message.findings?.length ?? 0) === 0 &&
      !message.batch &&
      !message.contract &&
      !message.errorMessage &&
      !message.outline &&
      !message.clarify
    if (emptyAssistant) continue
    messages.push(message.role === 'assistant' ? { ...message, restored: true } : message)
  }
  return { ...conversation, messages }
}

export function listConversations(store: AgentSessionStore, docKey: string): AgentConversation[] {
  const list = store.docs[docKey] ?? []
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt).map(sanitizeConversation)
}

export function upsertConversation(
  store: AgentSessionStore,
  docKey: string,
  conversation: AgentConversation,
): AgentSessionStore {
  const existing = store.docs[docKey] ?? []
  const rest = existing.filter((item) => item.id !== conversation.id)
  const list = [conversation, ...rest]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CONVERSATIONS_PER_DOC)
  const active = store.active[docKey] ?? conversation.id
  return {
    ...store,
    docs: { ...store.docs, [docKey]: list },
    active: { ...store.active, [docKey]: active },
  }
}

export function setActiveConversation(
  store: AgentSessionStore,
  docKey: string,
  conversationId: string,
): AgentSessionStore {
  if (!store.docs[docKey]?.some((item) => item.id === conversationId)) return store
  return { ...store, active: { ...store.active, [docKey]: conversationId } }
}

export function deleteConversation(
  store: AgentSessionStore,
  docKey: string,
  conversationId: string,
): AgentSessionStore {
  const list = store.docs[docKey] ?? []
  const next = list.filter((item) => item.id !== conversationId)
  const docs = { ...store.docs }
  if (next.length === 0) delete docs[docKey]
  else docs[docKey] = next
  const active = { ...store.active }
  if (active[docKey] === conversationId) {
    const fallback = next.sort((a, b) => b.updatedAt - a.updatedAt)[0]
    if (fallback) active[docKey] = fallback.id
    else delete active[docKey]
  }
  return { ...store, docs, active }
}

/** 保存 / 另存 / 绑定云端导致文档身份变化时，把会话迁到新键下。 */
export function migrateSessions(
  store: AgentSessionStore,
  fromKey: string,
  toKey: string,
): AgentSessionStore {
  if (!fromKey || !toKey || fromKey === toKey) return store
  const fromList = store.docs[fromKey]
  if (!fromList) return store
  const merged = [...(store.docs[toKey] ?? []), ...fromList]
  const byId = new Map<string, AgentConversation>()
  for (const conv of merged) {
    const existing = byId.get(conv.id)
    if (!existing || conv.updatedAt > existing.updatedAt) byId.set(conv.id, conv)
  }
  const list = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  const docs = { ...store.docs, [toKey]: list }
  delete docs[fromKey]
  const active = { ...store.active }
  // 当前标签页正在看的那条会话跟着文档走，保存/另存后用户看到的还是同一段对话。
  if (active[fromKey]) active[toKey] = active[fromKey]
  delete active[fromKey]
  return { ...store, docs, active }
}

/** 导出整条会话（含轨迹、计划状态与诊断数据）为可读 JSON。 */
export function exportConversation(
  conversation: AgentConversation,
  docKey: string,
): string {
  return JSON.stringify(
    {
      app: 'YiziMarkdown',
      version: '0.5.0',
      exportedAt: new Date().toISOString(),
      docKey,
      conversation,
    },
    null,
    2,
  )
}

/* ---------- 读写封装（Storage 注入，便于测试） ---------- */

function defaultStorage(): SessionKVStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function loadSessionStore(
  storage: SessionKVStorage | null = defaultStorage(),
): AgentSessionStore {
  if (!storage) return emptySessionStore()
  try {
    const raw = storage.getItem(SESSIONS_STORAGE_KEY)
    if (!raw) return emptySessionStore()
    const parsed = JSON.parse(raw) as Partial<AgentSessionStore>
    if (parsed?.v !== SESSIONS_SCHEMA_VERSION || typeof parsed.docs !== 'object' || !parsed.docs) {
      return emptySessionStore()
    }
    const docs: Record<string, AgentConversation[]> = {}
    for (const [key, list] of Object.entries(parsed.docs)) {
      if (!Array.isArray(list)) continue
      const kept = list.filter(
        (conv): conv is AgentConversation =>
          Boolean(conv) &&
          typeof conv.id === 'string' &&
          typeof conv.title === 'string' &&
          typeof conv.updatedAt === 'number' &&
          Array.isArray(conv.messages),
      )
      if (kept.length > 0) docs[key] = kept
    }
    const activeRaw = typeof parsed.active === 'object' && parsed.active ? parsed.active : {}
    const active: Record<string, string> = {}
    for (const [key, value] of Object.entries(activeRaw)) {
      if (typeof value === 'string') active[key] = value
    }
    return { v: SESSIONS_SCHEMA_VERSION, docs, active }
  } catch {
    return emptySessionStore()
  }
}

/** 写入会话库；配额不足时按 75% 保留最近内容再试一次，失败静默返回 false。 */
export function saveSessionStore(
  store: AgentSessionStore,
  storage: SessionKVStorage | null = defaultStorage(),
): boolean {
  if (!storage) return false
  try {
    storage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(store))
    return true
  } catch {
    try {
      const all: { docKey: string; conv: AgentConversation }[] = []
      for (const [docKey, list] of Object.entries(store.docs)) {
        for (const conv of list) all.push({ docKey, conv })
      }
      all.sort((a, b) => b.conv.updatedAt - a.conv.updatedAt)
      const keep = all.slice(0, Math.max(1, Math.ceil(all.length * 0.75)))
      const docs: Record<string, AgentConversation[]> = {}
      for (const { docKey, conv } of keep) {
        const trimmed: AgentConversation = {
          ...conv,
          messages: conv.messages.slice(-40).map(sanitizeMessageForRestore),
        }
        ;(docs[docKey] ??= []).push(trimmed)
      }
      storage.setItem(
        SESSIONS_STORAGE_KEY,
        JSON.stringify({ v: SESSIONS_SCHEMA_VERSION, docs, active: store.active }),
      )
      return true
    } catch {
      return false
    }
  }
}

export function withSessions(
  mutate: (store: AgentSessionStore) => AgentSessionStore,
  storage: SessionKVStorage | null = defaultStorage(),
): AgentSessionStore {
  const next = mutate(loadSessionStore(storage))
  saveSessionStore(next, storage)
  return next
}
