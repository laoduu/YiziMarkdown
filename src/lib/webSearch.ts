/**
 * 供应商原生联网搜索的请求片段。
 *
 * 各家的开启方式不一样，但都落在两种形状上：
 *   - `serverTools`：像函数工具一样放进 `tools`（MiMo / DeepSeek）；
 *   - `extraBody`：放在请求顶层的参数（Qwen / 火山方舟 / OpenAI 搜索模型）。
 *
 * 这里只产出片段，真正合并进 HTTP body 的是 Rust 的 `ai_wire`。
 * 纯逻辑，不引 Tauri，`node --test` 能直接跑。
 */

import { providerById } from './ai-providers.ts'

/** 一次请求要附带的联网配置。 */
export interface WebSearchConfig {
  /** 原样并入 `tools` 的服务端工具。 */
  serverTools?: unknown[]
  /** 原样并入请求顶层的字段。 */
  extraBody?: Record<string, unknown>
}

/**
 * 当前 provider / model 能用哪种联网。不支持时返回 `null`。
 *
 * 每个分支都对应厂商文档里的一种开启方式，不是猜的：
 *   - MiMo：`tools: [{ type: 'web_search', … }]`（v2.6 起）
 *   - DeepSeek：`tools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }]`
 *   - Qwen：顶层 `enable_search: true`
 *   - 火山方舟 / 豆包：顶层 `web_search_options: {}`
 *   - OpenAI：只有搜索模型支持 `web_search_options`
 */
export function webSearchFor(provider: string, model: string): WebSearchConfig | null {
  const id = providerById(provider)?.id ?? provider

  switch (id) {
    case 'mimo':
      // 文档写明只有 v2.6 系列支持；v2.5 会 400。
      if (!/v2\.6/i.test(model)) return null
      return {
        serverTools: [{ type: 'web_search', max_keyword: 3, limit: 5 }],
      }

    case 'deepseek':
      // 文档要求 deepseek-flash；v4.1-flash 走同一能力。
      if (!/flash/i.test(model)) return null
      return {
        serverTools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }],
      }

    case 'qwen':
      return { extraBody: { enable_search: true } }

    case 'volcengine':
      return { extraBody: { web_search_options: {} } }

    case 'openai':
      // 普通 Chat Completions 模型不支持；搜索模型才认这个字段。
      if (!/search/i.test(model)) return null
      return { extraBody: { web_search_options: {} } }

    default:
      return null
  }
}
