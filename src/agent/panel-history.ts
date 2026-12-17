/**
 * 界面上的消息 → 下一次请求要带的对话。
 *
 * 关键点：上一轮 agent 的**工具调用与结果**也要带上，而不只是最后那句
 * 结论。否则用户只发一个「？」，模型看不到自己刚才读过什么、提过什么，
 * 就会把整件事重做一遍。
 *
 * 纯逻辑，不碰 DOM / Tauri，`node --test` 能直接跑。
 */

import type { ChatMessage } from './panel-helpers.ts'
import type { AgentTurn } from './types.ts'

/**
 * 一条被中断、没有正文的助手消息：用计划 / 步骤合成一句摘要。
 * 如果直接跳过它，它前面的用户请求会被当成「结尾未回答的用户消息」丢掉，
 * 下一轮模型就完全看不到上一轮在做什么。
 */
function interruptedSummary(message: ChatMessage): string {
  const plan = (message.plan ?? [])
    .map((item) => {
      const status = item.status === 'done' ? 'done' : item.status === 'in_progress' ? 'in progress' : 'pending'
      return `${status}: ${item.title}`
    })
  if (plan.length > 0) {
    return `[Previous task was interrupted before a final reply. Plan: ${plan.join('; ')}]`
  }
  if ((message.steps?.length ?? 0) > 0) {
    return '[Previous task was interrupted before a final reply.]'
  }
  return ''
}

/** 从消息里还原历史。
 *
 *  - 助手消息带 `turns` 时整段回放（里面已经包含它对应的 user turn）；
 *  - 没有 `turns` 的旧消息退回 `role + content`；
 *  - 连续的 user turn 合并成一条，保证 Anthropic 的角色交替；
 *  - 结尾若是 user turn 就丢掉：那条消息没有得到回答，新的提问会接上。
 *
 *  `turnsLimit` 与设置里的「上下文轮数」同义（一问一答算一轮）。 */
export function historyFromMessages(
  messages: readonly ChatMessage[],
  turnsLimit: number,
): AgentTurn[] {
  if (turnsLimit <= 0) return []
  const recent = messages.slice(-(turnsLimit * 2))
  const history: AgentTurn[] = []

  for (const [index, message] of recent.entries()) {
    if (message.role === 'assistant') {
      if (message.turns && message.turns.length > 0) {
        history.push(...message.turns)
      } else if (message.content.trim() !== '' && !message.error) {
        history.push({ kind: 'assistant', text: message.content })
      } else if (
        !message.error &&
        (message.status === 'stopped' || message.status === 'limited' || message.status === 'timeout')
      ) {
        const summary = interruptedSummary(message)
        if (summary) history.push({ kind: 'assistant', text: summary })
      }
      continue
    }

    // 下一条助手自带 turns 时，这条用户消息已经在 turns 里，别重复。
    const next = recent[index + 1]
    const carried = next?.role === 'assistant' && (next.turns?.length ?? 0) > 0
    if (carried) continue
    if (message.content.trim() === '') continue

    const last = history[history.length - 1]
    if (last?.kind === 'user') {
      history[history.length - 1] = { kind: 'user', text: `${last.text}\n\n${message.content}` }
    } else {
      history.push({ kind: 'user', text: message.content })
    }
  }

  if (history[history.length - 1]?.kind === 'user') history.pop()
  return history
}
