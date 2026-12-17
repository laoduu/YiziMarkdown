/**
 * 文本里的工具调用兜底解析。
 *
 * 少数模型 / 网关不按 OpenAI 的 tool_calls 或 Anthropic 的 tool_use 返回，
 * 而是把调用写成正文里的 XML 标签（例如 LongCat 的
 * `<longcat_tool_call>propose_edit <longcat_arg_key>edits</longcat_arg_key> ...`）。
 * 如果不解析，它们会被当成普通回复显示在气泡里，文档什么也不会发生。
 *
 * 纯函数，不引 DOM / Tauri，`node --test` 能直接跑。
 */

import type { AgentTurn, StepResult } from './types.ts'

const CALL_BLOCK = /<longcat_tool_call>\s*([A-Za-z0-9_.-]+)\s*([\s\S]*?)<\/longcat_tool_call>/g
const ARG_PAIR =
  /<longcat_arg_key>\s*([\s\S]*?)\s*<\/longcat_arg_key>\s*<longcat_arg_value>\s*([\s\S]*?)\s*<\/longcat_arg_value>/g

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

/** 把一段 XML 风格的工具调用正文拆成工具调用；普通正文保留在 text 里。 */
export function extractTextToolCalls(
  text: string,
  prefix = 'call_text',
): { text: string; calls: AgentTurn[] } {
  if (!text.includes('<longcat_tool_call')) return { text, calls: [] }
  const calls: AgentTurn[] = []
  let index = 0
  const stripped = text.replace(CALL_BLOCK, (_whole, rawName: string, body: string) => {
    const name = rawName.trim()
    const args: Record<string, unknown> = {}
    for (const match of body.matchAll(ARG_PAIR)) {
      const key = decodeXmlEntities(match[1]).trim()
      const raw = decodeXmlEntities(match[2]).trim()
      if (!key) continue
      try {
        args[key] = JSON.parse(raw)
      } catch {
        args[key] = raw
      }
    }
    calls.push({
      kind: 'toolCall',
      callId: `${prefix}_${index}`,
      name,
      arguments: JSON.stringify(args),
    })
    index++
    return ''
  })
  return { text: stripped.trim(), calls }
}

/** 一步的最终结果：若是文本形式的工具调用，转成 toolCalls；否则原样返回。 */
export function normalizeTextToolCalls(
  step: StepResult,
  prefix = 'call_text',
): StepResult {
  if (step.kind !== 'done') return step
  const { text, calls } = extractTextToolCalls(step.text, prefix)
  if (calls.length === 0) return step
  return {
    kind: 'toolCalls',
    turns: [...(text.trim() !== '' ? [{ kind: 'assistant', text } as AgentTurn] : []), ...calls],
  }
}
