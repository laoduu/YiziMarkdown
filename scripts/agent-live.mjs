/**
 * 端到端：真实模型 + 真实工具 + 真实循环，跑一篇真文档。
 *
 * 单独一个 Node 文件而不是 `node --test` 用例，因为它要打真接口、
 * 会花钱、结果依赖模型当天的表现 —— 手动跑，人看输出。
 *
 * 用法：
 *
 * ```sh
 * # 先从一个已配置的仓库把 key 读进环境
 * node --experimental-transform-types scripts/agent-live.mjs mimo
 * node --experimental-transform-types scripts/agent-live.mjs longcat
 * ```
 *
 * key 从 `YIZI_LIVE_KEY` 取，不读任何密钥库 —— 自己 export 最省事。
 */
import { runAgentLoop } from '../src/agent/loop.ts'
import { executeTool, howToRun, newToolEnv, toolSpecs } from '../src/agent/tools/index.ts'
import { documentOfMarkdown } from '../src/agent/tools/document.ts'
import { compose } from '../src/agent/document/compose.ts'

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

下周计划继续推进剩余的功能开发工作，同时也要加强一下代码 review 的流程，确保代码质量。

## 问题

目前主要的问题是测试覆盖率还不够高，需要进一步加强。`

/** 把 `chat/completions` 的一次调用包成 `step()`。 */
function makeStep(provider) {
  const config = PROVIDERS[provider]
  const key = process.env.YIZI_LIVE_KEY
  if (!key) throw new Error('set YIZI_LIVE_KEY first')

  return async (turns, tools) => {
    const body = {
      model: config.model,
      stream: false,
      messages: [
        {
          role: 'system',
          content:
            'You are a careful writing assistant. Use the tools you are given. ' +
            'Every block of the document starts with its id like [#k3f9], and each sentence after a paragraph\u2019s first has its own like [#k3f9.2]. ' +
            'When the user asks for a change to the text, call propose_edit. Reply briefly.',
        },
        ...toWire(turns),
      ],
    }
    if (tools.length > 0) body.tools = tools.map(toWireTool)

    const response = await fetch(config.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    })
    if (!response.ok) {
      const detail = await response.text()
      throw new Error(`${response.status}: ${detail.slice(0, 800)}\n\nbody sent: ${JSON.stringify(body).slice(0, 800)}`)
    }
    const json = await response.json()
    const message = json.choices?.[0]?.message ?? {}
    const calls = (message.tool_calls ?? []).map((call) => ({
      kind: 'toolCall',
      callId: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    }))
    const text = message.content ?? ''
    if (calls.length === 0) return { kind: 'done', text }
    return {
      kind: 'toolCalls',
      turns: text.trim() ? [...calls, { kind: 'assistant', text }] : calls,
    }
  }
}

/** 我们的 `AgentTurn` → OpenAI 的 messages。 */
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

function toWireTool(spec) {
  return {
    type: 'function',
    function: {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
    },
  }
}

/** 跑一次。 */
async function main() {
  const provider = process.argv[2] ?? 'mimo'
  if (!PROVIDERS[provider]) {
    console.error(`unknown provider ${provider}; use ${Object.keys(PROVIDERS).join(' or ')}`)
    process.exit(1)
  }

  const document = documentOfMarkdown(DOC)
  const env = newToolEnv(document, true)
  const step = makeStep(provider)

  console.log(`=== ${provider} / ${PROVIDERS[provider].model} ===`)
  console.log(`文档：${document.blocks.length} 块\n`)

  const request = '把「本周进展」那段写得更简洁一些，去掉那些空话。'

  const turns = await runAgentLoop({
    history: [],
    userTurn: { kind: 'user', text: request },
    maxSteps: 8,
    step: (sent) => step(sent, toolSpecs(env.canEdit)),
    executeTool: (call) => Promise.resolve(executeTool(env, call)),
    howToRun,
    onEvent: (event) => {
      if (event.type === 'turn' && event.turn.kind === 'toolCall') {
        console.log(`\n[tool] ${event.turn.name}(${event.turn.arguments.slice(0, 200)})`)
      }
      if (event.type === 'turn' && event.turn.kind === 'toolResult') {
        console.log(`[result] ${event.turn.output.slice(0, 300)}`)
      }
    },
  })

  console.log('\n--- 回复 ---')
  const reply = turns.filter((turn) => turn.kind === 'assistant').at(-1)
  console.log(reply?.text ?? '(无)')

  console.log(`\n--- 提议 ${env.proposals.length} 条 ---`)
  for (const proposal of env.proposals) {
    console.log(`\n块 ${proposal.block}（${proposal.action}）${proposal.reason ? `：${proposal.reason}` : ''}`)
    console.log('原文：', JSON.stringify(proposal.expected))
    console.log('改成：', JSON.stringify(proposal.text))
    const changed = compose([proposal.expected], [{ from: 0, to: 1, text: proposal.text }])
    console.log('hunks：', changed.map((h) => h.kind).join(','))
  }

  if (env.proposals.length === 0) {
    console.log('\n⚠️  模型没有提议任何改动')
    process.exit(2)
  }
}

main().catch((error) => {
  console.error('失败：', error.message)
  process.exit(1)
})
