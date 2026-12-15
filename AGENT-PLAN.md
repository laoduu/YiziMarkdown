# YiziMarkdown AI 改造计划：从 prompt 拼接到工具调用 Agent

> **文档性质**：工程计划的权威版本。进度的唯一依据。
> **基线**：`v0.4.7`，`src-tauri/src/ai_proxy.rs` 1,102 行，AI 相关代码约 5,900 行。
> **参考实现**：同类的 MIT 开源 Agent 编辑器。本计划借鉴其设计结论，但架构不同，见第 2 节。
> **更新规则**：每完成一个阶段，勾掉该阶段的验收项；架构有变就改本文，不要只改代码。

---

## 1. 目标与现状

### 1.1 现在是什么

每一次 AI 请求都是**一次单向 HTTP 往返**：

```
用户点发送
  → AIChatPanel.handleSend 拼 system/user 消息（字符串拼接）
  → invoke('ai_chat', { messages })
  → ai_proxy.rs 选线格式，POST 一次，SSE 流式回传
  → 前端把 chunk 追加到气泡
  → 用户手动点"插入文档"
```

模型看不到你的文档结构，不能查东西，不能改东西。它只能"写一段话给你看"，然后你自己复制。

### 1.2 要变成什么

```
用户说"把第三节的论证收紧一点"
  → 模型读文档（read_document / search_document）
  → 模型提议编辑（propose_edit，按块 ID + 句子 ID 定位）
  → 文档里出现逐句可接受的对照
  → 用户接受 3 句、拒绝 1 句
  → 文档精确地只改了那 3 句，其余字节不动
```

四条核心能力：

| 能力 | 意义 |
| --- | --- |
| **结构化对话** | `AgentTurn` 取代 `role + content:string`，历史能带工具调用 |
| **定位式编辑** | 按块 ID / 句子 ID 改名，不靠文本搜索，不重写未改动的文本 |
| **提议审阅** | 模型不直接写文档；用户逐句接受或拒绝 |
| **多步推理** | 20 步预算内读、查、提议，而不是一次输出 |

### 1.3 不做什么

- 不做外部 agent 接入（Claude Code / Codex 那类 ACP 子进程）
- 不做 MCP
- 不做多窗口会话同步
- 不做逐句动画与视觉打磨（数据模型留好，UI 后置）

---

## 2. 关键决策

### 2.1 循环在前端，不在 Rust

有的实现把 agent 循环放在 Rust。**我们不这样做。**

理由：文档编辑只能发生在 webview 里 —— `EditorView.dispatch()` 是前端 API。循环在 Rust 意味着每次 `propose_edit` 都要 Rust → 前端 → 等回话 → 回 Rust，中间还要处理"用户此刻正在打字"的竞态。

分工：

```
前端 TS     循环、工具、文档模型、审阅 UI、历史
Rust        一步 HTTP：发 messages + tools，收回 done 或 toolCalls
```

Rust 侧保持"哑管道"角色，改动集中在 `ai_step` 一个函数。

### 2.2 句子级从第一天就在数据模型里

不是"先做块级、以后升级句子级"。块级和句子级共用同一套定位机制（内容哈希 ID + `.n` 后缀），一起做只多 1-2 天；分开做要重写一遍接口。

后置的是**逐句审阅 UI**，不是数据结构。第 4 阶段先出"整块接受"，第 6 阶段放开到"逐句接受"，中间数据不迁移。

### 2.3 编辑是提议，不是写入

模型没有直接改文档的工具。所有改动都经过 `propose_edit` → 校验 → 预览 → 用户决定 → `dispatch`。

这条决定了：模型改不坏东西，用户可以逐句拒绝，误操作一次 Ctrl+Z 就能整体撤销。

### 2.4 只有一份传输实现

`ai_chat` 删掉。内联 AI（选区改写）改调 `ai_step` 且 `tools: []`、`maxSteps: 1`，行为与今天完全一致。

好处：`ai_proxy.rs` 里三份 `run_*`（openai / anthropic / ollama）只维护一份，tool calling 只实现一遍。

### 2.5 提示词与工具描述只用英文

界面 16 种语言全部翻译；**给模型看的系统提示词和工具 JSON Schema 保持英文**。翻译过的工具描述会显著降低 tool-calling 准确率。

---

## 3. 目标架构

```
┌─ 前端 TS ───────────────────────────────────────────────────────┐
│                                                                  │
│  src/agent/                                                      │
│    types.ts           AgentTurn / ToolOutput / StepResult         │
│    loop.ts            runAgentLoop（约 150 行）                    │
│    budget.ts          上下文窗口配额                               │
│    document/                                                     │
│      blocks.ts        块切分 + 内容哈希 ID                         │
│      units.ts         句子切分（Intl.Segmenter）                   │
│      compose.ts       ops → hunks（句子级编辑的核心）               │
│      annotate.ts      发给模型的 `[#id]` 标注文本                   │
│      edit-actions.ts  动作表（单一来源）                           │
│    tools/                                                        │
│      index.ts         注册表 + howToRun                            │
│      document.ts      read_document / search_document             │
│      edit.ts          propose_edit                                │
│      skills.ts        use_skill（技能多了才启用）                   │
│    prompt.ts          系统提示词                                   │
│    stream/                                                       │
│      partial-args.ts  未完成 JSON 的扫描器                         │
│                                                                  │
│  src/agent/review/                                               │
│    pending-edit.ts    StateField：待决定的提议                      │
│    decorations.ts     CodeMirror 装饰                             │
│    actions.ts         接受 / 拒绝 / 逐句取舍                        │
│                                                                  │
│  src/stores/chatStore.ts   会话（AgentTurn[]），跨面板开关存活        │
└──────────────────────▲───────────────────────────────────────────┘
                       │ invoke('ai_step', { provider, model,
                       │         turns, tools, system, requestId })
                       │ ← yizi://ai-chunk / ai-thinking
                       │ ← yizi://ai-tool-start / ai-tool-args     (新增)
                       │ ← yizi://ai-edit-place / ai-edit-op       (阶段 7)
                       │ → StepResult { done } | { toolCalls }
┌──────────────────────┴─ Rust ────────────────────────────────────┐
│  src-tauri/src/ai_proxy.rs                                       │
│    ai_step()    新。复用 http_client / CANCEL_FLAGS / SSE 解析      │
│    ai_chat()    删                                                │
└──────────────────────────────────────────────────────────────────┘
```

---

## 4. 模块设计

### 4.1 `types.ts` — 对话的原子单位

```ts
/** 一条对话记录。`arguments` 是**未解析的 JSON 字符串**：
 *  流式时一段段到；回传历史时也要原样给供应商。 */
export type AgentTurn =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "toolCall"; callId: string; name: string; arguments: string }
  | { kind: "toolResult"; callId: string; output: string; refused?: boolean };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: unknown; // JSON Schema
}

export interface ToolOutput {
  /** 给模型看的结果 */
  text: string;
  /** 这一步不需要模型再做什么了 */
  settled: boolean;
  /** 单独一个不算 settled —— 说明模型还想接着说 */
  settlesWithOthers?: boolean;
  /** 工具改写自己的调用参数（校验修正后回写历史） */
  callArguments?: string;
  refused?: boolean;
}

export type StepResult =
  | { kind: "done"; text: string }
  /** turns 末尾可能带一条 assistant："边说边调工具"的那段话，它就是最终回复 */
  | { kind: "toolCalls"; turns: AgentTurn[] };

export type ToolRun = "concurrent" | "inOrder" | "amending";

export type LoopEvent =
  | { type: "turn"; turn: AgentTurn }
  | { type: "retry" };
```

**为什么 `arguments` 是字符串**：流式时它逐字节到达，提前解析会失败；存字符串也让历史能原样回传（供应商要的正是原字符串）。

### 4.2 `loop.ts` — 循环本体

```ts
export interface LoopOptions {
  turns: AgentTurn[];              // 历史 + 本轮 user
  maxSteps: number;                // 12
  step: (turns: AgentTurn[]) => Promise<StepResult>;
  executeTool: (call: ToolCallTurn) => Promise<ToolOutput>;
  howToRun: (name: string) => ToolRun;
  onEvent: (e: LoopEvent) => void;
  cancelled: () => boolean;
  steer: () => AgentTurn[];        // 用户中途插话
}
```

五条语义，全部来自实测结论：

**① 乱码重试只一次。** 有些服务器逐字节解码，把一个多字节字符切开就吐 `U+FFFD`。检测到就整请求重试一次 —— 不是每步都重试，否则每步都白跑。

**② 工具按访问类型分批。** 只读工具同一步内最多 4 个并发；写入/提议串行，保持模型给的顺序。

**③ `amending` 回写参数。** 工具校验后修正了自己的调用参数，要写回历史里的 `ToolCall.arguments`，否则后续步骤和缓存都对不上。

**④ 剩两步递话。** 只在首次发送的那条 toolResult 上追加，不动历史（否则 prompt cache 全失效）：

```
[Only 2 steps left in this request: stop gathering or checking and
deliver your result now - send any edit proposals, then give your final
reply.]
```

**⑤ 结束条件不只是"没有工具调用"。**

```
settled = calls.length > 0
       && outputs.every(o => o.settled)
       && !(calls.length === 1 && outputs[0].settlesWithOthers)

if (reply && settled) → 结束，reply 是最终回复
```

`settled` / `settlesWithOthers` 解决一个真实故障：模型说"我给你加了批注"，只调了 `add_comment` 没调 `propose_edit`，用户看到"改好了"，文档没变。

### 4.3 `document/blocks.ts` — 块模型

```ts
export interface SentBlock {
  id: string;        // 内容哈希，4 位 base-36
  markdown: string;
  kind: BlockKind;
}
```

**ID = 块 markdown 的 FNV-1a 哈希**。

三个约定：

1. **ID 是内容哈希，不是位置或序号。** 用户改了块 → ID 变了 → 模型引用旧 ID 得到"找不到这个块"，而不是"改到了别的块"。
2. **同内容重复时加 `-2`、`-3`。**
3. **lezer 在打字中间态可能给不出完整树**，必须有纯文本兜底 `blocksFromMarkdown()`，按空行切段落，**永不抛异常**（抛了会打断循环）。

块来源：`syntaxTree(state)` 的顶层节点（`Paragraph` / `ATXHeading*` / `BulletList` / `OrderedList` / `Blockquote` / `FencedCode` / `Table` / `HTMLBlock` / `HorizontalRule` / `SetextHeading*`）。

**front matter 单独处理**：文档开头 `---…---` 不参与块切分，模型不能用 `propose_edit` 改它。

### 4.4 `document/units.ts` — 句子切分

```ts
/** 行内 Markdown：句子边界不能落在这里面 */
const INLINE = /`+[^`]*`+|\$[^$\n]+\$|\]\([^)\n]*\)|<[a-zA-Z][^>\n]*>|https?:\/\/[^\s)\]>]+/g;

export function unitSpans(markdown: string, kind: BlockKind): Array<[number, number]>
```

规则：

- **只有 `paragraph` 切句子**。标题、列表、表格、代码、图片、引用整体算一句。
- 用 `Intl.Segmenter`（UAX #29）。
- 纯空白的片段归前一句；切点落在行内 Markdown 内部的也归前一句。
- **兜底**：`Intl.Segmenter` 不存在时退化为正则 `[.!?。！？…]+["'”’」』）)]*\s*`。

**最强性质测试**：`units.map(u => u.text).join("") === 块的原 markdown`。切分永远不能改变字节。

### 4.5 `document/compose.ts` — 句子级编辑的核心

```ts
export type Hunk =
  | { kind: "same"; text: string }
  | { kind: "change"; before: string; after: string; parts?: string[] };

interface Op {
  range: [number, number]; // units[from, to) —— 相等即插入
  text: string;            // "" 表示删除
}

export function compose(units: string[], ops: Op[]): Hunk[]
```

核心语义：**没被任何 op 命名的 unit 一个字节都不动。**

三条拒绝规则（每条对应一个真实故障）：

| 情况 | 返回 |
| --- | --- |
| 两个 op 命中同一 unit | "同一个句子给了两次，每句只给一次" |
| `text` 里含 `[#xxx]` | "ID 只用来指位置，正文里不要写" |
| op 覆盖到图片 | "文本编辑不改图片" |

一个精细处值得照搬：`op_hunks` 判断"新文本只是原句加了前后缀"，这种情况产出 `same + change{after: 新增部分}`，而不是整句替换 —— 用户看到的是"加了半句"，不是"整句被换掉"。

### 4.6 `document/annotate.ts` — 发给模型的文本

```
[#k3f9] 第一句。
[#k3f9.2] 第二句。
[#k3f9.3] 第三句。

[#a7b2] ## 一个标题

[#m2n4] - 列表项一
- 列表项二
```

块的**第一句用块自己的 ID**，第二句起用 `块ID.n`。因为块的 markdown 已经包含第一句的全部内容，行内再标一个 ID 是冗余。

### 4.7 `review/pending-edit.ts` — 待决定的提议

```ts
export interface PendingEdit {
  callId: string;
  action: EditAction;
  block: string;
  lastBlock?: string;
  /** 解析时那几个块的文本 —— 每次文档变更都要再校验 */
  expected: string[];
  hunks: Hunk[];
  /** 逐句取舍；null = 未决定（Accept 时全取） */
  take: boolean[] | null;
  reason?: string;
  status: "streaming" | "pending" | "accepted" | "rejected" | "invalid";
}

export const pendingEditField = StateField.define<PendingEdit[]>({ /* … */ });
```

`expected` 是现有 `isRangeStillValid(original, current)` 的一般化 —— 那个只比对一个字符串，这里是每个 hunk 一个。

文档变了以后对不上 → `status = "invalid"`，**不删掉**，让用户看见"为什么失效"。

### 4.8 工具清单

| 工具 | Access | 说明 |
| --- | --- | --- |
| `read_document` | readOnly → 并发 | 按 heading 或行范围读一段，块前带 ID |
| `search_document` | readOnly → 并发 | 文本搜索，返回 `行号 [#id]: 内容` |
| `propose_edit` | proposes → 串行 | 支持 `sentences` |
| `use_skill` | readOnly → 并发 | 按名加载技能（技能多了才启用） |

`propose_edit` 的 schema：

```json
{
  "edits": [{
    "action": "replace | insert_before | insert_after | delete | append",
    "block": "k3f9",
    "last_block": "k3f9",
    "sentences": [{ "id": "k3f9.2", "text": "…" }],
    "text": "…",
    "reason": "一句话说明为什么改"
  }]
}
```

`sentences` 只配 `replace`；`text` 用于整块或跨块；两者不能同时给。

---

## 5. 八个阶段

每个阶段独立可跑、独立验收、独立发布。

### 阶段 0 — 类型与循环（0.5 天）✅ 已完成

**新建**

```
src/agent/types.ts
src/agent/loop.ts
tests/agentLoop.test.ts        ← 已加进 package.json 的 test 列表
```

**验收（全部单测，用假工具）**

- [x] 单步 `done` → 返回 2 条 turn
- [x] 调一个工具 → 3 条 turn，结果回传
- [x] 两个只读工具 → 并发启动（用 `setTimeout` 验证重叠）
- [x] 一个写入 + 一个只读 → 顺序执行
- [x] 20 步仍未结束 → 末尾是 `OUT_OF_STEPS`
- [x] 乱码步 → 重试一次后成功
- [x] 连续乱码 → 不再重试
- [x] `settlesWithOthers` 的单独调用 → 不结束
- [x] 剩 2 步 → 最后一条 toolResult 含提示文字
- [x] `cancelled()` 为真 → 立即返回已有 turns

**已实现但计划清单外、同样有测试覆盖的行为**：并发上限为 4 且结果按调用顺序返回；`amending` 工具改写参数后，下一步模型读到的是修正值；`refused` 标记随结果透传到 UI；中途插话作为 user turn 进入下一步；每个 call / result 都通过 `onEvent` 报告。

**这一步做完就有了框架，后面全是加零件。**

---

### 阶段 1 — 传输层改造（2-3 天）✅ 已完成

**改**

```
src-tauri/src/ai_wire.rs         新增：线格式的纯函数（约 620 行，20 条单测）
src-tauri/src/ai_proxy.rs        ai_step 取代 ai_chat；删 ChatMessage / DoneEvent
src-tauri/src/main.rs            mod ai_wire; handler 换成 ai_step
src/lib/aiTurns.ts               新增：AIAgentTurn / AgentStepResult / splitMessages
src/lib/aiStream.ts              重写：startAIStep + runTextCompletion
src/components/AIChatPanel.tsx   改走 runTextCompletion，流句柄进 ref
src/components/InlineAIPanel.tsx 改走 runTextCompletion
tests/aiStream.test.ts           新增：splitMessages 的 5 条
```

**先只做 OpenAI 格式**（覆盖 19 家供应商中的 17 家）。

新增事件：

```
yizi://ai-tool-start  { request_id, index, call_id?, name? }
yizi://ai-tool-args   { request_id, index, delta }
yizi://ai-step-done   { request_id, step, full_thinking }
```

**唯一高风险点：并行 tool_calls 的流式拼装。**

OpenAI 的 `delta.tool_calls` 是数组，每项带 `index`，多个调用交错到达：

```
{ index: 0, id: "call_a", function: { name: "read_document", arguments: "" } }
{ index: 0, function: { arguments: "{\"hea" } }
{ index: 1, id: "call_b", function: { name: "search_document", arguments: "" } }
{ index: 0, function: { arguments: "ding\":\"x\"}" } }
```

必须按 `index` 分桶累加。写错了会得到"两个工具的 JSON 粘在一起"。

**验收**

- [x] 内联 AI（改写选区）行为与改造前完全一致
- [x] 带 1 个工具的请求 → 收到 `tool-start` + 完整 `arguments`
- [x] 带 2 个并行工具的请求 → 两段 arguments 各自完整
- [x] 取消在当前步中途生效
- [x] `cargo test` 里"前后端 base_url 一致"仍通过
- [x] 没有 key 的 provider 仍返回原来的错误文案

**实际做法与计划的两处偏差**

1. **不只做了 OpenAI，三家一起做了。** 线格式拆进 `ai_wire.rs` 之后，
   Anthropic 与 Ollama 各多写约 60 行，而三家的客户端与服务端约定本就不同
   （Anthropic 的 `tool_use` / `input_json_delta`、Ollama 的整块调用与无 id），
   留一半到「以后」反而要重读一遍这段。代价是 `ai_wire` 从 300 行涨到 620 行。
2. **事件多带了 `index`。** 计划里写的是 `call_id`，实现里加了 `index`：
   第一个片段才带 `id`，之后的参数片段只带 `index`，前端必须靠它归并 ——
   只有 `call_id` 的话，第 2 段参数到达时根本不知道该并到哪个调用上。

**这一步做完，前端与后端的契约就固定了，后面 2–8 阶段都只是加工具与 UI。**

---

### 阶段 2 — 文档模型（1.5 天）✅ 已完成

**新建**

```
src/agent/document/blocks.ts
src/agent/document/units.ts
src/agent/document/compose.ts
src/agent/document/annotate.ts
src/agent/document/edit-actions.ts
tests/agentBlocks.test.ts     26 条
tests/agentUnits.test.ts      15 条
tests/agentCompose.test.ts    26 条
tests/agentAnnotate.test.ts   12 条
```

**验收**

块：

- [x] 任意文档（代码、表格、图片、引用）→ 块拼回来等于原文
- [x] 同内容两块 → `k3f9` / `k3f9-2`
- [x] front matter 不参与块切分
- [x] 兜底路径（没有 lezer）→ 按空行切，围栏内的空行不切，不抛异常

句子：

- [x] `units.map(u => text).join("") === 块的原 markdown`（15 个样本 × 8 种块类型）
- [x] 中文 `他说：“走吧。”` 在引号后切
- [x] 英文 `e.g.` 不切
- [x] 行内代码 / 公式 / 链接 / 裸地址里的 `.` 不切
- [x] 非 paragraph 块整体算一句
- [x] 范围连续、无缝隙无重叠、覆盖到结尾
- [x] 没有 `Intl.Segmenter` 时正则兜底也成立（`forgetSegmenter()` 让测试真能走到这条路）

compose：

- [x] 未命名的 unit 字节级不变（含多余空格、`\n`）
- [x] 重叠 op → 拒绝
- [x] 越界、倒序 → 拒绝，并说明实际长度
- [x] 原文加前后缀 → 产出 `same` + 一小段 `change`
- [x] 逐条取舍（`applyTake`）未给出的按采纳算
- [x] 跨多单位改动带 `parts`

**两项挪到阶段 3**：`text` 里含 `[#xxx]` 要拒绝、文本编辑不许碰图片 ——
它们属于 `propose_edit` 的校验，不是文档模型的职责。

**过程中的两处让步与一处自我修正**

1. `tsconfig` 是 `lib: ES2020`，没有 `Intl.Segmenter` 与 `Array.prototype.at`
   的类型。没有为此改构建配置，而是在 `units.ts` 里本地声明用到的接口。
2. `node --test` 不做路径推断，`.ts` 之间的相对 import 必须带 `.ts`。
3. 第一版兜底测试是**无效的**：模块缓存了分段器，`delete Intl.Segmenter`
   之后仍然走分段器，测的其实是同一条路。加 `forgetSegmenter()` 才算真测到。

---

### 阶段 3 — 三个工具（3 天）✅ 已完成

**新建**

```
src/agent/tools/context.ts
src/agent/tools/document.ts
src/agent/tools/edit.ts
src/agent/tools/index.ts
tests/agentTools.test.ts      47 条
scripts/agent-live.mjs        实机验证脚本（手动跑）
```

**验收**

- [x] 块 ID 不存在 → "没有这个块，请用现在的 ID"
- [x] 动作不在表里 → 返回可用动作列表
- [x] `sentences` 配非 `replace` → 拒绝
- [x] 两个 edit 覆盖同一块 → 拒绝第二个
- [x] 一条坏就整批不落地
- [x] 一个正确的句子级编辑 → `settled: true` + 一句改了多少字
- [x] `read_document` 按 heading 读整节（含子节）；标题不存在时列全部标题
- [x] 正文里带 `[#id]` → 拒绝
- [x] 文本编辑动到图片 → 拒绝
- [x] `ask` 模式下调 `propose_edit` → 拒绝并说明原因
- [x] **实机**：MiMo 自己完成「搜索 → 读段落 → 提议 → 回复」四步

**一处计划外的设计**

`insert_before` / `insert_after` 用句子 ID 时拼进同一句，用块 ID 时
另起一段。计划里没写这条，但两种写法模型都在用，语义也确实不同。

**实机发现并修掉的一个真 bug**

`propose_edit` 的 schema 里 `required: ['edits']` 因缩进算错落进了
`properties` 里 —— 真实接口直接 400，**而 47 条单测全绿**。
修完补了 4 条结构性断言：`required` 不能出现在 `properties` 里。

**第 8 天到这里，已经有可用的 agent：能读、能提议、能接受/拒绝。**

---

### 阶段 4 — 提议管线（3 天）✅ 已完成

**新建 / 改**

```
src/agent/review/pending-edit.ts     StateField：待决定的提议
src/agent/review/decorations.ts      卡片 widget
src/agent/review/actions.ts          接受 / 拒绝 / 逐句取舍
src/agent/review/extension.ts        绑成 CodeMirror 扩展
src/agent/review/pending.css         卡片样式
src/components/Editor.tsx            挂扩展 + trackPendingView
tests/agentPending.test.ts           18 条
tests/agentPendingCard.test.ts       10 条
```

比计划的「整块接受」多做了一步：逐句开关（✓/✗）已经在卡片上了 ——
多句改动时显示，单句时不显示。数据模型本来就有，只差这几个按钮。

**验收**

- [x] 提议画在段落之后，不覆盖正文
- [x] 接受后文档内容 = `compose(hunks, 全 true)`，一个 transaction（Ctrl+Z 整体退回）
- [x] 拒绝后文档不变，卡片消失
- [x] 文档变了 → 卡片变「已失效」并说明原因，不静默删掉
- [x] 在提议之前插入文字 → 范围跟着移动，不算失效
- [x] 同一位置的多条提议合成一张卡（块级 widget 会去重）
- [x] 找不到原文、或原文出现多处 → 不显示（宁可不显示，不改错地方）
- [x] 浏览器实机确认卡片渲染、样式与主题协调

**`preview` 模式**：那时 CodeMirror 没挂载，卡片看不到。这条挪到阶段 5
一起处理 —— 加一条「有 N 条待决定的修改」的提示，点了切到 live。

**过程中修掉的四个问题**

1. `mapPos` 的关联方向反了（起点取 `-1`），在起点前插入的文字不进范围，
   切片少字符 → 好好的提议被误判失效。
2. `between` 的回调返回 `true` 是继续、`false` 是停止。按直觉写反了，
   测试里永远只数到第一个装饰 —— **测试本身一直在假绿**。
3. 同一位置的块级 widget 会被去重，三条只画出一个。改成按位置分组。
4. 测试样本让「前后缀识别」介入，卡片上 before 是空的 —— 那是正确行为，
   是测试期望写错。
- [ ] 远程文件落地走 `saveRouter` 的 etag 检查

---

### 阶段 5 — 提示词与模式（1.5 天）✅ 已完成

**新建**

```
src/agent/prompt.ts          系统提示词与工具规则
src/agent/chat.ts            runChat：唯一把循环、工具、传输、提议串起来的地方
src/agent/panel-helpers.ts   面板要的几个纯函数（追加、收尾、工具名）
src/agent/locale.ts          从 documentElement.lang 读界面语言
tests/agentChat.test.ts      15 条
```

**关键改写（与所见即所得编辑器的差别）**

```diff
- 用户在渲染后的文档里工作，看不到 Markdown：说"项目符号""加粗"，
- 不要说"列表标记""星号"。
+ 用户直接编辑 Markdown 源码，`##`、`**`、`-`、反引号都原样可见。
+ 写出的 Markdown 要在源码里也读得通；描述改动时可以直接提语法。
```

**工具规则四条**

```
1. 凡是落到文档里的内容必须走 propose_edit，不能只写在回复里。
2. 一次回复的所有编辑放进同一个 propose_edit 的 edits 数组。
3. 改句子 → 一次 replace，用 block..last_block + sentences。
4. 引用位置只用 ID，不要用文本搜索。
```

**模式**

| 模式 | 工具集 | 场景 |
| --- | --- | --- |
| `ask` | read / search | 只能读；问问题、要反馈 |
| `edit` | read / search + propose_edit | 可以提议修改 |

`intentRules(canEdit)` 按能力生成措辞：**问答模式里不出现 `propose_edit`
这个名字** —— 提一个它没有的工具，只会让模型去调它。

**`runChat` 的分工**

- 一次请求 = `runAgentLoop` + `startAIStep`，每步一次 HTTP。
- 工具产出的提议在 `executeTool` 之后**立刻**定位并发 `proposal` 事件 ——
  不等整个请求结束，用户能看着它陆续出现。
- 取消同时停掉循环与底层的流，否则监听与计时器留到 200 秒超时。

**面板分两条路**

- 有编辑器 → `runChat`，模式 `edit`，用户的系统提示与技能提示一起进 system。
- 没有编辑器（首页、预览模式）→ 老的纯文本补全，不改文档，只回答。

**验收**

- [x] 编辑模式有 `propose_edit`，问答模式没有
- [x] 提示词说明用户看得见 Markdown 源码
- [x] 提示词带文档块 ID 与界面语言
- [x] 空文档时不硬塞空的标注
- [x] 工具运行时显示一行可读的提示，不出现下划线标识符
- [x] 用户取消不算错误（留空、不标红）
- [x] 收尾以最终文本为准，自愈流式片段丢失

**状态回写（挪到阶段 8）**

原计划的「每次新请求把历史里每个提议的最终状态注回它的 toolResult」
还没做 —— 它要等提议在跨请求之间真的留存下来才有意义。现在提议只在
当前请求的内存里。阶段 8 做会话持久化时一起处理。

**过程中修掉的三个问题**

1. `AIChatPanel` 被批量替换改坏（行号切片吞掉了 `handleSend` 之后的代码，
   还多了一个 `}`）。`git checkout` 恢复后改成按括号平衡找结尾。
2. `ChatHandle` 与 `AIStepHandle` 不兼容；面板 ref 改用一个最小结构类型。
3. 问答模式里提到了 `propose_edit`：`INTENT_RULES` 是常量、两模式共用。
   改成按 `canEdit` 生成的 `intentRules()`。


### 阶段 6 — 逐句审阅（4-5 天）✅ 已完成

**说明**：逐句 ✓/✗ 开关在阶段 4 就一起做了（多句改动显示、单句不显示）。
所以这一阶段不是「从整块放开到逐句」，而是**验收与补漏**。

**补漏三处**

1. **逐句全拒绝后点接受，会写一次空操作。**
   `decideAccept()` 把三种「没什么可写」都判为 `reject`：逐句全拒绝、
   原文本来等于新文、新文与原文逐字节相同。写一次「原文替换成原文」
   会多出一步撤销，用户按 `Ctrl+Z` 看不出发生了什么。

2. **「文档已变」那条兜底什么都不做。**
   `acceptEdit` 里原来发的是 `update` 加空数组，而 `update` 的语义是
   「按 callId 替换」——空数组等于不替换，卡片留在原地让人点一个
   必然失败的东西。改成 `remove`。

3. **切换文档后提议会飘到新文档里。**
   编辑器的 view 只创建一次，切 tab 是「整篇替换内容」。提议属于上一份
   文档，替换后 `expected` 对不上，会显示成「已失效」挂在新文档上。
   在换内容的那次 transaction 里一起 `clear`。

**把判断抽成纯函数**

`decideAccept(edit, take)` → `{kind:'write', text}` 或 `{kind:'reject'}`。
不需要 DOM，边界情况都能单测；`acceptEdit` 只剩「再校验一次 + 发一个
transaction」两件副作用。

**验收**

- [x] 五句里改三句 → 两处原样保留 + 三处对照
- [x] 只接受中间那一句 → 文档里只有那 1 句变
- [x] 只接受首尾两处
- [x] 逐句全拒绝 → 不写文档（不产生空操作）
- [x] 取舍数组短于改动数 → 缺的按采纳算
- [x] 未改动句子里的 `**粗体**`、内联代码、公式逐字节保留
- [x] 列表 / 表格 / 代码块整体算一个单位，不被逐句拆开
- [x] 跨多单位改动带 `parts`，供前端逐个定位
- [x] 逐句取舍后 `Ctrl+Z` 整体撤销（一个 transaction，阶段 4 已验证）

**一处与计划的偏差**

计划说要扩展 `cm-inline-diff.ts` 的块替换 widget。实际没有用它 ——
那个 widget 是「替换选区为一个只读 diff 块」，而提议需要**独立的卡片**
（带按钮、带状态、能失效）。新写了 `review/decorations.ts`，
`cm-inline-diff.ts` 保持原样继续服务划词改写。


### 阶段 7 — 流式落位（3-4 天）⏸ 重新评估后降级

**已完成了一个低成本版本**

模型写编辑时，界面已经把参数流的字符数报出来：「准备修改… (2,140
characters)」。数据来自 `startAIStep` 的 `onToolArgs`，只是把它接到了
面板上。

这解决了原本最大的问题 —— 长编辑时界面像卡住 —— 而没有引入
`ai-edit-place` / `ai-edit-op` 那一整套事件、Rust 侧的流式参数解析、
以及前端「边收边画」的状态机。

**真正剩下的（可选打磨）**

让提议的文字**逐句出现在文档里**，而不是等参数收完再一次性出现。
要做的话：

```
src/agent/stream/partial-args.ts   ← 文本参数增量解析
```

新增事件：

```
yizi://ai-edit-place  { request_id, call_id, block, lastBlock, units }
yizi://ai-edit-op     { request_id, call_id, index, from, to, delta, done }
```

**注意**：有些供应商的 tool call 参数**不流式**（ChatGPT 并行调用、MiniMax 部分模型）。这种情况**不要改协议**，就在 UI 上让骨架多停一会。

> 自定义 XML 标签方案试过，实测失败后撤回：DeepSeek 六次里五次不写编辑；MiniMax 用标签要 2-3 分钟，用 tool call 只要 12 秒。

**验收**

- [ ] 长回复时句子逐句出现，不是等 30 秒蹦出整段
- [ ] `\uXXXX` 被截断、转义跨块 → 不崩
- [ ] 参数不流式的供应商 → 骨架等待，不显示乱码
- [ ] 中途取消 → 已流的文本保留并变成可决定的提议

---

### 阶段 8 — 稳健性（2-3 天）

| 项 | 做法 | 出处 |
| --- | --- | --- |
| 上下文预算 | 文档 ≤ 1/4 窗口、历史 ≤ 1/2、剩 1/4 给提示+工具+回答。单位"字符，CJK 算 3"。硬上限：文档 12 万、历史 15 万 | 参考实现 |
| 中途插话 | 每步工具跑完后把新消息作为 user turn 追加 | `ai/steer.rs` |
| 取消 | 复用 `CANCEL_FLAGS`，循环每步前检查 | 已有 |
| 模型能力表 | 上下文窗口、是否支持 tools，写成一张表；代码里不问"你是哪家" | `capabilities.rs` |
| 死循环保护 | 同一工具同参数连续 3 次 → 提示模型换思路 | 自定 |
| 会话持久化 | 会话进 `chatStore`，面板关闭不丢；可选落 localStorage | `inlineAIHistory.ts` 的模式 |

**验收**

- [ ] 20 万字的文档 → 请求不被拒，模型读的是摘要 + 按需 read_document
- [ ] 请求进行中再发消息 → 下一步模型能看见
- [ ] 关闭再打开面板 → 对话还在
- [ ] 同一工具同参数连续 3 次 → 收到"换个思路"的提示

---

## 6. YiziMarkdown 特有的坑

按出现概率排序。

**① lezer 在打字中间态不稳定。**
用户正打字时 `syntaxTree` 可能给出半个表格、未闭合的代码块。所有块切分必须有纯文本兜底，且永不抛异常。

**② 块 ID 在打字过程中抖动。**
内容是哈希，光标所在块每敲一个字 ID 就变。解法：**校验对"发给模型的快照"，落地对"实时文档"再校验一次**。对不上就明确告诉用户"文档已变，提议失效"。

**③ live 模式的 widget 冲突。**
`cm-live-blocks.ts` 已经把代码块 / 表格 / mermaid 替换成 widget。提议装饰不能和这些打架 —— 提议挂块的外层（前后行），不挂块内部。

**④ preview 模式没有 CodeMirror。**
提议卡片看不见。必须二选一：点"有 N 个待决定的修改"时切到 `live`，或在 preview 顶部放横幅。**不能不管。**

**⑤ preview 模式下的编辑回写。**
`Editor.tsx:305-336` 有 preview 内联编辑写回逻辑，提议落地要走同一条路。

**⑥ front matter 会被模型顺手改。**
提示词里禁止，代码里在块切分时排除。

**⑦ 16 种语言。**
UI 字符串全部进 locale 文件；系统提示词与工具描述只写英文。

**⑧ 远程文件 etag。**
落地必须过 `saveRouter` 的 etag 检查，否则云端冲突。

**⑨ `npm test` 是显式文件列表。**
新测试不写进 `package.json` 就永远不会跑。

**⑩ 测试只能 import 无打包依赖的模块。**
`node --experimental-transform-types` 跑 `.ts`，不能 import `.css`、不能 import JSX 组件。纯逻辑放 `src/agent/` 里，UI 放组件里，不要混。

---

## 7. 值得借鉴的部分

### 值得借鉴

| 东西 | 参考位置 | 为什么 |
| --- | --- | --- |
| 循环骨架 | `crates/aicompat/src/agent/run.rs` | 180 行，五个语义细节全是踩过的坑 |
| `settled` / `settlesWithOthers` | `crates/aicompat/src/agent.rs:101` | 解决"模型说改好了但没改" |
| `compose` / `op_hunks` | `src-tauri/src/ai/doc_blocks/compose.rs` | 句子级编辑核心，写得干净 |
| `unit_spans` 的行内保护正则 | `src-tauri/src/ai/doc_blocks/sentences.rs:15` | 直接抄 |
| `hashId` / `blockIds` | `src/editor/markdown/doc-blocks.ts:60` | 40 行，逻辑完整 |
| `parsePartialToolArgs` | `src/ai/chat/partial-tool-args.ts` | 通用，处理 `\uXXXX` 截断 |
| `Room` 上下文预算 | `src-tauri/src/ai/agent/room.rs` | 40 行，公式清晰 |
| 工具规则文本 | `src-tauri/src/ai/agent/prompt.rs:21` | 39 KB，挑规则不挑措辞 |
| `STATUS_NOTES` 状态回写 | `src/ai/revision/proposal-status.ts:56` | 不注入会出错 |

### 不要抄

| 东西 | 原因 |
| --- | --- |
| `src/ai/revision/` 整个 60 多个文件 | 为 ProseMirror 写的，我们的是 CodeMirror |
| 供应商适配层 10,485 行 | 我们已有 1,102 行，只加 `tools` |
| Agent Client Protocol 外部 agent | 场景不需要 |
| MCP | 1.5 万行 + 权限体系，后期再说 |
| 自定义 XML 标签方案 | 实测失败，已回退 |
| 逐句动画、`paragraph-align.ts` | 视觉打磨，先不做 |

---

## 8. 工期与里程碑

| 阶段 | 内容 | 工期 | 累计 |
| --- | --- | --- | --- |
| 0 | 类型 + 循环 + 单测 | 0.5 | 0.5 |
| 1 | Rust `ai_step`，删 `ai_chat` | 2-3 | 3.5 |
| 2 | 块 + 句子模型 | 1.5 | 5 |
| 3 | 三个工具 | 3 | **8（可用）** |
| 4 | 提议管线（块级 UI） | 3 | 11 |
| 5 | 提示词 + 模式 | 1.5 | 12.5 |
| 6 | 逐句审阅 | 4-5 | 17 |
| 7 | 流式落位 | 3-4 | 21 |
| 8 | 稳健性 | 2-3 | 24 |

**第 8 天（阶段 3 完成）就有可用的 agent**：能读文档、能提议修改、能接受/拒绝。之后都是体验打磨。

---

## 9. 每阶段收尾必做

```sh
npx tsc --noEmit                 # 类型
npm test                         # 单测（新文件记得加进 package.json）
npm run check:i18n:strict        # 若加了 UI 字符串
npm run build                    # 全量门禁
```

Rust 改动额外：

```sh
cd src-tauri && cargo test && cargo clippy
```

改动落在 `changelog.md` 的当前版本小节下，不新建文件。

---

## 10. 进度

| 阶段 | 状态 | 备注 |
| --- | --- | --- |
| 0 类型与循环 | **完成** | `src/agent/types.ts`、`src/agent/loop.ts`、`tests/agentLoop.test.ts`（20 条） |
| 1 传输层 | **完成** | `src-tauri/src/ai_wire.rs`（20 条 Rust 单测）、`ai_step` 取代 `ai_chat`；`src/lib/aiTurns.ts`、`aiStream.ts` 重写；**实机**：mimo 与 longcat 的单工具与并行双工具调用均正确 |
| 2 文档模型 | **完成** | `src/agent/document/{blocks,units,compose,annotate,edit-actions}.ts`；79 条测试，含「单位拼接逐字节等于原文」性质测试 |
| 3 工具 | **完成** | `src/agent/tools/{context,document,edit,index}.ts`；47 条测试；**实机**：MiMo 自己完成「搜索 → 读段落 → 提议 → 回复」四步 |
| 4 提议管线 | **完成** | `src/agent/review/{pending-edit,decorations,actions,extension}.ts` + `pending.css`；28 条测试；浏览器实机确认卡片渲染与样式 |
| 5 提示词与模式 | **完成** | `src/agent/{prompt,chat,panel-helpers,locale}.ts`；`AIChatPanel` 接 `runChat`；15 条测试 |
| 6 逐句审阅 | **完成** | 逐句开关在阶段 4 已做；这一阶段补三处漏（全拒绝空操作、文档变时兜底无效、切文档提议乱飘）+ `decideAccept` 纯函数；13 条测试 |
| — 上下文预算 | **完成**（计划外，见下） | `src/agent/room.ts`；18 条测试；20 万字文档从约 24 万 token 压到约 3.1 万，且以光标为中心取窗口 |
| — 两处体感缺口 | **完成**（计划外，见下） | 预览模式提示切过去看（16 语言）；长改写显示字符数进度 |
| — 计划与分步 | **完成**（本轮） | `src/agent/route.ts` 路由步（direct / plan / plan_fast，一次轻量模型调用代替关键词猜测）；`plan_fast` 才关计划步思考；计划项必须按节/段命名（`updatePlan` 拒绝「通读全文 / 所有 / 逐一 / 逐项」）；`stepText` 让每一步的思考与输出分开；计划悬浮条 + 逐步折叠；**实机**：路由步无思考，历史类文档判为 plan_fast |
| — 联网 | **完成**（本轮） | `src/lib/webSearch.ts` + Rust `openai_body_with`；MiMo / DeepSeek / Qwen / 火山 / OpenAI 搜索模型按各自形状接入；MiMo 实机验证（9.8 秒，返回引用）；Anthropic 因历史回传暂不接，见「联网：按 provider 接原生搜索」 |
| 7 流式落位 | 未开始 | 现在改为「有进度提示」的低成本版本已上线，见阶段 7 的重新评估 |
| 8 稳健性 | 未开始 | 会话持久化、中途插话、死循环保护 |

### 联网：按 provider 接原生搜索（2026-12-09）

先前写过「只有 Anthropic 能用」，这是查漏了。官方文档确认，国内几家在
**Chat Completions 兼容接口**上就能开服务端联网，只是形状不同：

| Provider | 开启方式 | 备注 |
| --- | --- | --- |
| MiMo | `tools: [{ type: "web_search", max_keyword, limit }]` | v2.6 起；返回 `annotations` 引用 |
| DeepSeek | `tools: [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }]` | 用 `deepseek-flash` |
| Qwen (DashScope) | 顶层 `enable_search: true` | OpenAI 兼容入口；可选 `search_options` |
| 火山方舟 / 豆包 | 顶层 `web_search_options: {}` | Chat API 内置联网 |
| OpenAI | 顶层 `web_search_options: {}` | 只有 `*-search-*` 搜索模型 |
| Anthropic | `tools: [{ type: "web_search_20250305", name: "web_search" }]` | 服务端块需原样回传；历史仍是纯文本，暂不接 |

**实现**
- `src/lib/webSearch.ts`：`webSearchFor(provider, model)` 产出两种片段 ——
  `serverTools`（并入 `tools`）与 `extraBody`（并入请求顶层）。provider 知识
  只在这里写一份，Rust 不重复判断。
- `ai_wire::openai_body_with` / `anthropic_body_with` 只负责合并片段；
  `StepRequest` 新增 `server_tools` / `extra_body`。
- MiMo 的流式 `annotations` 解析成 `Delta::Citation`，按去掉锚点后的 URL
  去重，收尾时在回复末尾附 `Sources:` 列表 —— 服务端搜索对循环不可见，
  不这样做用户就看不到来源。
- 输入框下方新增「联网」开关（`aiWebSearch`，默认开）。provider/model
  不支持时开关不显示；模型或插件未开通时关掉即可。
- 系统提示只在真的带上联网配置时才说「可以联网」，避免模型声称搜过。

**限制**：依赖厂商套餐/插件开通；Qwen 的 Chat Completions 不返回搜索来源
（只有 DashScope 协议支持 `enable_source`），所以来源列表可能为空。Anthropic
要多轮回传服务端块，等历史改成保留完整 `AgentTurn[]` 再接。

**真机里程碑**：v0.5.0 的完整闭环已在 `npm run tauri:dev` 里跑通 ——
用户说「这段写得更简洁」→ 模型搜索并读段落 → 提议 → 卡片出现在文档里 →
Accept 后文档被改 → `Ctrl+Z` 退回，无报错。

---

## 附：下一个动作

阶段 0，新建三个文件：

```
src/agent/types.ts
src/agent/loop.ts
tests/agentLoop.test.ts
```

并在 `package.json` 的 `test` 列表末尾加上 `tests/agentLoop.test.ts`。

跑通那组单测，整个系统的语义就吃透了 —— 后面全是往这个骨架里塞零件。

## 10. 2026-12-12 追加：从「会循环」到「会记录、会验收」

实测暴露的问题不是循环本身，而是**没有外部记忆与验收**：每一步把之前
所有工具结果原文重发，模型只能在思考里反复消化；计划项只有标题与状态，
打勾没有标准；联网对模型是隐形的，不能决定读哪个来源。

本轮已落地：

1. **运行诊断**（`src/agent/trace.ts`）：步数、工具数、思考字数、单步最大
   思考、首末提示词大小、被拒次数、重复读取。回复轨迹底部一行，可复制。
2. **计划项的完成标准**：`PlanItem.scope` / `doneWhen`；首次多步计划缺失或
   空话会被拒一次并给出例子，之后放行。
3. **核查结论成为外部记忆**（`src/agent/findings.ts` + `record_finding`）：
   confirmed / contradicted 必须有来源；无来源只能 unverifiable；同一 claim
   是更新；摘要每步注入，按矛盾 → 无法证实 → 确认排列。
4. **缓存友好的上下文**：请求内只追加、不改写（计划与 findings 提示追加在末尾，
   system 全程不变）；运行中不再裁剪历史。体量从源头控制（`fetch_url` 默认
   8k 字符、`read_document` 400 单位）；`promptUnits` 超过「文档 + 历史」预算时
   进入 `forceDeliver`：撤掉工具、追加收尾提示。`compactHistory` 保留给跨请求
   裁剪（尚未接线）。
5. **`fetch_url`**（`src-tauri/src/web_fetch.rs` + `tools/fetch.ts`）：只读
   已知 URL；Rust 侧做协议 / 私网 / 重定向 / 超时 / 大小 / 编码；网页内容标注
   为不可信数据；前端按请求缓存、最多 15 页。仍不做 web_search，不引入新 key。
6. **用量与缓存命中**（`ai_proxy.rs` → `trace.ts`）：解析 OpenAI / DeepSeek 的
   `cached_tokens` / `prompt_cache_hit_tokens`、Anthropic 的
   `cache_read_input_tokens` / `cache_creation_input_tokens`、Ollama 的
   `prompt_eval_count` / `eval_count`；「本次运行」显示输入/输出 token 与命中率。

验收方式（Phase 0 建立的基线）：同一份历史文章核查 fixture，对比步数、
思考字数、重复读取、fetch 成功率与「无法证实」的诚实度。

## 11. 2026-12-16 追加：AI 助手的产品模型与执行、反馈、落盘（完整计划）

> **状态**：计划已确定，尚未实施。本节与此前流程冲突的地方以本节为准；
> 已经落地的循环、工具、findings、修订审阅、`fetch_url`、缓存与诊断继续保留。

实测暴露的问题不只是几个界面缺陷，而是产品模型没有定清：现在实现是
「会改文档的聊天框」——对话是主体，文档只是 `propose_edit` 的一个目标，
生成物先进入提议队列、进度靠调试轨迹展示；而写作工具需要的是
**「文档是最终产物，对话是控制台」**。

### 11.1 定位：三个维度决定一切

任何请求先回答三个问题，构成一份**任务约定**（用户可见、可纠正）：

1. **产出什么**：答案 / 新文本 / 对已有文本的修改 / 研究结论 / 结构操作。
2. **落在哪**：对话气泡 / 文档中的插入点 / 文档中的修订标记 / 核查结果列表。
3. **何时生效**：直接生效（可撤销）或先以修订形式待确认。

任务约定用一行小字显示在助手消息顶部（或状态条），例如
`改写 · 第 2 节 · 生成修订`、`写文档 · 空白文档 · 直接写入`。
用户一眼知道会发生什么，也能纠正目标范围。

**默认写入政策矩阵**

| 任务类型 | 例子 | 产出位置 | 写入方式 | 完成标准 |
|---|---|---|---|---|
| 问答 / 讨论 / 解释 | 「这段为什么啰嗦」「先别改，列个提纲」 | 对话 | 不写文档 | 回复结束 |
| 新内容创作 | 空白文档写短文案、续写、扩写、插入新段落 | 文档目标位置 | **直接写入并流式显示**，一个撤销组 | 写入即生效，可撤销 |
| 已有文本的修改 | 润色、压缩、翻译、改语气、修正 | 文档原位置 | **修订标记**（Word 式） | 用户接受后生效；计划项标「待确认」 |
| 批量 / 多步任务 | 逐节润色、全文翻译、多段改写 | 文档各节 | 每个单元一份写入或修订 | 每完成一个单元就提交 |
| 结构操作 | 调序、合并、拆分、删整节 | 文档 | 先计划；破坏性操作需确认 | 计划获批后逐步执行 |
| 核查 / 调研 | 核实事实、找资料、对比来源 | 对话 findings / 报告 | 只读；要改文档再走修改流程 | 每条 claim 有结论和来源 |
| 开放式 Agent 任务 | 边查边改、根据发现调整方向 | 混合 | 按单元写入，必要时询问 | 计划完成或到达预算 |

### 11.2 已拍板的三条产品规则

1. **改写已有文本保留修订**：逐句/逐块接受拒绝继续保留。计划项状态必须
   区分「已提交修订（待确认）」与「已应用」；用户接受后才算真正生效。
   接受/拒绝在文档侧完成，对话只汇报「第 N 节有 M 处待确认」。
2. **空白文档生成按规模分流**：
   - 短小/单段文案（默认估算 ≤ 800 字、单一用途：标题、简介、一段文案、
     续写一小段）→ **直接写入文档并流式显示**，不弹提纲、不要接受卡片；
   - 结构化长篇（多节/多章、上千字、文章/报告/方案/论文，或用户明确提到
     提纲/章节）→ **先给出可选提纲**（文档标题骨架），提供
     「按提纲写 / 修改提纲 / 直接写」；默认采用「按提纲写」；
   - 判定不确定时偏短：先直接写一小段，用户不满意再扩，比先逼用户确认
     提纲更轻；
   - 设置项「长篇生成前先确认提纲」默认开启；关闭后长篇也直接写。
3. **对话历史按文档绑定**（详见 11.5）：每个文档有自己的会话列表，
   可多条会话；无文档时归「通用会话」；本地持久化，但待确认修订不跨重启恢复。

### 11.3 执行逻辑：三种执行器，不再一个循环包打天下

写作场景大部分任务是可枚举的，不需要模型自由规划：

- **A. 单步直出**：问答、单段改写、短文案生成、续写一小段、简单翻译。
  不走计划工具，不展示路由/计划等内部步骤；一次模型调用，流式输出直接到
  目标表面（对话或文档），结束即完成。
- **B. 结构化批量执行（程序编排）**：按节润色、逐节翻译、全文改写、分节续写、
  按提纲生成。程序根据文档标题或用户指定范围生成**确定性单元列表**；
  每个单元一次模型调用（读该节 → 生成 → 写入/修订 → 提交）；进度是真实的
  `已完成单元数/总单元数`，不依赖模型自报；中途停止/失败只影响当前单元。
- **C. 开放式 Agent 循环**：只用于确实需要探索、查资料、边做边调整的任务
  （事实核查、调研写作、复杂修订）。保留计划、findings 与工具调用；
  每个计划项完成后即写入或形成结论；工具轨迹放「详情」。

**单元（Unit）**是最小可落地单位：一段/一节/一个有界片段。规则：

- 一个单元的产出是一次完整、可见、可回退的提交；
- 单元完成即提交：生成类立即生效（可撤销），改写类形成该单元的修订；
- 停止、失败、超时、上下文到顶都不回滚已提交的单元；当前单元保留已生成
  的部分并标为未完成；
- 规划前做**单步可达性校验**：一步的输出量/读取量超过单次上限时拒绝并要求
  拆小；「写 1000 章 / 70 万字」这类请求直接说明能力边界并给出分批/提纲
  选项，不允许模型规划出「一步写 50 章」这种做不到的计划。

### 11.4 反馈与交互

主界面只回答用户三个问题：**现在在做什么、做到哪了、结果在哪**。

- **任务状态条**（固定可见，不随轨迹折叠）：
  `正在写入第 2 节 · 2/5 节 · 已用时 1:12 · 已生成 860 字`；
  结束后 `完成 · 写入 5 节 · 用时 3:10`；被停则 `已停止 · 已写入前 2 节，剩余 3 节`。
- **流式内容出现在产出位置**：生成类直接在文档里看到文字增长；改写类的修订
  标记在文档里逐步出现；对话回答在气泡里流式出现。**不能把正文藏在步骤输出里**；
  轨迹中的文本不再 `overflow-hidden` 截断，折叠时给摘要、展开时完整可读。
- **计划条固定且真实**：只显示用户能理解的工作单元；状态至少区分
  `待处理 / 进行中 / 待确认（修订）/ 已完成 / 已停止`；失败时保留计划并指出
  失败在哪一步；不把 `route` / `update_plan` 这类工具名当作计划项。
- **执行详情放二级折叠**：思考、工具调用、原始结果、token/缓存/耗时放
  「详情」；内部英文返回（`Route: plan_fast`、`Plan updated — ...`）不再作为
  正文展示，改成结构化中文摘要，原文仅在详情可查；路由理由用一句人话显示。
- **真实的状态语义**：区分 完成 / 已停止 / 出错 / 超时 / 上下文到顶并提前
  收尾；一律显示「完成」是禁止的。
- **停止 = 保留**：停止后已写入内容、已提交修订、已完成单元全部保留；提供
  继续、重试当前单元、复制/插入已生成部分、撤销本次任务。
- **失败 = 保留 + 原因分类**：网络、限流、超时、模型不支持、上下文到顶；
  保留部分结果，允许重试当前单元。
- **运行中交互**：关闭面板不取消任务（后台继续，重开看进度），或明确确认；
  清空对话需确认；运行中可输入追加指令并明确排队或「下一轮生效」；模式和
  联网开关在运行中禁用或标注「下一轮生效」。
- **降级要说明**：预览模式 / 无文档时能力受限，要明确告诉用户当前是简化
  模式，不静默降级成看起来一样的对话。

界面重做包含四个点：正文流直接展示；状态与进度真实；轨迹降噪/人类可读；
停止与错误可恢复。

### 11.5 会话历史与持久化（按文档绑定）

- **默认按文档分会话**：每个文档有自己的会话列表；切换标签页时 AI 面板跟着
  切换为该文档的会话；每个文档可多条会话（新建、重命名、删除），默认打开
  最近一条。
- **通用会话**：首页/没有打开文档时的对话归入单独的「通用会话」，不关联
  任何文档；不进入文档会话。跨文档任务以后如需要，再单独设计「工作区会话」
  并显式选择文档集合，现在不混入。
- **为什么不是全局一条对话**：工具记录里带块 ID，跨文档会造成无效引用；
  上下文预算与缓存前缀被无关文档污染；任务、待确认修订、未完成计划只对
  当前文档有意义；删除文档时可自然清理；符合「这篇文档的助手」心智。
- **持久化内容**：会话消息/`turns`、任务约定、计划与单元状态、findings、
  执行轨迹与诊断。存储在本机（不强制上云），按会话上限清理，提供导出/复制
  完整会话与诊断、清空确认。
- **键与迁移**：已保存文档按文件路径/远端标识；未保存的新文档按 tab id；
  首次保存/另存为时把会话迁移到文件身份；找不到旧路径的会话保留在「未关联」
  历史里，不猜测，不自动绑定。
- **恢复语义**：重启/刷新后恢复历史、结论与计划状态；**待确认修订不跨重启
  恢复**（绑定当时的块 ID 与原文，文档可能已变，标为过期或丢弃，不能盲目
  套用）；运行中的任务不自动续跑，标为「已中断」，允许从下一个单元继续。
- **并发与冲突**：AI 运行期间文档被用户改动时，旧修订按现有失配机制降级为
  失效并要求重试当前单元，不写错位置；远程文件仍通过 `saveRouter` 走 etag
  检查，AI 不绕过。

### 11.6 「落盘」的两层含义与写入规则

- **写入文档**：进入编辑器缓冲区，成为可编辑、可撤销的内容；
- **保存到磁盘**：沿用现有保存机制（手动/自动/WebDAV etag），AI 只写缓冲区，
  标记文档为未保存，不绕过 `saveRouter`。
- 生成类直接写入（不需要接受/拒绝）；改写已有用户文字走修订标记。
- 每个单元一个事务、一个撤销组；`Ctrl+Z` 撤最近单元，「撤销本次任务」整段
  回退。
- 落点由任务约定阶段结合用户光标、选区、文档标题决定；模型只在指定落点内
  产出内容，不自行决定写哪里。
- 直接写入目前只在编辑/实时模式可用；预览模式只读并明确提示。

### 11.7 目标模块与改动面（建议）

| 模块 | 职责 |
|---|---|
| `src/agent/task.ts`（新） | 任务约定类型（kind/target/landing/writePolicy/scale）、判定与提纲决策 |
| `src/agent/execution/`（新） | 单步直出 / 结构化批量编排 / 开放式 Agent 三种执行器；单元提交 |
| `src/agent/progress.ts`（新） | 任务状态：阶段、单元 i/n、耗时、已生成字数、停止/错误/待确认 |
| `src/agent/writeSink.ts`（新） | 生成内容直接写入/修订落点的流式写入与撤销组 |
| `src/agent/session.ts`（新） | 按文档的会话存储、列表、持久化与迁移 |
| `src/components/AIChatPanel.tsx` | 状态条、流式正文、任务约定行、运行中交互、关闭/清空保护 |
| `src/components/AgentTrace.tsx` | 去截断、结果状态、降噪、详情折叠 |
| `src/components/PlanDock.tsx` | 真实单元计划与待确认/已停止状态 |
| `src/agent/chat.ts` / `loop.ts` | 正文流与轨迹分离；停止保留部分；单元级提交钩子 |
| `src/agent/review/*` | 修订「待确认/已应用/失效」状态；计划与修订状态同步 |

复用现有：`loop`（开放式任务）、工具（`read_document` / `search_document` /
`record_finding` / `fetch_url` / `update_plan`）、`findings`、块/句子模型、
修订装饰与右侧卡片、`saveRouter`、`trace`、缓存友好的只追加上下文。

不做：不先换 SDK；不引入搜索 key；不做云端会话同步；不自动保存绕过用户/
etag；不默认覆盖既有文本。

### 11.8 分阶段实施与验收

**阶段 A：任务约定 + 写入模型 + 流式可见 + 停止保留（P0）— 已完成（2026-12-16）**

- 任务判定与任务约定行；单步直出通道；
- 生成类直接插入并流式显示；改写仍走修订并显示「待确认」；
- 真正文流进入气泡/文档，轨迹不截断正文；
- 停止/出错保留已生成内容与状态；状态条真实（完成/已停止/出错/超时/上下文到顶）。
- 验收：空白文档写一段短文案 → 文字在文档里逐段出现，停止后保留已写部分并可
  撤销；已有段落改写 → 修订标记与卡片正常，计划标「待确认」；普通问答流式显示
  在气泡；停止后不再显示「完成」。
- 落地说明：任务判定在 `src/agent/task.ts`（保守规则，判不出时回退原 agent
  通道）；单步直出在 `chat.ts` 的 `runDirect`；文档直写在 `Editor.beginAgentWrite`
  （`writeSink.ts` 管落点与分隔、按单元隔离撤销组）；任务约定与状态行在
  `AIChatPanel.tsx` 的 `TaskHeader`；错误与正文分离显示，`finishError` 保留正文
  与轨迹；计划项 `awaitingReview` 显示「待确认」；轨迹文本改为可滚动完整展示。
  结构化长篇的「提纲确认 + 逐节生成」界面按计划留在阶段 B（当前已识别并标记
  `outlineFirst`，但尚未提供提纲确认交互）。

**阶段 B：结构化批量执行 + 单元级提交 + 真实进度（P0/P1）**

- 程序按文档标题/用户范围生成单元计划；逐单元执行、提交、更新进度；
- 计划条固定可见、状态齐全；规划前做单步可达性校验；超长请求提前说明边界；
- 长文本生成显示字数进度；工具结果中文化摘要，内部英文进详情；路由理由可见。
- 验收：逐节润色/翻译 5 节，完成 2 节后停止 → 前 2 节留在文档，进度显示
  `2/5 · 已停止`，可继续或重试当前节；「写 1000 章」在执行前被拒绝并给出选项。

**阶段 C：按文档会话 + 持久化 + 交互保护（P1）**

- 会话数据结构、按文档会话列表、通用会话；本地持久化与恢复；保存/另存迁移；
- 关闭面板不取消任务、清空确认、运行中交互、重试/继续/撤销本次任务；
- 导出会话与诊断；降级提示。
- 验收：刷新/重启后重新打开文档能看到上次会话与计划状态；待确认修订不
  跨重启套用；关闭面板任务继续。

**阶段 D：降噪、能力边界与细节打磨（P1/P2）**

- 轨迹视觉与文案分层；性能（流式缓冲/减少每 chunk 重渲染）；
- 预览/无文档降级说明；长任务预算提示；测试与回归。
- 验收：连续长输出不卡顿；主界面不出现未翻译的内部英文；测试/构建通过。

每阶段完成必须：更新 `changelog.md` 开发日志（问题/实现/验证）、
`docs/changelog/CHANGELOG-V0.5.0.md` 用户向条目、必要时更新本计划；新测试
文件加入 `package.json` 显式列表；`npm test`、`npx tsc --noEmit`、
`npm run build`（含 i18n 检查）通过；涉及 Rust 时跑 `cargo test`。
