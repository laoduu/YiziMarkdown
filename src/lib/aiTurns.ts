/**
 * 消息形状的转换与对话记录的类型 —— 纯逻辑，不引 Tauri、不碰 DOM，
 * 所以 `node --test` 能直接跑（`src/lib/aiStream.ts` 引了 Tauri API，跑不了）。
 */

/** 一条对话记录。`arguments` 是**未解析的 JSON 字符串**：
 *  流式时一段段到；回传历史时也要原样给供应商。
 *  与 Rust 的 `ai_wire::AgentTurn`、`src/agent/types.ts` 的 `AgentTurn` 一一对应。 */
export type AIAgentTurn =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'toolCall'; callId: string; name: string; arguments: string }
  | { kind: 'toolResult'; callId: string; output: string; refused?: boolean }

import type { TokenUsage } from '../agent/types.ts'

/** 一个模型步骤的结果。与 Rust 的 `ai_wire::StepResult`、
 *  `src/agent/types.ts` 的 `StepResult` 对应。 */
export type AgentStepResult =
  | { kind: 'done'; text: string; usage?: TokenUsage }
  | { kind: 'toolCalls'; turns: AIAgentTurn[]; usage?: TokenUsage }

/** 一个工具的定义。`parameters` 是 JSON Schema。 */
export interface AIToolSpec {
  name: string
  description: string
  parameters: unknown
}

/** 旧式的 system/user/assistant 消息数组拆成 `ai_step` 要的
 *  `system` + `turns`。
 *
 *  改造前一条请求里可以有多个 system（基础提示、技能提示、文档上下文），
 *  供应商各自处理：OpenAI 当多条 system，Anthropic 拼成一条。
 *  这里统一拼成一条，语义与原本的 Anthropic 路径一致。 */
export function splitMessages(
  messages: Array<{ role: string; content: string }>,
): { system: string | null; turns: AIAgentTurn[] } {
  const systems: string[] = []
  const turns: AIAgentTurn[] = []
  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content.trim()) systems.push(message.content)
    } else if (message.role === 'assistant') {
      turns.push({ kind: 'assistant', text: message.content })
    } else {
      turns.push({ kind: 'user', text: message.content })
    }
  }
  return { system: systems.length ? systems.join('\n\n') : null, turns }
}
