/**
 * 实机跑一次完整的 `runChat`：真模型 + 真工具 + 真提议管线，
 * 但不经过 Tauri —— 用 fetch 直接当传输层。
 *
 * 用来回答「为什么没有卡片」「为什么按钮不回来」这类问题：
 * 每一步、每个工具结果、每条提议都会打出来。
 *
 *   node --experimental-transform-types scripts/agent-live-chat.mjs mimo "<请求>"
 */

import { runChat } from '../src/agent/chat.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import { webSearchFor } from '../src/lib/webSearch.ts'

const PROVIDERS = {
  mimo: {
    url: 'https://api.xiaomimimo.com/v1/chat/completions',
    model: 'mimo-v2.6-flash',
  },
  longcat: {
    url: 'https://api.longcat.chat/openai/v1/chat/completions',
    model: 'LongCat-2.5',
  },
}

const DOC = `# 小团队周报

## 本周进展

这周我们完成了三个功能的开发工作，并且在测试方面也做了大量的工作，整体来说进展还是比较顺利的。另外团队的配合也比之前好了很多。

## 下周计划

下周计划继续推进剩余的功能开发工作，同时也要加强一下代码 review 的流程，确保代码质量。`

/** 一个用 fetch 实现的传输层：把 SSE 翻译成回调。 */
function fetchTransport(provider) {
  const config = PROVIDERS[provider]
  const key = process.env.YIZI_LIVE_KEY
  if (!key) throw new Error('set YIZI_LIVE_KEY first')

  return (payload, callbacks) => {
    const controller = new AbortController()
    void (async () => {
      try {
        const body = {
          model: config.model,
          stream: true,
          messages: [
            ...(payload.system ? [{ role: 'system', content: payload.system }] : []),
            ...toWire(payload.turns),
          ],
        }
        if (payload.tools?.length || payload.serverTools?.length) {
          body.tools = [
            ...(payload.tools ?? []).map((tool) => ({
              type: 'function',
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
            ...(payload.serverTools ?? []),
          ]
        }
        if (payload.extraBody) Object.assign(body, payload.extraBody)

        const response = await fetch(config.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        if (!response.ok) {
          callbacks.onError(`${response.status}: ${(await response.text()).slice(0, 300)}`)
          return
        }

        // 收集流：文本、思考、工具调用片段。
        let text = ''
        const calls = new Map()
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''

        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let index
          while ((index = buffer.indexOf('\n\n')) !== -1) {
            const event = buffer.slice(0, index)
            buffer = buffer.slice(index + 2)
            for (const line of event.split('\n')) {
              const payloadText = line.trim().startsWith('data:')
                ? line.trim().slice(5).trim()
                : ''
              if (!payloadText || payloadText === '[DONE]') continue
              let json
              try {
                json = JSON.parse(payloadText)
              } catch {
                continue
              }
              const delta = json.choices?.[0]?.delta
              if (!delta) continue
              const thinking = delta.reasoning_content ?? delta.reasoning
              if (thinking) callbacks.onThinking(thinking)
              if (delta.content) {
                text += delta.content
                callbacks.onChunk(delta.content)
              }
              for (const source of delta.annotations ?? []) {
                console.log(`\n[引用] ${source.title} — ${source.url}`)
              }
              for (const call of delta.tool_calls ?? []) {
                const at = call.index ?? 0
                const slot = calls.get(at) ?? { id: '', name: '', args: '' }
                if (call.id) slot.id = call.id
                if (call.function?.name) {
                  if (!slot.name) callbacks.onToolStart(at, call.function.name)
                  slot.name = call.function.name
                }
                if (call.function?.arguments) {
                  slot.args += call.function.arguments
                  callbacks.onToolArgs(at, call.function.arguments)
                }
                calls.set(at, slot)
              }
            }
          }
        }

        if (calls.size === 0) {
          callbacks.onStep({ kind: 'done', text })
          return
        }
        const turns = [...calls.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, slot]) => ({
            kind: 'toolCall',
            callId: slot.id || `call_${Math.random().toString(36).slice(2)}`,
            name: slot.name,
            arguments: slot.args,
          }))
        if (text.trim()) turns.push({ kind: 'assistant', text })
        callbacks.onStep({ kind: 'toolCalls', turns })
      } catch (error) {
        if (controller.signal.aborted) return
        callbacks.onError(String(error?.message ?? error))
      }
    })()

    return {
      requestId: 'live',
      cancel: () => controller.abort(),
      dispose: () => controller.abort(),
    }
  }
}

/** 我们的 AgentTurn → OpenAI messages。 */
function toWire(turns) {
  const out = []
  let at = 0
  while (at < turns.length) {
    const turn = turns[at]
    if (turn.kind === 'user') out.push({ role: 'user', content: turn.text })
    else if (turn.kind === 'assistant') out.push({ role: 'assistant', content: turn.text })
    else if (turn.kind === 'toolCall') {
      const calls = []
      while (turns[at]?.kind === 'toolCall') {
        calls.push({
          id: turns[at].callId,
          type: 'function',
          function: { name: turns[at].name, arguments: turns[at].arguments },
        })
        at++
      }
      out.push({ role: 'assistant', content: null, tool_calls: calls })
      continue
    } else if (turn.kind === 'toolResult') {
      out.push({ role: 'tool', tool_call_id: turn.callId, content: turn.output })
    }
    at++
  }
  return out
}

async function main() {
  const provider = process.argv[2] ?? 'mimo'
  const message = process.argv[3] ?? '把「本周进展」这段写得更简洁一些，去掉空话。'
  if (!PROVIDERS[provider]) {
    console.error(`unknown provider ${provider}`)
    process.exit(1)
  }

  const document = documentOfMarkdown(DOC)
  console.log(`=== ${provider} / ${PROVIDERS[provider].model} ===`)
  console.log(`请求：${message}`)
  console.log(`文档：${document.blocks.length} 块\n`)

  const started = Date.now()
  const events = []
  let thinkingText = ''
  const search = webSearchFor(provider, PROVIDERS[provider].model)
  const handle = runChat(
    {
      provider,
      model: PROVIDERS[provider].model,
      document,
      history: [],
      message,
      mode: 'edit',
      uiLanguage: 'zh-CN',
      router: true,
      serverTools: search?.serverTools,
      extraBody: search?.extraBody,
      transport: fetchTransport(provider),
    },
    (event) => {
      events.push(event)
      const at = ((Date.now() - started) / 1000).toFixed(1)
      switch (event.type) {
        case 'text':
          process.stdout.write(event.text)
          break
        case 'thinking':
          thinkingText += event.text
          break
        case 'toolStart':
          console.log(`\n[${at}s] toolStart: ${event.name}`)
          break
        case 'toolProgress':
          process.stdout.write(`\r[${at}s] ${event.name} … ${event.characters} 字符`)
          break
        case 'toolResult':
          console.log(`\n[${at}s] toolResult${event.refused ? '（被拒绝）' : ''}: ${event.text.slice(0, 260)}\n`)
          break
        case 'plan':
          console.log(
            `\n[${at}s] 计划：` +
              event.steps
                .map(
                  (item) =>
                    `${item.status === 'done' ? '✓' : item.status === 'in_progress' ? '▶' : '·'} ${item.title}`,
                )
                .join(' | '),
          )
          break
        case 'route':
          console.log(`\n[${at}s] 路由：${event.mode}${event.reason ? ` — ${event.reason}` : ''}`)
          break
        case 'proposal':
          console.log(`[${at}s] ★ 提议：${event.edit.block} ${event.edit.status}`)
          break
        case 'forgot':
          console.log(`[${at}s] 丢掉了 ${event.dropped} 条早期对话`)
          break
        case 'done':
          console.log(`\n\n[${at}s] done，回复 ${event.reply.length} 字`)
          break
        case 'error':
          console.log(`\n\n[${at}s] error: ${event.message}`)
          break
      }
    },
  )

  // 兜底：240 秒还没结束就当超时（推理模型一步可能很久）。
  const timeout = setTimeout(() => {
    console.log('\n\n⚠️  240 秒没有结束，取消')
    handle.cancel()
  }, 240_000)

  // 等 done / error。
  await new Promise((resolve) => {
    const tick = setInterval(() => {
      if (events.some((e) => e.type === 'done' || e.type === 'error')) {
        clearInterval(tick)
        clearTimeout(timeout)
        resolve()
      }
    }, 100)
    setTimeout(() => {
      clearInterval(tick)
      clearTimeout(timeout)
      resolve()
    }, 245_000)
  })

  console.log('\n--- 事件序列 ---')
  console.log(events.map((e) => e.type).join(' → '))
  if (/web search|联网|无法|no web/i.test(thinkingText)) {
    const hit = thinkingText.search(/web search|联网|无法|no web/i)
    console.log('\n--- 思考里提到联网的片段 ---')
    console.log(thinkingText.slice(Math.max(0, hit - 120), hit + 260))
  }
}

main().catch((error) => {
  console.error('失败：', error?.message ?? error)
  process.exit(1)
})
