/**
 * 供应商请求体里的通用开关。
 *
 * 计划步只需要选出几步，不需要长篇推理；对支持的厂商在**那一步**关掉
 * 思考，能显著缩短「一开始想很久」的时间。执行步仍用模型默认设置。
 *
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 */

import { providerById } from './ai-providers.ts'

/** 关掉思考的请求片段；不支持的厂商返回 `null`。 */
export function noThinkingFor(provider: string): Record<string, unknown> | null {
  const id = providerById(provider)?.id ?? provider
  // MiMo 与 DeepSeek 的 OpenAI 兼容接口都认 `thinking: { type }`。
  // 其它厂商的字段各不相同，没验证过就不乱塞，避免 400。
  if (id === 'mimo' || id === 'deepseek') {
    return { thinking: { type: 'disabled' } }
  }
  return null
}
