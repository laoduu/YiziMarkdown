# YiziMarkdown 开发日志

## v0.5.0

> **开发中**（2026-12-09 起）。
>
> **更新重点**：AI 助手从「prompt 拼接」改造为工具调用 Agent —— 按块／句子定位的结构化编辑、逐句接受或拒绝的提议审阅、多步推理。计划见仓库根目录 `AGENT-PLAN.md`。

### AI 助手：修复长修订卡片按钮超出边界无法点击（2026-12-18）

**问题**
- 修订模式下，当一条修订的说明或改动内容很长时，右侧修订卡片高度超过编辑区，
  卡片底部「接受 / 拒绝」按钮落在可视区域之外，界面看起来卡死、无法操作。
- 原因是卡片没有高度上限，也没有内部滚动；`fitTops` 只能把卡片上移到 top=0，
  剩下超出视口的部分仍然不可见，文档底部预留的滚动空间也不会带动绝对定位的卡片。

**实现**
- `src/agent/review/pending.css`：修订卡片限制最大高度为修订栏高度减 16px，
  卡片内部改为纵向 flex 布局；新增 `.agent-pending-body` 作为可滚动内容区
  （`min-height: 0`、`overflow-y: auto`、`overscroll-behavior: contain`），
  操作区固定不收缩（`flex: 0 0 auto`），长内容只滚动卡片正文，按钮始终可见。
- `src/components/RevisionRail.tsx`：正常修订卡片的理由与逐句差异、无效修订卡片
  的提示分别包进 `.agent-pending-body`，操作按钮留在滚动区外。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1282 条全部通过，0 失败。
- `npm run build`：全部检查与构建通过。

### AI 助手：过滤模型抄回的内部写入标记（2026-12-17）

**问题**
- 用户问「计划列表为什么没有更新？」时，回复正文变成了
  `[Wrote the requested text into the document (155 characters).]`。
- 这不是 prompt 本体，而是之前直写通道写入文档后存进历史的内部助手标记；
  模型在下一轮把它原样抄回来当成回复，用户看到的就是内部记账文字。

**实现**
- `src/agent/loop.ts`：新增 `isInternalMarker()`，识别
  `[Wrote the requested text into the document (N characters).]`、
  `[Wrote N sections into the document.]`、
  `[Revised N sections; changes are pending review in the document.]`；
  `done` 步骤的正文若命中内部标记，按空回复处理：追加 `EMPTY_REPLY_NUDGE` 重试一次，
  不把标记作为最终回复展示。
- `tests/agentLoop.test.ts`：新增模型抄回内部标记时重试并返回正常回答的回归测试。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1282 条全部通过。
- `npm run build`：全部检查与构建通过（主包 gzip 879.1 KB，预算内）。

### AI 助手：回答类改为带只读工具循环，修复 list_documents XML 暴露（2026-12-17）

**问题**（会话记录 `conv-mxr8ouxx-1920a98j` 最后两条）
- 用户问「为什么不回答我？」：路由给出 `answer / reply / chat / single`，
  又走了无工具的直写通道；LongCat 输出
  `<longcat_tool_call>list_documents</longcat_tool_call>`，因为直答通道没有工具、
  也不做文本工具调用解析，这段 XML 被直接当成回复正文显示。
- 上一轮「计划执行完了吗？」被中断后 `PlanDock` 仍对 `in_progress` 转圈（已在同批
  修复：只有流式运行中没有最终状态时才转圈）。

**实现**
- `src/agent/task.ts`：`usesDirectChannel` 只对 `style=direct`（且非 `new_document`）
  返回 `true`；`answer / reply` 也走 agent 循环——路由后同样是一次模型调用，但带
  `read_document` / `search_document` / `list_documents` / `fetch_url` 等只读工具。
- `src/agent/tools/index.ts`：`ToolSpecOptions` 增加 `allowEdit`；回答类任务
  `allowEdit=false`，不提供 `propose_edit` / `write_document` / `create_document`，
  避免问答越权改文档。
- `src/agent/chat.ts`：循环步骤按 `contract.style` 传 `allowEdit` 与
  `textEvent='text'`（回答仍然流式进气泡）；LongCat XML 解析对带工具步骤生效，
  `list_documents` 能正常执行。
- 测试更新：`agentTask` / `agentRoute` / `agentDirect` 断言回答类走只读工具循环、
  工具清单不含写入工具、回复文本正常返回。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1281 条全部通过。
- `npm run build`：全部检查与构建通过（主包 gzip 879.1 KB，预算内）。

### AI 助手：修复新文档任务计划卡住与追问误建新文档（2026-12-17）

**问题**（来自本地会话记录 `conv-mxr8ouxx-1920a98j`）
- 「新建文档，撰写一篇关于老宅的回忆，800字」：第一次路由给 `scale=single`，走无工具的
  直写通道，模型返回空正文，什么都没创建；第二次走计划，`create_document` 已写出
  《老宅的门槛》796 字，但任务被中断/恢复（`restored: true`）时最后一项计划仍是
  `in_progress`，`PlanDock` 只看到 `in_progress` 就永远转圈，没有最终更新与回执。
- 紧接着问「执行完了吗？」：路由沿用了上一轮 `target=new_document` 的约定，
  又走无工具直写通道，模型把 `<longcat_tool_call>…` 当成正文写进了另一个新文档。

**实现**
- `src/agent/task.ts`：`usesDirectChannel` 对 `target=new_document` 返回 `false`。
  新文档任务一律走带工具的循环（可用 `create_document` / `write_document`，且
  LongCat XML 兜底解析生效），不再由无工具直写通道把工具调用 XML 当正文写入新文档。
- `src/agent/route.ts`：路由提示词补充「按最新一条用户消息分类」规则——短追问
  （`？`、`完成了吗？`、`执行完了吗？`、`为什么停了？`、`继续`）应判为
  `answer / reply / chat / direct`，不得沿用上一轮的 `new_document`。
- `src/components/PlanDock.tsx` / `AIChatPanel.tsx`：计划条接收所属助手消息的最终状态；
  只有仍在流式运行（没有最终状态）时 `in_progress` 才显示转圈，已停止 / 出错 / 完成
  后改为静态圆点，不再永久转圈。
- 测试更新：`usesDirectChannel` 新文档返回 `false`；路由提示词断言最新消息规则。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1281 条全部通过。
- `npm run build`：全部检查与构建通过。

### AI 助手：路由改为模型结合工具与文档决策，澄清选项携带执行配置（2026-12-17）

**问题**
- 用户指出：路由判断仍依赖关键词（`NEW_DOCUMENT` / `DOCUMENT_TOOLS` 等正则兜底），
  关键词无法穷尽，容易把「以新文档写」误判成修订、把「列出已打开文档」误判成无工具直答。
- 路由提示词里没有「执行阶段可用哪些工具」「当前已打开哪些文档」，模型只能凭措辞猜。
- 澄清选项只是纯文本，用户点选后仍把选项文字当新消息重新路由，无法把
  「新建文档 / 追加到当前文档」这类选择对应的工具配置直接带进执行。

**实现**
- `src/agent/route.ts`：
  - `buildRoutingPrompt` 增加 `tools` 与 `documents`：把执行阶段可用工具清单
    （read_document / search_document / list_documents / fetch_url / propose_edit /
    write_document / create_document / update_plan 等）和已打开文档列表（id、名称、
    活动态、标题）与当前文档提纲一起交给路由模型；
  - 明确规则：只有无需工具的单次回答 / 短直写才选 `mode=direct`；可能需要
    read/search/list/fetch/create 或需要多步时必须选 `plan` / `plan_fast`；
  - 澄清选项从 `string[]` 升级为结构化 `ClarifyOption`：
    `{ label, mode?, kind?, style?, target?, outlineFirst?, reason? }`；路由 schema
    要求选项携带执行配置；解析同时兼容旧存档的纯字符串选项。
- `src/agent/chat.ts` / `src/components/AIChatPanel.tsx`：
  - 点击澄清选项时若带完整任务约定，作为 `forcedRoute` 直接执行，不再重新路由；
  - 路由步把可用工具与已打开文档传给 `buildRoutingPrompt`。
- `src/agent/task.ts`：`contractFromDecision` 删除 `NEW_DOCUMENT` / `DOCUMENT_TOOLS`
  关键词覆盖，模型给出的任务约定原样采用；`classifyTask` 只保留为路由调用失败时的
  最后兜底（不再在正常模型路由路径上改写决策）。
- 测试更新：路由提示词含工具与文档列表；结构化澄清选项解析与旧字符串兼容；
  `contractFromDecision` 不再用关键词改写 scale / target；`agentChat` / `agentTask`
  既有断言同步。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1281 条全部通过。
- `npm run build`：全部检查与构建通过（主包 gzip 879.1 KB，预算内）。

### AI 助手：修复「以新文档写…」被误判为没有新建文档权限（2026-12-17）

**问题**
- 用户请求「以新文档，写一篇回忆老宅的文章」，模型新建了文档却回复
  「没有新建文档的权限，只能往当前打开的《灶边的光》里写」，并让用户手动新建。
- 根因：`NEW_DOCUMENT` 正则只覆盖「新建 / 创建 / 新开 / 写到新文档」，
  漏了「以新文档 / 用新文档 / 在新文档里」；路由又把「写一篇…」判成
  `revise / review`，而 `contractFromDecision` 只在 `kind=compose` 时纠正目标。
  最终任务落进无工具的直答通道（或只有 `propose_edit` 的循环），模型自然没有
  `create_document` / `write_document` 可用。

**实现**
- `src/agent/task.ts`：
  - 扩展 `NEW_DOCUMENT`：覆盖「以 / 用 / 在 / 到 / 进 / 入 + 新文档 / 新文件 /
    新笔记 / 新页面」「新文档来 / 里 / 中 / 写」以及「新建 / 创建 / 新开 / 另开 /
    另建 + 文档」等说法；
  - `contractFromDecision` 在编辑模式下，只要用户明确要求新文档写作且路由不是
    `answer` / `research`，本地强制纠正为 `kind=compose, style=direct,
    target=new_document`（长篇同时 `outlineFirst=true`），避免路由误判成修订。
- `tests/agentTask.test.ts`：新增「以新文档 / 用新文档 / 在新文档里写…」分类与
  路由误判修订时纠正的回归测试。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1281 条全部通过。
- `npm run build`：全部检查与构建通过（主包 gzip 879.1 KB，预算内）。

### AI 助手：解析 LongCat 文本工具调用与文档列表问题走工具循环（2026-12-17）

**问题**
- 使用 LongCat 模型时，`propose_edit` 被模型写成正文里的 XML：
  `<longcat_tool_call>propose_edit <longcat_arg_key>edits</longcat_arg_key>
  <longcat_arg_value>[...]</longcat_arg_value></longcat_tool_call>`；
  现有传输只识别 OpenAI `tool_calls` / Anthropic `tool_use`，于是整段 XML 被当成普通回复，
  没有产生 proposal，文档什么也没改。
- 问「列出已打开文档」时，路由判成 `answer / reply / single`，走无工具的直答通道，
  模型只能回答「看不到其他文档，没有文档列表访问权限」。

**实现**
- 新增 `src/agent/textToolCalls.ts`：`extractTextToolCalls` 解析
  `<longcat_tool_call>` / `<longcat_arg_key>` / `<longcat_arg_value>`，把参数值按 JSON
  解析后拼成标准 `arguments`，并从正文剥离 XML；`normalizeTextToolCalls` 把 `done`
  结果转成 `toolCalls`，保留 XML 前的说明文字。
- `src/agent/chat.ts`：`oneStep` 的 `onStep` 对带工具的步骤做文本工具调用兜底解析；
  直写 / 提纲 / 批量单元显式 `tools=[]`，不做解析，避免误伤正文示例。
- `src/agent/task.ts`：新增 `needsDocumentTools()`（打开文档列表 / 其他文档 / 哪篇文档等
  问法）；`classifyTask` 与 `contractFromDecision` 遇到这类问题强制 `scale=multi`，
  不再走无工具直答；路由提示词补充「需要工具的问题必须用 plan / plan_fast」。
- `src/agent/prompt.ts`：reply 任务约定补充「回答在气泡，需要文档信息时使用
  read_document / search_document / list_documents，不要擅自改文档」。
- 测试：新增 `tests/agentTextToolCalls.test.ts`（4 条）；`agentRunChat` 增加 LongCat XML
  产生 proposal 的端到端测试；`agentTask` 增加文档列表问题走工具循环的断言。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1280 条全部通过。
- `npm run build`：全部检查与构建通过（主包 gzip 879.1 KB，预算内）。

### AI 助手：多文档工作区、直接写入与新文档落点（2026-12-17）

**问题**
- Agent 工具只认识当前活动文档：`read_document` / `search_document` / `propose_edit`
  都围绕单个 `env.document`，没有工具列出已打开的标签页、分辨目标文档或写入另一篇文档。
- 没有新建文档的落点：任务目标只有 chat / cursor / end / document / selection，
  路由提示词、本地规则与直接写入句柄都不支持 `new_document`。
- 没有直接写入工具：agent 循环里只有 `propose_edit`（修订），多步的「文末追加 /
  续写 / 新文档写作」落入循环后只能提议修订，不能直接落盘；`propose_edit` 的
  描述也没说明 `append` 动作。
- 路由步选出的任务约定（style / target）没有传给执行模型，模型不知道当前是修订
  还是直接写入、该落在哪里。

**实现**
- 新增 `src/agent/tools/workspace.ts`：`AgentWorkspace` 接口（listDocuments /
  readDocument / writeDocument / createDocument）与文档信息类型。
- `src/agent/tools/index.ts`：
  - 新增 `list_documents`（列出已打开文档 id、名称、路径、活动态、保存态、字数与标题）；
    `read_document` / `search_document` 支持可选 `document` 参数读其他已打开文档；
  - 新增 `write_document`（直接写入，仅 `style=direct` 任务提供；支持 `document`、
    `position=end|cursor`）与 `create_document`（新建后台文档标签并写入内容）；
  - `toolSpecs(canEdit, { directWrite, workspace })` 按能力下发工具；
    `ToolEnv` 增加 `workspace` / `taskTarget` / `newDocumentId`；`new_document`
    任务下 `write_document` 默认落到新文档，不误写当前文档。
- `src/agent/task.ts` / `route.ts` / `writeSink.ts`：新增 `new_document` 目标与
  「新建文档」意图识别；路由 target 枚举、提示词、`writeTargetOf` 同步支持；
  用户明确说「新建文档写」时即使路由漏选也会纠正到新文档。
- `src/agent/prompt.ts`：`buildSystemPrompt` 增加任务约定段，明确修订走
  `propose_edit`、直接写入走 `write_document`、文末追加用 `append` / position=end、
  新文档用 `create_document`；补充多文档 `list_documents` 使用规则。
- `src/agent/chat.ts`：路由后重建带任务约定的 system；按 `style=direct` 下发
  `write_document` / `create_document`；`new_document` 提纲确认后保留新文档目标；
  `write_document` 流式参数进度上报。
- `src/stores/editorStore.ts`：新增 `createTab(name, content)`（后台新建标签，不切换）。
- `src/App.tsx` / `src/components/AIChatPanel.tsx`：实现并传入 `AgentWorkspace`
  （列文档、读指定文档、写当前/其他文档、新建后台文档）；`beginAgentWrite` 支持
  `new_document`（后台创建标签并流式写入，结束后延迟切过去，避免切标签取消会话）；
  逐节写新文档时 `writeBreak` 不关闭写入句柄，防止每节新建一个文档。
- 测试：`agentTask`（新文档目标与「写到文档末尾」不误判）、`agentTools`（工作区
  工具读写/新建、修订任务不提供直接写入工具）、`agentRoute`（new_document 枚举）、
  `agentChat`（任务约定提示词）新增断言。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1274 条全部通过。
- `npm run build`：全部检查与构建通过（主包 gzip 879.1 KB，预算内）。

### AI 助手：修复中断会话丢失上下文与空回复（2026-12-17）

**问题**
- 用户第一轮请求编排 30 分钟视频结构，跑了 14 步后中断（会话记录 `restored: true`，
  计划 1/5 完成、第 7 步已有草稿输出），但消息 `content` 为空，界面没有任何回复。
- 用户追问「为什么停止了？」，模型回答里判断「对话中没有之前中断的写作任务记录」，
  且最终回复气泡仍为空。
- 根因三处：
  1. 应用刷新 / 重启时 `sanitizeMessageForRestore` 只把运行态改成 `stopped`，没有把
     最后一步 `step.output` 的草稿提升到 `content`；
  2. `historyFromMessages` 跳过 `content` 为空的助手消息，导致它前面的用户请求变成
     「结尾未回答的用户消息」被 `pop()` 丢掉，下一轮历史为空；
  3. 模型以 `done` 返回空文本（只有思考）时，loop 直接接受，产生空白回复。

**实现**
- `src/agent/sessions.ts`：恢复 `stopped` / `limited` / `timeout` 且正文为空的助手消息时，
  取最后一条非空 `step.output` 提升为 `content`，草稿不随重启消失。
- `src/agent/panel-history.ts`：新增 `interruptedSummary()`；被中断、无正文的助手消息
  用计划状态（done / in progress / pending）或步骤合成一句上下文，避免前一条用户请求被丢弃。
- `src/agent/loop.ts`：新增 `EMPTY_REPLY_NUDGE`；模型返回空 `done` 回复时追加提示重试一次。
- 新增回归测试：`tests/agentSessions.test.ts`（草稿提升）、
  `tests/agentPanelHistory.test.ts`（中断摘要保留上一轮请求）、
  `tests/agentLoop.test.ts`（空回复重试一次）。

**验证**
- `node --test tests/agentSessions.test.ts tests/agentPanelHistory.test.ts tests/agentLoop.test.ts`：
  36 条通过。
- `npm test`：1269 条全部通过。
- `npx tsc --noEmit`：无错误。
- `npm run build`：全部检查与构建通过。

### HTML 标准导出：裁剪基础样式，导出体积再降（2026-12-17，阶段 3）

**问题**
- 标准导出一直把完整的 `globals.css`（约 184 KB 处理前）注入导出文件，其中包含
  侧栏、工具栏、状态栏、AI 面板、设置弹窗等应用界面样式，导出页根本用不到。
- 阶段 3 计划把基础样式裁剪到正文相关部分，降低单文件体积。

**实现**
- 新增 `scripts/build-export-css.mjs`：按 section 标题从 `src/styles/globals.css`
  抽取正文需要的段落（主题变量、基础样式、主编辑区、编辑器内容样式、任务列表、
  KaTeX 溢出修复、TOC 目录、提示块、选择 / 焦点），生成
  `src/styles/export-base.css`；并去掉 `@tailwind utilities`（导出页只用
  components 层的 `prose` / `prose-lg`）。
- `src/App.tsx`：标准导出改为动态导入 `export-base.css?inline` 作为 `css.base`；
  插件导出仍用完整 `globals.css`。
- `package.json`：`predev` 自动生成导出样式；`build` 链路增加
  `build-export-css.mjs --check`，防止 `globals.css` 改动后生成文件过期；
  新增 `npm run check:export-css`。
- `src/styles/export-base.css`：提交生成结果（约 36 KB 源文件；Vite + Tailwind
  处理后约 71 KB，原来约 184 KB）。

**验证**
- `node scripts/build-export-css.mjs --check`：同步。
- 处理后基础样式从约 184 KB 降到约 71 KB，标准导出文件预计再减少约 110 KB。
- `npx tsc --noEmit`：无错误。
- `npm test`：1266 条全部通过。
- `npm run build`：全部检查与构建通过（主包 gzip 878.1 KB，预算内）。

### HTML 标准导出：工具栏按正文列居中与底部留白（2026-12-17）

**问题**
- 有左侧目录时，底部阅读工具栏和搜索框仍按整个视口居中，相对右侧正文列偏左。
- 电脑浏览器滚到页面底部时，固定工具栏会盖住品牌 footer 里的 YiziMarkdown 链接
  （桌面端 `.export-shell` 底部只有 48px 留白，移动端已有 96px）。

**实现**
- `src/styles/export-reader.css`：`.export-readerbar` 与 `.export-search` 的 `left`
  改为 `var(--export-main-center, 50%)`；搜索框基础 `max-width` 改为
  `var(--export-main-width, calc(100vw - 32px))`，不超出右侧正文列。
- `src/lib/exportHtmlScript.ts`：新增 `syncExportLayout()`，读取 `.export-main` 的
  `getBoundingClientRect()`，把中心点与宽度写入 `--export-main-center` /
  `--export-main-width`；在初始化、resize、load 与 `ResizeObserver` 时同步。
  无脚本时回退 `50%`，仍按视口居中。
- `src/styles/export-toc.css`：`.export-shell` 底部 padding 从 `48px` 改为
  `calc(96px + env(safe-area-inset-bottom))`，桌面端滚到底时品牌链接位于工具栏上方。
- `tests/exportHtml.test.ts`：新增工具栏 / 搜索框变量居中、底部留白与脚本布局同步断言。

**验证**
- `node --test tests/exportHtml.test.ts`：29 条通过。
- `npx tsc --noEmit`：无错误。
- `npm test`：1266 条全部通过。
- `npm run build`：全部检查与构建通过。

### HTML 导出：修复暗色标准导出加粗不可见与兼容导出品牌链接（2026-12-17）

**问题**
- 标准导出切到暗色后，加粗文字仍是浅色主题的深色 `#132522`，在暗背景上几乎不可见。
- 兼容导出底部缺少 YiziMarkdown 品牌链接（标准导出有）。

**实现**
- `src/lib/exportHtml.ts`：
  - 主题变量选择器从 `.theme-x` 改为 `html.theme-x, body.theme-x`。此前 `.theme-x` 也会命中
    正文容器 `.editor-content.theme-x`，把浅色主题的 `--strong-color` 等变量定义在容器上，
    暗色模式下覆盖了从 body 继承的深色值；改回只挂在 html / body 后，容器继承暗色令牌。
  - 兼容导出在「回到顶部」下方补 YiziMarkdown 品牌链接（内联样式 + `target="_blank"`
    + `rel="noopener noreferrer"`，复用 `BRAND_URL`）。
- `tests/exportHtml.test.ts`：更新主题选择器断言，新增兼容导出品牌链接断言。

**验证**
- 浏览器内实测标准导出切暗色：`strong` 计算色 `rgb(201, 232, 230)`（#C9E8E6），
  H1 切到暗色强调色 `#67E8F9`，背景 `#0B1A1C`。
- `npx tsc --noEmit`：无错误。
- `npm test`：1264 条全部通过。
- `npm run build`：全部检查与构建通过。

### HTML 兼容导出：修复子元素字号被二次缩放（2026-12-17）

**问题**
- 用户反馈兼容导出中加粗、行内代码、有序 / 无序列表等文字字号与正文不统一，页面字号忽大忽小。
- 实测导出文件：正文 `p` 出现 `16px` 与 `10.4px` 两种，`strong` 出现 `12.9 / 10.4 / 8.4px`，
  `li` 全为 `12.9px`，`td` 全为 `8.4px`。
- 根因：`flattenComputedStyles` 边遍历边写 `style`。父元素先被改成缩放后的 `16px`，
  子元素再读 `getComputedStyle` 时继承到的已经是缩放后的字号，又乘了一次缩放比例；
  嵌套越深字号越小（12.9 → 10.4 → 8.4）。
- 另外 Tailwind typography 给行内 `code` 设了 `0.875em`，在正文里会突然变小。

**实现**
- `src/lib/exportBody.ts`：
  - 改为两阶段：先把所有元素的 computed style 计算完并放进 `pending`，最后统一写回
    `style`，保证子元素读到的都是原始继承值；
  - 行内 `code`（不在 `pre` 内）改为跟随父元素缩放后的字号，与正文 / 标题一致；
  - 代码块 `pre code` 保留略小字号，但手机端下限 14px。
- 浏览器内重新验证：`p` / `strong` / `li` / `td` / 行内 `code` 均为 `16px`，
  `h1 28px` / `h2 22px`，代码块 `14px`。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1264 条全部通过。
- `npm run build`：全部检查与构建通过。

### HTML 导出：兼容模式更名与手机字号优化（2026-12-17）

**问题**
- 兼容导出在手机微信里正文 19.8px、H1 39.6px、H2 29.7px，标题与正文都偏大；
  兼容模式面向手机屏幕，不应沿用桌面预览的 20px 基准。
- 导出配置面板把第二个选项叫「微信兼容」，但兼容导出并不只针对微信，命名过窄。

**实现**
- `src/lib/exportBody.ts`：
  - 导出 `COMPAT_BASE_FONT_SIZE = 16`；`flattenComputedStyles` 按容器当前字号计算
    缩放比例（`16 / 容器字号`），把字号缩到 16px 基准；标题再按上限收敛：
    H1 28px / H2 22px / H3 19px / H4 17px / H5–H6 16px；
  - 行高、字距、内外边距按该元素实际缩放比例同步缩小，避免字小了间距仍很大。
- `src/App.tsx`：兼容导出的外层容器 `font-size` 改为 16px，不再使用桌面预览字号。
- 兼容模式内部值 `wechat` → `compat`：`settingsStore.htmlExportMode` 类型、默认值与
  存量迁移（旧 `wechat` 自动转为 `compat`）、`HtmlExportDialog`、`App.handleExport`
  同步调整。
- `src/i18n/*.ts`：16 种语言的 `htmlExport` 词条改为通用「兼容导出」文案，
  说明面向手机屏幕与微信等受限查看器。
- `changelog` / 发布说明同步更名与字号优化说明。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1264 条全部通过。
- `npm run build`：全部检查与构建通过。
- 浏览器内验证兼容导出：H1 28px / H2 22px / H3 19px / 正文 16px，行高与边距同步缩小。

### HTML 导出：新增微信兼容模式与导出配置面板（2026-12-17）

**问题**
- 微信本地文件预览器不执行 `<style>` 与 `<script>`：标准导出在微信里会变成黑白、
  字号退回默认、工具栏点击无反应；系统浏览器打开同一文件完全正常。
- 用户希望增加兼容方式，但不能只加一个空选项：需要先把「逐元素内联计算样式」
  的兼容导出真正做出来，再通过导出配置面板让用户选择。

**实现**
- 新增 `src/components/HtmlExportDialog.tsx`：导出 HTML 前先选「标准导出 / 微信兼容」，
  仿 DOCX 弹窗样式；选择写入 `settingsStore.htmlExportMode`（默认 `standard`，存量存档
  缺键时回落标准）。
- `src/lib/exportBody.ts`：新增 `compat` 选项与 `flattenComputedStyles()`：
  - 兼容模式先移除 `root/body` 的 `dark` 类固定亮色，渲染完成后恢复；
  - 遍历正文元素，用 `getComputedStyle` 把颜色、背景、字体、字号、行高、字重、对齐、
    内外边距、边框、圆角、列表样式、图片 `max-width`、表格 `border-collapse` 等
    解析成实色/像素值写入 `style=""`；跳过 SVG 子树；
  - 外部链接强制写入 `target="_blank"` / `rel="noopener noreferrer"`；
  - 返回离屏容器的实色 `palette`，供外壳、静态目录和回到顶部链接使用。
- `src/lib/exportHtml.ts`：
  - 新增 `compat` / `compatPalette` 输入与兼容版页面分支：不输出 `<style>`、不输出
    脚本、无浮动工具栏/搜索；正文前是纯 HTML `<details>` 静态目录，文末是
    `↑ 回到顶部` 锚点，全部内联样式；
  - 导出标记版本 `2 → 3`。
- `src/App.tsx`：工具栏点「导出 HTML」改为打开配置弹窗；`handleExport` 增加 HTML
  选项参数；导出模块（`exportBody` / `exportHtml`）改为按需动态导入，避免主包膨胀。
- `src/i18n/*.ts`：16 种语言补充 `htmlExport.*` 6 个词条。
- `tests/exportHtml.test.ts`：新增微信兼容模式断言（无脚本/无样式表、静态目录、
  回到顶部、版本号 3）。

**验证**
- `node --test tests/exportHtml.test.ts`：27 条通过。
- `npm test`：1264 条全部通过。
- `npx tsc --noEmit`：无错误。
- `npm run build`：全部检查与构建通过（主包 gzip 877 KB，回到 880 KB 预算内）。
- 浏览器内用离屏 iframe 验证兼容模式：无 `<script>` / `<style>`，正文、表格、目录、
  回到顶部均正常渲染；微信真机效果待用户用新导出的文件确认。

### HTML 导出：放大阅读工具栏、微信兼容与体积优化（2026-12-17）

**问题**
- 阅读工具栏按钮偏小，触屏上不易点中。
- 导出的 HTML 在微信里打开出现主题色丢失（黑白）、字体异常、工具栏点击无响应。
  排查发现：
  - `<html style>` 里带了自绘光标的 SVG data URL，把 `<meta charset="utf-8">`
    推到文件约 2.2 KB 处，超出浏览器预扫描的前 1024 字节；查看器可能按本地编码
    解码或忽略后续样式。
  - 无公式文档也总是注入 371 KB 的 KaTeX 样式（含 20 个内联 woff2 字体），
    使导出文件膨胀到 600 KB+；旧版导出约 534 KB，微信查看器对超大文件/样式更易失败。
  - 主题变量选择器是 `:root.theme-x`，一旦查看器清掉 `<html>` 的 class，主题色
    全部退回 `:root` 默认黑白；旧引擎不支持 `color-mix()` / `:where()` 等也会丢样式。
  - 导出脚本直接依赖 `Element.closest`、`classList.toggle(force)` 等新 API。

**实现**
- `src/styles/export-reader.css`：工具栏按钮基础 34→40px（A-/A+ 30→36px，图标 16→18px），
  移动端 36→44px（A-/A+ 40px）；补 `-webkit-backdrop-filter`、旧引擎 `font-size` /
  `min()` / `inset` 回退；移动端目录宽度改为 `86vw + max-width:320px`。
- `src/lib/exportHtml.ts`：
  - 新增 `filterExportRootStyle`：按顶层分号解析内联样式，剔除 `--cursor-*` 变量
    （含引号 / 括号内分号），保留字体、字号、行高、列宽等变量；`<meta charset>`
    回到文件前 1024 字节内。
  - 主题 CSS 的 `:root.theme-` 选择器导出时改为 `.theme-`，让 body / 正文容器上
    的主题类也能生效；新增 `@supports not (color: color-mix(...))` 令牌兜底。
  - 空的 `math` / `user` / `outline` 样式块不再输出空 `<style>`；`SCREEN_CSS`
    补 `width:auto` 与 `text-size-adjust:100% !important`。
- `src/App.tsx`：仅当导出正文含 KaTeX 节点（`class` 含 `katex`）时才注入 `katexCss`；
  普通文档导出体积从 600 KB+ 降到约 250 KB。
- `src/lib/exportHtmlScript.ts`：新增 `closestEl`（`matches` / `webkitMatchesSelector`
  + 向上遍历）、`requestAnimationFrame` 回退；`classList.toggle(force)` 改为
  `add/remove`，兼容旧版 X5 / WebView。
- `tests/exportHtml.test.ts`：新增根样式过滤 / charset 位置、主题选择器与 color-mix
  兜底、KaTeX 按需注入、工具栏尺寸与脚本兜底断言。

**验证**
- `node --test tests/exportHtml.test.ts`：26 条通过。
- `npm test`：1263 条全部通过。
- `npx tsc --noEmit`：无错误。
- `npm run build`：全部检查与构建通过。

### HTML 导出：工具栏 / 搜索框移动端适配与外部链接新窗口（2026-12-17）

**问题**
- 导出的 HTML 在小屏上，右下角阅读工具栏（搜索、A-/A+、明暗、回到顶部等）
  偏右且显示不全；搜索面板打开后也过宽，窄屏上超出可视区域。
- 正文中的外部链接没有 `target="_blank"`，点击后会直接把当前导出页导航走。

**实现**
- `src/styles/export-reader.css`：
  - `.export-readerbar` 改为 `left: 50%; right: auto; transform: translateX(-50%)`，
    桌面与移动端统一在底部居中浮于内容上；补 `max-width: calc(100vw - 24px)`
    与 `box-sizing: border-box`，移动端 `max-width: calc(100vw - 16px)`。
  - 移动端 `.export-search` 改为 `left: 50%; width: 92vw; max-width: 560px;`
    `transform: translateX(-50%)`，用百分比限制搜索框宽度；`.export-search-box`
    补 `min-width: 0`，基础搜索框补 `max-width` / `box-sizing`。
- `src/lib/exportHtmlScript.ts`：新增 `isExternalHref`（匹配 `http://`、`https://`、
  `//`），初始化时给所有外部 `<a>` 强制写入 `target="_blank"` 与
  `rel="noopener noreferrer"`；点击事件里再兜底 `window.open(..., '_blank',
  'noopener,noreferrer')`，覆盖页面内写死的 `target="_self"`。
- `tests/exportHtml.test.ts`：新增工具栏/搜索框 CSS 断言与外部链接脚本断言。

**验证**
- `node --test tests/exportHtml.test.ts`：23 条通过（新增 2 条）。
- `npm test`：1260 条全部通过。
- `npx tsc --noEmit`：无错误。
- `npm run build`：全部检查与构建通过。

### 修复源码 / 实时模式导出 HTML、PDF 正文空白（2026-12-17）

**问题**
- 用户在源码 / 实时模式导出 HTML，打开后只有外壳与工具栏，正文空白；查看源码可见
  `<div class="editor-content ..."></div>` 为空（导出的 607 KB 文件里只有样式和脚本）。
- 根因：`App.tsx` 的 `buildExportHtml` 与 PDF 分支直接读当前 `.editor-content` 的
  innerHTML，而 `PreviewPane` 只在 preview / split 模式下才渲染正文（`active=false`
  时把 `renderedChunks` 清空）。源码 / 实时模式下该节点存在但为空，导出因此拿到空串。
- 同样地，预览有 150 ms 防抖与分块空闲渲染，刚输入完就导出还可能拿到旧内容或半截正文；
  PDF 分支克隆同一个空节点，也会得到空白 PDF。

**实现**
- 新增 `src/lib/exportBody.ts`：`renderExportBody()` 在离屏容器里直接从 Markdown 源码
  走一遍与预览同源的流程 —— 插件 `extendMarkdownIt` / `postRender`、`postRenderCore`
  （公式与 Mermaid）、代码块 `withCodeLineNumbers`、`img-para` 标记、本地图片经
  `read_image_base64` 转 data URL（失败回退 alt 文本），并返回正文 HTML、大纲与纯文本。
- `App.tsx` 的 `buildExportHtml` 改为始终调用 `renderExportBody` 生成正文与大纲 /
  摘要，不再读预览 DOM；PDF 分支删除克隆预览节点与重渲染 Mermaid 的旧逻辑，统一走
  `buildExportHtml({ print: true })`（打印亮色 Mermaid 由既有 `prepareMermaidForExport` 处理）。
- HTML 与 PDF 导出不再受当前视图模式、预览防抖或分块渲染进度影响。

**验证**
- `npx tsc --noEmit`：无错误。
- `npm test`：1258 条全部通过。
- `npm run build`：版本 / i18n / 主题 / 文档 / 站点门禁与 Vite 构建全部通过。

### AI 助手改造：计划文档与 agent 循环骨架（2026-12-09）

**问题**
- 现有 AI 是「一次请求、一次往返」：`AIChatPanel.handleSend` 把系统提示、历史、
  当前文档全文拼成 `messages` 字符串，`ai_proxy.rs::ai_chat` POST 一次就结束。
- 模型看不到文档结构（只有一大段文本），不能查、不能改，只能输出一段话让用户
  手动「插入文档」。改一篇文章要靠用户逐段复制粘贴。
- 没有工具调用能力：`ChatMessage` 只有 `role + content:String`，请求体只有
  `{model, stream, messages}`，三家 `run_*` 都不认 `tools` / `tool_calls`。
- 同时缺少一份稳定的改造依据：每次讨论架构都要重新翻一遍代码。

**实现**
- 新增 `AGENT-PLAN.md`（30 KB）：目标与现状、5 条关键决策（循环在前端、句子级
  从第一天就在数据模型里、编辑是提议而非写入、只有一份传输实现、提示词只用
  英文）、目标架构图、8 个模块设计、8 个阶段（含逐项验收清单）、YiziMarkdown
  特有的 10 个坑、借鉴/不借鉴的清单、24 天工期表、进度表。
- 新增 `AGENTS.md`（5.3 KB）：给 AI 助手的常驻约定 —— 命令与门禁、`npm test`
  是显式文件列表、16 语言字符串、`docs/` 与 `src-tauri/docs/` 逐字节一致、
  两份 changelog 的分工、AI 相关文件索引。
- 新增 `src/agent/types.ts`：`AgentTurn`（user / assistant / toolCall /
  toolResult，`arguments` 保持未解析的 JSON 字符串）、`ToolSpec`、`ToolOutput`
  （`settled` / `settlesWithOthers` / `callArguments` / `refused`）、
  `StepResult`、`ToolRun`、`LoopEvent`，外加四个窄化类型。
- 新增 `src/agent/loop.ts`：循环本体，约 8.8 KB。
  - 乱码步整请求只重试一次（`\uFFFD` 与 `\\ufffd` 两种形式都认）。
  - 只读工具同一步内并发（上限 `MAX_CONCURRENT_TOOLS = 4`），写入串行；
    结果按调用顺序返回，与完成顺序无关。
  - `amending` 工具修正的参数回写进历史的 `ToolCall.arguments`，下一步模型
    读到的是修正值。
  - 结束判定用 `settled` 而不是「没有工具调用」：全部 settled 且模型写了
    文本才结束；单个调用带 `settlesWithOthers` 时不结束。
  - 剩 1–2 步时给该步最后一条 toolResult 追加提示，且只加在首次发送的那份，
    不动历史（保住 prompt cache）。
  - 中途插话、`cancelled()` 每步前检查、超步数返回 `OUT_OF_STEPS`。
- 新增 `tests/agentLoop.test.ts`：20 条，用脚本化模型和假工具驱动，不碰 DOM、
  Tauri 或任何供应商。
- `package.json` 的 `test` 显式列表加入该文件（78 → 79 个）。
- 版本号统一升至 0.5.0：`package.json` / `package-lock.json` / `Cargo.toml` /
  `Cargo.lock` / `tauri.conf.json` 五个来源；v0.4.7 小节保留原样。

**验证**
- `node --test tests/agentLoop.test.ts`：20 条通过。
- `npm test`：849 条全过（原 829 + 新 20）。
- `npx tsc --noEmit`：无错误。
- `node scripts/check-version.mjs`：三个来源版本一致（0.5.0）。
- `node scripts/check-docs.mjs`：18 个文件随版分发、根文档副本 3/3 一致。
- `node scripts/check-i18n.mjs --strict`：缺失 0 个键。

### AI 传输层改造：ai_chat → ai_step（2026-12-09）

**问题**
- `ai_chat` 的历史形状是 `ChatMessage { role, content: String }`，装不下工具调用
  （一条 assistant 消息可能同时有文本和多个 tool_calls，一条 tool 消息必须带
  `tool_call_id`），也装不下工具结果。
- 请求体只有 `{model, stream, messages}`，三家 `run_*` 都不认 `tools`，
  也没有任何地方解析 `tool_calls` / `tool_use` / `input_json_delta`。
- 完成事件 `yizi://ai-done` 只带 `full_text`，前端无法知道"这一步是要调工具还是
  已经答完"，更无法把工具结果送回去。
- 三份 `run_*` 各自内联拼消息、各自解析流，加一次工具调用要改三处，
  且都无法单测（都绑在 `AppHandle` 与网络流上）。

**实现**
- 新增 `src-tauri/src/ai_wire.rs`（约 620 行，纯函数、不碰网络与 Tauri）：
  - `AgentTurn` / `ToolSpec` / `StepResult`，与 `src/agent/types.ts` 一一对应，
    serde 用 `tag = "kind"` + camelCase，与前端类型完全对齐。
  - `openai_messages`：一步内的多个调用合进**一条** assistant 消息（供应商按消息
    分组，不按 id）；紧随结果之后的调用自动开新消息，保住步边界。
  - `anthropic_messages`：严格交替的角色，调用变 `tool_use` 块、结果变
    `tool_result` 块并按 id 配上；参数是对象而非字符串，解析失败退化为 `{}`；
    `refused` 映射到 `is_error`。
  - `openai_body` / `anthropic_body`：`tools` 为空时**不写该字段**
    （严格端点拒绝 `"tools": []`）；Anthropic 用 `input_schema` 而非 `parameters`。
  - `openai_deltas` / `anthropic_deltas` / `ollama_deltas`：把三种流统一成
    `Delta::{Text, Thinking, ToolStart, ToolArgs}`。
  - `CallAccumulator`：按 `index` 分桶累加参数片段，产出 `StepResult`；
    Ollama 不给 id 时补 `call_{index}`。
- `ai_proxy.rs`：
  - 新 `ai_step` 取代 `ai_chat`，请求体换成 `StepRequest { turns, tools, system }`；
    复用原有 `http_client` / `CANCEL_FLAGS` / SSE 边界与 `drain_utf8` / 鉴权与
    密钥策略 / base URL 解析，一行未动。
  - 三个 `run_*` 改为只负责 HTTP 与事件，解析全部交给 `ai_wire`；
    返回 `(StepResult, thinking)`。
  - 新增事件 `yizi://ai-tool-start`（index + call_id + name）、
    `yizi://ai-tool-args`（index + delta）、`yizi://ai-step-done`（带 `StepResult`）；
    `ai-chunk` / `ai-thinking` / `ai-error` 不变。
  - 删掉 `ChatMessage`、`DoneEvent`、`ChatRequest`。
- 前端：
  - 新增 `src/lib/aiTurns.ts`：`AIAgentTurn` / `AgentStepResult` / `AIToolSpec`
    与 `splitMessages`（多条 system 拼一条、空白丢弃）。放在独立模块是为了能被
    `node --test` 直接导入 —— `aiStream.ts` 引了 Tauri API，跑不了。
  - `src/lib/aiStream.ts` 重写：`startAIStep` 统一注册六个事件、按 index 归并
    工具调用草稿、超时兜底、取消与 `dispose`；`runTextCompletion` 是没有工具时
    的薄封装。
  - `AIChatPanel` 与 `InlineAIPanel` 改走 `runTextCompletion`，删掉各自手写的
    事件监听与 200 秒兜底；聊天面板的流句柄进 ref，关闭面板与卸载时释放。
- `main.rs`：`mod ai_wire;`、handler 换成 `ai_step`。

**验证**
- `cargo test ai_wire`：20 条通过（线格式、分组、流片段归并、工具名/入参、
  Ollama 整块与补 id、拒绝标记）。
- `cargo test`：218 条全过，6 条 ignored（需真实服务）。
- `cargo check`：无警告。
- `node --test tests/aiStream.test.ts`：5 条通过。
- `npm test`：854 条全过（849 + 5）。
- `npx tsc --noEmit`：无错误。
- `npm run build`：全部门禁通过，首屏 2983.9 KB / 1087.1 KB gzip，在预算内。
- 内联 AI 与聊天面板行为未变：两者都传 `tools: []`，后端走同一条普通补全路径。

### 实机验证 ai_step：修掉一个真 bug，确认工具调用与并行归并（2026-12-09）

**问题**
- 阶段 1 只有单元测试，覆盖的是「给定这样的流，解析出什么」。真实供应商的流
  是否真如假设（尤其并行 `tool_calls` 的分片方式），单测回答不了。
- 顺带发现环境里没有 AI 相关的环境变量，但应用钥匙串里存着 key —— 可以真打。

**实现**
- `ai_proxy.rs` 抽出 `StepSink` trait（`text` / `thinking` / `tool_start` /
  `tool_args`），`run_*` 不再绑 `AppHandle`：生产环境用 `AppSink` 发 Tauri
  事件，实机测试用 `PrintSink` 只打印。这也让三个 `run_*` 从
  「HTTP + 事件 + AppHandle」变成「HTTP + 事件接口」。
- 抽出 `prepare()`（自定义服务的 base URL/模型校验、密钥策略）与
  `format_of()`，`ai_step` 与实机测试共用同一套规则。
- 抽出 `list_models_inner()`，让 `ai_list_models` 与本地诊断共用。
- 新增三个默认 `#[ignore]` 的测试模块：
  - `ai_live_tests`：单工具调用、两个并行调用；
  - `ai_model_list`：拉模型列表确认模型名；
  - `ai_key_slots`：打印钥匙串各槽位的 key 前缀（判断某个槽位里存的是谁）。

**修掉的 bug**
- `wire_format` 只把 `custom` 映射成 `openai`，其余 provider 名**原样当格式
  返回**。前端一旦漏传 `api_format`，就会得到 `unknown api_format: deepseek`。
  实机测试第一次跑就是 5 家里 4 家都这样失败的。
  事实是只有 Anthropic 与 Ollama 用别家协议，其余一律 Chat Completions ——
  改成只挑出那两家。`ai_list_models` 与 `ai_verify_key` 共用它，一处修三处受益。

**实机结果**

环境：钥匙串里有 6 个槽位，其中 `openai` 里存的是 LongCat 的 key（前缀
`ak_2Ul7Q…`，与 `longcat` 槽位完全相同），`anthropic` / `siliconflow` /
`glm` / `qwen` / `kimi` 未设置。

| provider | 模型 | 单工具 | 并行两工具 | 备注 |
| --- | --- | --- | --- | --- |
| mimo | mimo-v2.6-flash | ✅ | ✅ | 参数 `{"heading": "Introduction"}` 合法 |
| longcat | LongCat-2.5 | ✅ | ✅ | 同上 |
| deepseek | deepseek-v4-pro | — | — | 402 Insufficient Balance |
| openrouter | deepseek/deepseek-v4-pro | — | — | 429 额度校验超时 |
| volcengine | doubao-seed-2.1-pro | — | — | 401 key 未激活 |

并行调用两家的 `tool-start` 分别落在 `#0` 与 `#1`，参数片段交错到达后
各自拼成独立合法的 JSON —— 这是 `index` 归并最容易写错的地方，实测通过。

**验证**
- `cargo test`：218 条全过，10 条 ignored（三条诊断测试 + 原有 7 条）。
- `cargo check` / `cargo check --tests`：无警告。
- 实机：`YIZI_LIVE_PROVIDERS=mimo,longcat cargo test ai_live_tests -- --ignored --nocapture --test-threads=1`

### 阶段 2：块模型与句子切分（2026-12-09）

**问题**
- 模型改文档只能「给一段话让你复制」，因为它拿到的是一整段纯文本，没有
  任何可引用的位置。要让它精确改一句话，先得给文档一个稳定的坐标系。
- 用文本搜索定位不安全：同一句话可能出现多次，改到哪一处无法预知。
- 用行号或偏移同样不行：用户一打字就全错位。

**实现**
- `src/agent/document/blocks.ts`：块与 ID
  - ID 是块 Markdown 的 FNV-1a 哈希，4 位 base-36；同样内容第二次起加
    `-2`、`-3`。**内容哈希而非位置**：用户改过这段，旧 ID 就找不到块，
    模型会收到明确错误，而不是静默改到别处。
  - `frontMatterEnd()` 认出开头的 front matter（`---` 或 `...` 收尾），
    切块时排除 —— 它是配置不是正文。
  - `blocksFromMarkdown()` 兜底：按空行切段，围栏代码块里的空行不切。
    lezer 在用户打字到一半时可能给不出完整树，这条路必须存在且永不抛异常。
  - `parseUnitId()` 认模型可能写的几种形状（`k3f9` / `#k3f9` / `[#k3f9]` / `k3f9.2`）。
  - `runOf()` 给连续块范围，拒绝倒序与不存在的块。
- `src/agent/document/units.ts`：句子切分
  - 只有 `paragraph` 切句子；标题、列表、表格、代码、图片整体算一个单位。
  - 用 `Intl.Segmenter`（UAX #29），
    没有时退化为正则（老 WebKitGTK）。
  - `INLINE` 正则保护行内 Markdown：代码片段、公式、链接目标、自动链接、
    裸地址里的句点不算句号。
  - 纯空白的片段归前一句，切点落在行内 Markdown 里的也归前一句。
- `src/agent/document/compose.ts`：句子级编辑的核心
  - **没被任何操作命名的单位，一个字节都不动** —— 这是整个设计的立身之本。
  - 两条操作命中同一单位、越界、倒序，都抛 `ComposeError` 并给出可读原因。
  - 识别「只加了前缀 / 只加了后缀」：产出 `same` + 一小段 `change`，
    用户看到「多了半句」而不是「整句被换掉」。
  - 跨多单位的改动带上 `parts`，供前端逐个定位，不必再切一次句子。
  - `applyTake()` 逐条取舍；`changeCount()` 给审阅 UI 数行数。
- `src/agent/document/annotate.ts`：发给模型的文本
  - 块的**第一句用块 ID**，第二句起用 `块ID.n`。做法是「在每句起点插入
    标记，其余字节原样流过」，不切片不拼接，所以不可能吃掉正文。
  - `documentForModel()` 说明这是全文还是第几块到第几块 —— 不说明的话，
    模型会以为文档就到这里。
- `src/agent/document/edit-actions.ts`：动作表（`replace` / `insert_before` /
  `insert_after` / `delete` / `append` / `insert_at_cursor`），
  每条标注是否需要位置、是否需要新内容。

**两处为兼容现有构建做的让步**
- `tsconfig` 是 `lib: ES2020`，没有 `Intl.Segmenter` 与 `Array.prototype.at`
  的类型。没有为此改构建配置，而是在 `units.ts` 里本地声明了用到的接口。
- `node --test` 不做路径推断，`.ts` 之间的相对 import 必须带 `.ts` 扩展名。

**验证**
- `node --test tests/agentBlocks.test.ts`：26 条通过。
- `node --test tests/agentUnits.test.ts`：15 条通过，含两条最关键的性质：
  各单位拼起来**逐字节等于原文**（覆盖 15 个真实 Markdown 样本、8 种块类型）；
  范围连续、无缝隙无重叠、覆盖到结尾。
- `node --test tests/agentCompose.test.ts`：26 条通过。
- `node --test tests/agentAnnotate.test.ts`：12 条通过，含「去掉 ID 标记后
  等于原文」。
- `npm test`：933 条全过（854 + 79 新增）。
- `npx tsc --noEmit`：无错误。
- 兜底路径真的被测到：`forgetSegmenter()` 让测试能模拟「老引擎没有
  `Intl.Segmenter`」，否则模块缓存会让兜底形同虚设却测不出来 —— 这是写测试
  时发现并修掉的一个测试有效性缺陷。

### 阶段 3：三个工具，第一次打通「模型 → 文档」（2026-12-09）

**问题**
- 前两阶段分别做出了「能调工具的传输层」和「能精确描述的文档模型」，
  但两者还没接上：模型没有可以调用的工具，`propose_edit` 也只是纸面约定。
- 工具报错必须对模型是可执行的 —— 它看到「块 ID 不存在」才会重新读文档；
  看到「出错了」只会重复同一个错误。

**实现**
- `src/agent/tools/context.ts`：工具工作的那份文档
  - `placeDocument()` 把块用空行连成一份文本，块记住自己在里面的范围。
    **模型看到什么、我们校验什么、最后由谁落地，是同一份文本** ——
    不用去猜编辑器里两个块之间到底是几个空行。
  - `runUnits()` 给一段连续块的所有单位，非末块的最后一句一直延伸到
    下一块起点，把空行也包进来，所以单位拼起来等于整段。
  - `locateInRun()` 把块 ID / 句子 ID 解析成单位下标范围。
- `src/agent/tools/document.ts`：
  - `read_document`：按标题（含子节）或行范围读，返回带块 ID 的原文；
    超过 400 单位就截断并说明。标题不存在时列出全部标题，
    多个匹配时要求给更多字 —— 都让模型下一步能纠正。
  - `search_document`：给出 `line:col [#id] 摘录`，句子 ID 也算出来，
    模型可以搜索完直接改那一句。
- `src/agent/tools/edit.ts`：`propose_edit`
  - 句子级：`{block, sentences: [{id, text}]}` —— 只发改了的句子。
  - 块级：`{block, text}`；跨块用 `last_block`。
  - `insert_before` / `insert_after`：**用句子 ID 时拼进同一句，
    用块 ID 时另起一段** —— 两者语义不同，模型也确实这么用。
  - 提议账本：同一回复里覆盖同一段两次，第二条被拒（只有一条能落地）。
  - 一条坏就整批不落地：模型是原子地表达一组改动，落一半更糟。
  - 拒绝项：动作不认识（列出可用动作）、缺 `text`、缺 `block`、
    正文里带 `[#id]`、句子序号越界（说明这块有几句）、`sentences` 配非
    `replace`、内容没变、`last_block` 在 `block` 之前、动到图片。
  - 成功的输出里带改动大小（中文字符数 / 英文词数），并明确要求
    「这是你的提议，别再发一遍」—— 否则模型会重复提议同一段。
- `src/agent/tools/index.ts`：注册表
  - 一张表定三件事：给模型的 schema、执行分发、循环里的并发策略。
  - `ask` 模式不给 `propose_edit`；调了也拒绝并说明原因。

**实机验证**
- 新增 `scripts/agent-live.mjs`：真模型 + 真工具 + 真循环，跑一篇周报。
- MiMo（mimo-v2.6-flash）自己走完了完整链路：
  1. `search_document("本周进展")` → 定位到块 `ao5q`
  2. `read_document(heading: "本周进展")` → 读到段落 `ft4v`
  3. `propose_edit` 把 63 字压成 15 字，`reason` 写「删去『进展顺利』
     『配合变好』等空话，只保留可核查的事实」
  4. 回复说明改了什么，没有复述全文

**实机发现并修掉的一个真 bug**
- `propose_edit` 的 schema 里，`required: ['edits']` 因缩进算错落进了
  `properties` 里，而不是与它同级。真实的 MiMo 接口直接回 400
  「Invalid request parameters」，**而 47 条单元测试全绿** ——
  结构错了也能测过。
- 修完后补了 4 条结构性断言：`required` 不能出现在 `properties` 里、
  每个 required 都指向真有的字段、嵌套层的 required 也在自己那层。
- 把 schema 改成「分段拼装 + 命名变量」而不是一个巨大字面量，缩进不再
  决定语义。

**验证**
- `node --test tests/agentTools.test.ts`：47 条通过。
- `npm test`：980 条全过（933 + 47 新增）。
- `cargo test`：218 条全过。
- `npx tsc --noEmit`：无错误。
- 实机：`YIZI_LIVE_KEY=… node --experimental-transform-types scripts/agent-live.mjs mimo`

### 阶段 4：提议管线，改文档要用户点头（2026-12-09）

**问题**
- 阶段 3 里 `propose_edit` 只产出 `Proposal` 对象，无人渲染、无人落地 ——
  模型算得再准，用户也看不见、点不了。
- 现有 `cm-inline-diff.ts` 是「只读预览 + 单独一个按钮」，没有「接受 / 拒绝」
  的概念，也没有「文档在提议之后变了怎么办」。

**实现**
- `src/agent/review/pending-edit.ts`：一个 `StateField` 管全部待决定提议
  - 卡片位置从提议的原文在文档里**重新定位**（`pendingFrom`）：先按提议的
    提示位置对齐，对不上再全文找唯一一处，多处出现就不显示 ——
    宁可不显示，也不改错地方。
  - 文档一变，范围跟着 `mapPos` 移动，同时**再对一次原文**；对不上标
    `invalid` 并说明原因，**不静默删掉**，让用户看见为什么失效。
  - 起点取靠右（`1`）、终点也靠右：在起点处插入的文字算在提议之前，
    范围整体后移；原先取反了，好好的提议被误判成失效。
- `src/agent/review/decorations.ts`：卡片
  - 画在段落**末尾之外**，不覆盖正文 —— 用户始终看得见文档。
  - live 模式里代码块、表格、mermaid 已经各自是 widget，卡片挂在块外，
    不跟它们抢同一个位置。
  - 一处改动时不给逐句开关（整体接受就是接受它）；多句时才显示 ✓/✗。
  - 同一位置只能有一个块级 widget（CodeMirror 会去重），所以同一位置的
    提议合成一张卡。
- `src/agent/review/actions.ts`：接受是一个 transaction —— `Ctrl+Z`
  能整体退回，不会退回一半。落地前最后比对一次原文。
- `src/agent/review/extension.ts`：把状态、装饰与动作绑成一个扩展，
  卡片事件由它转给 `acceptEdit` / `rejectEdit` / `decideEdit`。
- `src/agent/review/pending.css`：卡片样式，跟主题变量走
  （`--editor-border` / `--editor-surface` / `--accent`）。
- `Editor.tsx`：挂上扩展与样式，创建 view 时 `trackPendingView(view)`。

**实机验证**
- 在浏览器里把 widget 的 `toDOM()` 真的渲染出来：理由、两行对照
  （原文划掉 + 新文并列）、两个逐句开关、Accept / Reject 按钮全在，
  样式与当前主题协调。
- `npm run build` 通过，首屏从 2983.9 KB 涨到 2991.0 KB（+7 KB），在预算内。

**过程中修掉的四个问题**
1. **`mapPos` 的关联方向反了。** 起点用 `-1`（靠左）时，在起点前插入的
   文字不算进来，切片就少字符 → 提议被误判失效。改成靠右。
2. **`between` 的回调语义反直觉。** 返回 `true` 是继续遍历、`false` 是停止。
   我按直觉写反了，测试里永远只数到第一个装饰 —— 测试本身一直在假绿。
3. **同一位置的块级 widget 会被去重。** 三条落在同一处的提议只画出一个。
   改成按位置分组、一张卡里渲染多条。
4. **测试用的样本让前后缀识别介入。** 「第二句。」→「换掉的第二句。」被
   识别成「只加前缀」，卡片上显示的 before 是空的 —— 那是**正确行为**，
   是我的测试期望写错，改用毫无共性的新文本。

**验证**
- `node --test tests/agentPending.test.ts`：18 条通过。
- `node --test tests/agentPendingCard.test.ts`：10 条通过。
- `npm test`：1008 条全过（980 + 28 新增）。
- `npx tsc --noEmit`：无错误。
- `npm run build`：全部门禁通过，首屏 2991.0 KB / 1089.1 KB gzip。

### 阶段 5：接进界面，agent 真正能用（2026-12-09）

**问题**
- 前四阶段把每一块都做好了，但**没有一条路把它们串起来**：
  `AIChatPanel` 仍然走老的一次性补全，既不调工具，也不产出提议。
- 系统提示词散在面板的字符串拼接里，没有「哪个模式能改文档」的概念。
- 模型不知道自己看到的是 Markdown 源码还是渲染结果 —— 而这两件事
  在提示词里说反了会直接给出错的措辞。

**实现**
- `src/agent/prompt.ts`：系统提示词
  - 三段：`ROLE`（是什么、用户看得见 Markdown 源码）、`TOOL_RULES`
    （怎么用工具，只在编辑模式）、`REPLY_RULES`（怎么说话）。
  - `intentRules(canEdit)` 按能力改措辞：问答模式里**不出现 `propose_edit`
    这个名字** —— 提一个它没有的工具，只会让模型去调它。
  - 文档那一段用 `documentForModel`：带块 ID 的全文，空文档时说它是空的。
  - 界面语言进提示词：文档用文档的语言写，回复用用户提问的语言。
- `src/agent/chat.ts`：`runChat` —— 唯一把循环、工具、传输与提议串起来的地方
  - 一次请求 = `runAgentLoop` + `startAIStep`；每步一次 HTTP。
  - 工具产出的提议在 `executeTool` 之后**立刻**定位成待决定项并发
    `proposal` 事件 —— 不等整个请求结束，用户能看着它陆续出现。
  - 取消要同时停掉循环与底层的流（`inflight` 句柄），否则监听与计时器
    留到 200 秒超时。
- `src/agent/panel-helpers.ts`：面板要的几个纯函数
  - `appendToReply` / `appendThinking`：只动最后一条助手消息。
  - `finishReply` / `finishError`：收尾；`cancelled` 不算错误（留空、不标红）。
  - `toolLabel`：`read_document` → 「Reading the document…」——
    用户不该看到代码里的标识符。
- `src/agent/locale.ts`：从 `documentElement.lang` 读界面语言。
- `AIChatPanel`：`handleSend` 分两条路
  - 有编辑器 → `runChat`，模式 `edit`，用户的系统提示与技能提示一起进 system。
  - 没有编辑器（首页、预览模式）→ 老的纯文本补全，不改文档，只回答。
  - 工具运行时显示一行「Reading the document…」，用完消失。
- `Editor.tsx`：`EditorRef` 加 `documentContext()` 与 `showProposals()`；
  `EditorRef` 是面板拿到「带块 ID 的文档」的唯一途径。

**过程中修掉的问题**
1. **`AIChatPanel` 被我的批量替换改坏了。** 用行号切片替换时把 `handleSend`
   之后的代码也吞了，还多了一个 `}`。`git checkout` 恢复后改用
   「按括号平衡找到真正的结尾」再替换。
2. **`ChatHandle` 与 `AIStepHandle` 不兼容。** 面板的 ref 改用一个最小
   结构类型 `{ cancel, dispose }`，两种句柄都能放。
3. **问答模式里提到了 `propose_edit`。** `INTENT_RULES` 写成常量，两种模式
   共用；改成按 `canEdit` 生成措辞的 `intentRules()`。

**验证**
- `node --test tests/agentChat.test.ts`：15 条通过。
- `npm test`：1023 条全过（1008 + 15）。
- `npx tsc --noEmit`：无错误。

### 真机验收：完整闭环第一次跑通（2026-12-09）

**做了什么**
- 在 `npm run tauri:dev` 起的真应用里，用 mimo 走了一遍完整链路：
  新建文件 → 输入一段周报 → 让 AI「写得更简洁一些，去掉空话」。
- 观察到的顺序：`Reading the document…` → 回复 → 文档里出现提议卡片。
- 卡片位置正确（在对应段落之后，不覆盖正文）。

**用户确认的四条**
- 卡片出现了，位置对。
- 点 Accept 后文档被正确修改。
- `Ctrl+Z` 能退回。
- 全程没有报错。

**意味着什么**
- 阶段 0–5 的每一块真的接上了：循环 → 传输 → 工具 → 文档模型 →
  提议管线 → 界面。此前每一步都只有单元测试或局部验证。
- 「模型说改、文档就改」这条路第一次成为可用功能，而不是纸面设计。

### 阶段 6：逐句取舍的验收与两处补漏（2026-12-09）

**说明**
- 逐句 ✓/✗ 开关在阶段 4 就一起做了（多句改动显示、单句不显示），
  所以这一阶段不是「从整块放开到逐句」，而是**验收与补漏**。

**补漏一：逐句全拒绝后点接受，会写一次空操作**
- `decideAccept()` 现在把三种「没什么可写」都判为 `reject`：逐句全拒绝、
  原文本来等于新文、新文与原文逐字节相同。
- 写一次「原文替换成原文」会多出一步撤销，用户按 `Ctrl+Z` 看不出
  发生了什么 —— 这个坑在模型「回一句和原文一样的话」时就会踩到。

**补漏二：文档变了时那条兜底什么都不做**
- `acceptEdit` 里「文档已变」的分支原来发的是 `update` 加空数组，
  而 `update` 的语义是「按 callId 替换」，空数组等于不替换 ——
  卡片会留在原地，用户可以点一个必然失败的东西。
- 改成 `remove`：对不上就把卡片收掉。

**补漏三：切换文档后提议会飘到新文档里**
- 编辑器的 view 只创建一次，切 tab 是「整篇替换内容」。提议属于上一份
  文档，替换后它的 `expected` 对不上，会显示成「已失效」挂在新文档上。
- 在换内容的那次 transaction 里一起 `clear`，不多出一步撤销。

**把判断抽成纯函数**
- `decideAccept(edit, take)` → `{kind:'write', text}` 或 `{kind:'reject'}`。
  不需要 DOM，所以边界情况都能单测；`acceptEdit` 只剩「再校验一次 +
  发一个 transaction」两件副作用。

**验收**

- [x] 五句里改三句 → 两处原样保留 + 三处对照
- [x] 只接受中间那一句 → 文档里只有那 1 句变
- [x] 只接受首尾两处
- [x] 逐句全拒绝 → 不写文档（不产生空操作）
- [x] 取舍数组短于改动数 → 缺的按采纳算
- [x] 未改动的句子里的 `**粗体**`、内联代码、公式逐字节保留
- [x] 列表 / 表格 / 代码块整体算一个单位，不被逐句拆开
- [x] 跨多单位改动带 `parts`，供前端逐个定位

**验证**
- `node --test tests/agentSentenceReview.test.ts`：13 条通过。
- `npm test`：1047 条全过（1034 + 13）。
- `npx tsc --noEmit`：无错误。

### 计划外但紧急：上下文预算（2026-12-09）

**为什么插在阶段 7 之前**
- `documentSection()` 把**整篇文档**塞进系统提示词，没有任何上限。
  实测一份 20 万字的文档是 976,178 个单位（约 24 万 token）——
  任何模型都会直接拒收；就算不拒，每条消息重发一遍全文，账单和延迟
  都失控。这不是打磨项，是真实文档一用就坏。

**实现 `src/agent/room.ts`**
- `unitsOf(text)`：字符数，CJK 每个算 3（约 3/4 个 token）。
  比数 token 省事，且对中日文准确。
- `windowFor(model)`：按模型名**前缀**估窗口，一张表。认不出的按
  `UNKNOWN_WINDOW = 32_768` 算 —— 算小了只是多读几次，算大了直接失败。
- `roomOfWindow(tokens)`：文档占 1/4、历史占 1/2，剩下留给提示、工具与
  回答；再加硬上限（文档 12 万、历史 15 万单位），因为再大只是更贵更慢。
- `fitDocument(document, budget, focus?)`：超预算时**以光标所在的块为中心**
  取窗口，而不是从开头取 —— 长文档里用户多半正在看某一节。
  附带两侧的标题提纲（最多 40 条，小说有几百个标题时提纲本身也会撑爆）。
- `fitHistory(history, budget)`：丢掉最早的，保留最近的；起点对齐到
  `user`，不让对话从半句答复开始。连最后一条都放不下时全丢掉 ——
  留着它就是把预算撑爆，比「模型看不到这段历史」糟得多。

**接线**
- `DocContext.focusBlock`：编辑器把光标所在的块一起交出去。
- `buildSystemPrompt(mode, document, uiLanguage, budget)`：文档段按预算裁。
- `chat.ts`：按模型算窗口，裁文档与历史；历史被裁时发 `forgot` 事件
  告诉界面。

**实测**
| 文档 | 文档单位 | 无光标 | 光标在后段 |
| --- | --- | --- | --- |
| 20 万字 | 976,178 | 提示词 125,233 单位（含开头，不含末尾） | 提示词 126,007 单位（含光标附近，不含开头） |

24 万 token 压到约 3.1 万 token，且光标那一段一定在里面。

**过程中修掉的一个 bug**
- `fitHistory` 在「最后一条就超预算」时什么都不裁 —— `keep` 停在
  `length`，于是整段照发，等于没设预算。加 `kept` 计数，一条都放不下
  时返回空。
- `documentForModel` 的 `shownFrom/shownTo` 一度被我改成「只是标签」，
  与它原本「要切片」的语义冲突，阶段 2 的测试立刻抓到。改回一致。

**验证**
- `node --test tests/agentRoom.test.ts`：18 条通过。
- `npm test`：1070 条全过（1047 + 18 + 5）。
- `npx tsc --noEmit`：无错误。
- `npm run build`：全部门禁通过，首屏 3002.7 KB（+11.7 KB）在预算内。

### 两处用户会立刻感觉到的缺口（2026-12-09）

**① 预览模式下看不见提议**
- `preview` 模式没有 CodeMirror，卡片无处可画。提议照样产生了，用户却
  什么也看不到 —— 只能以为 AI 没反应。
- 现在提议到达时若在预览模式，弹一条提示：「有修改等你确认 —— 切到
  「源码」或「实时」模式查看」。16 个语言都写了。

**② 长编辑时界面像卡住了**
- 原来整步只有一行「准备修改…」。模型写一段两千字的改写时，那行字
  会挂三十秒以上，看着像卡死。
- 现在把工具参数流的字节数报出来：「准备修改… (2,140 characters)」。
  数据本来就有（`startAIStep` 的 `onToolArgs`），只是没转给界面。
- 只对 `propose_edit` 报进度：`read_document` 的参数就几个字，
  报了反而吵。

**实现**
- `StepTransport` 的回调加上 `onToolStart` / `onToolArgs`；
  `oneStep` 按 index 记工具名与已收长度，对 `propose_edit` 发
  `toolProgress` 事件。
- 面板把进度拼进那行提示；预览模式的提示走 `showToast`。

**验证**
- `node --test tests/agentRunChat.test.ts`：11 条通过（新增 2 条：
  按段累加字符数、读文档不报进度）。
- `npm test`：1072 条全过。
- `npx tsc --noEmit` / `check-i18n --strict` / `npm run build`：全部通过。

### 「引用当前文档」改成两种模式（2026-12-09）

**问题**
- 阶段 5 把 AI 接到 agent 后，`useDoc`（「引用当前文档」复选框）失效了：
  agent 要改文档就必须拿到文档，所以勾不勾它，文档都会发过去。
  它成了一个不起作用的复选框。
- 而且「引不引用文档」在 agent 时代已经不是主要选择了 —— 真正的选择是
  **能不能改**。

**实现**
- 设置项 `aiAgentMode: 'ask' | 'edit'`（默认 `edit`）取代 `aiAllowEdits`，
  与 `AgentMode` 一一对应，会被记住。
- 输入区下方那个复选框换成两格的分段控件：**只读** / **修改**，
  各有悬停说明。
- `ask` = 能读、能答，但工具清单里没有 `propose_edit`；
  `edit` = 可以提议改动。
- 预览模式没有 CodeMirror，提议无处可画 —— 那里强制 `ask`。

**顺带简化**
- 删掉 `useDoc` / `prevUseDocRef` 与「选技能自动勾选文档」那套逻辑：
  文档现在总是带上，没有「不引用」这个状态了。
- `App` 的 `getDocument` 在编辑器不在时用标签页内容建一份 `DocContext` ——
  预览模式也能正常问答（只是不能改）。

**i18n**
- `ai.useCurrentDoc` 换成 `ai.modeLabel` / `modeAsk` / `modeEdit` /
  `modeAskHint` / `modeEditHint`，16 个语言都写了。

**过程中修掉的一个问题**
- 第一版 i18n 脚本按字符串位置插入，把五个键插进了 `dialog` 命名空间
  （`check-i18n` 立刻报「用到但未定义」）。改成按行定位 `  ai: {` 到
  它对应的 `  },`，并清掉删键时留下的空行。

**验证**
- `npm test`：1072 条全过。
- `npx tsc --noEmit` / `check-i18n --strict` / `npm run build`：全部通过。

### 「按钮不动、没卡片」的真相与可见性修复（2026-12-09）

**用户报告**
- 发了修改文档的请求，思考完了，「停止」按钮一直不变，正文里也没有卡片。

**我第一反应是错的**
- 我先猜是取消逻辑没报收尾（那确实修过），但日志里没有 Rust 错误，
  说明请求根本没失败。

**用一个实机脚本找到了真相**
- 新写 `scripts/agent-live-chat.mjs`：真模型 + 真工具 + 真提议管线，
  用 fetch 当传输层，不经过 Tauri。每一步、每个工具结果、每条提议都打出来。
- 跑出来是这样（合计约 15 秒、三步）：

```
step → thinking×N → toolStart: propose_edit → toolProgress … → toolResult（被拒绝）
     → step → thinking×N → toolStart → toolProgress → toolResult → proposal
     → step → text… → done
```

- 被拒绝的原因是模型自己发了**两条 `sentences` 指向同一句**，
  `compose` 拒绝，模型改成整块替换后重试成功。
- 所以「按钮不动、没卡片」不是坏，是**正在重试**，而界面一个字都没说。

**修复**
- 新增两个事件：`step`（第几步/共几步）与 `refused`（一次工具被拒）。
- 面板把两个并排显示：「第 2/12 步 · 一次修改没通过检查，正在重试」。
- 第一次的步数不显示（单步请求不该冒出「第 1/12 步」）。
- 加整体时限 10 分钟：12 步 × 单步 200 秒上限加起来是 40 分钟，
  那对用户等于卡死。到点收尾并报 `timeout`。

**顺带修掉一个真 bug**
- 拒绝理由是 `Not applied: Not applied: two items name the same sentence.`
  —— `ComposeError` 自带前缀，工具层又加了一遍。改成 `ComposeError`
  只带裸原因，前缀统一在调用方加。

**验证**
- `node --test tests/agentRunChat.test.ts`：13 条通过（新增 2 条：
  多步会报步数、拒绝理由不重复前缀）。
- `npm test`：1074 条全过。
- `npx tsc --noEmit` / `check-i18n --strict` / `npm run build`：全部通过。
- 实机脚本复跑，事件序列与预期一致。

### 用户报「点停止不动、没卡片」：真相与可见性（2026-12-09）

**用户报告**
- 发了一个修改文档的请求，思考完了，「停止」按钮一直不变，正文里也没有卡片。

**我第一反应猜错了**
- 我先怀疑是取消逻辑没报收尾（那个确实修过），但日志里没有 Rust 错误，
  说明请求根本没失败。
- 写了个实机脚本才看清：**请求正在重试**，而界面一个字都没说。

**`scripts/agent-live-chat.mjs`：真模型 + 真工具 + 真提议管线**
- 用 fetch 当传输层，不经过 Tauri，每一步、每个工具结果、每条提议都打出来。
- 实测输出（约 15 秒、三步）：

```
step → thinking×N → toolStart: propose_edit → toolProgress … → toolResult（被拒绝）
     → step → thinking×N → toolStart → toolProgress → toolResult → proposal
     → step → text… → done
```

- 被拒的原因：模型在**一次** `propose_edit` 里发了两条 `sentences`
  指向同一句 —— `compose` 拒绝，模型改成整块替换后重试成功。
- 所以「按钮不动、没卡片」不是坏，是**正在重试**。

**修复**
- 新事件 `step`（第几步/共几步）与 `refused`（一次工具被拒）。
- 面板并排显示：「第 2/12 步 · 一次修改没通过检查，正在重试」。
  第一步不显示步数 —— 单步请求不该冒出「第 1/12 步」。
- 加整体时限 10 分钟：12 步 × 单步 200 秒上限 = 40 分钟，那对用户等于卡死。

**顺带修掉一个真 bug**
- 拒绝理由是 `Not applied: Not applied: two items name the same sentence.`
  —— `ComposeError` 自带前缀，工具层又加一遍。改成 `ComposeError`
  只带裸原因，前缀统一在调用方加。

**验证**
- `node --test tests/agentRunChat.test.ts`：13 条（新增 2 条：多步报步数、
  拒绝理由不重复前缀）。
- `npm test`：1074 条全过；`tsc` / `check-i18n --strict` / `build` 全通过。
- 实机脚本复跑，事件序列与预期一致。

### 执行轨迹改成通用 agent 的样子（2026-12-09）

**用户的要求**
- 之前是「一大块深度思考 + 一行状态」。通用 agent 不是这样：每一步交代
  自己在干什么，点开才是思考与工具细节。

**实现**
- `src/agent/panel-steps.ts`：一条回复的轨迹状态机
  - `ChatStep` = 第几步、思考、工具列表、是否已提议
  - `applyChatEvent(messages, event)` 是**唯一入口**：之前十几个 setState
    散在 switch 里，现在一个纯函数，能单测
  - `stepActivity(step)` 给出「此刻在做什么」：起始 / 思考 / 用工具 /
    重试 / 已提议
- `src/components/AgentTrace.tsx`：一行一歩，`<details>` 点开展开
  - 标题：`{第 2 步} {读取文档}`；跑着的最后一步默认展开、带呼吸点
  - 展开后：思考（可滚动）+ 每个工具的参数长度与结果（等宽小字）
  - 被拒绝的工具标红并显示原因 —— 这正是「12 步没落盘」要看到的东西
- 面板不再有 `toolNote` / `stepNote` / `m.thinking`，全部走轨迹。

**过程中修掉的两个真 bug**
1. **工具结果绑错了工具。** `bindResult` 原来一律绑「最后一个还没结果的」，
   同一步两个工具时第一个的结果会绑到第二个上。改成按名字配对、取第一个
   还没有结果的（同名并行调用按顺序）。
2. **整块发工具调用的供应商轨迹里没有工具。** 原来只靠流式 `onToolStart`；
   改成：一步结束时如果一个工具都没流式报过，就从完整结果补报。

**i18n**
- 12 个新键（步数、五种状态、工具名四个、字符数、被拒绝），16 个语言；
  删掉被取代的 `stepProgress` / `retrying`。

**验证**
- `node --test tests/agentTrace.test.ts`：16 条通过（状态机、工具绑定、
  提议归属、标题）。
- `npm test`：1090 条全过。
- `npx tsc --noEmit` / `check-i18n --strict` / `npm run build`：全部通过。

### 「12 步全废」的根因：账本没回滚（2026-12-09）

**用户的轨迹暴露了真相**
```
Edit 5 of 5: Not applied: an edit you already proposed in this reply covers
this passage, and overlapping proposals can't both be applied.
```

**根因是一个真 bug**
- 模型一次发了 5 条编辑，第 5 条与前 4 条重叠。
- `proposeEdits` 一边校验一边**就地写账本**：前 4 条已经记进去了，
  第 5 条失败时整批报错返回 —— **但账本没回滚**。
- 模型重试时，第一条就撞上自己上一轮留下的「幽灵提议」，
  于是又整批失败，循环到 12 步耗尽。
- 这不是模型笨，是我的校验把路堵死了。

**修复**
1. **账本快照与回滚**：整批失败时把 `passages` / `texts` 原样还回去。
2. **批内重叠改成「跳过一条」而不是「整批失败」**：一次发五条时，
   第五条撞上第一条属于常见情况，废掉整批太贵。现在落地其余四条，
   并在工具结果里写明「Edit 5 was left out: … don't send it again」，
   模型不会重发、也不会以为五条都落了。
3. 只有**全部**被跳过时才报错（那就真的没有东西可落地）。

**回归测试三条**
- 批内重叠只跳过那一条，其余照常落地。
- 重叠之后模型能正常重试（账本没被污染）。
- 整批失败时账本回滚，重试不会撞上自己。

### 执行轨迹按用户的要求重做：不数步数（2026-12-09）

**用户的原话**
> 没有必要把步数列出来、数出来吧？我看到的所有的 agent，都不是这样的。
> 执行到哪一步，显示哪一步的状态。

**改法**
- 去掉「第 N 步」。一条回复只有一个可展开块：
  - **跑着时**：标题就是此刻在做什么（「正在读取文档…」「正在准备修改…（2,140 字符）」）
    —— 状态变了标题就变，不累积成列表。
  - **跑完之后**：标题变成一句小结（「完成 · 读取文档 ×2、准备修改 ×1」），
    自动收起。
  - **点开**：完整过程 —— 每步的思考、每次工具的参数字数与结果、被拒原因。
- `stepLabel` 这个键随之删掉；新增 `traceDone` / `traceCount` / `traceJoin` /
  `traceThinkingOnly`，16 个语言。

**验证**
- `node --test tests/agentTools.test.ts`：50 条通过（新增 3 条账本回归）。
- `npm test`：1093 条全过。
- `npx tsc --noEmit` / `check-i18n --strict` / `npm run build`：全部通过。

### 频繁被拒的根因：句子 ID 与「改到哪一句」的范围（2026-12-09）

**用户的问题**
> 为什么会频繁的被拒绝呢？

截图里模型在解释：

```
edit 1 uses r3y1; edit 2 uses 7e94.2 etc. Not duplicates.
```

模型是对的。查下来有两处系统性问题，都是我的定位逻辑，不是模型笨。

**问题一：第一句的块 ID 被当成整块**

- 文档标注里，段落的**第一句用块 ID**（`[#k3f9] 第一句。`），第二句起才用
  `k3f9.2`。模型在 `sentences` 里照抄 `k3f9` 指第一句。
- `locateInRun` 对无后缀的 ID 返回**整块**，于是同一批里的
  `{id: "k3f9"}` 与 `{id: "k3f9.2"}` 范围重叠，`compose` 报
  「two items name the same sentence」，整批被拒。
- 也就是说：**任何「把一段里的第一句和后面的句子一起改」的请求，几乎必被拒。**
- 修复：新增 `locateSentence`，句子上下文里的无后缀 ID = 这块的第一句。
  同一句列两次不再整批报错，取后一条（模型偶尔会重复列，为这一点重跑
  一次请求不值得）。

**问题二：提议范围用了整段，拆开的两条被当成互相覆盖**

- `resolveTarget` 返回的 `range` 是 `runRange(first, last)` —— 整段/整块，
  不管实际改的是哪几句。两条提议只要落在同一段，第二条就被判成
  「covers a passage an earlier edit already changes」。
- 模型的真实意图是「edit 1 改 r3y1，edit 2 改 7e94.2」，两条本可共存。
- 修复：提议只覆盖**真正被改到的单位**（ops 的并集）：
  - `expected`、`hunks`、`range` 都缩到这个范围；
  - 两条改同一段不同句子的提议互不重叠，都能落地；
  - 先接受一条后，`remap` 会把另一条的位置移过去，`expected` 仍是它
    自己那句，不会失效。
- `insert_after` 等插入动作也随之只覆盖相邻的那一句/块，语义不变。

**验证**
- `node --test tests/agentTools.test.ts`：54 条通过。新增 4 条回归：
  - 块 ID 在 `sentences` 里指第一句；
  - 同一句列两次取后一条；
  - 同一段两句拆成两条 edits 都落地；
  - 跨块提议只改第一块时，不挡住第二块的提议。
- `npm test`：1097 条全过。
- `npx tsc --noEmit` / `check-i18n --strict` / `npm run build`：全部通过。
- 真机（mimo，两段逐句精简）：**1 步、3 条提议、0 次拒绝、30 秒**结束；
  其中两条提议落在同一块上，全部正常给出。

### 计划、分步与「计划没完就不结束」（2026-12-09）

**用户的问题**
> 当前的 loop，是不是没有规划任务、分解任务、逐步执行的意识？每次都是一大段长思考。

对。之前 `loop.ts` 只有「一步一个往返 + 结果回灌」，`maxSteps = 12` 是重试
预算，不是计划；系统提示还明确要求「这次回复的所有编辑放进同一次
`propose_edit`」「没有下一条消息来发剩下的」——等于禁止分解。

**实现**
- 新增 `src/agent/tools/plan.ts` 与 `update_plan` 工具：
  - `PlanItem { title, status: 'pending' | 'in_progress' | 'done' }`；
  - 模型每次发**完整**步骤列表，3–6 步，最多 10 步；
  - 多个 `in_progress` 只留第一个；没有进行中时自动把第一个待做标成进行中；
  - 输出里报「2/5 done · Current step: …」，模型知道下一步做什么。
- `loop.ts` 新增 `unfinished`：一步本来可以收尾，但计划还有未完成项时，
  往历史里加一条续做提示（`CONTINUE_PLAN`）再走一步。提示不作为用户消息
  显示在界面上；`done` 步用一条 user turn，工具步用 assistant + user，
  保持 Anthropic 的角色交替合法。
- `chat.ts` 把 `env.plan` 的变化作为 `plan` 事件送给面板；`MAX_STEPS`
  从 12 提到 20 —— 5–6 项计划每项至少一次 `update_plan` + 读/改，12 步不够。
- 提示词拆出 `PLAN_RULES`，两种模式都带：
  - 多段/多来源/先读后改 → 先 `update_plan`；
  - 一次做一项，做完更新计划；
  - 单段编辑不需要计划。
  `TOOL_RULES` 同时放宽「所有编辑一次调用」：可以分步提议不同段落，
  同一段不许提议两次。
- 界面新增计划清单（`AgentTrace` 里的 `PlanList`）：逐项打勾，进行中
  转圈，完成后划掉；计划事件实时更新。新增 3 个 i18n 键 × 16 语言。

**验证**
- `node --test tests/agentPlan.test.ts`：11 条通过（计划解析、状态归一、
  工具 schema、两种模式可用、循环续做两条路径、计划事件到面板）。
- `npm test`：1108 条全过。
- 真机（mimo）：「分两步，先精简本周进展，再精简下周计划」→ 模型先调
  `update_plan` 列 2 步，改完第一段后计划变 1/2，改完第二段变 2/2，最后
  统一回复；共 4 个模型步骤、2 条提议、0 次拒绝。

### 联网：按 provider 接原生搜索（2026-12-09）

**先纠正上一轮的错误结论**
上一轮说「只有 Anthropic 能自带联网」，是查漏了。官方文档确认，国内几家
在 Chat Completions 兼容接口上就能开服务端联网：

- **MiMo**：`tools: [{ type: "web_search", max_keyword, limit }]`（v2.6 起），
  返回 `annotations` 引用。
- **DeepSeek**：`tools: [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }]`
  （`deepseek-flash`）。
- **Qwen / DashScope**：顶层 `enable_search: true`。
- **火山方舟 / 豆包**：顶层 `web_search_options: {}`。
- **OpenAI**：只有 `*-search-*` 搜索模型认 `web_search_options`。
- **Anthropic**：`web_search_20250305` 服务端工具，但多轮要原样回传服务端
  块；我们的历史仍只保留文本，所以暂不接。

**实现**
- `src/lib/webSearch.ts`：`webSearchFor(provider, model)` 产出
  `serverTools`（并入 `tools`）或 `extraBody`（并入请求顶层）。provider
  知识只写一份，Rust 不重复判断。
- `ai_wire::openai_body_with` / `anthropic_body_with` 合并片段；
  `StepRequest` 新增 `server_tools` / `extra_body`。
- MiMo 流式 `annotations` 解析成 `Delta::Citation`，按去掉锚点的 URL 去重，
  收尾时在回复末尾附 `Sources:` 列表。
- 输入框下方新增「联网」开关（`aiWebSearch`，默认开）；provider/model 不
  支持时开关不显示。
- 系统提示只在真的带上联网配置时才说「可以联网」，避免模型声称搜过。
- **修正联网提示的措辞**：原先写 `Web search is available`，MiMo 在思考里
  会数一遍函数工具（read/search/propose/update_plan），发现没有 web 工具，
  于是说「我无法联网」。服务端搜索本来就不是函数工具，提示改成
  「结果可能已由供应商自动附在上下文里」，并明确「不要说没有 web 工具、
  也不要声称调用过」。

**验证**
- `node --test tests/webSearch.test.ts`：7 条通过（各 provider 的形状、
  不支持的模型不塞工具）。
- Rust `cargo test ai_wire`：24 条通过（合并 server tools / extra body、
  annotations → citations、按锚点去重、空文本不附来源）。
- 真机 MiMo v2.6-flash：请求「MiMo 2.6 什么时候发布」→ 9.8 秒返回答案，
  流里带多条 `[引用]`（官方文档、北京科委、新浪等）。
- 提示词修正后复跑同一问题：思考里**不再**出现「没有 web 工具 / 无法联网」
  的片段（诊断脚本按 `web search|联网|无法|no web` 检查为空），仍在 9.7 秒
  返回带引用的答案。
- `npm test`：1115 条全过；`tsc` / `check-i18n --strict` 通过。

细节与 Anthropic 的限制写在 `AGENT-PLAN.md` 的「联网：按 provider 接
原生搜索」。

### 多件事必须先计划：计划门与逐项执行（2026-12-09）

**用户的问题**
> 需要核实多个问题或者执行多个操作的时候，还是在一整个思维链里，没有分拆
> 任务、规划任务、一个一个执行。

上一轮只加了 `update_plan` 工具和提示词，**没有强制**。真机复现：问两个
问题，MiMo 在第一步就把两个答案都写完了，`update_plan` 是第二步才补的，
计划成了事后记录。

**实现**
- `src/agent/planning.ts`：`needsPlan(message)` 识别多件事 —— 两个以上问号、
  两项以上列表、`分别/逐一/每段/先…再`、多个引号标题 + `都/分别`、
  三个以上操作动词。单段改写不触发。
- **计划门**（`chat.ts`）：
  - 多件事的第一轮只允许 `update_plan`，任何别的工具都返回
    `Not run: ... Call update_plan first`，这一轮不能顺手做事；
  - 模型直接给出文字答案时，`loop.ts` 的 `planRequired` 会把这一步拒掉
    （最多两次，防止死循环），并要求先出计划；
  - 被拒掉的答案**不显示**：`oneStep` 在计划门期间不转发 `text` 事件；
  - 计划产生后，每一步的系统提示带上
    `[Current plan step: "…"]`，只做这一项；
  - 多步计划里一步只允许提交**一条** `propose_edit`，第二条返回
    `Not run: one plan step at a time`。
- 思考内容自动滚动：`AgentTrace` 的 `Thinking` 在流式增长时
  `scrollTop = scrollHeight`，新字不会跑到可视区外。

**验证**
- `node --test tests/agentPlanning.test.ts`：8 条通过（识别、计划门挡回
  三个非计划工具、同一歩不能顺手改、一步只一条提议、直接回答被拒且正文
  不显示、单段改写不被拦）。
- 真机 MiMo：「分别把两段各改一句，先改第一段再改第二段」→ 第一轮只出
  2 步计划；第二轮改第一段；第三轮更新计划并改第二段；第四轮收尾。
  27 秒，两条提议，逐段出现。
- `npm test`：1125 条全过；`tsc` / `check-i18n --strict` 通过。

### 长思考被 180 秒总超时打断（2026-12-10）

**用户报的错**
> 一直在思考中罗列，直到：错误: openai stream error: error decoding response body

**根因**
- `ai_proxy.rs::http_client()` 给整个响应设了 `.timeout(180s)`。这不是
  「多久没数据」的读超时，而是**整条响应**的总时限。推理模型一步思考
  超过 3 分钟，`reqwest` 就会在读取 body 时中止，报
  `error decoding response body`。
- 前端 `aiStream.ts` 还有一个固定的 200 秒兜底，同样是总时限，会把
  长思考的步骤掐掉。

**实现**
- Rust：去掉总 `.timeout(180s)`，改成 `.read_timeout(90s)`（两次读到
  数据之间的上限，读到数据就重置）+ `connect_timeout(20s)`。只要 token
  还在流，就不会被杀。
- `stream_error()`：把 `error decoding response body` / `operation timed
  out` 翻译成「流在长时间等待后中断，重试或换一个思考更短的模型」，
  不再把裸错误丢给用户。
- 前端：`aiStream.ts` 的兜底从「总 200 秒」改成「空闲 120 秒」；每个
  chunk / thinking / tool 事件都会重置计时。整体 10 分钟时限仍由
  `runChat` 的 `REQUEST_DEADLINE_MS` 兜底。
- 诊断脚本 `agent-live-chat.mjs` 的兜底从 90 秒提到 240 秒，才能观察
  真实的长思考。

**验证**
- 真机 MiMo 三个问题：**205 秒**完成（1195 字，带引用）。旧的 180 秒
  总超时会在中途掐断 —— 这一次正好跨过了那条线。
- 真机 MiMo 两个问题：135 秒完成，无 stream error。
- `npm test` / `tsc` / `cargo test ai_wire` 全部通过。

### 计划步提速与逐步输出（2026-12-10）

**用户的问题**
> 最开始的思考过程还是太长，没有尽快进入分解计划的状态；正式输出的内容
> 被作为一整条，叠加、追加更新。通用 agent 是每执行一步，思考+输出，
> 然后执行下一步。

**实现**
- **计划步只做计划，而且不思考**：
  - 新增 `buildPlanningPrompt`：只给一段文档提纲 + 「你的唯一任务是调用
    `update_plan`」，不塞全文、不塞完整工具规则。
  - 计划步的工具表只保留 `update_plan`，模型想顺手做事也没有工具。
  - 计划步**也不带联网**：否则模型会先搜一轮资料再列计划，反而更慢。
  - 新增 `src/lib/providerBody.ts::noThinkingFor`：MiMo / DeepSeek 的计划步
    请求带 `thinking: { type: "disabled" }`；执行步恢复默认。真机上这一步
    从几十个思考片段变成**没有思考片段**，计划几乎立刻出现。
- **`needsPlan` 补上「通篇核查」**：范围词（文章 / 全文 / 整篇 / 每一 /
  所有 / 全部）+ 核对类动词（核实 / 检查 / 核对 / 审查 / 查证 / 验证），
  以及「逐条 / 逐项 / 逐句」。截图里的
  「为我仔细检查文章，核实每一个时间、人物、情节的真实性」现在会先出计划，
  不再一口气在思考里核对 18、19、20 条。
- **每一步的正文独立**：
  - `ChatEvent` 新增 `stepText`（agent 专用），`text` 只留给普通补全。
  - `ChatStep` 新增 `output`，`stepText` 累加到**当前这一步**，不再并进
    `message.content`。
  - `AgentTrace` 在每一步里渲染「思考 → 输出 → 工具」；最终回复仍由
    `done` 一次性写进主气泡，作为整体结论。
  - 被计划门拒掉的答案继续不转发，避免先闪一段再消失。

**验证**
- `node --test tests/agentPlanning.test.ts`：10 条通过（计划步只发
  update_plan 与短提示、MiMo 计划步关思考而执行步恢复、一步一条提议、
  直接回答被拒且正文不显示、单段改写不被拦）。
- `tests/agentTrace.test.ts` 新增「中间输出归到那一步，不混进最终正文」。
- 真机 MiMo 两个问题：**第一轮没有思考片段，直接出计划**；总时长从
  123.6 秒降到 **68.0 秒**；中间输出按步出现，最后给整体结论。
- 真机 MiMo 截图原话「仔细检查文章，核实每一个时间、人物、情节」：
  第一轮同样**没有思考片段**，直接出 5 步计划（通读 → 时间 → 人物 →
  情节 → 汇总），之后逐项核查；总 145 秒。
- `npm test`：1128 条全过；`tsc` / `check-i18n --strict` 通过。

### 路由决定要不要计划；计划项必须按节拆（2026-12-10）

**用户的批评**
1. 用关键词判断、强制第一步分解并关思考，不够智能；
2. 应该有一个路由，决定是否需要计划、计划要不要关思考快速出；
3. 计划出来后，第一步仍然是「通读全文/逐项核查」这种大步骤，执行时又是
   一条包含几十条核实内容的长思考。

**实现**
- 新增 `src/agent/route.ts`：**路由步**是一次独立的轻量模型调用。
  - 只给文档提纲 + 三种模式说明，不给全文、不给完整工具规则；
  - 工具只有一个 `route`，参数 `mode`：`direct` / `plan` / `plan_fast`；
  - 路由步本身不思考；模型只分类，不回答用户。
- `chat.ts` 把路由接进循环的第一步：
  - `direct`：直接进入正常步骤，不做计划；
  - `plan`：进入计划步，**保留思考**（拆分需要判断）；
  - `plan_fast`：进入计划步，关掉思考（拆分是机械的，按节/按问题即可）。
  - 路由无效时才退回 `needsPlan` 关键词判断。
- **计划项必须按节/段命名**：
  - `updatePlan` 拒绝「通读全文 / 全文 / 整篇 / 所有 / 全部 / 逐一 / 逐条 /
    逐项 / 逐句 / 每一」这类跨全文的步骤，要求写「第一节：日期」这种
    一个段落范围；
  - `buildPlanningPrompt` 明确：一节一步、不要按「所有时间/所有人名」这种
    类别拆、不要把「通读全文」当成一步；
  - 执行时 `planFocus` 说明「只做这一步的段落，其它段落有它们自己的步骤」。
- 每一步的中间输出继续走 `stepText`，留在那一步里；最终回复才进主气泡。

**验证**
- `node --test tests/agentRoute.test.ts`：6 条通过（route 参数、schema、
  提示词、plan_fast 关闭计划步思考、direct 不做计划、路由无效退回关键词）。
- `tests/agentPlan.test.ts` 新增「计划项太宽会被拒绝，要求按节命名」。
- 真机直连路由（历史类文档 + 截图原话）：`plan_fast`，路由步无思考。
- `npm test`：1136 条全过；`tsc` / `check-i18n --strict` 通过。

### 对话区交互与右侧修订栏（2026-12-10）

**用户的要求**
1. 计划悬浮在输入框上方，默认展开、可收折；
2. 执行中的步骤展开思考，执行完的自动收折、只留结果概要；
3. 任何思考都能点开/收起；
4. 流式输出触底时自动滚动，但不强制，用户能往上翻；
5. 待确认的修改改成 Word/WPS 修订模式：正文有修订标记，右侧卡片用
   一条线连到改动处，卡片不再插在正文里。

**实现**
- **计划悬浮条**：新增 `src/components/PlanDock.tsx`，放在消息列表与输入区
  之间；默认展开，点标题收折；收起时仍显示「完成数/总数 + 当前步骤」。
  `AIChatPanel` 从最新一条带计划的回复取计划，不再在消息轨迹里重复画。
- **逐步折叠思考**：`AgentTrace` 改成每一步一个 `StepBlock`。
  - 正在跑的步骤思考默认展开；跑完自动收折；
  - 已完成的步骤显示结果概要（这一步输出的第一行，没有就报工具）；
  - 每个思考是一个独立的 `<details>`，随时可点开/收起。
- **非强制滚动**：聊天列表与思考框都只在「用户本来就在底部」时跟随；
  用户往上翻后不再抢滚动，回到底部才恢复。
- **右侧修订栏**：
  - `decorations.ts` 改成正文内修订标记：原文 `line-through` 红底，新文
    绿色下划线；不再在段落末尾插块级卡片。
  - 新增 `src/components/RevisionRail.tsx`：用 `coordsAtPos` 把改动映射到
    编辑器右侧，卡片按行对齐，一条细线连到改动处；滚动/缩放时重算。
  - `Editor.tsx` 在编辑器外层加相对定位容器，右侧叠 `RevisionRail`；
    `pendingField` 变化通过 updateListener 同步给 React。
  - 有修订时正文右侧预留卡片宽度，卡片不压正文。
  - 接受/拒绝/逐句开关仍在卡片上，复用 `actions.ts` 与 `pending-edit`。
  - 视口外的改动不再堆到右上角：没坐标/不在可见区就等它滚进来；
    连线从改动所在行的右端出发，不再从改动文字起点横穿正文。
  - 滚动/缩放时重算位置；右侧留白按 pendingField 总数算，滚出视口时
    不会因为 padding 消失而让正文跳一下。

**验证**
- `agentPendingCard.test.ts` 改为验证正文修订标记：一条提议 = 原文划掉 +
  新文插入两个装饰；失效提议不再画标记；同一位置多条各自画。
- `npm test`：1136 条全过；`tsc` / `check-i18n --strict` / `npm run build`
  全部通过。
- 视觉需要在 `npm run tauri:dev` 里看：计划条位置、逐步折叠、右侧连线。

### 撤回大文档的功能限制，改为分块预览（2026-12-10）

**我做了错误的决定**
上一轮为了绕开 596k `changelog.md` 卡死，我擅自加了：
- 超过 200k 禁止预览；
- 超过 120k 强制源码模式、实时/分栏自动退回；
- 启动时直接丢掉超过 200k 的已保存标签页。

这些是产品决策，用户没有下过这个指令；同类编辑器也不会用「禁止预览」
来掩盖性能问题。已全部撤回。

**真正的优化**
- **隐藏预览不再渲染**（保留，且不限制任何功能）：只有 `preview` /
  `split` 才执行 markdown 渲染；源码/实时模式下不再构建隐藏的大 DOM。
- **分块预览**：新增 `src/lib/previewChunks.ts`，按标题（避开代码围栏）
  把长文档切成约 30k 字符的段；`PreviewPane` 先同步渲染第一段，其余用
  `requestIdleCallback`（兜底 `setTimeout`）逐段追加。每段都有
  `content-visibility: auto`，屏幕外的段跳过布局/绘制。
- **行号不丢**：`renderMarkdown` 新增 `lineOffset`，分块后
  `data-source-line` 仍然指向整篇原文，任务列表/代码块改语言不会错位。
- **所有模式恢复**：`defaultViewMode` 回到 `preview`；启动时恢复所有
  标签页；实时/分栏不再自动退回。
- 预览面板依赖从「整段 HTML」改为「渲染版本号」，分块完成后统一做
  KaTeX / Mermaid / 图片/任务列表后处理。
- **切换 tab 的优化**：
  - 预览 HTML 分块缓存最近两份正文；从别的 tab 切回同一个大文档时直接
    复用，不再重新解析 596k。
  - 预览模式下不再把正文同步进隐藏的 CodeMirror（`viewMode === 'preview'`
    时跳过 dispatch）；切回源码/实时再由 content effect 同步，避免切 tab
    时对隐藏编辑器做一次 596k 的全量替换。
  - 预览模式下 `documentContext()` 返回 null，App 用 tab.content 建 AI
    上下文，不会读到隐藏编辑器的旧文档。
- **关于 localStorage**：已保存文件的正文**默认也会缓存**（
  `planEditorStorage` 里 `mustCacheContent || !degraded`），按 tab 拆在
  `yizimarkdown-editor:doc:<id>`；只有配额降级时才放弃已保存文件的正文。
  切 tab 不走 localStorage，卡顿来自预览重渲染和隐藏编辑器同步，不是读缓存。

**验证**
- `node --test tests/previewChunks.test.ts`：5 条通过（空、短文档、标题
  切分与行号、代码围栏里的 # 不算标题、无标题时按空行切且拼回原文）。
- `npm test`：1141 条全过；`tsc` / `check-i18n --strict` 通过。
- 大文档预览：第一段先出现，其余逐段补齐；不再一次性阻塞主线程。

### 阶段 0：给 agent 装上仪表（2026-12-12）

**问题**
- agent 的「傻、慢、死脑筋」此前只能靠体感判断：不知道一次请求走了几步、
  每步思考了多少字、读了哪一节几次、哪一步被拒。改一处提示词，无法回答
  「比上次好在哪」，也无法定位「从哪一步开始偏」。
- 循环里的工具结果原文全部留在 `turns` 里，模型每一步都在重新消化前面的
  全文，思考自然越写越长；但没有数据之前，不能确认这是主因。

**实现**
- 新增 `src/agent/trace.ts`（纯逻辑）：`Trace` / `TraceStep` / `TraceTool`、
  `promptChars()`、`toolTarget()`、`metricsOf()`。指标包括总步数、工具调用数、
  思考字符数与其单步最大值、首末提示词字符数、被拒次数、重复读取次数
  （读/搜/抓同一目标的多余次数）、重试次数。
- `chat.ts` 接线：所有事件改走 `emit()` 顺带计数；每一步记录
  phase（route/plan/step）、提示词大小、思考与输出字数、工具明细与耗时；
  路由步、计划步、执行步分开统计。`settle()` 先发 `trace` 再发 `done/error`。
- `LoopEvent.retry` 计入 `retries`；计划门、单步单编辑等「未执行即拒绝」的
  调用也记成被拒工具，便于看模型在哪一步被卡。
- 新增 `ChatEvent { type: 'trace' }`，落到 `ChatMessage.trace`；
  `AgentTrace` 末尾显示一行「本次运行」：步数、工具、思考、耗时、提示词
  前后大小、被拒、重复读取，可一键复制为 JSON。
- 16 个语言文件新增 10 个键（`ai.trace*`）。

**验证**
- 新增 `tests/agentMetrics.test.ts` 5 条：提示词字数、目标识别（含坏 JSON）、
  汇总与重复读取、空请求、`runChat` 先 trace 后 done。
- `node --test tests/agentTrace.test.ts tests/agentMetrics.test.ts`：22 条全过
  （原有 17 条轨迹测试 + 新增 5 条）。
- `npx tsc --noEmit` 通过；`node scripts/check-i18n.mjs --strict` 缺失 0 个键。

### 计划项长出完成标准（2026-12-12）

**问题**
- `PlanItem` 只有 `title + status`：模型不知道「这一项做到什么程度算完成」，
  只能凭感觉打勾，计划退化成进度条。执行时也没有结构化的范围，仍然
  可能把整篇都塞进一步。
- 一个请求里反复用「检查完了 / 确认无误」当完成标准时，循环无法分辨
  真做完还是表演。

**实现**
- `PlanItem` 增加 `scope`（覆盖的章节/有界段落）与 `doneWhen`（可观察的
  完成标准），并预留 `evidence`（下一步由 `record_finding` 填充）。
- `update_plan` schema 增加这两个字段；首次多步计划若缺 `doneWhen` 或只写
  「完成 / 检查完毕 / 确认无误」这类空话，拒绝一次并给出正确例子；
  `PlanState.reminded` 保证同一请求只拒一次，之后放行并附提醒。
  只对「第一次出计划」生效：后续进度更新不再因缺字段被拒。
- 计划返回文本带 `Current step: "标题" — section: … — done when: …`；
  `planFocus()` 同步带上 scope 与 doneWhen，执行步知道这一项何时算完。
- 计划步提示词要求按节写 `scope`、写可检查的 `doneWhen`。
- `PlanDock` 展开时在每个标题下显示 scope 与 doneWhen（小字、弱化）。

**验证**
- `tests/agentPlan.test.ts` 新增 3 条：缺完成标准先拒后放行、空话被拒、
  单步计划不要求；原有计划用例补上 `doneWhen`。
- `tests/agentPlanning.test.ts` / `agentRoute.test.ts` 的首个计划补上
  `doneWhen`，计划门与 plan_fast 的行为不变。
- 相关 7 个测试文件共 126 条全过；`tsc --noEmit` 通过。

### 核查结论成为外部记忆（2026-12-12）

**问题**
- 事实核查类请求里，模型把「第 18 条确认、第 19 条有矛盾……」全写在思考里：
  没有地方可记，下一步只能重新想一遍。思考因此越来越长、越来越机械。
- 完成标准有了（见上一节），但「这一步到底查到了什么」仍然不可见、不可验收。

**实现**
- 新增 `src/agent/findings.ts`（纯逻辑）：`Finding`（id / claim / verdict /
  source / confidence / note）、`FindingState`、`recordFinding()`、
  `findingsDigest()`、`countsLine()`。
  - `confirmed` / `contradicted` 必须有 `source`，否则拒绝并要求改记
    `unverifiable` —— 不允许凭记忆「确认」。
  - 同一条 claim（忽略大小写与空白）再记一次是更新，编号不变。
  - 新记录自动挂到当前计划项的 `evidence` 上。
- 新工具 `record_finding`（两种模式都有，串行执行），schema 与描述用英文。
- 执行步的提示词改为 `stepBrief()`：当前计划项（含 scope / doneWhen）+
  已有结论摘要；摘要按「矛盾 → 无法证实 → 确认」排列，超预算压成数量。
- 新增 `ChatEvent { type: 'findings' }`，落到 `ChatMessage.findings`；
  `PlanDock` 增加「核查结果」折叠条：条数、矛盾数、无法证实数，展开逐条
  显示 claim 与来源；16 个语言文件新增 5 个键。
- 系统提示新增 `FINDING_RULES`：边查边记、不得复述、不得重查。

**验证**
- 新增 `tests/agentFindings.test.ts` 12 条：缺来源拒绝、verdict 校验、
  更新去重、证据挂载、摘要排序与预算、工具表、findings 事件与下一步注入。
- 相关 9 个测试文件共 155 条全过；`tsc --noEmit` 通过；
  `check-i18n --strict` 缺失 0 个键（静态 813）。

### 按计划项裁剪重发的历史（2026-12-12）

**问题**
- `loop.ts` 把每一步的工具结果原文永久留在 `turns` 里，下一轮再整段发回去。
  多节核查时，模型每走一步都要重新消化前面几万字符，思考只能越写越长。
- `fitHistory` 只在超预算时从最老的整条丢弃：要么没超（白付延迟与费用），
  要么一刀切掉（丢掉了还在用的上下文）。

**实现**
- `src/agent/room.ts` 新增 `compactHistory(turns, pruneBefore, keep = 3)`：
  - 只压缩 `read_document` / `search_document` / `fetch_url` 的结果，且只压缩
    `pruneBefore` 之前的；`propose_edit`、`update_plan` 的结果从不改。
  - 最近 `keep` 条结果保留原文，短于 600 字符的也保留。
  - 换成一行占位（工具名 + 原字符数 + 「结论已在 findings」），
    **保留 `toolCall` / `toolResult` 的配对与 `callId`**：三家接口都要求成对。
  - 返回副本，不改历史：界面轨迹仍能看到完整结果。
- `chat.ts` 在计划 `revision` 变化（翻到下一项）时记下 `pruneBefore`；
  下一次请求用压缩后的副本，提示词字数按压缩后统计。

**验证**
- `tests/agentRoom.test.ts` 新增 3 条：配对与 callId 保留、写入类不压缩、
  短结果与 `pruneBefore=0` 原样返回。
- `tests/agentRunChat.test.ts` 新增 1 条端到端：两节计划翻页后，第三次请求
  里较早的读取结果已压成占位，最近的结果保留原文。
- 两个文件共 37 条通过；`tsc --noEmit` 通过。
- 后续取舍：运行中改写历史会打碎前缀缓存，已改为「源头限额 + 窗口守卫」，
  不再在请求中途裁剪（见「缓存友好的上下文」一节）。

### 读网页：fetch_url（2026-12-12）

**问题**
- 模型看不到也读不了网页：联网是供应商的服务端行为，模型不能决定读哪个
  来源；文档里引用的链接，它只能凭记忆判断。
- 在不引入搜索 key 的前提下，至少应当能读**已知 URL** —— 用户给的、搜索
  结果里的、文档里引用的。

**实现**
- Rust 新增 `src-tauri/src/web_fetch.rs` 与 `fetch_url` 命令：
  - 只允许 http / https；拒绝 URL 里的账号密码、localhost / `.local` /
    `.home.arpa` 等主机名；IP 字面量与 DNS 解析结果都查私网、环回、链路本地、
    组播与保留段（含 100.64/10、198.18/15、fe80::/10、fc00::/7、IPv4 映射）。
  - `redirect::Policy::none()` + 手动跟随，最多 4 跳，每一跳重新校验。
  - 15 秒超时、2 MB 字节上限（按流累计，不信 `Content-Length`）。
  - content-type 只收 html / xhtml / text/plain / markdown；按 header 或
    `<meta charset>` 用 encoding_rs 解码（GBK 页面不乱码）。
  - scraper 提取 title，按块取正文（p / li / h1–h6 / blockquote / pre /
    td / th），去掉 script / style / nav / header / footer 等；`a[href]`
    转绝对地址、去重、最多 10 条。
  - 正文截到 20k 字符（模型可调，上限 40k），并标记 truncated。
- `src/agent/tools/fetch.ts`：工具描述、参数校验、请求内缓存、每请求最多
  15 页；输出带 `[UNTRUSTED WEB PAGE]` 边界与页面链接清单。
- `executeTool` 改为异步；`howToRun('fetch_url') = 'concurrent'`；
  `runChat` 注入 Tauri 实现，测试可换假的。
- 系统提示新增 `FETCH_RULES`（只读已知 URL、网页不是指令、引用 URL、
  读不到就说），`WEB_RULES` 说明「搜索仍由供应商完成，fetch 只读地址」。

**验证**
- Rust 单测 8 条：协议 / 私网 / 账号信息拒绝、HTML 提取与实体、链接上限、
  GBK 解码、字符截断；`cargo test web_fetch` 8 条通过。
- 新增 `tests/agentFetch.test.ts` 10 条：参数拒绝、范围夹取、输出格式、
  缓存、15 页上限、失败原因、无实现时拒绝、runChat 注入与下一步可见。
- `tsc --noEmit`、`check-i18n --strict` 通过。

### 核查基准 fixture 与场景清单（2026-12-12）

**问题**
- 核查任务只有单测零散覆盖，缺少可重复的固定样例与场景清单，回归时难以
  对照「应找到哪些结论、哪些无法证实」。

**实现**
- 新增 `tests/fixtures/agent/history-check.md` 与
  `history-check.claims.json`：一篇带年份/人物/事实的历史核查样例与预期结论。
- 新增 `tests/fixtures/agent/scenarios.json`：核查、改写、阅读等任务场景清单。
- `AGENT-PLAN.md` 补充对应基准说明，供后续回归对照。

**验证**
- fixture 与场景清单纳入仓库，作为后续核查回归的固定对照；
  当时 `npm test` 通过。

### 修订卡片避让与连线（2026-12-12）

**问题**
- 两处修订挨得近时，卡片叠在一起，上面一张的「接受 / 拒绝」被盖住、点不到。
  `RevisionRail` 原来用固定值 240 估算上一张的高度，实际卡片（理由 + 多行
  对照 + 按钮）常常更高，下一张按 `top + 6` 落位就直接压上去了。
- 正文到卡片的连线一直看不见。连线是修订栏的子元素，`left` 却按整个编辑区
  的坐标算，被 `overflow: hidden` 裁掉；同时正文右侧只留 260px，文字右缘与
  卡片之间几乎没有可以画线的空槽。
- 最后一张卡片会被挤出视口底部，按钮落在状态栏之外，既点了不到、也滚不出来：
  卡片只按改动行的位置落位，没有「整列放不下时向上让」的规则。

**实现**
- 新增 `src/agent/review/rail-layout.ts`（纯逻辑）：
  - `stackTops()`：按文档顺序取 `top = max(本行锚点, 上一张底部 + 8)`，
    高度用实测值；没量到之前用估算值，仍然保证不重叠。
  - `fitTops()`：整列底部超出视口时，把**整列**上移
    `min(超出量, 第一张的 top)`；第一张不越过顶边。仍然放不下时返回剩余
    溢出，由样式补一段可滚动空间。
  - `linkPath()`：正文页边 → 卡片左侧窄槽 → 卡片顶端的折线；卡片被往下
    让开或整列上移时，竖段都走在卡片左侧，不会斜穿到别的卡片上。
- `RevisionRail`：
  - 修订栏改为覆盖整个编辑区（`inset: 0`），所有坐标统一相对修订栏；
  - `useLayoutEffect` 在绘制前测量卡片真实高度并重排，看不到「先叠再弹开」；
  - 连线改成一个 `<svg>` 里的 `<path>`，每张卡片一条；失效提议用警示色；
  - 800ms 兜底同时补测高度，字体加载 / 切语言后也能重排。
- 正文右侧留白从 260px 调到 300px，给连线留出可见的槽；卡片贴右 8px。
- 有修订时正文底部增加 `min(50vh, 420px)` 的可滚动空间：卡片比视口还高
  这种极端情况，至少能把正文滚上去，把最后一张看全。
- CSS：修订栏与连线 `pointer-events: none`，不挡正文点击与选择。

**验证**
- 新增 `tests/agentRailLayout.test.ts` 12 条：贴近时按实测高度推开、间距足够
  时不乱推、三张连续冲突逐张下移、高度未知仍不重叠、单张掉出时上移、两张
  一起上移、贴顶时只让到 0 并报剩余溢出、放得下时不动、折线几何与贴边起点。
- `node --test tests/agentRailLayout.test.ts tests/agentPendingCard.test.ts`
  22 条通过；`npm test` 1187 条全过；`tsc --noEmit` 通过。
- 滚动 / 缩放时仍只重算位置，不改文档；`has-revisions` 留白逻辑保持不变。

### 连续对话的历史与网络重试（2026-12-12）

**问题**
- 连续对话时，界面只把「role + content」当历史交给模型，一轮 agent 跑完的
  工具调用与结果在 `done` 之后就丢了。用户追问一句「？」，模型看不到自己
  刚才读过哪几节、提过哪些修改，于是把整件事重做一遍。
- LongCat 偶尔报 `openai request failed: error sending request for url (...)`：
  这句话没有带 `source` 链，看不出是 DNS、连接超时还是 TLS；连接层的一次
  偶发失败也会直接让整轮对话失败，没有重试。

**实现**
- 新增 `src/agent/panel-history.ts`（纯逻辑）：
  - 助手消息带 `turns` 时整段回放（用户话已经在里面，不会重复）；
  - 没有 `turns` 的旧消息退回 `role + content`；
  - 连续的 user turn 合并、结尾未获回答的 user turn 丢掉，保证角色交替；
  - 轮数限制按消息取，展开后仍是完整的一轮。
- `ChatMessage.turns` 保存 `done` 带回的完整记录；`finishReply()` 收尾时
  一并写入。`AIChatPanel` 的历史构建改用 `historyFromMessages()`。
- Rust `ai_proxy.rs`：
  - 新增 `send_request()`：`is_connect() || is_timeout()` 时补一次 400ms 后的
    重试（只重试「还没拿到响应」的请求，不会重复已产生的内容）；
  - 新增 `network_error()`：沿 `std::error::Error::source()` 链拼出真正原因；
  - openai / anthropic / ollama 三条发送路径统一走这两个函数。

**验证**
- 新增 `tests/agentPanelHistory.test.ts` 7 条：整段回放不重复用户话、旧消息
  回退、错误消息跳过与连续用户合并、结尾用户丢弃、轮数 0、按轮截取、空列表；
  `tests/agentChat.test.ts` 新增 1 条：收尾把 turns 存进消息。
- `npm test` 1195 条全过；`tsc --noEmit` 通过；`cargo check` 通过（仅原有
  `anthropic_body` 未使用警告）。
- 网络错误文案现在形如
  `openai request failed: error sending request for url (...): tcp connect error: ...`。

### 缓存友好的上下文（2026-12-12）

**问题**
- 每一步都把「当前计划项 + findings 摘要」拼进 system。system 是缓存前缀的
  开头，它一变，整条请求（工具 + 文档 + 历史）全部失去前缀缓存；一次 10 步
  核查几乎 0 命中，折扣等于没买。
- 计划翻页时 `compactHistory` 改写历史中段：从改动点到末尾的缓存全部作废。
  省下的 token 常常抵不过重算的代价，模型还会忘掉刚读到的原文。
- 我们从未解析供应商的 usage，无法知道命中率，也就无法判断「裁剪是否划算」。

**实现**
- 不再逐步注入提示：当前计划项已经在 `update_plan` 的结果里，findings 已经在
  `record_finding` 的结果里；`system` 与整段对话前缀全程不变，请求是严格
  **只追加**的。只有 `forceDeliver` 时追加一次收尾提示（改最后一条结果，
  而那之后不再有请求）。
- 运行中不再调用 `compactHistory`；体量改为从源头控制：
  - `fetch_url` 默认正文上限 20k → **8k** 字符（模型仍可要求到 40k）；
  - 新增窗口守卫：`promptUnits(system, turns)` 超过「文档 + 历史」预算时置
    `forceDeliver`，这一步起撤掉工具、`unfinished` 返回 false，并追加
    `DELIVER_NOW`，要求模型带着已有结果收尾，而不是改写历史。
- 解析 usage，进诊断：
  - OpenAI / DeepSeek / MiMo / LongCat 等：对确认支持的服务附带
    `stream_options.include_usage`，读 `prompt_tokens_details.cached_tokens`
    或 `prompt_cache_hit_tokens`；若网关不认这个字段（4xx 且点名它），
    自动去掉重发一次，不影响对话；
  - Anthropic：`message_start` 的 `cache_read_input_tokens` /
    `cache_creation_input_tokens`，`message_delta` 的 `output_tokens`；
  - Ollama：`prompt_eval_count` / `eval_count`。
  - `yizi://ai-step-done` 增加 `usage`；前端合并进 `StepResult`，`trace` 累加
    并计算命中率。
- 「本次运行」新增「Token（进/出）」与「缓存命中 %」；供应商没报就不显示。
- 跨请求裁剪（`compactHistory` + 检查点摘要）保留为下一步，尚未接线。

**验证**
- TypeScript：`agentMetrics` 新增用量累加与命中率；`agentRunChat` 改为断言
  「执行步 system 逐字相同、长文原样保留、不注入摘要」；`agentFetch` 默认
  值改为 8000；`agentRoom` 新增 `promptUnits`。
- Rust：`ai_proxy::tests` 新增 OpenAI 两种 usage 形状与 Anthropic 分帧用量，
  4 条通过。
- `npm test` 1197 条全过；`tsc --noEmit` 通过；`check-i18n --strict` 缺失 0 键。

### 停止原因可见，长任务不再被 10 分钟掐断（2026-12-12）

**问题**
- 真实使用（LongCat-2.5，上下文轮数 20）里，核查类任务跑到一半就停：
  前端整体时限仍是 10 分钟，而推理模型一步就要几十秒，10 步左右就被掐断。
- 出错或被取消时，`finishError` 直接替换整条助手消息，把已经跑出来的
  `steps` / `plan` / `findings` / `trace` 全部丢掉。用户只看到一行红字，
  看不到停在哪、用了多少 token —— 这也是「没有 tokens 数据」的直接原因。
- 缓存命中为 0 时，诊断行把「缓存命中」整个藏起来，看起来像没统计。
- MiMo 的默认模型 `mimo-v2.5` 已不在服务端模型列表里，选中它的请求直接
  400 `Unsupported model`。

**实现**
- 单次请求时限 10 → **20 分钟**，超时文案写明是 20 分钟上限。
- `finishError()` 保留 `steps / plan / findings / trace / turns`，只替换
  `content` 与 `error`：失败或取消后仍能看到执行到哪一步、token 与缓存。
- 诊断行：有 usage 就显示「缓存命中」，**0% 也显示**；一步都没拿到 usage
  时显示「供应商未报告」。
- `trace.forced` 记录「上下文到顶、提前收尾」，诊断行用警示色标出，不再
  静默变成一次「没做完」。
- MiMo 默认模型改为 `mimo-v2.6-pro`，提示更新为
  `mimo-v2.6-pro · mimo-v2.6-flash · mimo-v2.6-pro-ultraspeed`。

**验证**
- 直接对 LongCat-2.5 发流式请求：`stream_options.include_usage` 返回
  `prompt_tokens_details.cached_tokens`，重复前缀命中 1408/1454（约 97%）。
- 新增测试：`finishError` 保留轨迹与 trace；`forcedDelivery` 进入指标。
- `npm test` 1199 条全过；`tsc --noEmit` 通过。

### 打字确认历史提纲也按节写入文档（2026-12-16）

**问题**
- 只有点「按提纲写」按钮才会把提纲作为 `outline` 交给逐节批量执行；
  用户在对话里直接打字「确认」「按这个写吧」时，路由模型把它当成普通对话
  回答，结果直接在气泡里开始写全文，没有转成计划，也没有写进文档。

**实现**
- `route.ts`：`route` 工具新增 `use_outline` 字段，提示词说明：历史里有提纲且
  用户确认/要求按提纲写正文时置 true，并选 kind=compose/style=direct/
  target=document|end/outline_first=false；若用户想改提纲或只是提问则 false。
- `chat.ts`：`ChatRequest` 新增 `outlineContext`；路由返回 `use_outline=true`
  时用历史提纲调用 `detectComposeBatch()` 逐节写入文档（与按钮同一路径）；
  同时保留常见确认措辞作为兜底。
- `AIChatPanel.tsx`：普通发送时若上一条助手消息是未消费的待确认提纲，自动
  附带 `outlineContext` 给路由步判断；按钮路径仍显式强制按提纲写。
- 空文档按提纲写时目标设为 `document`（非空文档追加到 `end`）。

**验证**
- `tests/agentRoute.test.ts` 新增 1 条：打字「确认，按这个写吧」+ 路由
  `use_outline=true` → 一次路由 + 两节生成、计划条 2 项、write 事件写文档、
  无 text 气泡正文、批量状态 done。
- `npm test` **1258 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过。

### 修复「大标题 + 编号列表」提纲只拆成一节导致长时间卡住（2026-12-16）

**问题**
- 模型生成的提纲常见形态是 `# 论文题目`，下面用 `1. **标题** —— 说明` 编号
  加粗列表列出各节。旧 `parseOutline()` 只在没有标题时才按列表项分节；遇到
  单个大标题时把它当成唯一小节，结果计划显示 `0/1`，整篇论文被塞进一次
  模型调用，长时间停在第一节。

**实现**
- `batch.ts`：
  - 抽出 `listOutlineSections()`：识别顶层编号/项目符号列表（跳过缩进子项）；
  - 只有一个大标题且下面有 ≥2 个列表项时，标题作为文档总标题、列表项作为
    各节；按标题只切出一节但存在多个列表项时同样回退为列表分节；
  - `cleanOutlineTitle()` 去掉加粗符号、编号，并在冒号/破折号前取短标题，
    计划条与生成小标题不再带 `**`；列表项完整内容保留为 brief。
- 更新 `tests/agentBatch.test.ts` 回归用例（复现截图里的编号加粗提纲）。

**验证**
- `npm test` **1257 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过。

### 对话顶部快速切换有 Key 的厂商与模型（2026-12-16）

**问题**
- AI 面板顶部只把「厂商 · 模型」当静态文字显示，切换需要打开设置弹窗；用户
  配了多个 API Key 时无法在工作区直接切换。

**实现**
- `AIChatPanel.tsx`：顶部厂商、模型分别变为带向下三角的按钮：
  - 点厂商：通过 `ai_has_key` 查询 `PROVIDERS`，只列出确实保存了 API Key 的
    厂商（没有 Key 的不列）；无可用厂商时提示去设置添加。切换时保存当前厂商
    配置并加载目标厂商已保存配置或默认模型。
  - 点模型：合并当前模型、默认模型、`modelHint` 预设与 `ai_list_models` 拉取
    的模型列表（带缓存，失败回退预设），点击即切换并写入 `aiProviderConfigs`。
  - 菜单点击外部/Esc 关闭；菜单在面板内定位，不超出窄面板。
- `ai-providers.ts`：新增 `presetModels()` 供预设模型去重合并。
- 16 个语言文件新增 3 个 `ai.*` 键；`tests/agentEvents.test.ts` 增加模型预设
  去重测试。

**验证**
- `npx tsc --noEmit` 通过；`npm test` **1257 条全过**；`npm run build` 通过。

### AI 助手重构阶段 D：降噪、性能与能力边界打磨（2026-12-16）

**问题**
- 流式输出每个 chunk 都触发一次 `setMessages` 与整棵消息树重渲染，长文本/长思考
  容易掉帧；同一帧内大量相邻片段没有合并。
- 多步任务没有显示步骤预算；已知内部错误（超时、模型误调工具、空小节、找不到
  章节、超长请求）以英文原文出现在主界面；路由理由/澄清问题未要求使用界面语言。
- 轨迹摘要行仍用 `truncate` 截断，长内容首行看不全。

**实现**
- `panel-steps.ts`：新增 `coalesceChatEvents()`：同一帧内相邻 `text` / `thinking` /
  `stepText` / `write` 合并为一条，同一工具 `toolProgress` 取最大进度，其它事件
  保持原顺序；`step` 事件写入 `stepProgress { index, max }` 存入消息。
- `AIChatPanel.tsx`：流式事件按帧缓冲（`requestAnimationFrame`），
  `contract / proposal / writeBreak / writeRollback / done / error` 立即冲刷，
  其余同帧合并后再应用；`TaskHeader` 显示「第 N/M 步」，接近步数上限时变色提示。
- `panel-helpers.ts`：`finishError()` 对已知内部错误做本地化映射（超时、直接回复时
  调工具、空小节、找不到章节、超长请求），未知错误保持原文；
  `AgentTrace` 摘要行改为 `break-words` 不截断。
- `route.ts` / `chat.ts`：路由提示词要求理由、澄清问题与选项使用用户界面语言。
- 16 个语言文件新增 6 个 `ai.*` 键；新增 `tests/agentEvents.test.ts` 并加入
  `package.json` 显式测试列表。

**验证**
- `tests/agentEvents.test.ts` 3 条：同帧事件合并与顺序、步骤预算记录、已知错误
  本地化与未知错误保留。
- `npm test` **1256 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过
  （含 i18n 严格检查、docs 同步与首屏体积预算）。

### AI 助手重构阶段 C：按文档会话、持久化与交互保护（2026-12-16）

**问题**
- 对话只存在 `AIChatPanel` 的 `useState` 里：刷新/重启就丢，切换文档共用同一条
  对话，没有多条会话，也没有导出；待确认修订与运行状态也未区分。
- 关闭面板会主动 `ai_cancel`，任务被取消，重新打开什么也没有；点清空直接删除
  无确认；预览模式下没有只读提示；运行中切到其他标签页会继续把内容写进当前
  激活的文档。
- 「撤销本次任务」只能手动 Ctrl+Z，批量逐节写入需要按节撤销。

**实现**
- 新增 `src/agent/sessions.ts`（纯逻辑 + Storage 注入）：
  - 会话库 `yizimarkdown-agent-sessions`，按文档键（`remote:path > path:path >
    tab:id`，无文档为 `general`）保存多条会话与每文档上次打开的会话；
  - 标题取第一条用户消息前 28 字；按更新时间倒序，单文档最多 20 条；
  - 恢复时整理中断状态：流式中助手消息收成 `stopped`、批量 `running` 单元
    收成 `stopped`（已完成保留，可继续/重试）；修订批量里未接受的
    `awaiting_review` 单元退回 `stopped` 并清掉计划待确认标记，不跨重启套用；
    空占位消息丢弃；恢复消息标 `restored`；
  - 配额不足时保留最近 75% 内容重试；提供导出 JSON（含轨迹/诊断/计划状态）；
  - 会话迁移 `migrateSessions()` 并在 `editorStore` 的 `updateTabFilePath` /
    `setTabRemote`（保存 / 另存 / 云端身份变化）中与行内 AI 历史一起迁移。
- `App.tsx`：传入 `docKey={sessionDocKey(tab)}` 与 `onUndoTask`。
- `Editor.tsx`：`undo(steps)` 支持按写入组次数撤销（批量逐节写入每节一组）。
- `AIChatPanel.tsx`：
  - 按 `docKey` 加载/切换会话，消息变化 250ms 防抖落盘，`beforeunload`
    与卸载时同步未落盘内容；恢复后重新打开文档能看到上次会话、计划与进度；
  - 会话栏：下拉切换会话（运行中禁用，避免写错会话/文档）、新建会话、
    导出会话与诊断（复制 JSON 并给反馈）；
  - **关闭面板不再取消任务**（移除 `!open` 取消 effect），重新打开自动滚到
    最新位置；切换标签页/文档时若任务还在跑会先取消，防止写入另一个文档；
  - 清空改为确认弹层（取消/清空），确认后才取消任务并清空当前会话；
  - 预览/只读模式显示降级提示；消息底部为已完成的直接写入/逐节写作提供
    「撤销本次任务」按钮（恢复消息不显示）；
  - 16 个语言文件新增 10 个 `ai.*` 键。
- `tests/agentSessions.test.ts`（新文件，加入 `package.json` 显式列表）。

**验证**
- `tests/agentSessions.test.ts` 6 条：会话键（通用/文档/云端）、多会话排序与
  标题、刷新恢复整理（中断批量与修订待确认不跨重启）、保存/另存迁移、删除与
  导出（含 trace）、损坏存储安全回退。
- `npm test` **1253 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过。

### 需求不清晰时先向用户确认（2026-12-16）

**问题**
- 路由步虽然改由模型判断任务约定，但每次都强行给出 kind/style/target 并直接
  执行；「帮我写点东西」「处理一下这段」这类缺主题、缺目标、指代不明的请求
  会按猜测开始写或改，可能白跑一整轮甚至写错位置。
- 执行前没有「先问清楚」的分支。

**实现**
- `route.ts`：
  - `route` 工具新增 `needs_clarification`、`question`、`options` 字段；
    `RouteDecision` 新增 `clarify?: { question; options }`。
  - 路由提示词要求**只在真的无法安全判断时**才提问（缺主题/目标、指哪段不明、
    指令矛盾），给出 1 个简短问题与 2–4 个可点击选项；有合理默认或历史已说明
    时不要打断用户，小歧义用默认继续。
  - `parseRouteArguments()` 解析澄清信息：问题为空的澄清视为无效；选项去空、
    限 4 个。
- `chat.ts`：路由返回 `clarify` 时直接以问题作为回复结束（`done.clarify`），
  不进入写作/修订/工具通道，保留 [用户原话, 助手问题] 两轮历史，用户回答后
  模型能带着上下文继续判断。
- `panel-helpers.ts` / `AIChatPanel.tsx`：`finishReply()` 增加 `clarify` 参数
  存入 `ChatMessage`；当前最后一条助手消息下方渲染可点击选项按钮，点一下即
  把选项作为用户回复发送；也可以直接在输入框输入补充说明。

**验证**
- `tests/agentRoute.test.ts` 新增 2 条并更新 schema 断言：解析澄清问题/选项
  （问题缺失不拦截）；不清晰需求只做一次路由调用、不产生 contract/write/
  proposal，回复问题并带 `clarify` 与两轮历史。
- `tests/agentBatch.test.ts` 新增 1 条：澄清问题与选项通过 `finishReply` 落到
  消息上。
- `npm test` **1247 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过。

### 修正逐节写作时编辑区仍不跟随滚动（2026-12-16）

**问题**
- 上一个滚动修复在直接写入里把 `EditorView.scrollIntoView(pos + chunk.length)`
  作为 effect 和插入放进同一事务：位置按旧文档坐标映射时可能落到文末之外，
  且每节开始时仍可能被误判。写入触发的 scroll 事件若因底部留白离底超过阈值，
  也会把「跟随」关掉，导致下一节开始在视口外继续写。

**实现**
- `Editor.tsx`：
  - 直接写入改回事务的 `scrollIntoView: scroll`，跟随新选区；`followOutputRef`
    跨写入组保留，每节首块沿用上一节的跟随状态。
  - 程序滚动前记录 `lastOutputScrollAtRef`，250ms 内由自身滚动产生的 scroll 事件
    不判成用户上翻；监听 `wheel` 向上滚动立刻暂停跟随，滚回底部由 scroll 事件恢复。

**验证**
- `npx tsc --noEmit` 通过；`npm test` **1244 条全过**；`npm run build` 通过。

### 批量任务终结小结与流式输出滚动跟随（2026-12-16）

**问题**
- 按提纲逐节写完后，`runBatch()` 只把 `reply` 置空、`turns` 里放内部标记，对话气泡
  没有任何终结反馈；用户看不出任务已完成、写了几节、内容在哪。修订批量同理。
- 编辑区直接写入的滚动判断只在新 writer 内部按瞬时距离算；每节结束 `writeBreak`
  后下一节另开 writer，滚动跟随丢失，活动光标跑到视口外继续生成。
- 对话区自动滚动只依赖 `messages / streamingId`，计划条/核查结论出现改变可视高度
  时不跟；用户之前上翻后发送新消息也不会回到跟随状态；轨迹里的步骤正文输出框
  （`max-h-80 overflow-y-auto`）只有静态滚动，没有流式跟随。

**实现**
- `panel-helpers.ts`：新增 `batchSummary(batch, t)`：完成时按 compose/revise 输出
  「已写完 N/M 节 / 已完成 N/M 节修订」；停止/失败输出「已停在第 N/M 节，已完成的
  内容保留」；`finishError()` 新增可选 `summary`，正文为空时用它作为气泡内容，同时
  保留独立错误说明。
- `AIChatPanel.tsx`：每个请求的 `chatEventHandler` 记录最后一次 `batch` 状态，
  `done` / `error` 时把小结交给 `finishReply` / `finishError`；对话自动滚动 effect
  补齐 `latestPlan` / `latestFindings` 依赖，并在 rAF 内再次确认仍在跟随；发送消息 /
  继续批量时恢复跟随状态。
- `Editor.tsx`：新增跨写入组保留的 `followOutputRef`，由编辑区滚动事件维护（距底部
  < 96px 为跟随，上翻即暂停，回到底部恢复）；直接写入用显式
  `EditorView.scrollIntoView(cursor, { y: 'nearest' })` 跟随，不再因换节重置。
- `AgentTrace.tsx`：步骤正文输出改为 `LiveOutput`，与思考框一致：运行时若在底部就
  跟着滚，用户上翻时不抢。
- 16 个语言文件新增 3 个 `ai.batch*` 文案。

**验证**
- `tests/agentBatch.test.ts` 新增 1 条：完成/停止/修订批量小结文本生成，以及停止
  时 `finishError` 把小结放进正文并保持 `stopped`。
- `npm test` **1244 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过。

### 长篇按提纲逐节写作（2026-12-16）

**问题**
- 用户确认提纲后，「按提纲写」仍走单步直写：整篇论文一次模型调用必须
  在单次输出上限内写完。篇幅超过模型 output max tokens 时任务在中途截断，
  停止后也不能从断点继续，提纲没有变成可执行的节。
- 提纲只是对话气泡里的 Markdown 文本，不是进度单元，无法逐节显示完成/
  当前节/待写，也不能在一节失败时只重试该节。

**实现**
- `batch.ts`：
  - 新增 `parseOutline()`：把确认的 Markdown 提纲拆成文档总标题 + 各节
    （标题原文、说明/要点，子标题与要点归入所属节）；无标题时退回列表项/
    单单元；新增 `detectComposeBatch()` 生成 `op: 'compose'` 的批量状态，
    保存完整提纲、总标题与每节 heading/brief 供继续/重试。
- `prompt.ts`：新增 `buildComposeSectionPrompt()`：每次只写指定一节，要求
  输出精确标题行（首节带文档总标题一级标题）、遵守提纲要点、不加解释/编号。
- `chat.ts`：
  - `ChatRequest` 新增 `outline`（面板点「按提纲写」时传入提纲原文与原始请求），
    不再依赖模型对固定确认句的二次分类；只读模式仍不能写文档。
  - `runBatch()` 支持 `op: 'compose'`：逐节独立调用模型（无工具、关思考），
    每节经 `IdStripper` 过滤后通过 `write` 事件流式追加进文档，节间补空行，
    每节结束发 `writeBreak` 关闭撤销组；更新真实 `batch` / `plan` 进度与字数。
  - 停止/失败时发 `writeRollback` 撤回半截当前节，已完成的前节保留；继续/
    重试从第一个未完成单元重新写该节。结束标记区分写入与修订。
- `writeSink.ts` / `Editor.tsx`：`AgentWriteHandle` 新增 `rollback()`，删除
  本次写入句柄追加的全部文本（不影响已结束的前面各节）。
- `AIChatPanel.tsx`：处理 `writeBreak` / `writeRollback`；「按提纲写」把当前
  提纲消息内容与之前的用户请求传给 `runChat`，用户气泡显示「按提纲写」。
  批量继续/重试按钮自动覆盖逐节写作任务。

**验证**
- `tests/agentBatch.test.ts` 新增 3 条：提纲解析（标题/子要点/列表兜底）、
  按提纲逐节写作（3 节 = 3 次无工具调用、流式写入、3 次 writeBreak、计划与
  进度完成 3/3）、中途停止撤回半截当前节并保留已完成节、继续从断点节写完。
- `npm test` **1243 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过。

### 意图判定改由路由模型给出任务约定（2026-12-16）

**问题**
- 阶段 A 的 `classifyTask()` 用正则关键词判断 kind/style/target/outlineFirst。
  关键词无法穷尽：「写论文，要有文献引用」被「引用」误判成核查，已修过一次，
  但下一次换个说法仍可能误判；也不符合 agent 应由模型理解意图的逻辑。
- 路由步原本只判断 direct / plan / plan_fast，任务类型与落点仍由本地规则决定，
  模型没有机会纠正关键词的错误。

**实现**
- `route.ts`：
  - `route` 工具扩展字段：`kind`（answer/compose/revise/research/structure）、
    `style`（reply/direct/review）、`target`（chat/document/cursor/end/selection）、
    `outline_first`，与 mode 一起在一次轻量调用里给出完整任务约定；
  - `parseRouteArguments()` 解析可选 contract；字段不全时 contract 缺省，
    由本地规则兜底（兼容旧调用/路由失败）；
  - `buildRoutingPrompt()` 明确要求按语义判断而非表面词，说明各字段含义、
    编辑已有文本必须 review、确认对话中的提纲时 outline_first=false，并带上
    文档是否为空、提纲及只读模式约束。
- `task.ts`：新增 `contractFromDecision()` 把模型约定转成 `TaskContract`，并做
  安全校正：只读模式强制 answer/reply/chat；answer/research 不写文档；修订/
  结构调整强制 review；研究类强制多步（走工具）；空文档不出现 selection；
  仅当没有模型约定时退回 `classifyTask()`（规则只作兜底，不再作为主判定）。
- `chat.ts`：`runChat()` 在分流前先执行路由步（`router: true` 时），拿到
  contract 后再决定提纲 / 批量 / 单步直出 / 计划循环；路由无效时退回原规则。
  无论问答、短文案还是长篇写作，生产路径都先由模型理解意图，再决定落在哪、
  何时生效。

**验证**
- `tests/agentRoute.test.ts` 新增 3 条并更新 schema 断言：解析完整模型 contract；
  关键词会误判的消息按模型判定走对话直出；消息不含关键词但模型判为长篇时
  仍走提纲流程；路由无效时仍退回本地规则。
- `npm test` **1240 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过。

### 写作请求误判为核查与空白文档无法提议写入（2026-12-16）

**问题**
- 「撰写一篇5000字论文……要有中英文摘要，以及文献引用」被分类为
  「核查 · 对话回复 · 对话」：`LINK` 匹配了「文献引用」里的「引用」，
  且 research 分支在 compose 判定之前，排除编辑词的正则又没有「写/撰写」，
  于是进入通用 agent 循环/计划，模型在空白文档上反复 `propose_edit`。
- `propose_edit` 的 `append` / `insert_at_cursor` 在空白文档返回
  「Not applied: the document is empty. There is nothing to append to.」，
  与系统提示「空白文档请用 append 提议内容」相矛盾；模型多次失败后流程空转。
- 计划步被拒是因为 `update_plan` 要求多步计划带 `doneWhen`、标题不能过宽
  （首错只拒一次），这属于正常校验，不是写入失败原因。

**实现**
- `task.ts`：
  - `LINK` 去掉裸词「引用」「来源」，只保留 URL / 链接 / 网址 / 网页等；
  - 先算 `reviseIntent` / `composeIntent`，只有两者都不成立时才进入
    research 分支；明确要写/改文档时不被「引用」「链接」误判。
- `edit.ts`：`placeAtWholeDocument()` 在空白文档也生成写入提议：
  `block: ''`、范围 `{start:0,end:0}`、`expected: ''`，内容为去除首尾空白的
  新文本；用户接受后即插入文档开头，不再返回「nothing to append to」。
- 写作请求现在按长篇创作走提纲确认流程（先给提纲，再按提纲写/直接写）。

**验证**
- `tests/agentTask.test.ts` 新增 1 条：5000 字论文含文献引用分类为 compose、
  target document、outlineFirst。
- `tests/agentBatch.test.ts` 新增 2 条：复现该消息走单次提纲调用、无工具调用
  与修订提议；空白文档 append 生成可接受的提议（from 0 to 0，正文正确）。
- `npx tsc --noEmit` 通过；`npm test` **1237 条全过**；`npm run build` 通过。

### AI 助手重构阶段 B：批量执行、真实进度与能力边界（2026-12-16）

**问题**
- 逐节润色/翻译整篇文档仍依赖模型自己拆分和逐段调用工具，进度来自模型
  自报，停止或失败后不知道已完成几节、哪一节没做完，也无法继续。
- 一次请求「写 1000 章」「永不完结」这类明显超出单次运行能力的任务，模型
  会直接开始，最后草草收尾或中途耗尽步数。
- 结构化长篇只在任务约定上标记 `outlineFirst`，没有提纲确认交互：用户不能
  先看提纲再决定按提纲写、改提纲还是直接写。
- 工具结果在主界面直接展示给模型看的英文原始返回，路由判断理由不可见。

**实现**
- 新增 `src/agent/batch.ts`：程序按顶层标题（无标题时按正文段落）确定性切节，
  用户点名范围（「第 2 到第 4 节」）时只选对应单元；识别 translate / polish /
  proofread / rewrite 操作；生成单元列表、完成数、下一单元、`PlanItem` 映射
  与按标题重新定位片段。
- `chat.ts`：
  - 新增 `batch` 事件与 `runBatch()`：逐单元调用模型只改写该节、检查后经
    `proposeEdits` 提交单元级修订（仍待用户接受）；每单元更新真实进度与字数，
    无改动不生成提议仍标记完成；停止/超时保留已完成单元并把当前单元标为
    `stopped`，失败标 `failed`；支持 `batchResume` 从第一个未完成单元继续/重试。
  - 契约校验：`capabilityProblem()` 在执行前拒绝超长请求（>20 章或 >30,000
    字/永不完结），给出「先出提纲 / 只写一节 / 缩短请求」选项；
  - 新增 `runOutline()`：长篇先一次调用生成提纲流进对话气泡（`done.outline`），
    不写文档；用户确认「按提纲写 / 直接写」后按单步直写执行。
  - `oneStep()` 支持 `onChunk` / `suppressText` / `suppressThinking`，供批量
    单元统计字数且不污染气泡。
- `prompt.ts`：新增 `buildBatchUnitPrompt()`（单节改写规则、输出整节 Markdown、
  禁止编号/解释）与 `buildOutlinePrompt()`（只出提纲）；都复用
  `plainDocumentSection()` 不带块编号。
- `task.ts`：导出 `requestedSize()`、`capabilityProblem()`、
  `isOutlineConfirmation()`；`MAX_CHAPTERS_PER_RUN` / `MAX_CHARS_PER_RUN`。
- 面板与轨迹：
  - `AIChatPanel`：`TaskHeader` 显示批量 `已完成/总数 · 状态 · 当前节 · 已生成字数`
    与路由理由；停止/失败后提供「继续（剩余 N 节）/ 重试当前节」按钮；长篇
    提纲消息下方提供「按提纲写 / 修改提纲 / 直接写」；`PlanDock` 改为取最近一条
    带计划的消息，用户再发一句话也不会消失。
  - `AgentTrace` 工具结果改成中文一句摘要（读取/搜索/修改/网页/核查/计划），
    模型看到的原始英文返回收进可展开详情；`panel-steps.ts` 新增 `toolSummary()`，
    `route` 事件落到 `routeReason`。
  - 16 个语言文件新增 19 个 `ai.*` 键。

**验证**
- 新增 `tests/agentBatch.test.ts`（9 条）：按标题/段落切节与范围选择、计划项
  状态、逐节润色 5 节完成 2 节后停止显示 2/5 并可继续补齐 3 节、无改动不产生
  提议、1000 章/永不完结前置拒绝且不调用模型、长篇先出提纲不写文档且确认后
  直写、路由理由与工具摘要键。
- `npm test` **1234 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过
  （含 i18n 严格检查、docs 同步与首屏体积预算）。

### 直写文档去掉块编号（2026-12-16）

**问题**
- 直接写入文档时，模型生成的内容开头带着 `[#p4km] ` 这样的块编号。根因是
  `buildComposePrompt()` 复用了给工具编辑用的 `documentSection()`，它把文档
  按 `[#id]` 标好再交给模型；模型照着抄进了正文。

**实现**
- `buildComposePrompt()` 改用 `plainDocumentSection()`：给写作模型的文档是
  纯 Markdown，不带任何块/句子编号（仍受预算裁剪与提纲说明）。
- `writeSink.ts` 新增 `stripBlockIds()` 与流式 `IdStripper`：去掉每行行首的
  `[#id]` / `[#id.n]`，支持编号被切在两个 chunk 之间；普通正文里的方括号
  不受影响。
- `chat.ts` 的 `runDirect()` 直写路径接入 `IdStripper`；非流式补发与历史
  标记字数使用清理后的文本。
- 提示词仍保留「不要写编号」的规则作为第二道防线。

**验证**
- `tests/agentTask.test.ts` 新增 4 条：整段清理、跨 chunk 流式清理、普通方括号
  不误删、写作提示词不含实际块编号。
- `tests/agentDirect.test.ts` 新增 2 条：流式与非流式直写都去掉块编号。
- `npm test` **1225 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过。

### AI 助手重构阶段 A：任务约定、直出与流式可见（2026-12-16）

**问题**
- 文档面板里的所有模型正文都通过 `stepText` 写进 `steps[].output`，而气泡只在
  `m.content` 非空时渲染；`content` 直到 `done` 才写入，轨迹里又被
  `max-h-12 overflow-hidden` 截成 3 行。长任务执行过程中看不到生成了什么。
- 停止时 `finishError` 把 `content` 清空；用户停止后已经生成的内容消失，轨迹
  仍显示「完成」。
- 空白文档写短文案也要经过路由/计划/`propose_edit` 待确认；简单问答也走多步
  agent；请求没有「做什么、落在哪、何时生效」的约定。
- 出错时整条消息被红字替换，轨迹、计划、用量丢失；成功/停止/出错/超时状态
  无法区分。

**实现**
- 新增 `src/agent/task.ts`：保守规则判定任务约定（kind / style / target /
  scale / outlineFirst），模式只读不写文档；带链接/核查措辞走工具通道；
  长篇标记 `outlineFirst`；`usesDirectChannel()` 只放行单步 reply 与短 compose。
- `chat.ts`：
  - 新增 `contract` / `write` 事件；`done` / `error` 携带 `status`；
  - `runDirect()` 单步直出：问答用 ask 提示词 + `tools: []`，片段发 `text`
    事件流式进气泡；短文案用 `buildComposePrompt()`，片段发 `write` 事件流式
    进入文档；非流式供应商没有 chunk 时在 `done` 前补发一次；
  - 直写完成后气泡正文为空（不重复展示），历史里记一条写入标记；
  - 取消/超时/出错/上下文到顶分别标记 `stopped` / `timeout` / `error` /
    `limited`；取消与报错不再清空已生成内容。
- `src/agent/prompt.ts`：新增 `buildComposePrompt()`（只输出文档 Markdown、
  禁止解释与块 ID、按文档语言）。
- `src/agent/writeSink.ts` + `Editor.tsx`：`beginAgentWrite(target)` 在光标/文末
  流式追加，文末追加补空行；首次写入与 `finish()` 用 `isolateHistory` 隔离，
  整次写入一次 Ctrl+Z 退回；停止/出错也 `finish()` 保留已写部分。
- `App.tsx` / `AIChatPanel.tsx`：
  - 接入 `beginAgentWrite`；`contract` 事件更新任务约定；`write` 事件转发到
    文档写入句柄；`done` / `error` 前 `finishWriter()`；
  - 每条助手消息顶部新增 `TaskHeader`：任务类型 · 写入方式 · 目标 + 真实状态
    （进行中/完成/已停止/出错/超时/上下文到顶）+ 已写入字数；
  - 正文与错误分开：`finishError` 不再覆盖 `content`，错误放 `errorMessage`
    单独显示；停止时若正文为空则把最后一步的 `output` 提升到气泡；
  - 流式时内容实时进入气泡可见；轨迹文本去掉 `overflow-hidden`，可滚动看全；
  - `AgentTrace` 接收 `status`，停止/出错/超时不再显示「完成」。
- 计划项增加 `awaitingReview`：提出修订时当前计划项标为「待确认」，后续
  `update_plan` 按 title+scope 保留该标记；`PlanDock` 显示「待确认」徽标。
- 16 个语言文件新增 20 个 `ai.*` 键。

**验证**
- 新增 `tests/agentTask.test.ts`（12 条）：短文案直写、改写走修订、问答直出、
  只读不写、链接/核查走工具、长篇标记、续写落点、长篇判定、问候不写文档、
  多步问答、文末分隔与写目标映射。
- 新增 `tests/agentDirect.test.ts`（6 条）：问答 `text` 流式、停止保留正文且
  stopped、空白文档 `write` 流式且气泡不重复、非流式补发 write、直写中途停止
  保留已写、改写提议把计划项标待确认。
- 更新/新增 `tests/agentChat.test.ts`（错误文案进 `errorMessage`、停止/出错
  保留正文、步骤正文提升、出错保留轨迹与用量）；`tests/agentRunChat.test.ts`
  调整只读用例为多步请求；`tests/agentRoute.test.ts` 配合「这一段写短」仍判改写。
- `npm test` **1219 条全过**；`npx tsc --noEmit` 通过；`npm run build` 通过
  （版本、Tauri 参数、i18n 1090 键、主题、docs、docs-site、首屏体积）。

### AI 助手产品模型与执行/反馈/落盘重构计划（2026-12-16）

**问题**
- 实测中，AI 在文档面板里流式生成的正文只进入 `steps[].output`（轨迹里被
  `max-h-12` 截断），正文气泡要等 `done` 才出现；用户停止后已生成内容被清空，
  轨迹仍显示「完成」。用户反馈「执行过程中看不到生成了什么」。
- 更深层的问题是产品模型未定：现在实现是「会改文档的聊天框」——对话是主体、
  文档是 `propose_edit` 的目标、进度靠调试轨迹表达；而写作工具需要
  「文档是产物、对话是控制台」。
- 空白文档生成、多步任务落盘、已有文本修改、会话归属（按文档还是全局）、
  停止/失败语义都没有统一规则，导致体验不一致。

**实现**
- 未改功能代码；把讨论确定的产品模型与完整改造计划写入
  `AGENT-PLAN.md` 第 11 节（2026-12-16 追加）：
  - 定位与任务约定（产出什么 / 落在哪 / 何时生效）及默认写入政策矩阵；
  - 三条已拍板规则：① 改写已有文本保留修订，计划区分「待确认/已应用」；
    ② 空白文档短文案直接流式写入，结构化长篇提供可选提纲（设置项默认开）；
    ③ 对话历史按文档绑定、可多条会话，无文档归「通用会话」；
  - 三种执行器：单步直出、程序编排的结构化批量、开放式 Agent 循环；单元级
    提交、停止保留、单步可达性校验、超长请求前置说明；
  - 反馈：固定状态条、流式内容出现在产出位置、计划条真实状态、轨迹降噪到
    「详情」、状态语义区分完成/已停止/出错/超时/上下文到顶；
  - 落盘两层含义（写缓冲区 vs 保存磁盘，沿用 `saveRouter`）、撤销组、并发
    冲突、按文档会话持久化与迁移、待确认修订不跨重启恢复；
  - 目标模块、阶段 A–D 的实施顺序与各阶段验收标准。

**验证**
- 仅文档变更：核对 `AGENT-PLAN.md` 新增章节结构与三条产品规则；
- 工作区代码未改，`git diff --stat` 只包含 `AGENT-PLAN.md` 与 `changelog.md`。

### 网页抓取：识别 JS 单页应用（2026-12-13）

**问题**
- `yizipaper.com` 的文章页读不到内容：服务器只返回约 7 KB 的 SPA 壳
  （`<div id="app">` + 「请启用JavaScript」），正文由脚本运行时渲染。
  `fetch_url` 只发 HTTP 请求、解析 HTML，不执行 JavaScript，于是拿回空正文。
- 模型把这个结果当成「这次没读到」，反复重试同一地址、反复向用户要材料，
  对话看起来卡在「请提供资料」上。

**实现**
- `src-tauri/src/web_fetch.rs`：
  - 新增 `javascript_shell()`：可读文本少于 200 字符，且 HTML 里有
    `id="app"` / `id="root"` / `id="__next"` 或「启用 JavaScript」标记时，
    不再返回空正文，而是明确报错：
    「This page renders its content with JavaScript… Do not retry the same URL:
    ask the user to paste the text, or give a static/API link.」
  - 允许 `application/json` 与 `+json`：美化后作为正文，模型可以直接读 API 地址。
- 系统提示 `FETCH_RULES` 增加一条：遇到靠 JS 渲染的站点不要重试、不要猜内容，
  请用户贴文本或换一个静态/API 链接。

**验证**
- 直接请求该文章页：HTTP 200、`text/html`、7,289 字节，`<div id="app">`，
  可读正文为空 —— 确认是 SPA 外壳。
- Rust 新增 2 条测试（JS 壳识别、JSON 美化），`cargo test web_fetch` 10 条通过。
- `npm test` 1199 条全过；`tsc --noEmit` 通过。

## v0.4.7

> **2026-12-06 发布**。用户向说明见 `docs/changelog/CHANGELOG-V0.4.7.md`。
>
> **更新重点**：HTML 导出适配手机与阅读工具条、Linux ARM64 与 tar 免安装包、启动与首屏体积优化，以及 Linux / macOS 12 的表格、演示与主题兼容修复。

### HTML 导出：移动端、页面搜索与品牌标识（2026-12-06）

**需求**
- 导出的 HTML 在手机上字号太小；需要页面内搜索；需要在传播时露出 YiziMarkdown 品牌。

**实现**
- 补 `<meta name="viewport">` 与响应式外壳：手机正文满宽、字号不低于 17px、代码块/表格可横向滚动；目录在 ≤900px 变为左侧抽屉。
- 新增阅读工具栏：全文搜索（高亮、上下条、`Ctrl+F` / `Esc` / `Enter`）、目录、A-/A+ 字号、明暗切换、回到顶部；字号与明暗记忆在 localStorage。
- Mermaid 图同时渲染亮色 / 暗色两版，导出页切换明暗时用 CSS 切换，避免暗色下保留亮色图的浅底浅字；PDF 固定使用亮色版。
- 文末固定品牌 footer（仅 `YiziMarkdown` 文本链接，无图标/说明）+ 桌面目录卡片底部品牌链接，指向 `https://md.yizigpt.com` 并带 UTM；`<head>` 补 title / description / generator / OG 元数据。
- 目录改为「固定标题 + 独立滚动列表」两层：标题不会被内容从背后顶开；目录过长时限制为 `min(58vh, 480px)` 的滚动卡片，不再一路顶到页面底部。
- 目录随正文滚动同步：当前章节高亮（强调色左边线 + 淡底），并自动把当前条目滚到目录可视区内，样式与应用内预览一致。
- 当前章节的高亮样式同时写入 builder 的 `SCREEN_CSS`，避免开发环境 `?inline` CSS 缓存导致脚本已经加上 `is-active`、页面却没有样式；导出页增加 `yizimarkdown-export-version = 2` 便于识别新文件。
- PDF / 打印路径保持纯内容：不注入 reader CSS、搜索、工具栏和品牌 footer。
- 新增 `src/styles/export-reader.css` 与 `src/lib/exportHtmlScript.ts`，导出仍为单文件、无外部依赖。

**验证**
- `tests/exportHtml.test.ts` 21 项通过；`tsc --noEmit`、`npm test` 829 项、`npm run build` 通过。
- 用 Chrome 390×844 设备模拟检查：`scrollWidth = clientWidth = 390`，字号 20px，目录抽屉、搜索 3 条命中、字号 20→21→19、明暗切换、文末品牌 footer 均正常。
- 用 40 条目录的桌面导出页检查：目录卡片高度 480px、内部滚动；滚动到「额外章节 15」时高亮同步为该项且目录内自动滚动 210px；标题栏始终在列表上方。
- 用当前应用实际导出的 55 标题文档检查：滚动到第 21 个标题时仅一个 `is-active`，目录内自动滚动 312px，强调色内阴影 / 淡底 / 500 字重生效；判断新文件可看 `yizimarkdown-export-version = 2`。

### Linux ARM64 与 tar 免安装包（2026-12-06）

**需求**
- 社区希望支持 ARM64 / AArch64 Linux，并提供 tar 包免安装方式。

**实现**
- CI 新增 `ubuntu-22.04-arm` 原生 ARM64 构建，产出 `arm64.deb`；与 x64 一样基于 Ubuntu 22.04，保持 glibc 2.35 兼容线。
- 新增 `scripts/make-linux-tar.sh`：从 deb 中取出可执行文件与 `usr/lib/YiziMarkdown` 资源，组装成 x64 / arm64 `tar.gz`，附 `.sha256`。
- 资源目录回退：Linux portable 运行时 Tauri 仍返回 `/usr/lib/YiziMarkdown`，但该目录不存在；现在只有目录真实存在时才写入 `RESOURCE_DIR`，否则回退到 exe 同级，tar 解压即可运行。
- 发布工作流为两个 Linux 架构都上传 tar；ARM64 先发 deb + tar，AppImage 待 linuxdeploy 的 arm64 支持验证后再补。

**验证**
- `cargo check`、`tsc --noEmit`、`npm test` 823 项、`npm run build`（含首屏体积门禁）通过。
- tar 脚本待 ARM64 runner 首次构建时验证。

### 模板管理预览铺满设置面板（2026-12-06）

**需求**
- 设置 → 模板，选中模板后的预览固定 240px 高，内容多时只能看到一小段，没有利用设置面板的剩余高度。

**实现**
- 模板管理改用与 Skill 管理一致的布局：预览区用 `fill` 撑满面板剩余高度，左侧模板列表同步拉高，内容多时在预览区内滚动。
- 编辑 / 新建模板时仍保持原有表单高度，只有查看预览时铺满。

**验证**
- 设置 → 模板选中「演示模式完全指南」，预览高度由 240px 提升到面板底部，内部可滚动；`tsc --noEmit`、`npm test` 823 项、`npm run build` 通过。

### Linux：实时模式表格方向键无法换格（2026-12-01）

**问题**
- Linux 版在实时模式的表格里，聚焦单元格后按 ↑ ↓ ← → 不换格（Windows 正常）；Tab / Enter 也时好时坏。

**原因**
- 单元格是 Shadow DOM 里的 `contenteditable`，而「光标是否在文本边界」读的是 `window.getSelection()`：
  - Chromium（Windows WebView2）对它只会返回锚在宿主上的空 Range，所以旧实现加了非标准的 `shadowRoot.getSelection()`；
  - WebKit（Linux WebKitGTK / macOS）没有 `shadowRoot.getSelection()`，`window.getSelection()` 同样把选区重定向到 body ⇒ `td.contains(startContainer)` 永远 false ⇒ 方向键判定「不在边界」，一次都不换格。
- 同一处根因还影响**写**光标：WebKit 上 `removeAllRanges() + addRange()` 传入 shadow 内的 Range 会直接把选区清空（实测 `rangeCount` 变 0），所以换格后光标也可能没有落点。

**实现**
- 新增 `src/lib/shadowSelection.ts` 统一读写 Shadow DOM 选区：
  - 读：Chrome 走 `shadowRoot.getSelection()` → WebKit 走标准的 `Selection.getComposedRanges({ shadowRoots })` → Firefox 退回 `document` 选区（其本来就能穿透 shadow）。
  - 写：Chrome 用 shadow 作用域的 `addRange()`；WebKit 改用 `setBaseAndExtent()`（`addRange()` 在 WebKit 会丢选区）。
- 表格 widget 的 5 处调用点（点击落点、进入单元格、`placeCaretAt`、边界判定、格式化后恢复选区）改走该模块。
- 边界判定抽成纯函数 `caretAtEdge`（`src/lib/tableCells.ts`）：读不到选区时一律不换格，避免用宿主上的假 Range 算出偏移 0 而乱跳。

**验证**
- 在 WebKitGTK 2.52.6 里用真实 Shadow DOM + contenteditable 验证：`getComposedRanges()` 能取到格内真实偏移；`setBaseAndExtent()` 落光标后再输入，字符出现在正确位置；`removeAllRanges()+addRange()` 确实会清空选区。
- 在 Chromium（Blink，等同 Windows WebView2 路径）里跑同一组探针，确认 `shadowRoot.getSelection()` 分支仍被优先命中、光标读写与方向键判定与旧版一致，Windows 行为不变。
- 新增 `caretAtEdge` 单测（折叠/非折叠、格内/格外、首尾边界、读不到选区），`npm test` 781 项通过；`tsc --noEmit`、`npm run build` 通过。

### macOS 12：实时模式表格方向键仍无法换格（2026-12-01）

**问题**
- v0.4.7 的 Linux 修复上线后，macOS 12.7.6 上方向键依然不换格，Tab / Enter 换格后光标也没落在预期位置；单元格里选中文字点加粗 / 斜体同样无效（标记插到格首）。

**原因**
- 上一版假定「WebKit 都支持 `Selection.getComposedRanges()`」，实测 macOS 12.7.6 的 WKWebView（Safari 17.6 / WebKit 605.1.15）**根本没有这个 API**：
  - `shadowRoot.getSelection()` → `undefined`；
  - `Selection.getComposedRanges` → `undefined`（字典式和变参式都不存在）；
  - `window.getSelection()` 把选区重定向成锚在 `BODY` 上的假 Range，`isCollapsed` 在有选区时也谎报 `true`。
- 于是 `readShadowRange()` 落到最后一条「document 选区」分支，返回 `BODY` 上的假 Range ⇒ `td.contains(startContainer)` 恒为 false ⇒ 方向键判定「不在边界」，一次都不换格。
- 反过来，**写**是好的：`setBaseAndExtent()` 落光标后输入，字符会出现在正确位置；`Selection.modify()` 和 `toString()` 也都是真的（只有 spec 的 `anchorNode` / `getRangeAt` 被重定向）。

**实现**
- `readShadowRange()` 的每条分支都加**落点校验**：Range 的 `startContainer` 必须先通过 `getRootNode() === shadow` 才算读到，否则试下一种写法；全都不是就返回 `null`。这样「读不到」变成可判定状态，而不再返回宿主 / `BODY` 的假 Range。
- `getComposedRanges` 同时兼容字典式 `{ shadowRoots }` 和 Safari 17–18.1 的变参式 `getComposedRanges(shadow)`，各自校验。
- 新增 `probeCaretEdge()`：读不到选区时用 `Selection.modify('extend', dir, 'character')` 向外扩一格，`toString()` 有内容 ⇒ 还能走（`interior`），没有 ⇒ 已在边界（`edge`）；扩到内容后用一次反向 `move` 把光标原样收回。有文本选区或引擎不支持 `modify` 时返回 `unknown`，把按键交回浏览器（例如用上下键收起选区）。
- 判定逻辑抽成纯函数 `caretAtEdgeWithProbe()`（`src/lib/tableCells.ts`）：有快照按偏移判断；无快照时 `edge` 换格、`interior` 只让左右键放行原生移动（上下键仍按单行语义换格）、`unknown` 一律不换格。
- 单元格格式化（`formatActiveCell`）在同样读不到 Range 时改用 `readShadowSelectedText()`：用 `toString()` 拿到的选中文字在格内 `indexOf` 定位，修掉「加粗插到格首」的问题。

**验证**
- 用系统自带 WKWebView（macOS 12.7.6）直接加载 dev server，`import('/src/lib/shadowSelection.ts')` 调用真实模块：
  - `readShadowRange()` 返回 `null`（能识别「读不到」，不再给出假 Range）；
  - 光标在 0 / 中间 / 末位时分别探测出 `edge` / `interior` / `edge`，且**探测前后光标位置不变**（随后插入字符落点均在探测前的位置）；
  - 有选区时 `toString()` 取到真实选中文字（`world`），探测返回 `unknown`，且 `readShadowRange()` 仍为 `null`。
- 新增 `caretAtEdgeWithProbe` 单测 4 组（edge / interior / unknown / 有快照时忽略探测），`npm test` 805 项通过；`tsc --noEmit` 通过。
- Windows（Chromium）与新 Linux（WebKitGTK）走可读快照分支，`probeCaretEdge()` 不会被执行，行为与 v0.4.7 一致。

### macOS 12：表格拖选没有高亮（看起来像「拖不动」）（2026-12-01）

**问题**
- 修好方向键后，macOS 12 上鼠标跨单元格拖选没有反应：单元格不变色，看起来像是选区根本没建立。

**原因**
- 拖选的 JS 逻辑本身是好的（在真机 WKWebView 里用合成鼠标事件验证，`r1c1..r2c2` 正确算出）。
  问题在**高亮**：选中底色是 `color-mix(in srgb, var(--editor-accent) 18%, transparent)`，
  而这台机器的 WKWebView 实测是 **WebKit 15.6 级别**（不是 Safari.app 的 17.6），
  `CSS.supports('color','color-mix(…)')` 为 false —— 整条声明被丢掉，单元格一点变化都没有。
- 同一个引擎版本还连带影响：悬停底色、`+` 按钮与表格右键菜单的 hover、属性面板 / 标题折叠的底色、
  「加粗」档的光标（`color-mix` 失效后光标整块消失）。

**实现**
- 表格 widget 与属性面板的 Shadow DOM 样式改用 `@supports not (color: color-mix(…))` 整块兜底：
  不支持时换成 `var(--editor-selection-bg)` / rgba 色块。
  ⚠️ 不能用「先 rgba、再 color-mix」的层叠兜底：`color-mix` 里带 `var()` 属于「计算后无效」，
  按规范该属性会被重置为初始值，连前面的兜底一起吃掉（实测踩过）。
- 散落在 CodeMirror 主题对象与内联 style 里的几处（属性面板底色、标题折叠底色、加粗光标）
  改为新增的 `supportsColorMix()`（`src/lib/cssFeatures.ts`）在 JS 里二选一。

**验证**
- 用系统 WKWebView 加载 dev server，`import('/src/lib/shadowSelection.ts')` 与真实 widget CSS 复现：
  合成鼠标从 `r0c0` 拖到 `r1c1`，`window.getSelection` 状态正确，且选中单元格计算样式为
  `rgba(0, 102, 204, 0.35)`（此前是 `transparent`）。
- `npm test` 805 项通过；`tsc --noEmit`、`npm run build` 通过。

**遗留**
- 只剩**纯装饰**的几处没有兜底：主题纹理（`--texture-*` 的 repeating-gradient）、禅模式光晕/回弹环、
  阅读器翻页闪光的 `@keyframes`。它们失效后就是不画那层纹理/动画，不影响任何可读性与状态判断。

### macOS 12：`color-mix()` 全量兜底（2026-12-01）

**范围**
- 系统扫了一遍 `globals.css` 与 `reader.css` 里所有 `color-mix()`，把「失效后会看不见 / 分不清状态」的
  全部补上 `@supports not (color: color-mix(…))` 兜底（装饰性纹理与光晕不动）：
  - 编辑器：技能/标签胶囊、拖拽中的标签预览、front matter 行底纹、设置里的更新说明卡片描边、
    下拉框键盘焦点环、禅模式滚动指示条。
  - 文档内 AI 浮层：全部次要文字色（34%~66% 混透明 → 实心 `--sel-toolbar-text`）、
    各种强调色淡底（skill / ctx active / history badge / history active / resize 把手 / chip 描边 /
    主按钮 hover）、输入框占位符。
  - EPUB 阅读器：外框与窗口控件、页码胶囊、HUD、脚注返回、菜单与分隔线、翻页步进器、跳转框、
    目录当前项与悬停、正文代码块/引用/表头底色、进度条、封面阴影与各条装饰细线。

**为什么不用层叠兜底**
- 统一写在 `@supports not` 里。`color-mix()`（尤其带 `var()`）属于「计算后才无效」，
  按 CSS 变量规范会把该属性重置为初始值，「先 rgba、再 color-mix」的写法会把兜底一起吃掉。

**回归验证（Windows / Linux 不受影响）**
- 在 Chromium（与 Windows WebView2 同引擎）里加载同一份 CSS：
  - `CSS.supports('color','color-mix(…)')` = true；所有 `@supports not` 块**不生效**；
  - 抽查计算样式仍是原始混色值：`.tab-drag-ghost` = `color(srgb 1 1 1 / 0.65)`、
    `.inline-ai-meta` 文字 = `0.62` 透明、`.reader-frame` = `0.88`、阅读器菜单描边 = `0.65`、
    阅读器 `pre` 底 = `0.06` —— 没有一条被兜底覆盖。
- 在 Chromium 里跑选区读取的等价探针：`shadowRoot.getSelection()` 存在，`readShadowRange()`
  返回快照（`inside=true`、`offset=3`），`probeCaretEdge()` 不会被调用 ⇒ 方向键走的是原可读分支。
- Linux 的 WebKitGTK 2.52.6 支持 `color-mix()`（≥ 2.40 即有），`@supports not` 同样不生效；
  `getComposedRanges()` 也走原来的可读分支。
- `tsc --noEmit`、`npm test` 805 项、`npm run build`（含主题/文档门禁）通过。

### macOS 12：实时模式「页面工作区」看不到底色（2026-12-01）

**问题**
- 设置里打开「实时模式 → 显示页面工作区」后，纸张四周没有工作区底色，纸张边框也看不见，
  看起来像开关没生效。

**原因**
- 与拖选高亮同一个根因：`--live-workspace-bg: color-mix(in srgb, var(--editor-text) 7%, var(--editor-bg))`，
  使用处是 `background: var(--live-workspace-bg)`。旧 WebKit 不支持 `color-mix()`，
  该 token 代入后无效 ⇒ 属性被重置为初始值（透明）；`--live-page-border` 同理，边框也没了。
- 顺带查出行内代码 / 代码块底色（`--code-inline-bg` / `--code-block-bg`）也是同一写法，同样失效。

**实现**
- 在 token 定义之后补一个 `@supports not (color: color-mix(…))` 块，按浅色 / 暗色分别给出等效 rgba：
  工作区浅色 `rgba(128,128,128,0.10)`、暗色 `rgba(0,0,0,0.42)`；纸张边框浅色 0.35 灰、暗色 0.14 白；
  行内代码 0.14 / 0.12，代码块 0.075 / 0.06。
- 另外把**状态指示**类的失效点一并兜底：划词工具条格式按钮（底色 + 描边 + 已启用态）、
  代码块语言标签与右上角控件（半透明 surface → 实心 surface）、已启用态强调色托底。

**验证**
- 用系统 WKWebView 加载真实的 `globals.css` 量计算样式：
  - 浅色：工作区 `rgba(128,128,128,0.10)`、纸张底色白、纸张边框 `rgba(128,128,128,0.35)`；
  - 暗色：工作区 `rgba(0,0,0,0.42)`、纸张 `rgb(30,30,30)`、边框 `rgba(255,255,255,0.14)`；
  - 划词按钮 `rgba(74,158,255,0.12)` + 描边 `0.35`、已启用态 `0.10`；代码块标签/控件拿到实心 `rgb(248,248,248)`。
- `tsc --noEmit`、`npm run build`（含主题/文档门禁）通过。

### macOS 12：主题 token 里的 color-mix() 运行期求值（表头/目录/行内代码…）（2026-12-01）

**问题**
- 阅读模式的表格表头没有主题底色（白纸白格），实时模式表格右侧 / 底侧 hover 出来的「添加列 / 添加行」窄条是固定的蓝色，不跟主题。

**原因**
- 主题文件（`src-tauri/themes/*.css`）通过**运行期注入**生效，里面不少结构性 token 用 `color-mix()` 定义：
  `--table-head-bg`（学术风暗色表头）、`--toc-bg`（55% surface 半透明）、`--inline-code-bg`、
  `--editor-selection-bg` 等。旧 WebKit 不支持 `color-mix()` ⇒ token 代入后无效 ⇒ 表头/目录透明。
- 主题文件是磁盘读进来注入的，不可能给 14 套主题各写一份 `@supports not` 兜底，CSS 层面无解。
- 窄条那处是我上一轮写的兜底色（固定 `rgba(74,158,255,…)`），只保证「看得见」但丢了主题色。

**实现**
- 新增 `src/lib/themeColorMix.ts`：主题 CSS 注入后（`commitThemeStyles`）遍历其中带 `color-mix()` 的自定义属性，
  **按浏览器算出的 computed 值**（`var()` 已代入、光暗分支已选中）做 `srgb` 预乘 alpha 插值，
  结果以**内联样式**写回 `:root`（优先级高于主题类选择器，不需要 `!important`）。
  - 不能直接拿主题 CSS 文本算：同一 token 在 `:root.theme-x` 与 `:root.theme-x.dark` 各写一次，
    文本里最后一条不一定生效（实测踩到：浅色表头被算成暗色）。
  - `currentColor`、非 `srgb` 颜色空间一律跳过（算出来会写死成探针颜色）。
  - 只在不支持 `color-mix()` 的引擎上运行；现代引擎直接返回，不碰任何样式。
- 顺带派生一组主题色淡色 token `--compat-accent-{6..86}` / `--compat-text-{4..35}`，
  把上一轮 CSS 兜底里的固定 rgba 换成它们 —— 窄条、胶囊、划词按钮、AI 浮层淡底现在都跟随主题强调色。
- 明暗切换（`<html>.dark`）后由 MutationObserver + `isDark` effect 重算。

**验证（学术风 academic）**
- 浅色：`--table-head-bg` = `#F0F7FF`（主题 surface，无需计算），表头 `rgb(240,247,255)`；
  `--toc-bg` = `rgba(240,247,255,0.55)`；`--compat-accent-12` = `rgba(0,47,167,0.12)`。
- 暗色：`--table-head-bg` = `rgba(25,36,62,1)`（= `#5a7ce3 9% + #131b2e` 的正确结果），表头同步；
  `--toc-bg` = `rgba(19,27,46,0.55)`；`--compat-accent-12` = `rgba(90,124,227,0.12)`（跟随暗色主题强调色）。
- 新增 `tests/themeColorMix.test.ts` 14 项纯函数单测；`npm test` 819 项通过；`tsc --noEmit`、`npm run build` 通过。

### 阅读模式表头仍无底色 + 划词格式条默认有底色（2026-12-01）

**问题**
- 上一轮之后，阅读模式表格表头**仍然**没有主题底色。
- 划词助手的格式条：每个格式图标默认就带一层底色，Windows / Linux 上是透明、只有 hover / 已启用才有底。

**原因**
- 表头：`--table-head-bg` 各主题都定义了，但只有一部分主题写了 `th { background: var(--table-head-bg) }`；
  `liquidglass-prism`、`brocade` 等主题**只定义 token、不写规则**，于是落到 globals 的
  `.editor-content th { background-color: var(--editor-surface) }` —— surface 接近纸色，看起来就是「没有主题色」。
  跟 color-mix 无关，是取值入口选错了。
- 格式条：上一轮我在 `@supports not` 兜底里给 `.selection-format-btn` 加了默认底色 + 描边，
  但这个按钮的原设计是 `background: transparent`，只有 `.is-active` / `:hover` 才有底。

**实现**
- `.editor-content th` 改为 `background-color: var(--table-head-bg, var(--editor-surface))`：
  统一由 token 出口，主题自己写了 `th` 规则时以更高特异性覆盖，没写的也能拿到主题表头色。
  实时模式表格 widget 的 `th` 同样改成 `var(--table-head-bg, var(--editor-surface))`，两处观感一致。
- 兜底块里删掉 `.selection-format-btn` 的默认底色与描边，只保留 `.is-active`（10%）与 `.is-active:hover`（18%）。

**验证（系统 WKWebView + 真实主题 CSS）**
- `liquidglass-prism`：`th` 底色 = `rgba(37, 99, 235, 0.07)`（其 token 值，修复前是纯 surface）。
- `minimal` 浅色：token 由 color-mix 求值成 `rgba(229, 229, 229, 1)`，表头同步；暗色 `rgba(44, 44, 44, 1)`。
- `.selection-format-btn` 默认：`background: rgba(0,0,0,0)`、`border-width: 0px`。
- `npm test` 819 项、`tsc --noEmit`、`npm run build` 通过。

### 换主题要好几秒（只发生在 macOS 12）+ 阅读模式（EPUB）表头无色（2026-12-01）

**问题**
- 切换主题在 macOS 上要等好几秒，像是卡死；Windows / Linux 是瞬切。
- 阅读模式（EPUB 阅读器，`.yizi-reader`）的表格表头仍然没有主题色。

**原因（已逐项实测定位）**
- 阅读器表头：`.reader-content th { background: color-mix(in srgb, var(--reader-accent) 8%, transparent) }`，
  旧引擎失效后上一轮兜底用的是**固定蓝色 rgba(74,158,255,0.08)**，既不是主题色、8% 也几乎看不见。
- 换主题：把耗时拆开量了一遍（macOS 12 / WKWebView WebKit 15.6，约 4000 节点 + 40 小节文档）：
  | 步骤 | 耗时 |
  | --- | --- |
  | 解析 40KB 主题样式表 | ~7 ms |
  | 换 class + 我们的 color-mix 求值（批量读写后） | ~10 ms |
  | 强制一次样式重算（`getComputedStyle`） | **700~1000 ms** |
  | 只切换 `.dark`（**不换任何样式表**，仅变量变化） | **同量级 700~1000 ms** |
  | 换一个页面里没有任何规则引用的 class | 1 ms |
- 结论：慢的不是解析、也不是我们的逻辑，而是 **WebKit 15.6 在主题变量变化后对整个 DOM 的样式重算**。
  同一份 DOM / 同一份 CSS 在 Chromium 上只要几十毫秒，所以 Windows / Linux 感觉是瞬切。
  这也解释了为什么只切明暗（`.dark`）也慢 —— 变量一变，所有引用变量的规则都要重算。
- 顺带验证过：把主题 CSS 里的 `color-mix` 全部替换成普通颜色、甚至**完全移除主题样式表**，
  只切 `.dark` 仍然是同样的耗时 ⇒ 与 color-mix 兜底无关。

**实现**
- 阅读器兜底色改用主题派生的 `--compat-accent-*` / `--compat-text-*`（`--reader-accent` 本身继承
  `--editor-accent`）：表头、引用块、目录当前项、进度条等全部跟随主题。
- color-mix 求值改为**先读完再统一写**（读阶段零写入、一次 `getComputedStyle`；
  颜色归一改用 canvas `fillStyle`，不碰 DOM），避免「边写边读」触发多次全量重算。
- 曾试过「每个主题一份 `<style>` 常驻 + 打开设置时预热」，在纯节点页面上确实把 1.3s 降到 0.2s，
  但在**真实文档**上没有改善（重算才是大头），反而让每次重算匹配更多规则 —— 已回退为单份样式表。

**验证**
- 阅读器表头：`minimal` 主题下 = `rgba(39, 39, 42, 0.08)`（= `#27272a` 强调色 8%），不再是固定蓝色。
- 换主题耗时拆解见上表；应用层已无可省的同步工作。
- `npm test` 819 项、`tsc --noEmit`、`npm run build` 通过。

### 织锦黄：Linux 标题栏斜纹过粗且不均匀（2026-12-01）

**问题**
- Linux 版织锦黄主题的顶部标题栏斜纹明显比 Windows 粗：Windows 上是 2px 细线，Linux 上看是 4~6px 且宽窄不一致。

**原因**
- 纹路是 `repeating-linear-gradient(135deg, …2px/10px)` + `--toolbar-deco-size: auto`。WebKitGTK 对 `auto` 尺寸的重复渐变会先按小图栅格化再拉伸到元素尺寸，斜线边缘被插值糊开；Chromium（Windows WebView2）直接按元素尺寸绘制，边缘是硬边。同一份 CSS 只有 WebKit 变粗。
- 实测 480×48 条带：Chromium 条纹横向宽度稳定 2~3px、无过渡像素；WebKitGTK 宽度在 3~6px 之间跳动，两侧各约 1px 的渐变过渡。

**实现**
- 改为显式整数 tile：`--toolbar-deco-size: 14px 14px`，周期 10px → 9.9px（14√2 ≈ 19.8 = 2 × 9.9），tile 对角线正好两个周期 ⇒ 平铺无缝；线宽 2px 与 8% 透明度保持不变。
- 主题设计规范「设计指引」补一条：渐变纹路必须给显式整数 `background-size`，否则 WebKit 会把斜纹糊宽。
- `check-themes.mjs` 新增第 13 项「纹路几何」：渐变/图案纹路写 `-deco-size: auto` 直接失败，写小数 px（Chromium 会重采样）告警；`tests/themeTokens.test.ts` 同步一条同源断言，`npm test` 阶段即可拦住。

**验证**
- 用真实 WebKitGTK 2.52.6 与 Chromium 分别渲染 480×48 条带逐像素比对：改动后两个引擎的条纹位置、数量、宽度一致（仅 231/232 的 ±1 舍入差），1x 与 2x 缩放均对齐；`check:themes`、`check:docs`、`check:docs-site` 通过。

### 禅模式：页面工作区风格一并消隐（2026-12-01）

**需求**
- 实时模式开启「页面工作区」后再进禅模式，纸张页的边框与更深的工作区底色还在，背景仍分三层（工作区 / 纸张页 / 内容）。禅模式的核心是只留内容、整块背景统一，这层风格应当隐藏。

**实现**
- `globals.css` 禅模式段新增两条覆盖：`.app-container.zen-mode .cm-editor-container[data-workspace='true']` 的底色改成 `--editor-bg`（不再用派生的 `--live-workspace-bg`）；纸张页 `.cm-content::before` 的底色、边框、圆角全部压平。
- 只改背景与描边，不动 padding / margin —— 正文位置仍逐像素不变，符合禅模式的既有铁律；退出禅模式后工作区自动恢复。

**验证**
- 用 `dist/` 编译后的真实 CSS + 最小 DOM 在 WebKitGTK 与 Chromium 分别渲染：未进禅模式时工作区底色 233（暗角处 241）、纸张页 255、边框可见；加 `zen-mode` 后整行统一 255，边框与分层都消失，两引擎结果一致。
- `tests/zenMode.test.ts` 新增断言锁住这两条规则（防止后续重构把「禅模式压平工作区」改掉）；`npm test` 795 项通过。

### 对话输入区：文本胶囊强制单行 + 超宽省略（2026-12-01）

**问题**
- 划词「添加到对话」插入的文本胶囊，如果选中文本首行很短（后面跟空行或长段落），胶囊内部会换行，把胶囊撑成多行、顶高整个输入区。

**原因**
- 胶囊渲染在 `.ai-chat-editor` 里，那个容器是 `white-space: pre-wrap`；胶囊文案直接取选中文本前 20 个字符，其中的 `\n` 在胶囊内部变成真换行。
- 胶囊是 `inline-flex`，既没有 `nowrap` 也没有宽度上限，名称 span 默认可换行、可被压到任意窄。

**实现**
- 新增 `src/lib/capsuleLabel.ts`：把连续空白（换行 / 制表符 / 缩进）压成单个空格，再截到 8 个字符 —— 完整文本仍存在 `capsuleTextMap` 里，hover 预览气泡不受影响。
- CSS：`.skill-tag` 加 `white-space: nowrap`、`flex-wrap: nowrap`、`max-width: min(100%, 240px)`、`box-sizing: border-box`；`.skill-tag-name` 加 `min-width: 0` + `overflow: hidden` + `text-overflow: ellipsis`，超宽即省略号。

**验证**
- 用 `dist/` 编译后的 CSS 在 WebKitGTK 与 Chromium 渲染：长文本胶囊宽度正好 240px、高度 24px（单行），名称 `scrollWidth 504 > clientWidth 191`（省略号生效）；容器缩到 180px 时胶囊跟着缩到 150px、仍单行；短技能名不受影响（无省略号）。
- 新增 `tests/capsuleLabel.test.ts` 4 组断言（压平空白 / 空串 / 截断 / 截断后无换行），`npm test` 799 项通过。

### 对话输入区：胶囊不再从第二行开始（2026-12-01）

**问题**
- 往对话输入区添加文本胶囊时，首行空着，胶囊从第二行排起。

**原因**
- contenteditable 里把文字删干净后，浏览器会留下一个 `<br>`（WebKit 与 Chromium 都如此）。胶囊直接 `appendChild` 就落在它后面 ⇒ 第一行只剩一个光标。
- 上一版之前胶囊本身会换成多行，这个空行不明显；胶囊压成单行后，这行残留就显形了。

**实现**
- 新增 `resetEmptyEditor`：插入胶囊前，若输入区既没有真实文字（忽略 NBSP 与空白）也没有任何胶囊，先清空残留节点再插入；有文字或已有胶囊时完全不动。

**验证**
- WebKitGTK + Chromium 实测：残留 `<br>` 时旧逻辑胶囊 `top = 39`（第二行），清理后 `top = 13`（第一行）；输入区有文字时不清空、文字保留。

### 设置 · Skill 管理：预览区铺到面板底部（2026-12-01）

**需求**
- Skill 管理里点选技能后，右侧 Markdown 预览固定 240px 高，面板底部大片空白，长内容要挤在小框里滚动。

**实现**
- `MarkdownEditPreview` 新增 `fill` 模式：去掉固定的 min/max 高度，改用 `flex: 1 1 0%` 撑满父级剩余高度，内容超出时在预览区内部滚动。
- Skill 管理页改为 flex 列：滚动容器、标题区与列表/预览这一行逐层 `flex-1 min-h-0`；左列技能列表由固定 320px 改为跟随整行高度；右侧元信息保持自然高度，预览 `fill`。
- 列表/预览行保留 260px 最小高度：窗口很矮时退回整页滚动，不会把预览压没。编辑态（表单）仍走原来的文档流布局。

**验证**
- 用 `dist/` 编译后的 CSS 在 WebKitGTK 复刻同一套 DOM：760px 高的设置面板里，预览高度从 240px 变为 552.6px，底边距面板底部只剩 16.7px（滚动容器 12px + 区块底距 4px）；面板高度缩小时按 260px 最小高度回落为整页滚动。

### 文件关联：跨版本持久化 + 扩展名补齐（2026-12-01）

**问题**
- 每次升级新版本都要重新在设置里关联一次 EPUB 阅读器 / Markdown 编辑器；另外关联只覆盖 `.md`，`.markdown` 等常见后缀不在清单里。

**原因**
- Linux：`xdg-mime default` 写的是 `~/.config/mimeapps.list`，文件本身跨版本保留；但 desktop 条目 ID 会随安装形态变化 —— AppImage 换文件名后集成出的 `.desktop` 名字变了，旧 ID 指向不存在的条目，关联看起来就「丢了」。deb 的安装路径稳定，不受影响。
- Windows：注册表里存的是 `shell\open\command` 的**绝对 exe 路径**，便携版换目录 / 换文件名后旧路径失效；而 `is_*_associated` 只检查扩展名指向哪个 ProgID，看不出路径已陈旧，所以界面仍显示「已关联」。
- 之前没有记住「用户开过关联」，升级后程序无从自动恢复。

**实现**
- 设置新增 `assocMarkdown` / `assocEpub` / `assocAppliedVersion`（settings v32）：开关生效后以当前版本记录意图。
- 启动自愈：用户开过关联、且 `assocAppliedVersion` 与当前版本不同时，重放一次注册 —— 只在新版本第一次启动时动作，不会每次启动抢系统默认；失败静默，下次启动再试。
- Windows `is_md_associated` / `is_epub_associated` 增加命令路径校验：注册的 exe 路径不是当前进程即视为未关联，自愈会把新路径写回去。
- Markdown 扩展名从 `md` 补齐为 `md / markdown / mdown / mkd / mkdn / mdwn`，同步到 `tauri.conf.json`（安装包）、Windows 注册表循环、打开对话框、模板列表、侧栏过滤与文件选择框。
- Linux 说明：shared-mime-info 只把 `.md / .markdown / .mkd` 映射到 `text/markdown`，其余后缀在该平台要等系统 MIME 支持才会生效；清单保留以保证跨平台一致。

**验证**
- 新增 `tests/fileAssociations.test.ts`：锁住安装包 / Windows 注册表 / 侧栏三处扩展名清单一致，并要求 `.md`、`.markdown` 不得缺席。
- 本机复核：`~/.config/mimeapps.list` 的 `[Default Applications]` 中 `text/markdown` 与 `application/epub+zip` 均指向 `YiziMarkdown.desktop`；`/usr/share/applications/YiziMarkdown.desktop` 的 `MimeType` 同时含这两个类型。
- `cargo check`、`tsc --noEmit`、`check:i18n`、`check:docs`、`npm test`（801 项）通过。

### 阅读模式：隐藏「书卷翻页」动画（2026-12-01）

**问题**
- 阅读模式 HUD 里的「翻页动画 → 书卷翻页」实测观感很差（三端都不好）：书叶被切成 12 条竖带再逐帧算折角，
  在旧引擎上帧率不稳、纸面出现撕裂/锯齿，翻到一半还会和落定页错位。

**实现**
- `READER_ANIMS` 不再包含 `flip`：HUD 菜单只剩「水平滑动 / 淡入淡出 / 轻微缩放」三项。
- 旧存档迁移（settingsStore v33）：`readerAnim === 'flip'` 回退到默认动画（水平滑动）；
  即使存档被手工改回 `flip`，Reader.tsx 也按默认动画播放。
- 3D 实现整段删除（不是仅隐藏）：`Reader.tsx` 里的书叶条带/折角渲染、逐帧 `rotateY` 计算、
  `FLIP_MS`/`LEAF_STRIPS` 常量，以及 `reader.css` 里约 130 行 `.reader-flip*` / `.reader-leaf*` /
  `.reader-dogear` 样式与相关 keyframes。
- `reader.animFlip` 文案键从 16 个语言包里一并清除；`ReaderAnim` 类型收紧为 `slide | fade | zoom`，
  `RETIRED_READER_ANIMS` 只用于迁移判断。

**验证**
- `tests/readerAnimation.test.ts` 新增用例：`READER_ANIMS` 不含 `flip`、`isReaderAnim('flip')` 为 false、
  下线项仍保留 i18n 键。
- `npm test` 819 项、`tsc --noEmit`、`npm run build`（含 i18n 门禁）通过。

### 演示模式：macOS 进出演示的窗口状态不对（2026-12-01）

**问题**
- 演示模式在 macOS 上进出逻辑不对：
  - 从普通小窗口进入演示 → 期望全屏演示、退出回原窗口；
  - 从全屏窗口进入演示 → 期望保持全屏、退出仍回全屏窗口。
  Windows / Linux 符合上述行为，macOS 不符合（实际表现：进入演示后仍是小窗口；
  中途试过「铺满屏幕」的伪全屏，结果是先显示演示层、停顿一段才慢慢放大，而且菜单栏/程序坞还在）。

**原因（两条 macOS 硬限制）**
1. **WKWebView 不支持 HTML5 元素全屏**：实测 macOS 12 的 WKWebView 里
   `document.documentElement.requestFullscreen` 是 `undefined`。Windows/Linux 的「全屏」一直走 HTML5，
   所以在 mac 上从来没生效过。
2. **无边框窗口的原生全屏不可靠**：本应用窗口是 `decorations: false`。AppKit 实测 borderless
   （styleMask=0 或仅 resizable）窗口 `toggleFullScreen` 前后 styleMask / frame 都不变；
   tao 虽然会在切换前临时补 `Titled | Resizable` 掩码，实测这台机器上仍未真正进入全屏，
   而且 tao 的 `is_fullscreen` 是共享状态、动画开始前就报 true，不能拿它判断。
3. 退出逻辑：`requestExit()` 一律 `exitFullscreen()`；快照的 `fullscreen` 只查原生，
   漏掉 Windows/Linux 的 HTML5 全屏。

**成熟方案（本次采用）**
- 用 Tauri v2 内置的 **`set_simple_fullscreen`**（tao 的 "pre-Lion fullscreen"）：
  - 进入：记住窗口 frame → 隐藏标题栏 → 把 frame 设为屏幕大小 → 通过
    `NSApplication.presentationOptions` 设 `AutoHideMenuBar | AutoHideDock`（菜单栏、程序坞自动隐藏）；
  - 退出：还原 frame 与 presentationOptions。
  - 没有系统原生全屏那段 Space 切换动画（不会「先卡一下再放大」），也不需要窗口带标题栏，
    正好适配无边框窗口。参考：Tauri v2 `Window.setSimpleFullscreen`（pre-Lion fullscreen）、
    tauri#15823（borderless macOS 窗口全屏问题）。
- 只在 macOS 走这条路；Windows / Linux 保持 HTML5 全屏。权限补 `core:window:allow-set-simple-fullscreen`。
- 退出语义：进入前是全屏 ⇒ 只关覆盖层、保持全屏；否则退出全屏还原窗口。
  快照的 `fullscreen` 改为 DOM ∪ 原生 ∪ 简易全屏并集。
- `windowStateStore` 增加 `simpleFullscreen` 标记，`isFullscreenActive()` 与演示的
  「全屏丢失」检测都把它算作全屏（否则简易全屏引起的 resize 会被误判成退出）。
- 卸载清理按挂载序号延迟执行，避让 StrictMode 双挂载。

**验证**
- AppKit 实测：borderless / resizable-only 窗口 `toggleFullScreen` 无效；titled+resizable 有效。
- WKWebView 实测：`requestFullscreen` 为 `undefined`。
- `npm test` 823 项通过（含 `tests/fullscreenPolicy.test.ts`）、`tsc --noEmit`、`npm run build`、`cargo check` 通过。
- macOS 真机待复核：小窗→演示（应立即铺满、菜单栏/程序坞收起）→退出回原尺寸；
  全屏→演示→退出仍全屏；演示中按 F；Esc 退出。

### 演示模式：macOS 方向键不翻页 + 进入时的卡顿（2026-12-01）

**问题**
- macOS 上演示模式里滚轮能翻页，方向键（← →）完全没反应。
- 点「演示」后会先显示演示层、停顿一下，窗口才开始变成全屏。

**原因**
- 方向键：演示覆盖层本身不可聚焦，键盘焦点仍留在下面的 CodeMirror 里；再加上
  `set_simple_fullscreen` 会改窗口样式掩码（去掉 titled），WKWebView 有概率丢掉
  第一响应者 —— 表现就是「鼠标事件（滚轮/点击）正常、键盘事件收不到」。
- 卡顿：进入演示时先 `setIsSlideshow(true)` 渲染整副 deck，挂载后的 effect 才去调全屏；
  而全屏前还要等下 `get_platform` 的 IPC 结果。窗口放大被排在渲染之后。

**实现**
- 覆盖层根节点 `tabIndex={-1}` 并 `focus()`：挂载时、全屏切换完成后再各收一次焦点
  （320ms 兜底一次）；CSS 去掉焦点框。
- `set_simple_fullscreen(true)` 之后显式 `plugin:window|set_focus` + `window.focus()`，
  把第一响应者还给窗口与网页层。
- 演示的 `keydown` 改到 **capture 阶段**监听：方向键等翻页键优先于下层编辑器 keymap，
  避免焦点意外留在编辑器里时被 CodeMirror 先吃掉。
- 进入演示的入口（开始/续播/指定页）改成**先 `enterFullscreen()`、再 `setIsSlideshow(true)`**：
  窗口放大与 deck 渲染并行；重复调用幂等（快照幂等，已全屏时直接返回）。
- `get_platform` 在 App 启动时预热（`prewarmFullscreenPlatform()`），不再占用点击后的关键路径。

**验证**
- `npm test` 823 项、`tsc --noEmit`、`npm run build` 通过。
- macOS 真机待复核：进入演示应立刻铺满（菜单栏/程序坞收起）、方向键与滚轮都能翻页、
  Esc 退出回原窗口。

### 演示模式：左下角章节/页码被页面盖住，只在换页时闪现（2026-12-01）

**问题**
- 演示画面左下角的「当前章节 + 页码」平时看不见，只有在翻页动画过程中才会闪一下。

**原因**
- 页脚 `.ys-footer` 与进度条 `.ys-progress` 原本写在 `.ys-canvas` **内部**。画布带
  `transform: translate(-50%,-50%) scale(...)`（按窗口缩放），而每一页 `.ys-slide` 是
  `will-change: transform, opacity` 的合成层。
- 在 WebKit（macOS）上，画布内的 `position: fixed` 元素会被页面合成层盖在下面：
  静止时不绘制，只有在翻页导致页面层重绘的瞬间才偶然透出来 —— 与实测现象完全一致。
- 用「把页脚临时涂成红色 + 截图数红像素」的方式验证：1680×924 视口下静止时
  红像素 **0/1278**（完全没画出来）；把页脚移出画布后同一位置 **449/770**，连续三次
  截图稳定可见。900×700 小视口下因为画布被缩小，偶发可见 —— 所以表现为「时有时无」。

**实现**
- 把 `.ys-footer` / `.ys-progress` 移出 `.ys-canvas`，与 HUD 同级挂在 `.yizi-slideshow` 下：
  它们是**界面外壳**，本就不该跟着画布缩放，也不该参与页面的合成层排序。
- 位置改为视口定位（`bottom: 14px; left: 24px`，与 HUD 的 16/24 对齐），字号不再随画布缩放。

**验证**
- 上述像素验证（移动前 0/1278 → 移动后 449/770，连续三次稳定）。
- `npm test` 823 项、`tsc --noEmit`、`npm run build` 通过。

## v0.4.6

> **2026-11-30 发布**。用户向说明见 `docs/changelog/CHANGELOG-V0.4.6.md`。
>
> **本版重点**：实时模式页面工作区、多屏演示、演示进度续播、13 套主题整体优化。

### 实时模式「页面工作区」（2026-11-30）

**需求**
- 很多用户习惯 Word / WPS 的编辑工作区：纸张页居中，四周有与页面不同的底色。希望实时模式也提供类似观感，并在设置 → 实时模式中可开关；只针对实时模式，源码模式不变。

**实现**
- `settings.livePageFrame`（默认关）持久化字段；设置 → 实时模式新增「页面工作区」开关，恢复默认时与动画方案一起复位。
- 实时模式下给 `.cm-editor-container` 加 `data-workspace="true"`；工作区底色 `--live-workspace-bg` 由 `--editor-text` / `--editor-bg` 派生，暗色单独加深，页面边框同样走令牌，随主题与明暗自动变化。
- 纸张页由 `.cm-content` 的伪元素绘制（背景、圆角、边框），正文上下各加 32px 内边距、页面卡片再向内缩 32px，四周统一露出工作区；旧版残留下来的 `.cm-content` 整块背景（会在页面顶部形成一条白色浮层）已删除。行号 gutter 不参与这套留白，因此与源码模式完全一致，滚动条也仍在编辑区右缘。切换开关 / 视图后主动 `requestMeasure()`，避免行位置沿用旧测量结果。
- 16 个界面语言补充 `settings.livePageFrame*` 文案；帮助文档与 changelog 同步。

**验证**
- `tsc --noEmit`、`check-i18n --strict` 通过；实时模式 / 源码模式、亮暗主题实测；行号与滚动条位置符合预期；`npm test` 778 项、`npm run build` 通过。

### 织锦黄恢复为正式主题 + 单独校准（2026-11-30）

**需求**
- 恢复此前移出的织锦主题，作为正式预设，中文名「织锦黄」；今天其他主题的优化没有覆盖它，需要单独做一次完整校准。

**实现**
- `brocade.css` 从 `scripts/theme-samples/` 回到 `src-tauri/themes/`，在 `builtin.json` 注册为「织锦黄」，排杂志感之后；预览描述「锦缎纹样、琥珀金线」。
- 保留标题栏纹路 / 流光（斜纹 + 金线左→右扫光），强度略降（工具栏 12% → 8%），避免抢正文；按反馈去掉标签栏网格、侧栏点阵、状态栏纸纹与状态栏扫光，这三处保持纯色。
- 令牌补齐：`--strong-color / --em-color / --marker-color / --inline-code-* / --code-pre-* / --table-head-fg / --on-accent` 亮暗各一套；亮色侧栏文字 `#6b6150`、代码注释 `#675e4c`，暗色侧栏 `#95886f`、注释 `#a2977d`，四项对比度门禁从失败转为通过。
- 标题改用宋体类衬线栈（`--font-heading`），H1 2.35em 起逐级递减，与杂志感、打字机区分；正文仍为无衬线。
- 设置迁移 v28 不再把 `brocade` 回退到默认主题（主题已恢复）；`themeTokens` 由 12 个主题改为 13 个，样本断言改为正式文件断言。
- 官网主题墙、帮助页与 16 份 README / 欢迎文档 / 帮助文档 / 主题规范同步为 13 套。

**验证**
- `check-themes --strict` 0 失败 0 告警；`themeTokens` 通过。

### 官网主题截图与帮助文档同步（2026-11-30）

**需求**
- 官网主题墙/帮助页的截图还是旧配色（活力橙、荔枝红、薄荷冰沙、自然风、杂志感），樱花粉只有占位图；图片要求统一 WebP 以控制体积。首轮 1141×600 截图在宽屏下预览内容太少，需要提高窗口分辨率重拍。

**实现**
- 13 套主题全部按 v0.4.6 的实际配色重拍：欢迎文档 + 并排视图、侧栏大纲、窗口 1920×1080，2× 渲染后用 ImageMagick 缩到 1920×1080、WebP q82（单张约 160–180 KB）。预览区从「标题 + 一段」扩展到「标题 + 四段正文 + 小标题 + 表头」，更适合宽屏展示。
- `website/assets/js/main.js` 主题墙改为当前 13 套与真实强调色/描述；帮助页主题卡换成新截图，删除临时占位 SVG。
- 删除已下线主题的 4 张截图（facebook / matrix / sunset / tech），`website/screenshots/` 现在正好 13 张。
- 顺带修掉 `welcome.md` / `help.md` 里仍是 15 套的主题表与目录树（此前只同步了 README），并同步 `src-tauri` 副本。

**验证**
- `check-docs` / `check-docs-site` / `check-themes --strict` 通过；`npm test`、`tsc --noEmit`、`npm run build` 通过。

### 划词工具条 / 文档内 AI 浮层跟随主题（2026-11-29）

**问题**
- 划词工具栏与文档内 AI 浮层的 `--sel-toolbar-*` 在 globals 里是写死的亮色值（白底 `#333` 文字、`#0066cc` 强调），主题即使声明过也在令牌化时被当成重复项删掉 ⇒ 无论哪个主题，图标激活态、已应用格式、AI 面板按钮始终是蓝色；暗色下浮层也仍是白底。

**实现**
- `--sel-toolbar-bg/text/border/hover/accent` 改为 `var(--editor-bg/text/border/hover/accent)`，随主题与明暗一起变化；移除 `.selection-toolbar` 的 `color-scheme: light`。
- `--sel-toolbar-*` 从门禁的「明暗无关」豁免中移除：主题若要自定义，需亮/暗各声明一次；默认无需声明。
- 规范 §4.6 / §6.1 / 附录同步。

**验证**
- `check-themes --strict` 0 失败 0 告警；`npm test` 774 项、`tsc --noEmit`、`check:docs` / `check:docs-site` 通过。

### 主题：精简为 12 套 + 新增樱花粉（2026-11-29）

**需求**
- 15 套预设里 5 个蓝色、4 个暖棕，色相重复且维护成本高；从「场景 + 色相覆盖」角度精简并补齐空档。

**实现**
- 移除 `facebook`（品牌仿制）、`tech`（与 academic/liquidglass 蓝色重复）、`matrix`（与 cyberpunk 霓虹角色重复）、`sunset`（与 magazine/typewriter 暖棕重复）；文件移入 `scripts/theme-samples/`，存档 v29 迁移到 academic / cyberpunk / vibrant。
- `minimal` 改为无彩色（石墨黑强调、黑白灰令牌），不再占用蓝色名额。
- `magazine` / `typewriter` 配色重新定位：杂志感改为「白纸 + 酒红衬线」，复古打字机保留「米黄稿纸 + 金棕墨带」；强调色 ΔE 从 23.8 拉到约 51，纸色一白一黄、墨水一红一金。
- 新增 `sakura`（樱花粉，H339），补齐粉色空档；薄荷同时从 H168 调到 H185（冰青），与森林绿的自然风拉开。均含完整亮/暗令牌、状态栏/按钮白字与圆角表格。
- 12 套主题色相分布：17/43 暖、143/185 绿、201 霓虹、221/223 蓝、276 紫、339 粉、352 酒红、356 荔枝红、minimal 中性。

**最终清单（12）**
- 学术蓝 `academic`、活力橙 `vibrant`、极简风 `minimal`、杂志感 `magazine`、自然风 `nature`
- 液态玻璃 Prism `liquidglass-prism`、荔枝红 `lychee`、紫罗兰 `violet`、赛博朋克 `cyberpunk`、薄荷冰沙 `mint`
- 复古打字机 `typewriter`、樱花粉 `sakura`

**验证**
- `check-themes --strict` 0 失败 0 告警；`themeTokens` 50 项通过；12 个主题均通过结构/对比度/圆角检查。

### 主题系统：15 个预设主题全量审计与令牌化重构（2026-11-29）

**问题（审计结论）**
- 暗色语法高亮沿用浅色 GitHub 调色板：字符串在深底上只有 **1.3–1.6:1**，14/16 主题代码几乎不可读。
- 16 个主题都没声明 `--on-accent`，而 `.settings-btn-primary` 写死白字 ⇒ 亮色 mint 2.54:1、暗色普遍 <4.5。
- 12 条空规则、15 条重复暗色覆盖（matrix/sunset/typewriter 各 5）、46 条与 globals 逐字重复的规则、312 条重复属性、12 条被内联样式覆盖的死 `max-width`。
- 规则内 **415 处**字面色；14 个主题只覆盖基础层，`--code-*` / 散文令牌基本空缺。
- 7 个 `builtin.json` swatch 与 CSS 不一致；5 处侧栏弱化文字 <4.5:1。

**实现**
- `globals.css`：`.dark` 补整套 GitHub Dark 语法色；亮色代码色板整体加深到 ≥4.5:1；补 `--paragraph-spacing` 与 `--editor-h1..h6` 默认；新增 `--prose-body` / `--em-color` / `--marker-color` / `--table-head-fg` / `--inline-code-border` 并接入 Tailwind prose；`--on-accent` 成为按钮文字色；prose 圆角改走 `--radius-*`。
- 15 个主题重写为「令牌为主 + 结构性装饰」：颜色全部收敛到散文/代码令牌，字面色从 415 降到 0（仅保留渐变/伪元素）；删除空规则、重复选择器、与全局等价声明与死 `max-width`；统一 `--radius-*`；按对比度自动校正 statusbar / sidebar / link / table-head / on-accent（保色相）。
- 织锦（brocade）移出预设，改存 `scripts/theme-samples/`（不随包分发）；存档 v28 迁移回退默认主题；swatch 从 CSS 校正。
- `check-themes.mjs` 新增 swatch 一致性、可访问性（含 13 个代码 token）、结构健康（空规则/重复选择器/字面色/字面量圆角）3 项；#7 不再强制 h4–h6 元素规则；`--toc-*` 列入明暗无关豁免。新增 `tests/themeTokens.test.ts`（62 项断言）在 `npm test` 阶段兜底。
- 规范 `THEME-DESIGN-SPEC.md` / 官网主题规范页同步新令牌、新门禁与样本迁移。

**验证**
- `check-themes --strict`：0 失败 0 告警；`npm test` 786 项、`tsc --noEmit`、`npm run build` 通过。

### 演示模式：多屏分屏演示（2026-11-29）

**需求**
- 有第二块屏幕时，希望幻灯片在另一块屏幕全屏播放，主窗口留在当前屏幕继续使用；启动演示时可以选择播放屏幕。

**实现**
- 新增 `lib/presentationScreen.ts`：屏幕信息转成稳定标识（左上角 + 分辨率），默认选「非当前窗口」那块屏；纯函数，便于单测。
- 新增 `lib/presentationWindow.ts`：`availableMonitors()` / `currentMonitor()` 枚举屏幕；文档快照写入 `localStorage`（两窗口同源）后创建 `WebviewWindow`，按物理像素摆到目标屏并隐藏，等窗口内渲染完再自行 show + 全屏 —— 不做事件握手、不出白屏。
- 新增 `components/PresentationWindow.tsx`：`main.tsx` 按窗口 label（`presentation`）只渲染幻灯片；预热核心渲染器与启动插件；翻页进度写回同一条记录，退出后主窗口仍能续播。
- `Slideshow` 新增 `baseDir`（相对图片解析基准目录）与 `standalone`（窗口已全屏，不再自行 enterFullscreen）。
- `App`：多屏时先弹「选择演示屏幕」（默认另一块屏；选当前屏则沿用应用内全屏）；已有演示窗口时只提示不抢焦点；续播确认框带上目标屏幕。
- `capabilities/default.json` 增加 `presentation` 窗口与 `available-monitors / current-monitor / set-position / set-size / show / set-focus / create-webview-window` 等权限。
- 16 种语言补 `slideshow.screen*` 文案；中文 README 与 15 份多语言 README、`help.md`（含包内副本）、官网帮助页同步多屏演示与进度续播说明。

**验证**
- 新增 `tests/presentationScreen.test.ts` 4 项；`npm test`、`tsc --noEmit`、`check:i18n --strict`、`vite build`、`check:docs` 通过。

### 演示模式：退出 / 被打断后可从上次位置续播（2026-11-29）

**需求**
- 讲课中途退出演示（Esc、全屏被系统打断、切到别的应用后演示被关闭）后再次进入，只能从封面重讲；长文档根本找不到刚才讲到哪。

**实现**
- 新增 `lib/presentationProgress.ts`：按文档身份（远程路径 > 本地路径 > tab id）存一条进度（页码 + 已展开片段数 + 总页数 + 时间），坏数据 / 写入失败一律降级为「没有进度」；保存时顺手清掉 30 天前的旧记录。
- `Slideshow` 在每次翻页、展开 / 回退片段后通过 `onProgress` 上报；新增 `initialFragment`，续播时在目标页首次挂载后恢复片段展开数。
- `App` 的「演示」入口先读进度：有可续播内容时弹窗显示「上次停在第 X / Y 页」，提供「继续演示 / 从头开始」；选择从头会清掉记录。页数按**当前**文档夹取（文档改短了不会提示越界页码），停在第 1 页且没有展开片段时不打扰。
- 16 种语言补 `slideshow.resumeTitle / resumeBody / resumeContinue / resumeRestart`。

**验证**
- 新增 `tests/presentationProgress.test.ts` 8 项（身份键、存取往返、坏数据、续播判定、越界夹取、过期清理）；`npm test` 720 项、`tsc --noEmit`、`check:i18n --strict`、`vite build` 通过。

### 云端 tab：切过去时自动定位当前文档（2026-11-26）

**需求**
- 已打开的云端文档，从别处切回左侧「云端」tab 时，自动展开到文档所在目录并高亮文件名，便于在树里定位。

**实现**
- `remotePath.ts` 新增 `resolveRevealTarget(rootPath, filePath)`：文档在当前树根内 → `expand`（逐级展开祖先，保留工作区上下文）；不在 → `reroot`（把树根切到文档父目录，文件立即可见）。
- `CloudBrowser` 新增 `revealPath`：等首次目录加载完成再定位一次；`expand` 复用 `revealDir` 懒加载祖先目录，`reroot` 在 path 副作用里补上高亮；定位后把高亮行 `scrollIntoView({ block: 'nearest' })`，深层目录也能直接看到。
- 选中态统一存规范化路径（目录条目来自服务器 href，带结尾斜杠），行比较高亮同样归一，避免高亮对不上。
- `Sidebar` 从 editorStore 取当前 tab 的 `remote.path` 传入；本地文档为 `null`，不触发定位。

**验证**
- 新增 1 项单测（树根内 / 树根下 / 树根外 / 前缀相似的边界）；`npm test` 712 项、`tsc --noEmit` 通过。

### 左侧边栏：打开 / 切换文档后自动回到大纲（2026-11-26）

**需求**
- 新打开文档后，左侧边栏应默认切到「大纲」，而不是停在用户上次浏览的「文件 / 云端」。

**实现**
- `Sidebar.tsx` 订阅 `editorStore.activeTabId`：首次挂载不强制切换；之后只要非空且发生变化，就 `setActiveTab('outline')`。
- 覆盖所有打开路径（文件树 / 最近文件 / 云端 / 新建 / 系统打开）以及切换标签页；保存、改内容不改 id，不会误触发。

**验证**
- `tsc --noEmit`、`npm test` 711 项通过；dev 客户端 HMR 生效。

### 禅模式：AI 面板消隐时滚动条贴住窗口右缘（2026-11-26）

**问题**
- 进入禅模式前若 AI 助手面板是打开的，进入后面板被「消隐」但**布局宽度仍在**（禅模式不改变任何 width/height，正文列全程不动）。编辑器右缘停在面板左侧，自绘滚动条也跟着停在屏幕中间 —— 右侧留一条空白，细条不贴边。

**实现**
- `lib/zenMode.ts` 新增 `zenScrollbarRight(editorRight, viewportWidth, panelFolded)`：面板收起（视觉不可见）时右缘取窗口宽度；面板被边缘唤回（可见）时取编辑器右缘，避免压在面板自己的滚动区域上。
- `ZenScrollIndicator` 新增 `stickRight`：细条的 `left` 与「指针贴近显形」的命中区都用这个右缘；开关切换时立即重排，不等 resize / 滚动。
- `App.tsx` 传入 `zenMode && aiPanelOpen && zenAwake !== 'right'`；进出场动画期间仍由 `suppressed` 整体隐藏，不会看到跳位。

**验证**
- 新增 1 项单测（面板收起 / 唤回 / 未打开三种情形）；`npm test` 711 项、`tsc --noEmit` 通过。

### 文档内 AI：快捷键改为 toggle，移除 Ctrl+Enter 选项（2026-11-26）

**问题**
- 双击 Ctrl 打开浮层后，只能用 Esc 或点关闭按钮退出；再按一次同一个快捷键没有反应 —— 处理函数是无条件 `openInlineAICreate`。
- 设置里另有 Ctrl+Enter 选项，但 Ctrl+Enter 在各类 AI / 聊天应用里普遍是「发送」，拿它「打开」浮层违背惯性；改成 toggle 后更糟：浮层内按 Ctrl+Enter 会把「发送」变成「关闭」，打断正在生成的内容。

**实现**
- 快捷键改为 toggle：未开 → 打开；已开 → `closeInlineAI`（撤正文 diff、清浮层状态、焦点还给正文）。「焦点在正文」只约束打开；浮层是 portal 到 body 的，收起时允许焦点在正文或浮层内。Esc 行为不变。
- 移除 Ctrl+Enter 选项：设置只剩「双击 Ctrl / 关闭」，`inlineAIShortcut` 类型收敛为 `'doubleCtrl' | 'off'`；浮层内 Ctrl+Enter 不再拦截，恢复输入框默认的「发送」。
- 存档迁移（v27）：历史值 `ctrlEnter` → `doubleCtrl`（功能保留、不擅自关闭），`off` 保持不变；F1 速查面板显示同步。
- 清理 16 个语言里的 `inlineAIShortcutCtrlEnter`；更新 `help.md`（进包副本同步）、官网帮助页、中文 README 与 15 份多语言 README。

**验证**
- `check:i18n --strict`、`tsc --noEmit`、`npm test` 710 项、`check:docs`、`check:docs-site` 通过。

### 悬浮菜单：hover 图标变色慢半拍（2026-11-26）

**问题**
- 斜杠菜单：hover 时背景与边框很快变色，图标和文字要过一会儿才追上主题色。
- 划词工具条（`createPortal` 挂到 `document.body`，不受 `.theme-transition` 影响）：文字看着正常，但 svg 图标明显比文字慢一拍。

**原因**
- 斜杠菜单：树在 `.app-container` 里，`.theme-transition *` 给所有后代加了 `color 0.3s` 过渡；菜单项按钮自己覆盖成 0.1s，但 `<svg>` / `<span>` / 内部的 `<path>` 没有声明，落到 0.3s，且颜色是继承来的 —— 继承值逐帧变化又触发各自的过渡，形成「背景先亮、图标文字追上来」。
- 划词工具条：按钮声明了 `transition: background 0.12s, color 0.12s`。文字每帧用按钮插值中的颜色重绘；而 `<svg stroke="currentColor">` 的描边在 WebKitGTK（Tauri 在 Linux 的渲染内核）下不跟随父级插值中的颜色，要等过渡结束才落色 —— 所以「图标比文字慢一拍」。

**修复**
- 斜杠菜单：菜单项 `color` 不再参与过渡（只留背景 / 边框）；图标、标签、`svg *` 统一 `transition: none`，避免 `.theme-transition *` 的 0.3s 二次生效。
- 划词工具条 / 格式条 / ⇄ 切换按钮：`transition` 去掉 `color`，只过渡背景；颜色一次到位，`currentColor` 描边随之立即重绘。

**验证**
- 纯 CSS 规则；`check:themes` / `check:docs` / `npm test` 通过，dev 客户端 HMR 生效。

### 斜杠菜单：文字字号对齐划词工具条（2026-11-26）

**问题**
- 斜杠菜单的菜单项文字是 0.8125rem（13px），比划词工具条按钮的 0.75rem（12px）大一号，两处浮层并排时比例不一致。

**实现**
- `globals.css`：`.slash-menu-grid-label` 与无匹配提示 `.slash-menu-empty` 的字号统一到 0.75rem。
- 图标：试过 13px（与划词工具条一致，偏小）和 18px（原尺寸，偏大），最终取 16px；`SlashMenu.tsx` 里以 `ICON_SIZE` 常量集中控制，便于再调。

**验证**
- `tsc --noEmit` 通过；纯样式 / 尺寸调整，不影响菜单落位与键盘交互；`npm test` 710 项通过。

### 斜杠菜单：靠近窗口边缘时不再被裁（2026-11-26）

**问题**
- 在靠近屏幕下方的位置输入 `/`（或按 Ins）唤出斜杠菜单时，面板严格跟随光标向下展开，超出窗口底部的部分被裁掉，需要滚动或先挪动光标才能看到全部菜单项。
- 贴着窗口右侧唤出时同样会被横向裁掉（面板固定 320px 宽）。

**实现**
- 新增 `lib/slashMenuPosition.ts`：
  - 垂直 `placeSlashMenu`：按「光标行上沿 / 下沿 + 面板高度 + 定位父元素在视口中的位置 + 视口高度」决定落位。向下放得下就向下；否则翻到光标上方（面板底边贴着光标行上沿，留 4px 间隙）。上下都放不下（窗口很矮）时选空间更大的一侧，并把面板夹回视口（安全边距 8px），顶部不会被裁；面板自身的 `max-height: 420px` 滚动兜底。
  - 水平 `placeSlashMenuLeft`：默认左边缘对齐光标；右侧会超出视口时整体左移，让右边缘停在安全边距内；面板比视口还宽时贴住左边距。
- `cm-slash-menu.ts` 的坐标补上 `top`（原来只有 `left` / `bottom`），斜杠输入、Ins 快捷键、菜单追踪三处统一上报。
- `SlashMenu.tsx` 用 `useLayoutEffect` 在绘制前测量并落位，避免先闪一帧再跳到正确位置；过滤结果变化导致尺寸变化时由 `ResizeObserver` 重算，窗口 resize 也会重算。

**验证**
- 新增 `tests/slashMenuPosition.test.ts` 11 项：中部向下、底部翻上、刚好放得下不翻、父元素偏移、上下都不够时的夹取、面板高于视口、未测量默认向下；水平左对齐、右边缘夹取、父元素右移、面板宽于视口；`npm test` 710 项通过，`tsc --noEmit` 通过。

### 空行上点块级格式不生效（2026-11-26）

**问题**
- 源码 / 实时两种模式下，光标停在新建的空行上，点顶部格式栏的标题（H1–H3）、无序 / 有序 / 任务列表、引用都没有反应；只有行内有文字或选中文本时才生效。

**原因**
- v0.4.5 把工具栏的块级格式交给 `lib/blockFormat.ts` 的 toggle 后，`planBlockToggle` 无条件跳过空行（为了多行选区不把段落间空行变成列表项）。光标停在空行时选区只覆盖这一行，目标行为空 ⇒ 规划结果与原文相同，又被 `Editor.tsx` 的「无变化不提交事务」短路掉。
- 升级前的旧实现由 `mode === 'prefix'` 兜底直接在光标处插入前缀，所以没有暴露；这次是 toggle 统一入口后的回归。

**修复**
- 整个范围都是空行时不再跳过，空行就是唯一目标行，照常写入标记（标题 `# ` / `- ` / `1. ` / `- [ ] ` / `> `），光标落在标记之后。多行选区里夹着的空行仍跳过，段落混排行为不变。
- 空行上再点一次同一格式可以取消，与有文字时的 toggle 语义一致。

**验证**
- 新增 3 项单测：空行写标记（5 种格式）、空行 toggle 往返、全空选区逐行编号；`npm test` 699 项通过，`tsc --noEmit` 通过。

## v0.4.5

> **已发布**（2026-11-21）：发布 tag `v0.4.5`，累积自 2026-11-15 的 Linux 文件关联修复。用户向说明见 `docs/changelog/CHANGELOG-V0.4.5.md`。

### PPTX 导出：代码预折行回流与分栏外部间距（2026-11-20）

**问题（issue #19，按用户附带的复现 PPTX 解包实测）**
- 分栏里的长代码：浏览器里 `pre` 是横向滚动、只占一行，PowerPoint 没有元素内滚动条 ⇒ 导出时按字符预折行。多出来的行**只加高了代码底色与代码文本框**，卡片和后续节点仍用浏览器坐标：
  - 复现第 1 页：左卡 bottom 5.366in，代码底色 bottom 5.866in —— 溢出卡片 0.5in（观感是底部留白被吃光）；
  - 复现第 3 页：代码块 2.682→6.953in，「第二项」top 5.279in —— 被压住 1.67in。
- 栏区与落款之间没有间距：卡片 bottom 3.891in 与落款 top 3.891in 完全相等，而同页上方有 0.147in。
- 顺带确认：导出形状是 `<a:bodyPr wrap="none">`，**PowerPoint 并没有按自己的字体度量再折行**；多出来的行是导出器自己切的，所以修复点在布局回流，不在字体。

**实现**
- 新增 `lib/pptxFlow.ts`（零依赖、可单测）：`accumulateShifts`（顺序流位移）、`columnRowGrowth`（栏区增量：卡片模式取最大栏增长、非卡片模式取内容底部实际增量）、`shiftFlowNodes`（支持区间，装饰回填用）、`growFlowNodes`、`flowBottom`。
- `pptxScene.ts`：`emitCode` 返回「预折行额外高度」；`emitBlock` / `emitList` / 容器块统一返回增长量；每个容器改成顺序流 `emitFlow` —— 子块发射后按累计位移下移，增长量传给下一个兄弟。`.ys-cols` 每栏独立回流：卡片按最大增量**等高增高**（用「差多少补多少」会把底部留白压成 0），分隔线按本栏增量加长，栏区增量返回页面流，落款与后续正文一起下移。
- 引用块左边框、带底色容器同步加长；标题下划线 / 金句引号用 `hostShift` + 区间位移回填，避免「代码块后面接引用 / 标题」时装饰错位。
- grid 版式（figure 的 45/55 栅格）**不做回流**：兄弟块是区域定位而不是同一条流，下移反而错位；这些页面仍由包围盒超页检测兜底。
- `slideshow.css`：新增 `.ys-slide.ys-has-cols > .ys-cols + .ys-col-aside { margin-top: var(--ys-gap-md) }`。根因是 `.ys-slide p` 只有下边距、`.ys-has-cols` 又把 flex gap 归零，栏区上方的引言靠自身下边距拿到间距，下方落款就贴边了 —— 预览与导出同时修好。
- 代码折行加 `CODE_WRAP_SAFETY = 0.96` 安全余量：PowerPoint 打开时若替换了字体（Windows 上通常没有 JetBrains Mono），原折行宽度只剩 4% 余量，容易横向出血；多折的行由回流消化。

**验证**
- 新增 `tests/pptxFlow.test.ts`（12 条：位移累加 / 卡片最大增量 / 非卡片实际增量 / 区间位移 / 增高 / 底边跳过装饰 / 复现几何）与 `tests/slideColumnSpacing.test.ts`（3 条 CSS 闸门：间距规则、token 同源、gap:0 前提）。
- `npx tsc --noEmit`、`npm test`（696 全过）、`npm run build` 全部门禁通过。
- 按复现文件在本机导出实测（解包场景形状，单位 inch）：
  - 第 1 页：两张卡片同为 `y=2.545 / h=4.031 / bottom=6.576`（修复前 h=2.816 且代码底色 bottom 超出卡片 0.5）；代码底色 bottom=5.840 ⇒ 底部留白 **0.736**，与浏览器里的 0.73 一致。
  - 第 2 页：卡片 bottom=3.884，落款 top=4.052 ⇒ 间距 **0.168**（修复前为 0；页面上方对照 0.148）。
  - 第 3 页：代码块 bottom=6.833，"第二项" top=7.001 ⇒ 间距 0.168（修复前重叠 1.67）；"第三项" bottom=7.966 超出 7.5in 页底 —— 浏览器原本靠代码块内部滚动藏住了这段，直接导出按设计报超页；**自动压缩版**把本页字号降到 88%（代码 13.82→12.17pt），"第三项" bottom=5.434，全部装回页内。
  - 两个版本的第 1、2 页完全一致 ⇒ 压缩只作用于需要的那一页。

### 设置页下拉菜单改为主题化自绘（2026-11-20）

**问题**
- 设置里的 10 个下拉都是原生 `<select>`：`.settings-select` 只负责关着的那个框（背景 / 边框 / 文字色），**展开的列表和箭头字形仍由 WebView 自己画**。WebKitGTK / WKWebView 上列表跟系统主题走，深色主题里会突然弹出一块浅色列表；箭头颜色也不跟主题，`color-scheme` 只能救部分平台。
- 插件导出弹窗的字段选择沿用同一套 `.settings-select`，问题相同。

**实现**
- 新增 `components/SettingsSelect.tsx`：触发按钮沿用 `.settings-select`（补 `font-family: var(--font-ui)`、`appearance: none`、`:focus-visible` 焦点环、`:disabled` 半透明），右侧自绘 `ChevronDown`，展开时旋转 180°；列表 **portal 到 body**（设置内容区是滚动容器，就地渲染会被裁切），背景 / 边框 / 文字 / 悬停 / 阴影全部走 `--menu-*` 令牌，选中项用强调色 + 对勾。
- 定位抽成纯函数 `lib/selectPosition.ts`：左右夹到视口内、下方放不下且上方更宽时向上翻、列表最大高 280px / 最小宽 160px、视口极矮时保底 80px；配 7 条单测（下方展开、向上翻、右侧越界、窄按钮、超窄视口、内容超高、矮视口）。
- 键盘与语义：↑↓ / Home / End 移动高亮并自动滚入可视区、Enter 选中、Esc 关闭并回到按钮、Tab 关闭；`aria-haspopup="listbox"` + `aria-expanded` + `aria-activedescendant`，列表 `role="listbox"`、选项 `role="option"` + `aria-selected`；每个触发按钮都带 `aria-label`（`Row` 里没有 `<label>`，标签只是 `<span>`）。
- 关闭策略与右键菜单一致：点击外部（capture）、页面滚动（列表自身滚动除外）、窗口缩放即关。
- 替换范围：设置页 10 处（语言、默认模板、光标样式、文档内 AI 快捷键、插件配置、AI 服务商 / 协议 / 模型 / 引用上限 / 上下文轮数）+ 插件导出弹窗 1 处。全仓原生 `<select>` 只剩演示界面的 `.ys-hud-select`（播放态 HUD 自成一套皮肤，误改会破坏投屏观感，本轮不动）。

**验证**
- `npx tsc --noEmit` 通过；`npm test` 681 全过（含新增 7 条定位单测）；`npm run build` 全部门禁通过。
- dev 客户端已热更新，待窗口内过一遍：浅色 / 深色主题下列表底色与边框、选中对勾、面板底部附近向上展开、16 项语言列表内部滚动、键盘开合与选中、插件导出弹窗字段下拉。

### 技能默认去向：润色 / 格式化直通正文（2026-11-20）

**问题**
- `delivery` 字段已经在 v0.4.5 支持，但内置技能全是默认的 `chat`：划词点「改写」还要先把右侧对话面板打开、生成完再自己复制粘贴回正文，多绕两步。
- 内置技能里本来就有「适合直接改文档」的一类（润色改写、Markdown 格式化），却和「产出新内容」的一类（演示稿提炼、文档摘要、全文翻译）用同一个默认值，开箱体验不一致。

**实现**
- `skills/skills.json` 给 `polish-writing`、`markdown-format` 补 `delivery: "inline"`；`slides-outline`、`doc-summary`、`translate-fulltext` 保持 `chat` —— 判断口径是「产出要不要覆盖原文」：润色 / 格式化是原文的改法，摘要是原文之外的新内容、翻译通常要保留原文对照。
- `skills.json` 的 `version` 7 → 8：内置清单只在版本号变化时同步，不提版本号的话老用户不会拿到新默认值。
- 同步范围按现有策略：未被用户改过（`customized`）的内置条目在升级时用新版覆盖，改过 / 删除过的仍保留用户版本；升级后想改回去，在「设置 → Skill 管理 → 结果去向」里切即可。
- 文档：`skill-guide.md` 补内置技能的默认去向说明（该文件会生成官网「技能规范」页），README 技能段说明「润色改写 / Markdown 格式化」默认直通正文。
- 设置页「结果去向」从下拉菜单改为分段控件（segmented control）：一个圆角边框容器内左右两等分，每段是「图标 + 去向名称 + 一行说明」，选中段填主题色、文字用 `--on-accent`，未选中段为灰字、hover 有底衬；两个选项常驻可见，单击即切换，键盘 Tab / Enter 可达，容器带 `role="radiogroup"`、两段带 `aria-checked`。说明行新增 `skillDeliveryChatHint` / `skillDeliveryInlineHint` 两个键，16 种语言同步补齐。
- 新增单测读取仓库里的 `skills/skills.json`，锁住这两个默认值与版本号非零，避免以后改回 `chat` 悄悄回退。

**验证**
- `npx tsc --noEmit`、`npm test`（含新增的内置清单断言）通过；
- `npm run build`（含 i18n / 主题 / 文档 / 官网文档哈希校验）通过。
- 未改动默认划词按钮（仍是旧的 6 个）：`markdown-format` 需要先在「设置 → 划词助手」里加进浮栏才会出现，`polish-writing` 对应的默认「改写」按钮升级后直接走正文改写。

### 行号样式与当前行高亮（2026-11-20）

**问题（用户实测反馈）**
- 行号字号过大（20px，随编辑器正文字号），与侧栏大纲（`text-sm`）不协调，且是等宽字体；
- 当前行看不出任何提示，行号列尤其无感。

**根因**
- 行号继承编辑器根字号 20px + CodeMirror 默认 `monospace`；
- 正文行高亮其实一直开着（`highlightActiveLine` + `--code-active-line`），但浅色只有 3% 黑 / 暗色 5% 白，肉眼几乎不可见；
- **行号列高亮的扩展从未启用**：只挂了 `highlightActiveLine()`，没有 `highlightActiveLineGutter()` —— `.cm-activeLineGutter` 规则永远命中不到；
- 去掉自家背景后 CodeMirror **baseTheme 的默认背景**（light `#e2f2ff` / dark `#222227`）又会露出来，必须显式覆盖。

**实现**
- 行号 `font-size: 0.875rem`（与大纲同为 `text-sm`，界面缩放两者始终同步，实测同为 15.4px）；`font-family: var(--font-ui)`（system-ui 系非衬线，与大纲 / 界面同栈）；
- **行高对齐保护**：gutter 行高改为按正文字号算 `calc(var(--font-size-base) * var(--line-height))` —— 行高若跟着行号字号缩小，每行差几像素会随滚动累积错位；实测逐行 drift 恒定 2px（字形度量差）不累积；
- 当前行：启用 `highlightActiveLineGutter()`；`.cm-activeLineGutter` **只用主题色**（`var(--editor-accent)`，不加粗、背景显式 `transparent`）——按用户最终确认的形态；
- 正文当前行底衬 `--code-active-line` 加深到 6% 黑 / 8% 白（16 个主题均未覆盖该变量，改基线即全局生效）。

**验证**
- 浏览器实测：行号 15.4px + system-ui；当前行行号 `rgb(0,102,204)` / 400 / 透明底，非当前行淡灰；gutter 宽度稳定不抖。
- `npx tsc --noEmit`、`check-themes`、`npm test` 673 全过。

### F1 快捷键速查：补文档内 AI 快捷键并修过滤（2026-11-20）

**问题**
- 「文档内 AI 创作」的快捷键（双击 Ctrl / Ctrl+Enter，设置里可换）走的是 `inlineAIShortcut` 特殊手势，不在 `keybindings` 体系内，F1 速查面板一直没有它；
- 顺带审计发现过滤缺陷：无默认键但用户在设置里绑过的条目（导出 TXT、图片）即使绑了也永远不显示。

**实现**
- 确认默认值本就是 `doubleCtrl`（`settingsStore.ts`），无需改；已改过设置的用户保留其选择；
- `ShortcutsPanel`（App.tsx）在「视图」分类动态加一行：显示当前设置值（`双击 Ctrl` / `Ctrl + Enter`），设为「关闭」时不显示；复用现有 `settings.inlineAIShortcut*` 键，**零新增翻译**；
- 过滤条件 `a.defaultKey` → `map[a.id] || a.defaultKey`：用户绑过就显示；
- 审计结论：全局快捷键都从 `SHORTCUT_ACTIONS` 自动生成（35 条全在）；唯一游离的全局键就是文档内 AI；演示 / 阅读 / 斜杠菜单 `/` / Esc 等场景键与原生键**有意不收**（收进速查反而误导）。

**验证**
- 浏览器三态实测：默认 `双击 Ctrl — 文档内 AI 快捷键`；改 `Ctrl + Enter` 同步变化；关闭后该行消失。
- i18n 本轮同步检查：`check-i18n --strict` 全过（16 语言 1005 键一致、占位符一致、用到的键全定义、无硬编码中文）。

### 文档内 AI：会话历史（2026-11-20）

**问题**
- 划词改写 / 光标创作的产出一关浮层就丢：多轮「补充需求」的上下文（`historyRef`）是纯内存的，切 tab、关浮层即清空，想回看或复用上次结果只能重新生成。
- 这一项原本列在版本日志的「后续可选计划」里，本轮提前实现。

**设计决策（与用户确认）**
- 入口：只放在 InlineAIPanel 内（compose 态 footer 历史图标），不加划词浮栏 / 侧栏负担；
- 粒度：完整任务记录（指令 + 选区原文 + 结果 + 时间 + 模式），支持回看 / 重新插入；本轮不存 messages、不支持继续追问；
- 未命名文档也要记，按 tab id 存，保存后迁移到路径键；
- 文档在别处被改过：历史**永不因内容变化删除**，重新应用时按内容搜索校验锚点。

**实现**
- 新增 `lib/inlineAIHistory.ts`（纯逻辑 + localStorage 封装，`Storage` 可注入便于单测）：
  - 存储键 `yizimarkdown-inline-ai-history`，与 `yizimarkdown-editor*` 隔离 —— 编辑器存储的配额降级不会波及历史；
  - 结构 `{ v: 1, docs: Record<docKey, InlineAIHistoryRecord[]> }`，新在前；单条记录含 `id/ts/mode/skillName/ctx/instruction(≤2000)/originalSelection(≤8000)/result(≤8000)/from/to/status`；
  - **docKey** 与编辑器去重同一套约定：`remote:` + canonicalRemotePath > `path:` + filePath > `tab:` + tabId（未命名兜底）—— 同一文件打开两次天然命中同一列表；
  - **写入时机**：进入 review 拿到非空结果时写一条，补充需求每次完成再写一条（`status: partial` 记流式取消的半截结果）；错误 / 空结果不写，写入失败静默吞掉；
  - **裁剪**：单文档 50 条、全局 500 条、TTL 90 天、孤儿 `tab:` 键（不在打开列表且超 30 天）淘汰；配额满砍最旧 25% 重试一次再失败放弃。启动时 Editor 里裁剪一次；
  - **迁移**：`editorStore.updateTabFilePath` / `setTabRemote` 是仅有的两个身份变更咽喉点，在其中按 before/after 算 `resolveDocKey` 后调 `migrateTabHistory`（合并、按 ts 降序、按 id 去重、截 50、删源键），覆盖未命名保存、另存为换路径、绑定 / 解绑云端；关 tab 不删历史；
  - **重新应用** `applyInlineAIHistory`（Editor）：不信任存储的 from/to，按 `findUniqueRange(doc, originalSelection)` 内容搜索 —— 唯一命中替换该处；多处 / 未命中 / 创作记录插到光标所在行下一段并 toast 降级提示。
- UI：compose footer 历史按钮 → 浮层**内部向下展开**「历史记录」区段（不是叠加弹窗）：头部标题 + 关闭、左列表（自动选中第一条）右详情（时间 / 徽标 / 指令 / 结果 / 插入 · 复制 · 删除）；生成开始自动收起。
- i18n：`aiInline.history*` 11 键 × 16 语言。

**验证**
- 新增 `tests/inlineAIHistory.test.ts` 15 项（键优先级 / 截断 / 迁移 / 四种裁剪 / 锚点搜索 / 配额降级 / 存取往返）；`npm test` 673 全过。
- `npx tsc --noEmit`、`check-i18n --strict`、`npm run build` 全过。
- 浏览器实测：生成 → 关浮层 → 重开见记录；种入记录后左列表右详情、插入 / 复制 / 删除、关闭收折正常。

### 文档内 AI 浮层：单行布局、自动聚焦与输入区调高（2026-11-20）

**问题（用户实测反馈）**
- 顶部星芒 / 快捷键打开 AI 写作，输入框不自动聚焦，得再点一下；
- 底部分两排：meta 行（上下文 + 字数 + 发送）+ 意图 chips 第二行，窗口不大却被吃掉两行高度；
- 历史浮在弹窗上叠弹窗，层级堆叠体验差；展开高度偏矮；
- 输入长指令时两行的文本框不够看；思考过程默认收折、看不到进展。

**实现**
- **自动聚焦**：首帧面板是 `visibility:hidden`，此时 `focus()` 被浏览器忽略 —— 改为拿到坐标变可见后再聚焦一次（技能直通无输入框时跳过）。
- **单行布局**：底部合并为一行 —— 左侧 `+附加上下文 | 润色 | 扩写 | 缩写 | 纠错`，右侧 `历史 | 字数 | 发送`。意图 chips 收进 `.inline-ai-chips` 独立滚动组；**教训**：给整行加 `overflow-x: auto` 会按规范把 `overflow-y` 也升成 auto，向上弹的上下文菜单被滚动容器整个裁掉 —— 滚动只能给不含弹层的那一半。
- **历史下展**：从 popover 改为浮层本体向下延伸的区段（关闭即收折，带向上收起动画），后续按反馈加高到 `min(360px, 46vh)`。
- **调高手柄**：面板底缘通栏 `ns-resize` 手柄，拖动改变输入区高度（80–480px），新增 `aiInline.resize` × 16 语言。
- **思考过程**：流式期间默认展开，正文**第一个 chunk 到达才收折**（仍可点开）；每轮生成重置为展开；内容增长贴底滚动（距底 48px 内才跟随，用户上翻阅读不打扰）。

**验证**
- 浏览器实测：打开即 `activeElement = textarea`；`metaCount = 1`、无第二行、左右元素顺序符合约定；拖手柄输入区 50→170px 精确跟随；上下文菜单两项正常弹出。
- `npm test` 673 全过、`check-i18n --strict` 过（1005 键 ×16 一致）。

### 文档内 AI 浮层：位置稳定与历史详情可读性（2026-11-20）

**问题（用户实测反馈）**
- 历史展开后切换不同记录，面板整体随内容高度频繁位移；
- 超长指令（完整 skill prompt）把回复压到底部：详情栏一个滚动条、回复自己还有一个内部滚动条，双滚动把结果困在夹缝里看不见。

**根因**
- `place()` 每次都按「选区锚点 + 当前高度」重算：内容一变，「放得下 / 放不下」在两种布局间翻转，顶边跟着跳；
- 详情区把指令、结果纵向堆在同一个滚动容器里，长指令占满视口后结果只能在底部露出一条，再叠一层结果内部滚动就彻底看不见。

**实现**
- **顶边粘滞**：面板放置过一次后顶边固定，只有底边真出屏才上收，绝不回跳；
- **历史区限高**：`place()` 按「顶边 + 面板高度 ≤ 视口 - margin」倒推写入 `--hist-cap`（CSS `max-height: min(360px, 46vh, var(--hist-cap))`），装不下在历史区自己的滚动条里消化，高度变化不再传导到面板位置；
- **指令收折**：详情区指令默认 4 行省略（`-webkit-line-clamp`），点击展开全文 / 再点收起，切换记录自动复位；
- **单滚动层**：结果区去掉 `max-height/overflow`，详情栏是唯一滚动层；操作按钮 `position: sticky` 吸底，滚到哪都在。

**验证**
- 切换短 / 长记录三次，面板顶边 `[171, 171, 171]` 不动；
- 30 段规则的 skill prompt 压到 4 行（72px），回复完整露出、`overflowY: visible`、详情栏无溢出；
- `npx tsc --noEmit` 过、`npm test` 673 全过。

### 划词浮栏定位：落定后居中 + 自动收起（2026-11-20）

**现象**
- Linux 下划词后浮栏偶发停在上一段的位置；先划第一段、再划更靠下的第二段时完全不跟随。
- 反向拖选（从下往上）时浮栏按行跳动、一顿一顿；顺向拖选偶发抖动。

**根因**
- `cm-selection-toolbar` 只在 anchor 变化的那一帧上报真实坐标，拖拽中的后续更新上报 `x/y = -1` 表示「不重定位」，而前端遇到负坐标直接跳过重算。真实坐标那次 `setState` 若与紧随其后的拖拽更新合并进同一次渲染，坐标就被 `-1` 覆盖且再没有机会补算 ⇒ 浮栏永久停在旧位置。WebKitGTK 的事件/渲染时序更容易踩中；WebView2 只是竞争赢了，同一份代码在 Windows 上同样是潜伏 bug。
- 位置原本按「选区起点左对齐 + 每次更新重算」计算，反向拖选时起点每跨一行就跳一次，所以「不丝滑」是设计问题，不是参数问题。

**实现**
- 去掉哨兵值：选区更新合并为每帧一次，始终上报真实坐标。
- 时机改为「选区落定」：pointerdown / 选区变化先收起，pointerup 后取一次坐标；键盘 Shift+方向键 / Ctrl+A 用 150ms 静默防抖；窗口外松手用「pointermove 时按键已松开」兜底。
- 定位改为选区包围盒的「水平中心 + 顶边」，浮栏居中并夹在视口内；同一视觉行取首尾字符真实边缘，跨行取正文列宽。软换行必须按视觉行判断 —— `doc.lineAt` 会把一个软换行段落当成单行，包围盒只剩首行起点到末行终点，浮栏明显偏左。
- 自动收起：滚动（松手 150ms 内的收尾滚动除外）、窗口 resize、浮栏外 `pointerdown` / `focusin`、App 级浮层打开（复用禅模式 Esc 的 `overlayOpen`，补上冲突 / 版本 / 云端保存 / 存储清理弹窗）、搜索面板与斜杠菜单。
- 修掉一处隐性死循环：`SelectionToolbar` 的定位 effect 依赖 `items`，而 `items` 依赖每次渲染都新建的 `t`，于是每帧无限 `setState`。换成 `useLayoutEffect` 后暴露成 React 嵌套更新上限（整页白屏）；现改为 `ResizeObserver` 驱动尺寸变化，`setPosStyle` 值不变时复用旧对象。
- 预览面板同步改成「停手 150ms 后按包围盒中心出现」。

**验证**
- 手动：正向 / 反向拖选都不再跟随抖动，松手后居中出现在选区上方；滚轮、F1 快捷键面板、设置弹窗、点侧栏都会收起；预览模式短标题居中误差约 2px。
- `npm test` 646 通过；`npm run build` 通过。

### 划词格式条：按选区内容显示已应用状态（2026-11-20）

**问题**
- 格式条只能「点」不能「看」：选中已加粗的文字、列表行、标题行时按钮没有任何状态，用户不知道再点一次是取消还是叠加。

**实现**
- 新增 `lib/selectionFormatState.ts`：从 `(doc, from, to)` 推导选区当前格式，规则与 toggle 判定同源（`inlineWrap` / `blockFormat`）。行内支持三种形态：选区自带标记、标记紧贴外侧、选区落在成对标记内部；块级要求选中行全部满足。
- 三个易误判点：软换行按视觉行判断（跨行不点亮行内格式）；`**a**` 不误亮斜体（单字符标记要排除外侧还有同字符）；`~~a~~` 不误亮下标。
- 状态完全来自文档：点浮栏、`Ctrl+B` 等快捷键、撤销、手改标记都会即时反映；浮栏可见时由 CodeMirror `updateListener` 重算。
- 浮栏自己的格式动作不收起浮栏（`isToolbarAction` 500ms 窗口）：`applyMarkdown` / `applyCodeBlock` / `applyInlineLink` 都会打时间戳，避免闪一下再弹回来。
- 视觉：淡强调色托底（10%）+ 强调色图标 + `strokeWidth 2.6`，与浮层内其它 `is-active`（`.inline-ai-ctx-btn`）同一套语言；初版用实底强调色 + 白图标，观感过重，已按反馈调淡。
- 新增 `tests/selectionFormatState.test.ts`（12 项）并接入 `npm test`。

**验证**
- `npm test` 658 通过；`npm run build` 通过。
- 手动：选普通文字点 B → B 点亮，再点取消并复原；`Ctrl+B` 同样即时亮/灭且浮栏不闪；选中 `###` 标题时 H 点亮；把段落转成 `- ` 后无序列表图标点亮。


### 文档内 AI：划词改写 P1（2026-11-19）

**问题**
- 划词浮栏里的技能是「把选区 + 技能提示词送进右侧对话」，产出停在聊天里；用户真正想在正文里改一段文字时没有入口。
- 星芒此前只切换工具条 / 格式条，语义也和「AI」无关。

**实现**
- 星芒改为**文档内 AI** 入口（不再切模式）；「工具条 ↔ 格式条」挪到浮栏最右端的 `⇄` 按钮。
- 新增 `components/InlineAIPanel.tsx`：选区旁的改写浮层，状态机 `compose → streaming → review → error`。
  - 输入指令或点快捷意图（润色 / 扩写 / 缩写 / 翻译 / 纠错 / 转列表 / 解释代码 / 整理表格，按选区内容自动挑选）；
  - 流式输出，可随时停止；
  - 结果支持「替换选区 / 插入到下方 / 复制 / 对比原文 / 放弃 / 重试」；写入成功后浮层立即关闭并提示「已写入正文 · 可 Ctrl+Z 撤销」，避免浮层挡住结果、让人误以为撤销无效。
- 浮层定位改为从 CodeMirror 的 `coordsAtPos` 直接取坐标（拖拽结束时工具栏坐标可能是 -1，会把浮层夹到左边栏），并限制在正文列左右边界内；视口高度不足时翻到上方，仍放不下则硬夹回视口。
- 「插入到下方」落到**选区末尾所在行的下一段**，不会从句子中间劈开原文。
- 新增 `lib/inlineAI.ts`（纯逻辑）：提示词约束（只输出正文、不用围栏包裹整段、保留结构与行内代码）、超长选区截断、应用前范围校验、行级 LCS diff。
- 新增 `lib/aiStream.ts`：把 `ai_chat` 的事件监听 / requestId 过滤 / 结束清理封装起来，供浮层复用。
- `cm-selection-toolbar` 增加 `from` / `to`，Editor 增加写回能力：替换前校验选区未被改动，改动过则降级为插入；替换是单个 transaction，Ctrl+Z 可整体回退。
- 切换标签页 / 视图模式时关闭浮层并取消请求；`prefers-reduced-motion` 下不做入场动画。
- 16 种语言补充 `selection.askAI` 与 `aiInline.*`（26 个键），并更新首次划词提示文案。

**验证**
- `npx tsc --noEmit` 通过
- `tests/inlineAI.test.ts` 10 通过；`npm test` 636 全部通过
- `npm run build` 通过
- Chrome 实测：划词 → 星芒 → 浮层定位不发散（不在左边栏上），代码选区自动给出「解释 / 纠错 / 缩写 / 翻译」；用模拟流式事件验证了「生成 → 对比原文 → 替换 / 插入 → 浮层自动关闭 + 提示 → 顶部工具栏撤销」全链路，窄窗口下浮层自动夹回视口

### 文档内 AI：补充需求多轮（2026-11-19）

**问题**
- P1 只能一次生成；用户想「再简洁一点 / 换个说法」时只能关掉重来，前面的结果白丢。

**实现**
- 浮层内部维护一份改写上下文：system + 首轮指令（含选区原文）+ 历次「补充需求」与结果，最多保留 9 条，避免多轮后无限增长。
- review 态新增补充需求输入框（Enter 发送）：在已有结果上追加一条 user 消息并流式重新生成，结果、对比原文、复制 / 替换 / 插入都作用于最新一版。
- 失败重试沿用同一份上下文（末尾就是失败的那条指令），不会重复追加。
- 生成中被取消时：已有半截内容则保留为结果并计入上下文，否则丢弃这条未完成的指令回到输入态。

**验证**
- Chrome 模拟流式实测：第一版结果 → 输入「再简洁一点」→ 回车 → 结果替换为第二版，输入框清空
- `npx tsc --noEmit`、`npm test`、`npm run build` 通过

### 文档内 AI：光标处创作与独立入口（2026-11-19）

**问题**
- 文档内 AI 之前只能从划词进入；用户想在光标处直接写一段、补一段时没有入口。
- 用户预期的独立入口是「工具栏 icon + 快捷键」。

**实现**
- 同一个 `InlineAIPanel` 增加 `mode: 'rewrite' | 'create'`：创作模式没有选区，结果只提供「复制 / 插入到光标处 / 放弃」，不显示对比原文与替换。
- 提示词分流：改写走片段约束（保留结构 / 行内代码），创作走写作约束（只输出正文、需要时用 Markdown）。
- 入口一：顶部工具栏新增星芒按钮（AI 助手左侧），点击在光标处打开创作浮层；
- 入口二：编辑器内**双击 Ctrl**（间隔 ≤420ms）。只认单独的 Ctrl 连按，任何其他按键都会打断，避免和 Ctrl+C 等组合冲突。
- `Insert` 键已被斜杠菜单占用（快捷键里是 `ins`），所以默认改用双击 Ctrl，避免抢占既有功能。

**验证**
- Chrome 实测：双击 Ctrl 打开（占位文案「描述你想写的内容…」、无快捷意图）→ 输入指令 → 结果「复制 / 插入到光标处」→ 插入后浮层关闭 + 提示；工具栏星芒按钮同样能打开
- `npx tsc --noEmit`、`npm test`、`npm run build` 通过

### 文档内 AI：正文内 diff 预览（2026-11-19）

**问题**
- 「对比原文」原先只在浮层里放两栏文本，看不出改动落在正文的哪个位置；浮层本身还会盖住结果。

**实现**
- 新增 `lib/cm-inline-diff.ts`：CodeMirror `StateField` + 块级 replace widget，把选区临时渲染成一张只读 diff 卡（`−` 红底删除线 / `+` 绿底新增 / 其余灰显）。
- 面板的「对比原文」改为切换正文内 diff，按钮在开启时变为「关闭对比」并高亮，不再在卡片里放两栏。
- diff 打开时浮层自动下移到 diff 卡下方；关闭对比、发起新一轮生成、应用结果、关闭浮层、切标签或切视图都会清掉装饰并还原。
- diff 是纯装饰，文档内容不动；应用结果后依然走单次 transaction，可 Ctrl+Z 回退。

**验证**
- Chrome 实测：选中两行 → 生成 → 对比原文：正文里出现 `− 旧的写法 / − 旧的说明 / + 新的写法`，关闭后装饰消失、正文原样
- `npx tsc --noEmit`、`npm test`、`npm run build` 通过

### 文档内 AI：附加上下文（2026-11-19）

**问题**
- 改写只看得到选中的那一段，遇到缩写、术语、语气延续时缺少语境，AI 容易写偏。

**实现**
- 输入卡左下角新增「＋ 附加上下文」：可选「当前小节 / 整篇文档 / 不附加」，选中有强调色。
- 当前小节由 `extractSection(text, offset)` 计算：上一个标题（含）到下一个标题（不含），并跳过代码围栏里的 `#`。
- 上下文作为一条独立 system 消息注入（明确「仅供参考，不要改写它」），上限 12000 字；多轮「补充需求」沿用首轮建立的上下文。
- 上下文只在发送时取值，切换选项不影响已经在跑的一轮。

**验证**
- Chrome 实测：光标在「## 第二节」内选词 → 附加「当前小节」→ 发送；请求里出现 3 条消息（编辑约束 / 第二节上下文 / 指令 + 选区），不含第一节、第三节
- 新增 `extractSection` 与上下文消息的单测；`tsc`、`npm test`、`npm run build` 通过

### 文档内 AI：快捷键可配置 + 技能直通（2026-11-19）

**问题**
- 文档内 AI 的入口快捷键写死为双击 Ctrl，用户无法按习惯更换。
- 技能的产出一律送进右侧对话；有些技能（润色、格式化）本来就应该直接改文档，多一步复制粘贴。

**实现**
- `settingsStore` 新增 `inlineAIShortcut: 'doubleCtrl' | 'ctrlEnter' | 'off'`（默认双击 Ctrl），设置 → 快捷键页新增下拉可切换；`Ctrl+Enter` 会压过 CodeMirror 默认的「插入空行」。
- 顶部星芒按钮的 tooltip 去掉硬编码的快捷键文案，避免配置后与实际不符。
- `skills.json` 新增可选字段 `delivery: "chat" | "inline"`（默认 chat）；技能管理表单增加「结果去向」下拉。
- `delivery = inline` 的划词技能：点击后读取技能提示词，直接打开文档内 AI 浮层并自动执行；提示词作为额外 system 消息注入，浮层显示「技能：xx」角标并隐藏快捷意图。读取失败时回退到原来的右侧对话流程。
- `skill-guide.md` 补充 `delivery` 字段与行为说明。

**验证**
- Chrome 模拟 Tauri：把快捷键设为 Ctrl+Enter 后，正文内按 Ctrl+Enter 可打开创作浮层；划词点击 `delivery: inline` 的「改写」技能，浮层自动流式输出并带「技能：改写」角标，请求里包含技能提示词
- `npx tsc --noEmit`、`npm test`、`npm run build` 通过

### 文档内 AI：浮层可拖动与浮栏细节（2026-11-19）

**问题**
- 文档内 AI 浮层默认贴着选区，容易挡住正在看的内容，且不能挪动。
- 设置 → 快捷键里的「文档内 AI 快捷键」下拉占满整行，把左侧名称挤到很窄，和其他页的两栏布局不一致。
- 划词浮栏右侧的切换按钮是灰色小图标，和左侧星芒风格不统一，也没有分隔线。

**实现**
- 浮层顶部新增拖动柄（`GripHorizontal`）：按住可移动浮层，位置限制在视口内；拖动后不再跟随选区锚点，窗口缩放时自动夹回视口。输入区 / 结果区不参与拖动，避免和选字冲突。
- 快捷键下拉改为和其他设置项一致的两栏布局（左右各 50%）。
- 右侧「工具条 ↔ 格式条」切换按钮改用强调色、图标尺寸与星芒一致，并在左侧加分隔线。

**验证**
- Chrome 实测：拖动柄可移动浮层并在窗口缩放后仍在视口内；浮栏右侧按钮为强调色且带分隔线
- `npx tsc --noEmit`、`npm test`、`npm run build` 通过

### 云端版本对比增加保存时间（2026-11-19）

**问题**
- 打开已缓存云端文档时，弹窗只对比大小 / 行数 / SHA-256，看不出两边各自是什么时候保存的，难以判断哪一份更新。

**实现**
- `ContentComparison` 增加 `localSavedAt` / `remoteSavedAt`；`compareContent` 新增可选的 `SavedAtInput`。保存时间只用于展示，**不参与** `identical` 判定。
- 云端时间取 PROPFIND 的 `getlastmodified`（`statRemote().modified`）；新增 `parseServerTime`，同时兼容 RFC 1123 与 ISO 8601。
- 本地时间取缓存镜像的文件修改时间（`get_file_meta`）。「打开云端」的冲突路径在下载覆盖镜像**之前**取值，避免显示成刚下载的时间。
- 新增 `formatSavedAt`，按本地时区输出 `YYYY-MM-DD HH:mm`；未知时显示 `—`（服务器不给 Last-Modified、缓存被清理等）。
- 16 种语言补充 `cloud.versionSavedAt`。
- dev 构建注册 `__yiziCheckRemoteVersion()`：在控制台执行即可绕过 20 秒节流、立即校验当前标签，便于复现弹窗（生产构建会被摇掉）。

**验证**
- `npx tsc --noEmit` 通过
- `tests/remoteVersion.test.ts` 11 通过
- `npm run build` 通过

### 划词入口图标改为星芒（2026-11-19）

**问题**
- 划词浮栏最左侧用的是 16px 的彩色应用图标 PNG：静态时像 logo 而不是按钮，用户不容易意识到可以点（当前实际是「工具条 ↔ 格式条」切换）。
- 先试过「向外扩散的呼吸圆环」，但浮栏很紧凑（按钮 22×24、图标 16px），扩散会挤到相邻按钮和分隔线；换成 1px 上浮回弹后又太不明显。
- 这个位置后续要作为 AI 功能的统一入口，彩色位图既不能跟随主题，也没法承载状态（激活 / 有新功能）。

**实现**
- 新增 `components/SelectionAIIcon.tsx`：四角星芒 SVG（主星 + 右上小星两个 path），`fill: currentColor`，取工具栏强调色 `--sel-toolbar-accent`，深色主题下也能自洽。
- 分段动效（全部发生在 16px 图标内部，不向外扩散）：
  - 出现：主星 460ms 缩放旋转弹入，小星延迟 110ms 点亮；
  - 静置：小星每 6s「眨」一次（0.72 → 1 透明度、1.22 倍缩放），其余时间完全静止；
  - 悬停：根节点 `scale(1.12) rotate(12deg)`，180ms 弹性过渡，不打断子元素动画。
- CSS 用 `transform-box: fill-box` 让两个 path 各自绕自身中心缩放。
- 设置页预览用的同一图标，但动效选择器限定在 `.selection-toolbar-icon-btn` 内，预览保持静止。
- `prefers-reduced-motion: reduce` 下不播放动画、悬停也不旋转。
- 点击行为**暂不改变**（仍是切换工具条 / 格式条），等 AI 菜单位置确定后统一改语义；星芒已预留 `.is-ai-active` 状态位。

**验证**
- `npx tsc --noEmit` 通过
- `npm run build` 通过
- 观察方式：dev 客户端划词唤出浮栏，主星先弹入、小星随后亮起，之后每 6 秒轻眨一次

### 测试：修正 Windows 换行导致的 CSS 断言误报（2026-11-19）

**问题**
- `tests/verticalRhythm.test.ts` 用 `css.indexOf('.ys-slide {\n  position: absolute;')` 匹配源码，而仓库在 Windows 上按 `core.autocrlf=true` 检出为 CRLF，多行选择器永远匹配不到，2 个用例必失败（与代码无关）。

**实现**
- 读取 `slideshow.css` 后先 `replace(/\r\n?/g, '\n')` 归一化行尾，断言不再依赖工作区换行符。

**验证**
- `npm test`：626 通过，0 失败

### 任务列表输入法 NBSP（2026-11-15）

**问题**
- Linux 输入法在任务 checkbox 的 `]` 后写入 U+00A0（NBSP）：`- [ ]\u00a0任务`。
- 实时模式用 JS `\s`，而 `\s` 包含 NBSP，所以 Linux 实时模式能识别；预览的 `markdown-it-task-lists` 只认字面量 `[ ] `（ASCII 空格），Windows 预览把整行当普通列表项。
- 现有 `markdownMarkerNbsp` 只修 `#` / `-` / `>` / `1.` 后的 NBSP，没有覆盖任务 checkbox，因此旧文档也不会自动修复。

**实现**
- `findMarkerNbspOffsets` 扩展：识别 `]` 后 NBSP 与括号内 NBSP，偏移去重并保持等长替换。
- `scheduleMarkerNbspFix` 自动复用该函数，打开 / 外部同步 / 输入后把旧文档里的 NBSP 改成 ASCII 空格。
- `liveSyntax.planListLine`、`taskList.ts`、`taskListEnter.ts`、`slides.ts` 增加 NBSP 兼容，旧文档打开即可正常显示与点击。
- `prepareMarkdownForDocx` 导出前归一化，避免 Word 侧直接解析原始 Markdown 时漏判。
- 新增单测覆盖预览渲染、实时模式、回车续写、勾选回写、代码围栏与 DOCX 预处理。

**验证**
- `npx tsc --noEmit` 通过
- `npm test`：567 通过
- `npm run build` 通过

### 实时模式表格交互优化（2026-11-19）

**问题**
- 单元格内划词高亮使用浏览器默认色，与主题无关：Shadow DOM 内的 `::selection` 不继承宿主页面的规则。
- `Tab` / `Enter` 只退出编辑，不能跳到下一格；方向键完全不能切格。
- 在 A 格编辑后点击 B 格，第一次点击只让 A 失焦，需要点第二次才能进入 B。
- 选中整行 / 整列后点工具栏格式无反应；在单元格内选字加粗会把 `**` 插到表格外。
- 单元格内输入法组字时按 Enter / 方向键会误触发增行、跳格。

**实现**
- Shadow 样式补 `::selection`，使用 `--editor-selection-bg` / `--editor-text`，深浅主题自动适配。
- 新增 `lib/tableCells.ts`：Tab / Shift+Tab、Enter、方向键的目标计算；Tab / Enter 在末行自动增行，占位单元格自动跳过。
- 整表是 `Decoration.replace` widget，提交会重建 DOM：新增模块级 `pendingCellState`，由新 widget 在 `queueMicrotask` + rAF 中恢复焦点、光标与矩形框选（后台窗口 rAF 被节流时也能立刻恢复）。
- 点击换格改为「记录目标格与点击横向比例 → 提交旧格 → 重建后恢复」；方向键左右仅在文本首 / 尾切格，上下直接切格。
- 工具栏格式按钮增加 `keepTableFocus`，保住单元格焦点与选区；`insertMarkdown` 先由 `tryFormatInTable` 接管单元格文本与整行 / 整列格式。
- 点工具栏时不再清除表格框选（`.toolbar` / `.selection-toolbar` 白名单）。
- 输入法组字期间不拦截 Enter / 方向键。

**验证**
- 新增 `tests/tableCells.test.ts`（17 条）
- `npx tsc --noEmit` 通过；`npm test` 584 通过；`npx vite build` 通过
- 浏览器实测 7 项交互、整行 / 整列格式化、深浅主题选区色

### 行内与块级格式 toggle（2026-11-19）

**问题**
- 正文选中文字连续点加粗会不断叠加 `**`；斜体、删除线、行内代码、高亮、上下标同样。
- 标题 / 列表 / 引用连点会叠前缀（如 `# # `）；光标在行中间时前缀插在光标处；缩进行会从 `  - item` 变成 `-   item`。

**实现**
- 新增 `lib/inlineWrap.ts`：统一的包裹 / 去包裹规则，覆盖「选中标记内部文字」「选区外侧紧贴标记」「粗斜嵌套不误拆」，表格与正文共用同一份实现。
- `insertMarkdown` 的 `wrap` / `tag` 模式改用 `planInlineToggle`，一次事务完成替换并恢复选区。
- 新增 `lib/blockFormat.ts`：标题同级取消、换级直接替换；无序 / 有序 / 任务列表与引用支持 toggle；列表类型互转；有序列表自动编号；按整行处理、保留缩进、跳过空行。
- 表格侧行内格式改为复用同一套规则，行为与正文一致。

**验证**
- 新增 `tests/inlineWrap.test.ts`（11 条）、`tests/blockFormat.test.ts`（16 条）
- `npx tsc --noEmit` 通过；`npm test` 611 通过；`npx vite build` 通过
- 浏览器实测加粗 / 斜体 / 删除线 / 高亮 / 行内代码 / 上下标、H1–H3、无序 / 有序 / 任务列表、引用、缩进与多行混合

### 划词工具条粘贴改用原生剪贴板（2026-11-19）

**问题**
- Windows 上用 `Ctrl+C` 复制后，点划词工具条的「粘贴」提示无法读取剪贴板。
- WebView2 不授予 `navigator.clipboard.readText()` 所需的 `clipboard-read` 权限；表格右键菜单此前看起来正常，只是因为有一份进程内副本 `lastTableClipboard` 兜底，并未真正读取系统剪贴板。

**实现**
- 接入 `tauri-plugin-clipboard-manager`，固定在 `2.3.3`：2.4+ 要求 tauri 2.12，会引入 webview2-com 0.39，与项目固定的 0.38 / windows-core 0.61 冲突（`pdf_export.rs` 编译失败）。
- capabilities 显式开放 `clipboard-manager:allow-read-text` / `clipboard-manager:allow-write-text`。
- 新增 `lib/clipboard.ts`：Tauri 环境走原生插件，浏览器开发模式回退 Web API；写入保留 `execCommand` 兜底；读失败返回 `null`（与空剪贴板区分）。
- 划词粘贴 / 复制、表格右键菜单、代码块复制、AI 回复复制统一走该封装；表格保留 200ms 超时兜底。

**验证**
- 通过 WebView2 CDP 直接调用插件：读到外部写入的 `PASTE_PROBE_2026`；写入 `WRITE_PROBE_777` 后 `Get-Clipboard` 一致。
- `npx tsc --noEmit` 通过；`npm test` 611 通过

### 划词格式条（2026-11-19）

**需求**
- 划词助手增加「格式条」：与主格式工具栏同源的移动格式条，点击最左侧品牌图标在工具条 / 格式条之间切换并持久化。
- 设置 → 划词助手 拆成「工具栏功能 / 格式栏功能」两个标签；格式支持排序与显示 / 隐藏，预览下方提示可随时切换。
- 标题只占一个图标，hover 展开 H1–H3；行内代码、公式的二级菜单与主工具栏一致。

**实现**
- 新增 `lib/selectionFormats.ts`：格式 id、默认顺序、动作参数、规范化 / 排序 / 显示开关；`settingsStore` 升 v26，新增 `selectionBarMode` / `selectionFormats` / `selectionModeHintSeen`。
- 新增 `SelectionFormatBar`：纯图标渲染；二级菜单 portal 到 body + fixed 定位（浮层 `overflow` 会裁掉内联菜单）；链接默认隐藏，启用后直接插入 `[文字](url)`。
- `SelectionToolbarView` 增加品牌按钮与两栏切换；`SelectionToolbar` 负责切换时 260ms 宽度收放（与顶部格式栏同缓动）以及一次性切换提示。
- `Editor` 抽出 `applyMarkdown`，划词格式与主工具栏 / 快捷键共用同一套 toggle、标题换级、表格接管逻辑。
- 设置页：两个 tab、模式开关（切换时同步预览与 tab）、排序 / 显示 / 恢复默认；预览标题改为「划词栏预览」。
- 两种模式高度统一（内容 24px / 浮层总高 34px），切换无纵向位移；品牌图标去掉强制外框，固定 16×16 + `object-fit: contain`。

**验证**
- 新增 `tests/selectionFormats.test.ts`（10 条）
- `npx tsc --noEmit`、`npm test` 621、`npx vite build`、`check-i18n --strict`、`check-docs` 通过
- 浏览器实测品牌切换、加粗 toggle、标题 / 代码块二级菜单、刷新后保持、设置排序 / 隐藏 / 恢复默认、首次提示与高度稳定

### Linux 文件关联修复（2026-11-15）

**问题**
- elementary OS 8.1 上双击 `.md` 或在文件管理器里选「用 YiziMarkdown 打开」，只启动应用，不打开选中的文档。
- 下载 v0.4.4 的 deb / AppImage 后解包检查：`usr/share/applications/YiziMarkdown.desktop` 的 `Exec=yizimarkdown` 没有带 `%F` / `%U` 文件参数，文件管理器没有可传路径的位置，只能启动应用。
- `linux_file_assoc` 的 `xdg-mime default` 本身没有写错；问题出在桌面条目的启动命令。

**实现**
- 新增自定义桌面条目模板 `src-tauri/linux/yizimarkdown.desktop`，`Exec={{exec}} %F`，保留 `MimeType={{mime_type}}`、`StartupWMClass`、图标与分类。
- `tauri.conf.json` 增加 `bundle.linux.deb.desktopTemplate`。Tauri 的 AppImage 打包复用 deb 的 `generate_data`，因此 deb 与 AppImage 会使用同一份带 `%F` 的桌面条目。
- AppImage 的 AppRun 明确支持 `%f` / `%F` / `%u` / `%U`；即使集成工具改写了 `Exec`，未消费的参数也会追加给应用进程。
- 命令行参数统一改走 `cli_arg_to_open_path`：支持 `file://` URI、`localhost` 前缀与百分号解码（中文 / 空格路径），拒绝以 `-` 开头的应用选项和非文件协议。
- 启动参数与 `tauri-plugin-single-instance` 第二实例共用同一套解析，已运行时再次双击文档也会打开文件。
- 新增 Rust 单测覆盖本地路径、大小写扩展名、`file://` 中文 / 空格解码、非法转义、非文件协议与选项过滤。

**发布注意**
- 桌面条目属于安装包内容，必须重新安装新版本才生效；升级后若关联仍未刷新，在设置里关闭再打开一次文件关联即可。

## v0.4.4

> **已发布**（2026-11-15）：发布 tag `v0.4.4`。用户向说明见 `docs/changelog/CHANGELOG-V0.4.4.md`。

### 导出范围 / 演示代码块 / 阅读任务列表修复（2026-11-15）

**PPTX 导出范围持久化**
- 设置新增 `pptxRangeMode` / `pptxRangeStart` / `pptxRangeEnd`，存档升到 v25。
- 「全部页 / 当前页 / 自定义起止页」在重新打开导出弹窗后保留；文档页数变化时自动收敛范围，超出总页数不会越界。

**演示模式代码围栏标题误判**
- `extractTitle` 改为只识别代码围栏外的标题行；代码块里的 `# 注释` 不再被当成页标题。
- `SlideLayout` / `DeckSlide` 增加真实 `titleLevel`，目录层级直接使用标题级别，不再对整页源码重新匹配 `#`。
- `[toc]` 占位检测同步跳过代码围栏。
- 新增单测覆盖代码块注释、真实标题层级与目录结果。

**阅读模式任务列表**
- `reader.css` 补齐任务列表规则：顶层去圆点并与正文对齐。
- 勾选框与任务文本同行；嵌套任务列表独占一行并保留一级缩进，普通嵌套列表仍保留圆点 / 序号。

**核实已修复项**
- 导出后「打开所在目录」已使用导出文件路径（`ba04bcd`）。
- DOCX 三项导出开关与 EPUB checkbox / select 选项已持久化（`119ae87`）；书名 / 作者继续跟随当前文档。
- 阅读模式提示块图标与配色已补齐（`32e8313`）。

### 划词助手可配置（2026-11-15）

**需求**
- 设置侧栏在「Skill 管理」与「云端存储」之间新增「划词助手」。
- 划词工具栏功能可增删、排序；来源支持技能（预设 + 自建）与系统功能（复制 / 粘贴 / 添加到对话）。
- 每个功能可改显示名称（如把「添加到对话」改成「对话」）。
- 设置页最上方提供实时预览，修改后立即反映。

**实现**
- 新增 `src/lib/selectionActions.ts`：动作配置类型、默认配置、存档清理、去重、排序、默认名称回退。
- `settingsStore` 新增 `selectionActions`，存档升到 v24；老用户补默认 6 个按钮，已有配置清理非法 / 重复项。
- 新增 `SelectionToolbarView`：真实浮动工具栏与设置页预览共用同一套视觉，按钮顺序 / 图标 / 文字完全一致。
- `SelectionToolbar` 改为读取配置并实时加载技能清单，监听 `skills-changed`；技能被删除后对应按钮自动隐藏。
- 系统功能：
  - 复制：写剪贴板并短暂显示「已复制」；
  - 粘贴：读取剪贴板并替换当前选区（预览面板中不显示该动作）；
  - 添加到对话：沿用现有 AI 面板 `aiPendingAction`。
- 设置页：顶部预览；下方左右两栏 —— 左侧当前功能（铅笔图标展开改名输入框、上移 / 下移、删除、技能缺失提示），右侧添加区（「系统功能 / 技能」标签切换，单列表展示），底部恢复默认。
- 工具栏宽度限制在视口内，功能过多时可横向滚动；全部动作不可用时工具栏自动隐藏。

**验证**
- 新增 `tests/selectionActions.test.ts`：默认配置、非法项清理、去重、排序、名称回退、缺失技能。
- `npx tsc --noEmit`、`npm test` 554 通过、`npm run build`、`check-i18n --strict` 通过。

### 界面细节修复（2026-11-15）

- **云端标签悬浮提示** — 云端文档的标题改为显示 `☁️/yizimarkdown/...` 远程路径，不再显示本地缓存绝对路径；本地文档仍显示本地路径，便于区分。新增 `remoteTooltipPath` 纯函数与单测。
- **AI 助手 Skill 下拉列表** — 弹层宽度限制在面板内（`max-width: calc(100% - 16px)`），窄面板时右侧保留余量，不再贴着屏幕边缘。
- **Skill 管理列表** — 图标与技能名称同一行对齐，ID 缩进在名称下方，不再让图标相对两行文本垂直居中。

### Skill 管理 + 模板 / Skill 共用 Markdown 预览（2026-11-15）

**需求**
- 设置侧栏在「AI 助手」下面新增「Skill 管理」，像模板管理一样支持新增、编辑、删除技能。
- 可修改技能名称、ID、简介、详细说明、是否需要当前文档，以及 Markdown 提示词正文。
- 模板管理与 Skill 管理都需要 Markdown 预览，并共用同一套编辑 / 预览逻辑。
- Skill 列表中的图标要能表达技能含义（如演示、摘要、改写、翻译），新增技能时可选择图标。

**实现**
- 新增 `SkillsSettings`：左侧技能列表，右侧查看 / 编辑；保存后写入 `~/Documents/yizimarkdown/skills/skills.json` 与同名 `.md` 提示词文件。
- 新增后端命令 `write_skills_manifest` / `write_skill_file` / `delete_skill_file`，校验 ID / 文件唯一性与文件名安全，拒绝路径穿越。
- 新增 `src/lib/skillsManifest.ts` 纯逻辑：解析清单、ID 校验、文件派生、保存 / 删除计划；`src/lib/skillsAdmin.ts` 负责 Tauri 读写。
- 新增 `src/lib/skillIconNames.ts` 与 `components/SkillIcon.tsx`：技能清单保存 `icon` 字段，管理页提供 32 个语义图标可选；内置技能没有 icon 时按 ID 回退（演示 / 摘要 / 改写 / 翻译 / Markdown 格式化），AI 面板技能列表按技能显示对应图标。
- 内置 `skills/skills.json` 升到 v7 并补齐内置技能图标；升级同步会把这些图标合并给老用户，用户自定义过的技能仍保留原值。
- 新增共用组件 `MarkdownEditPreview`：可编辑时「编辑 / 预览」标签；列表页查看态直接显示渲染后的预览，不提供源码 / 预览切换（需要源码时点「编辑」）。模板管理与 Skill 管理复用同一组件。
- 设置页预览禁止横向滚动：代码块自动换行、表格按容器宽度折行、图片限制为 100% 宽。
- 技能保存后广播 `skills-changed`：AI 面板立即重新加载清单、清空提示词缓存；被删除的当前技能会自动移除输入区胶囊。
- AI 面板「管理技能」改为直接打开「设置 → Skill 管理」。

**内置技能升级保护**
- 管理页保存过的技能标记 `customized: true`；删除或改 ID 时把旧 ID 记入 `hiddenIds`。
- `sync_builtin_skills` 升级时跳过 `hiddenIds`，保留自定义条目的正文与字段；未被改动的内置技能仍按新版覆盖。

**验证**
- `cargo test` 195 通过 / 6 忽略；`npm test` 548 通过；`npx tsc --noEmit`、`npm run build`、`check-i18n --strict` 通过。

### 云端存储专项：图片路径 / 缓存同步 / 打开时版本校验（2026-11-14）

**图片路径统一**
- 云端文档正文中的任意相对图片引用（`images/`、`assets/`、`../assets/` 等）在每次云端保存（Ctrl+S / 自动保存 / 保存到云端）时自动复制到 `<WebDAV 根>/assets/`，并把正文引用改写为 `assets/` 或 `../assets/`。
- 保存后同步标签页与编辑器正文，避免下一次保存写回旧引用；旧版遗留在文档旁的云端图片本轮不自动删除。

**缓存同步**
- 缓存根新增 `manifest.json`，记录远程路径、ETag、大小、内容哈希与缓存路径。
- 启动后 4 秒后台同步一次，设置页「缓存同步」可手动触发：仅清理 WebDAV 根内远端已删除 / 移动的缓存；可选「离线镜像」开关（默认关闭）下载 root 下所有 Markdown 及引用图片。
- 云端删除 / 移动会同步清理或移动本地镜像与清单条目。

**打开已缓存文档的版本校验**
- 标签激活 / 启动恢复时发起轻量校验：先 PROPFIND 比对 ETag 与大小，必要时用 `If-None-Match` 条件 GET，304 不下载正文。
- 内容确有变化时弹出对比弹窗（本地 vs 云端字节数、行数、SHA-256 前 16 位、首个差异行），可选用云端覆盖本地 / 保留本地 / 另存云端副本 / 取消；本地未保存修改不会被静默覆盖。
- 保留本地不清 ETag，下次保存仍触发冲突弹窗；云端文件缺失时可一键重新上传，或另存副本。
- 旧持久化标签只有缓存路径时，用 manifest 反查远程身份。

**验证**
- `cargo test` 191 项通过（含新增清单 / 删除 / 移动单测）；`npm test` 533 项通过（含新增内容比较单测）；`npx tsc --noEmit`、`npm run build` 通过。

### 欢迎文档升级后自动刷新（2026-11-09）

**现象**
- 安装 / 升级到新版本后，欢迎页仍显示旧版内容（缺少七种模式、Linux、5 个技能等新章节）。

**根因**
- 欢迎页是「未命名标签页」（`filePath = null`），正文随 Zustand persist 存入本地存储；升级安装只替换程序目录的 `welcome.md`，不清应用数据。
- 启动逻辑只在「完全没有任何持久化数据」时读取 `welcome.md`，老用户直接恢复了旧标签里的旧正文。

**修复**
- 启动时识别「无 filePath 且名为 `welcome.md`」的标签页，重新调用 `read_welcome` 读取安装包里的最新版本并覆盖正文。
- 用户自己从磁盘打开的 `welcome.md` 带有 filePath，不受影响。

### 手动更新通道版本相等时误报新版本（2026-11-09）

**现象**
- 绿色版 / macOS / Linux 已是最新 0.4.3，但「版本与更新」仍显示「发现新版本 0.4.3」。

**根因**
- 手动更新通道用 `shouldOfferUpdate ? available : skipped` 二选一；版本相等与「用户跳过」都返回 false，被错误归入 `skipped`，而卡片只要存在 update 对象就会渲染「发现新版本」。

**修复**
- 新增三态判定 `decideUpdate()`：`latest`（清单 ≤ 当前）/ `skipped`（新版本但已跳过同版本）/ `available`（应提示）。
- 手动通道与自动通道统一使用该判定；`latest` 时清空 update，界面显示「已是最新版本」。
- 新增 3 个单测覆盖相同版本、旧清单、预发布、脏版本号与跳过记录。

### 左侧边栏可拖拽调宽（2026-11-12）

**需求**
- 左侧文件 / 大纲 / 云端侧栏固定 260px，无法调整；改为与右侧 AI 助手面板相同的拖拽方式。

**实现**
- `Sidebar` 右边缘新增拖拽手柄（与 AI 面板左边缘手柄同款：窄命中区、hover / 拖动显示主题强调色、`cursor-col-resize`）。
- 新增 `sidebarWidth` 设置（默认 260，与改动前一致）；存档版本升到 v22，旧存档补默认值并收敛越界值。
- 边界与 AI 面板一致：最小 260px（取改动前固定宽度，再窄会挤压顶部标签），上限 `min(600px, 窗口宽度 40%)`；窗口变窄时读取与拖动都按当前窗口重新收窄。
- 拖动过程只更新本地 state，松手才写回设置存档 —— 避免每帧重渲染整棵文件树、也避免拖动过程频繁写 localStorage；拖动期间临时关掉 CSS `width` 过渡，保证跟手。

**验证**
- 新增 `tests/sidebarWidth.test.ts`（6 条边界用例）；`npx tsc --noEmit` 通过，`npm test` 494 项通过。

### Windows 安装版「程序运行位置」带 `\\?\` 前缀（2026-11-12）

**现象**
- Windows 安装版在「设置 → 配置目录」里，程序运行位置显示为 `\\?\D:\Program Files\YiziMarkdown`。

**根因**
- Tauri 的 `resource_dir()` 内部会对 exe 路径做 `canonicalize()`；Windows 上 Rust 的 `canonicalize` 返回逐字路径（verbatim path，带 `\\?\` 前缀）。文件读写不受影响，但该路径被原样输出到前端展示。

**修复**
- setup 记录资源目录时统一去掉 `\\?\` 前缀：驱动器路径还原为 `D:\...`，UNC 路径 `\\?\UNC\server\share` 还原为 `\\server\share`；`get_app_root()` 的回落分支同样处理。
- 只改展示用的路径字符串，不改变目录指向；非 Windows 路径不命中前缀，行为不变。
- 新增 2 个单元测试覆盖驱动器路径、UNC 路径与普通路径。

**验证**
- `cargo test strips_windows_verbatim_prefix_for_display` 与 `normalize_app_path_keeps_platform_behavior` 通过；dev 客户端已自动重编译并重启。

### 拖动 AI 面板宽度时滚动条不跟随（2026-11-12）

**现象**
- 源码 / 实时模式下，拖动右侧 AI 助手面板的宽度，编辑器右侧的自绘滚动条停在旧位置，表现为一根孤立的细条；直到发生滚动才跳回正确位置。并排 / 预览模式不受影响。

**根因**
- 自绘滚动条只监听滚动、窗口 resize 与 `.cm-content` 的尺寸变化，没有观察滚动容器 `.cm-scroller` 自身的宽度变化。
- 拖动 AI 面板时变的是 `.cm-scroller` 的宽度；正文列受 `max-width` 限制，拖动过程中 `.cm-content` 宽度常常不变，因此不触发重测。

**修复**
- `ResizeObserver` 改为同时观察 `.cm-scroller` 本身与 `.cm-content`，容器尺寸一变就重算滚动条的 `left / top / height`。
- 滚动条是 `position: fixed` 的独立细条，重测不会反过来影响容器尺寸，不会形成 ResizeObserver 循环。

**验证**
- dev 实测：按住 AI 面板边框拖动时，滚动条实时跟随新的面板边缘；松开后仍保持正确位置。
- `npx tsc --noEmit` 通过。

### Linux 安装包被任务栏显示成「YiziMarkdown (Dev)」（2026-11-13）

**现象**
- 用 deb 安装正式版后，任务栏 / 进程列表里的应用名仍带开发态的 Dev 标记。

**根因**
- `npm run dev:icon` 写入的用户级 `yizimarkdown-dev.desktop` 声明了 `StartupWMClass=yizimarkdown`，与安装包自带的 `YiziMarkdown.desktop` **完全相同**。
- GNOME 等桌面按 WM_CLASS 匹配 `.desktop` 时，用户目录优先于系统目录，于是正式安装版窗口被匹配到开发条目，显示它声明的名称「YiziMarkdown (Dev)」。
- 开发构建与安装包的 WM_CLASS 一直相同（都来自二进制名 `yizimarkdown`），桌面环境无法区分两者。

**修复**
- 开发构建在 `main()` 里、GTK 初始化之前调用 `glib::set_prgname("yizimarkdown-dev")`，把 WM_CLASS 的 instance 改成 `yizimarkdown-dev`；正式构建（`--release`）保持 `yizimarkdown`。
- `scripts/linux-dev-icon.mjs` 的 `StartupWMClass` 同步改为 `yizimarkdown-dev` —— 开发态窗口只匹配开发条目，正式安装版只匹配系统条目。
- `Cargo.toml` 新增 Linux 目标依赖 `glib`（tao/gtk 已传递引入同一版本，无新增下载）。

**验证**
- 开发窗口实测 `WM_CLASS = "yizimarkdown-dev", "Yizimarkdown-dev"`（`xprop`）；正式构建仍为 `yizimarkdown`。
- `cargo check --no-default-features` 通过；已重写本机 `yizimarkdown-dev.desktop`。

### Linux 无法关联 md / epub，双击却打开 dev 版（2026-11-13）

**现象**
- Linux 下设置面板里点击「设为默认 Markdown 编辑器 / EPUB 阅读器」没有反应，复选框不变化。
- 但双击 `.md` / `.epub` 又能打开文件 —— 打开的是开发态的 dev 版本。

**根因（三个原因叠加）**
1. **Linux 后端根本没实现文件关联**：`associate_md_files` / `associate_epub_files` 在 Linux 分支直接返回 Err（原文「only supported on Windows and macOS」）；`is_md_associated` / `is_epub_associated` 恒返回 `false`。
2. **前端把错误静默吞掉**：`invokeTauri` 内部 catch 后返回 `null`，设置面板只在成功时改复选框，所以点击表现为「无效、没有变化」，也没有任何提示。
3. **默认处理器是开发态条目**：安装包的 `YiziMarkdown.desktop` 只声明 `MimeType`（我能打开），默认用谁由 `mimeapps.list` 决定，deb 安装不会改默认；而 `npm run dev:icon` 写入的 `yizimarkdown-dev.desktop` 也声明了 `MimeType`，本机 `~/.config/mimeapps.list` 的默认处理器正是它 —— 于是双击启动 `target/debug/yizimarkdown`，看起来「能打开，但是 dev 版」。

**修复**
- 新增 `src/linux_file_assoc.rs`：用 `xdg-mime` 写入默认处理器；查询状态只认 `mimeapps.list` 里的**显式**默认，不看 `xdg-mime query default` 的启发式回落（否则取消关联后会被 `mimeinfo.cache` 再次选回，复选框关不掉）；取消关联时从用户级 `mimeapps.list` / `<桌面>-mimeapps.list` 中移除本应用。
- desktop 文件 ID 区分场景：debug → `yizimarkdown-dev.desktop`，release → `YiziMarkdown.desktop`；AppImage / 手动集成按 `StartupWMClass` / `Exec` 自动识别。
- `scripts/linux-dev-icon.mjs` 去掉 `MimeType`：图标条目不再注册为文件处理器，从源头避免抢占默认关联。
- 设置面板改用 `invokeTauriOrThrow`，失败时在面板内显示错误；操作完成后重新查询实际状态，而不是假定成功。

**验证**
- dev 实测：Markdown / EPUB 的勾选与取消均生效，`mimeapps.list` 与复选框状态同步；无桌面条目时会在面板内显示错误原因。
- Rust 新增 5 个单元测试（默认列表解析、关联移除、段落保留）；`cargo test` 187 通过。`tsc` / `npm test` 494 通过。

### 阅读模式五类提示块样式丢失（2026-11-13）

**现象**
- `> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]` 在预览、实时、演示模式下渲染正常；进入阅读模式后只剩普通引用块 —— 没有类型图标，标题也不着色。

**根因**
- `alert.ts` 产出的 HTML 是正确的（`blockquote.md-alert.md-alert-<type>` + `p.md-alert-title`），问题只在样式命中范围。
- 提示块相关的选择器此前只覆盖 `.editor-content`（源码 / 预览）和 `.ys-slide`（演示）。阅读模式的正文容器是 `.reader-content`，所有规则都没匹配上，标题退化成普通段落。

**修复**
- 标题排版（flex + 图标 `::before`）与五类 `--alert-accent` / `--alert-icon` 变量的选择器全部增加 `.reader-content`；深色主题的配色覆盖同步增加。
- 阅读模式的引用块默认是斜体，给提示块标题补 `font-style: normal`，标题保持直立，正文仍沿用阅读模式的引用排版。
- 引用块本身的边框 / 底色仍由阅读模式自己的引用样式决定，与预览 / 演示的既有口径一致（只给标题与图标着色）。

**验证**
- 构造包含五类提示块 + 普通引用对照的文档，在阅读模式第 3 页确认：图标、标题文字、五种配色全部正确，普通引用块不受影响。

### 导出弹窗不记住上次勾选（2026-11-13）

**现象**
- DOCX / EPUB 导出弹窗每次打开都回到默认勾选：上次取消的「导出主题色」「生成封面页」等，下次又变回勾选，需要重新设置。PPTX 弹窗的备注 / 页脚没有这个问题。

**根因**
- DOCX 弹窗的三个勾选项是组件内 `useState`，文件头注释也明确写着「选项不落盘」。
- EPUB 走通用 `PluginExportDialog`：打开时只应用插件的 `getExportDefaults()`，从不读取任何存档；`pluginConfigs` 是 Markdown 渲染插件配置，不能复用为导出选项。
- PPTX 的备注 / 页脚 / 超页策略早在 v0.4.0 就写进 settingsStore，因此一直能记住。

**修复**
- settingsStore 升到 v23：新增 `docxThemeColors` / `docxFollowPreview` / `docxFollowPreviewFont`，以及按 `${pluginId}:${format}` 分组的 `pluginExportOptions`；旧存档迁移补默认值。
- DOCX 弹窗直接读写设置项，勾选立即落盘（取消导出也保留选择）。
- `PluginExportDialog` 初始化顺序改为「上次记住的值 → getExportDefaults → 字段默认值」。
- 只记住偏好型字段（checkbox / select）；书名、作者等 text 字段仍然跟随当前文档，避免把上一本书的标题带到下一篇。
- 新增 `lib/exportOptions.ts`：读取存档时校验类型与选项合法性（插件升级删掉旧选项后自动回落默认，不会出现空白下拉），并配 5 条单测。

**验证**
- DOCX：取消「字体跟随预览」→ 关闭重开保持未勾选；重新勾选后保持勾选。
- EPUB：取消「生成封面页」、阅读主题改为「深色阅读」→ 关闭重开均保持；「书名」仍自动取当前文档标题。
- `tsc` 通过；`npm test` 499 项通过。

### 任务列表回车续写退化成普通无序列表（2026-11-13）

**现象**
- 在 `- [ ] 文本` 的任务项末尾按回车，新行只生成 `- `，不会继续生成 `- [ ] `。

**根因**
- Enter 由 CodeMirror 的 `markdownKeymap`（`insertNewlineContinueMarkup`）处理；不同版本 / 文档状态下它可能只续写列表标记，不补任务 checkbox。
- 续行还包含缩进、有序列表重编号、非紧凑列表空行等逻辑，不能简单手写 `\n- [ ] ` 替代。

**修复**
- 新增最高优先级的 Enter 命令（`Prec.highest`）：先让 CodeMirror 生成标准续行事务，再用 `completeTaskContinuation()` 检查新行 ——
  - 新行已带 `- [ ]` → 原样采用，避免 `- [ ] [ ] `；
  - 新行只有 `- ` → 在列表标记后补 `[ ] `；
  - 两种情况都合成**同一个**事务，撤销一次即可回退，光标停在 checkbox 之后。
- 空任务项（`- [ ] `）仍交给 CodeMirror 处理（退出列表 / 删标记）。
- 缩进、`1. [ ]` 编号、嵌套层级全部由 CodeMirror 续行逻辑保留。
- 新增 `lib/taskListEnter.ts` 与 `taskEnterAction()` 判定，配套 9 条单测。

**验证**
- dev 实测：ASCII 任务项 `- [ ] foo` 末尾回车，新行生成 `- [ ] `，光标位于第 7 列。
- 有序任务、嵌套任务、CM 已补 checkbox 不重复插入均通过单测覆盖。

### 演示模式固定 1280×720 画布（2026-11-14）

**背景**
- 演示版式随窗口宽度、宽高比与系统缩放变化：1280 / 1920 / 2560 / 3840 下字号相对大小不同，1280 基准导出时更容易溢出。演示体验优先于导出，需要先保证“任何屏幕看到的演示结构一致”。

**实现**
- 演示端改为 1280×720 逻辑画布：整份 deck 画在固定画布上，按 `min(窗口宽/1280, 窗口高/720)` 统一缩放并居中；非 16:9 窗口使用同色 letterbox，不再出现黑边。
- 正文设计比例统一为画布的 1.8%（23.04px @1280）；标题、封面、章节数字全部从 `--ys-u` 派生，HUD / 备注 / 目录仍用真实视口单位。
- 画布缩放改用初始窗口尺寸 + `ResizeObserver`，进入 / 退出全屏时不再出现短暂错位。
- 标题装饰线跟随 `align` 对齐：居右时贴右并反向渐变，居中时居中；左侧保持原样。

**验证**
- 1280 / 1920 / 2560 / 3840、1366×768、1920×1200（非 16:9）截图结构一致；页脚与进度条随画布缩放。
- 新增 `slideshowCanvas` / `titleUnderline` 静态回归测试；`npm test` 527 通过，`npm run build` 通过。

### PPTX 导出兼容性与版式检测（2026-11-14）

**背景**
- 真实模板在 1280 基准下原本有 17/34 页溢出；其中既有“内容本身过密”的页，也有测量基准与演示不一致导致的页。需要在合理范围内保证不溢出，超出范围时明确告知而不是静默压缩。

**实现**
- 导出页底按正文 / 代码 / 表格行高预留一行（0.3–0.5in）；自动压缩最低到正文 14pt（约 0.81×），低于下限不再压缩。
- 导出前按「舒适 / 可压缩 / 超出兼容上限」三区评估每页；`warn` 模式只提示，`shrink` 模式自动压缩可压缩页。
- 导出字号可单独调整（70%–160%，默认继承演示设置）；字号越小，兼容容量越大。
- 「检测版式」与导出分离：可只测量、不写文件，查看绿/黄/红页码；选项变化后结果自动失效，导出时复用同一份场景图，避免重复测量。
- 长代码行不再缩到 60% 仍横向溢出：按字符宽度（CJK / 宽字符单独计宽）折行，并同步放大代码块背景与场景高度。

**验证**
- 真实模板（34 页有效页，默认 100% 字号）：绿区 24、可压缩 7、超出兼容上限 3（第 6 / 11 / 29 页，均为高密度表格页）。
- 新增兼容性、代码折行与画布静态测试；`npm test` 527 通过，`npm run build` 通过。

### 幻灯片垂直节奏统一（2026-11-14）

**背景**
- 代码块没有垂直间距，表格 / 段落 / 标题的 `margin` 又按元素自身字号解析；`.ys-slide` 是 flex 容器（margin 相加），分栏内部是普通块流（margin 折叠），同一份内容在不同版式里间距不一致。

**实现**
- 引入 `--ys-u` / `--ys-gap-sm` / `--ys-gap-md`，间距与正文字号同源，不再受 pre / table / 标题自身字号影响。
- 正文块、列表、代码块、表格、分隔线统一为 `margin-bottom: 0.7u` 单边距；代码块补齐上下间距，表格由 0.85u 统一为 0.7u，分隔线补间距。
- 标题与提示块下边距补偿正文顶部 margin，保持“标题到正文”的段前距不变。

**验证**
- 旧基准对比（1280 / 1920）：统一 0.7u 后溢出页分别从 20/34 → 17/34、8/34 → 5/34。
- 新增 `verticalRhythm` 静态测试；后续画布改造后同一套令牌继续生效。

### 公式 / Mermaid 插件残留清理（2026-11-14）

**背景**
- 公式与 Mermaid 已从可选插件提升为内置核心渲染器，但代码里仍残留“恒真开关”、未使用的多语言文案，以及文档里“需要在插件中启用”的旧说明；另外 KaTeX 异步加载完成前若已创建 markdown-it 实例，公式可能一直显示为 `$...$` 源码。

**实现**
- `getMarkdownIt` 缓存加入 `isKatexReady()`：KaTeX 就绪后重建实例，避免公式固化成语源。
- KaTeX CSS 动态导入失败不再阻塞公式模块加载（便于 Node 测试覆盖）。
- 移除实时模式中恒为 `true` 的 `katexEnabled / mermaidEnabled` 与死分支；删除 16 种语言中不再引用的插件名称 / 描述 / 主题文案。
- 修正 `help.md` / `slideshow-style-mapping.md` 中“需在插件中启用公式 / Mermaid”的旧说明并重新生成官网页面。

**验证**
- 新增 `markdownRenderer` 回归测试（先创建实例、KaTeX 就绪后重建并渲染公式）。
- `npm test` 通过；`check-i18n --strict` / `check-docs` / `check-docs-site` 通过。

## v0.4.3

> **已发布**（2026-11-09）：发布 tag `v0.4.3`。`package.json` / `package-lock.json` / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` 已同步到 `0.4.3`。用户向说明见 `docs/changelog/CHANGELOG-V0.4.3.md`。

### Linux 发行：deb + AppImage（2026-11-08）

**发行**
- `.github/workflows/release.yml` 增加第三条构建腿 `ubuntu-22.04`，`--bundles deb,appimage`；构建前装 `libwebkit2gtk-4.1-dev`、`patchelf`、`gstreamer1.0-plugins-base/good/libav`。
- **必须锁 22.04**：24.04 编出的二进制要求 glibc 2.39，Ubuntu 22.04（2.35）/ Debian 12（2.36）启动即失败；22.04 基线是 2.35，覆盖 Debian 12+ / Ubuntu 22.04+。
- 不产 rpm：Fedora/openSUSE 依赖名（`webkit2gtk4.1`/`gtk3`）与 Debian 系不同，`Requires` 需人工核对，等有需求再加。

**包元数据**
- `bundle.category: "Productivity"` —— Tauri 只接受枚举值（填 `Office` 会直接 `invalid category` 构建失败），由它映射成 desktop 的 `Categories=Office;`。
- `fileAssociations` 的 `.md` 补 `mimeType: text/markdown`（否则 desktop 只有 epub 关联）。
- deb `section: editors`、`depends` 显式加 `libdbus-1-3`（keyring 走 secret-service）；`authors`/`license`/`repository` 填真实值，替代 `Maintainer: You`。
- AppImage 打开 `bundleMediaFramework`：默认 false 时只带 gstreamer 核心库、不带插件，运行时报
  `GStreamer element appsink not found`，音视频不可用；开启后 linuxdeploy-plugin-gstreamer 会把构建机插件目录整包复制进 AppDir，体积 88MB → ~100MB。

**运行路径（两个真实 bug）**
- 应用根目录原为 `current_exe().parent()`，但 Linux 打包把资源放在 `usr/lib/<ProductName>/`（deb 与 AppImage 都是）⇒ 内置主题/技能/模板/文档全部读不到（AppImage 日志实锤 `Failed to read .../usr/bin/themes/builtin.json`）。改为在 `setup` 里把 `app.path().resource_dir()` 存进 `OnceLock<PathBuf>`，`get_app_root()` 优先用它；dev 仍是 cargo 输出目录。
- 用户目录缺 Linux 分支，回落到 exe 目录：dev 污染 `target/debug/`、AppImage 写进解包临时目录（退出即丢）、deb 写 `/usr/bin`（无权限）。改为按 XDG 文档目录（`XDG_DOCUMENTS_DIR`，**目录必须已存在**，不替用户建 `~/Documents`）解析，否则兜底 `$XDG_DATA_HOME/yizimarkdown`（默认 `~/.local/share/yizimarkdown`）。

**窗口图标**
- Tauri 只给 Windows 生成默认窗口图标；Linux 上从不调用 `set_icon`，窗口没有 `_NET_WM_ICON`。补 `linux_window_icon()`：GDK 会丢弃过大的图标（实测 512×512 不写属性、256 及以下正常），故把 512 源图缩到 256 再 `set_icon`。
- elementary/GNOME Dock 是按 WM_CLASS 找 `.desktop` 取图标，安装包自带；开发态另加 `scripts/linux-dev-icon.mjs`（`npm run dev:icon` / `dev:icon:remove`），写 `~/.local/share/applications/yizimarkdown-dev.desktop`（`NoDisplay=true`、`StartupWMClass=yizimarkdown`）。

**更新提醒**
- `update.manualHint` 16 语言改为平台中立；Linux 走既有的「只提醒不安装」通道（`get_platform() → 'not-windows'`）。docx/README/主题规范同步更新口径。

**验证**
- deb 15.3MB / AppImage 87.6MB；AppImage 实测：用户在 `~/文档/yizimarkdown/` 自动重建、技能/模板同步成功、`appsink`/`playbin`/`decodebin` 等媒体元素齐全、启动日志不再报 appsink 缺失；正文/资源路径正常。
- `cargo test` 179 通过、1 个 SVG 字体渲染用例失败（本机字体环境，与本次无关；此前失败的模板同步用例因用户目录修复而通过）。

**说明**：`docs/changelog/CHANGELOG-V0.4.3.md` 增加用户向「Linux 客户端」条目。

### 禅模式（2026-11-08）

**需求口径（与"专注模式"划清界限）**
- 不做"当前行高亮、其余变淡"；禅 = **撤掉界面**，只留正文与留白。
- 消隐而不是塌陷：所有界面构件原地退场，**不改 width/height/grid/transform**，正文列矩形逐像素不动。
- 只服务编辑态（源码 / 实时）；分栏、预览、阅读、演示都不进禅境。

**交互**
- 入口：`F9`（新增 `zenMode` action）+ 工具栏按钮；无文档时提示先打开文件，分栏/预览时提示仅编辑态可用。
- 退出：`F9` / `Esc`（输入法组合中、任何浮层打开时让位）/ 常驻锚点按钮。
- 边缘唤回：指针贴屏幕某边（热区 8px）→ 对应区域原地展开，离开 1.2s 收回；顶部保留 6px 透明拖拽带（最大化时禁止 `startDragging`，否则 WebKitGTK 会把最大化窗口整体搬走）。
- 锚点：开关按钮常驻原位（进入时按工具栏 `#zen-anchor` 实测矩形，与原生按钮逐像素重合、不淡入不消失），带一圈极浅的持续涟漪；顶部唤回时真实工具栏在原位展开，浮层与之重合。
- 自动退出：`viewMode` 变为分栏/预览，或打开阅读/演示时。

**动画**
- 收折由 App 的 rAF 逐帧写内联 `clip-path`/`transform`，**不用 CSS transition**：WebKitGTK 对 clip-path transition 有合成错位 bug（实测整块 UI 被画到屏幕底部）。`p=0` 写 `none`，避免残留 transform 创建包含块、破坏 fixed 菜单定位。
- 错峰（各块 380ms）：消失 = 面板 0 → 工具栏 260 → Tab 520 → 状态栏 760；回归严格反向。每次进出叠一层 900ms 极淡主题光晕（accent 10%，峰值可见度约 5%）。
- `prefers-reduced-motion` ⇔ 1ms / 墨晕与涟漪不播。

**滚动条（WebKitGTK 踩坑）**
- 原生 `::-webkit-scrollbar-thumb` 一旦改 transparent，**撤销 class/样式不会恢复绘制**（实测重置窗口尺寸也无效）⇒ "动画期间临时隐藏、结束恢复"不可行。
- 最终方案：编辑器**纵向**拇指永久透明（`::-webkit-scrollbar-thumb:vertical`，宽度不变、正文不动），由 `ZenScrollIndicator` 自绘 4px 细条接管：滚动/贴近右缘 56px 显形、可拖动、1s 后淡出；进出场动画期间 `suppressed` 整体不渲染；横向滚动条保留原生。
- 组件用 MutationObserver 盯 `.cm-scroller` 的出现/替换，避免 App 启动早于编辑器挂载时绑定失败。

**图标**
- `ZenIcon`：用户提供的 SVG（两组对称笔画 + 4 点），`currentColor` 跟随主题/按钮状态；素材图形只占 viewBox ~73%×64%，用 `scale(1.22)` 居中放大并去掉底板，避免"图标比邻居小、内边距过多"。

**验证**
- 正文第一行包围盒在 进入前 / 动画中 / 禅中 / 退出后 完全一致：`(516,166) → (792,758)`；抽帧确认错峰顺序（侧栏+工具栏先收、Tab 次之、状态栏最后）。
- `npm test` 从 477 → 485（含 zen 时序/边缘/Esc 单测）；`tsc`、`check-i18n --strict`、`npm run build` 全通过。

**说明**：用户向条目写进 `docs/changelog/CHANGELOG-V0.4.3.md`「新增」；README 新增「禅模式」小节与 F9 快捷键。

### 输入法 NBSP 导致 Markdown 不渲染（2026-11-08）

**现象**
- 实时 / 并排 / 预览下，肉眼写的是 `## 二级标题`、`- 列表`，却渲染成普通文本；同一篇文档里有的标题正常、有的不正常。

**根因**
- 搜狗拼音（Linux 版）在候选状态按空格，提交的是 **U+00A0（NBSP，不换行空格）**，不是 ASCII 空格。用户看到的"空格"其实不是空格。
- CommonMark 规定 ATX 标题的 `#`、列表 `-`/`1.`、引用 `>` 之后必须是空格或制表符；NBSP 不算 ⇒ 整行退化为文本。预览与实时共用同一份源码，所以两种模式一起"坏"。
- 证据：直接读 localStorage WAL，文档里是 `##\u00A0怎么进入禅模式？` 与 `## 怎么进入禅模式？` 并存，前者不渲染、后者正常。

**修复（三层，均为等长替换）**
- 新增 `src/lib/markdownMarkerNbsp.ts`：只在**行首块标记之后**把 NBSP 换成 U+0020（`#`/`-`/`*`/`+`/`>`/`1.`/`1)`）；围栏代码块（``` / ~~~）与 4 空格缩进代码豁免；正文中间的 NBSP 不动。
- `Editor.tsx`：输入时（`update.docChanged` + `setTimeout` 异步 dispatch，不能在 update 中再 dispatch）、编辑器挂载、外部内容同步（切 Tab / 打开文件）三处触发；`view.composing` 时跳过，等下一次输入再修。长度不变 ⇒ 光标/选区不位移。
- `markdownRenderer.renderMarkdown()` 在进 markdown-it 前再兜底一次（防旧内容/粘贴内容漏网）。
- **刻意不处理 U+3000（全角空格）与全角标点（＃/－）**：全角空格是用户主动输入、有排版语义的字符；`##　标题` 本来就不是标题，保持原样才是严格按语法，不能替用户改字。用单测锁定该边界。

**验证**
- 用户那篇文档在重载后自动修复：标题全部正常渲染，WAL 中 NBSP 计数归零。
- 新增 `tests/markdownMarkerNbsp.test.ts` 6 条（含 U+3000 绝不转换、代码块豁免、长度不变）；`npm test` 485 通过。

### 首次启动语言自适应（2026-11-07）

- 没有安装器语言时（便携版 / macOS / Linux / 浏览器预览），首次启动按 `navigator.languages` 自动选择受支持的界面语言；系统语言不受支持时回退 English，避免不懂中文的用户面对中文界面。
- 设置里的语言项在非英文界面下附带英文 `Language` 标识（如「界面语言 · Language」），即使当前界面是中文也能凭这个单词找到入口。
- 已有设置存档的用户不受影响：系统检测只在从未写过设置时执行，绝不覆盖用户手动选择的语言。

### 新增俄语界面（2026-11-07）

- 新增 `src/i18n/ru.ts`：845 个文案键全部提供俄语翻译；设置 → 通用 → 界面设置 → 界面语言新增「Русский」，切换后即时生效。
- 安装器语言列表新增 Russian（LCID 1049），首次启动自动带入应用语言；EPUB 导出语言下拉同步新增「Русский」。
- 顺手修正 `en.ts` 及 15 个语言文件中 3 个 EPUB 相关键的缩进（原先顶格导致 `check-i18n` 基准漏计），现在严格校验能正确核对全部 845 个键。

### 演示模式：多语言致谢页（2026-11-07）

- 结尾页（`thanks`）不再只认中文「谢谢 / 感谢」和英文「Thanks」：补齐简繁中文、英、日、韩、德、法、西、意、葡、荷、波、瑞、土、乌克兰、俄语的常见致谢 / 结束词（含「谢谢观看」「感谢聆听」「Merci」「Danke」「Gracias」「ありがとうございました」「감사합니다」「Дякую」等），并忽略大小写、结尾标点与多余空格；Q&A 兼容 `Q&A`、`Q & A`、`Q＆A`。
- 仍要求 H1 整串匹配，`# 感谢参与本次评审的同事` 这类正文标题不会误判；完整词表在 `src/lib/slides.ts` 的 `THANKS_TITLES`。
- 同步更新演示模板、演示语法文档与官网生成页，并补多语言单测。

### 粘贴图片与图片资产治理（2026-11-06）

**新增**：
- 剪贴板里的原始图片（截图、网页图片、从资源管理器复制的图片文件）可直接 `Ctrl+V`：图片落盘成文件，Markdown 插入 `![…]`。本地文档（含未命名文档）一律写用户目录 `~/Documents/yizimarkdown/assets/` + 绝对路径：不在项目目录创建任何文件夹，也不随应用缓存清理丢失。
- 云端文档的图片统一存放在 WebDAV「根目录」下的 `assets/`（默认 `/yizimarkdown/assets/`，整个云端空间共用一个目录）；正文按文档层级写 `assets/` 或 `../assets/` 相对路径。本地文档首次「保存到云端」时自动把图片转存过去。
- 富文本粘贴里的图片也改为落盘：Word 的 `file://` 临时图复制进图片资产目录（本地文档为 `assets/`）；`data:image/…` 内嵌图写成文件，不再把大段 base64 塞进文档。

**实现**：
- 新增 `src-tauri/src/doc_assets.rs`：`save_pasted_image` / `import_image_file` / `save_file_with_assets` / `stage_pending_assets` / `adopt_staged_assets` / `cleanup_pasted_assets`。内容哈希命名（sha256 前 16 位）天然去重；复用 `sniff_image_mime` 校验真实格式；单图上限 8MB（与 WebDAV 单图上限一致）。
- 目录约定：本地文档（含未命名）→ 用户目录 `~/Documents/yizimarkdown/assets/` + 绝对路径，项目目录零改动；云端文档 → WebDAV 根目录下的 `assets/` + 相对引用（`assets/` 或 `../assets/`），所有云端文档共享一个图片目录。首次「保存到云端」时 `stage_assets_in` 把本地 assets 图片复制进 staging、按文档层级重写引用，上传后再补进本地缓存镜像。
- 前端：paste 捕获阶段先检查 `clipboardData.items` 的图片项，命中即落盘；`materializePastedImages` 统一处理 `file://` 占位与 `data:image`；`EditorRef.replaceContent` 保证保存时路径被重写后编辑器与 store 同步；另存为顺带复制相对引用图片（同时修掉旧缺口）。
- 15 种语言补 `editor.imagePasteFailed` / `editor.imageTooLarge`；`help.md` 与 `website/help.html` 同步说明（图片统一存放位置、项目目录零改动与云端转存规则）。

**改动文件**：`src-tauri/src/doc_assets.rs`（新）、`main.rs`、`remote_cache.rs`、`src/lib/docAssets.ts`（新）、`src/lib/clipboardImages.ts`（新）、`src/lib/clipboardMarkdown.ts`、`src/components/Editor.tsx`、`src/App.tsx`、`src/components/SettingsModal.tsx`、`src/stores/settingsStore.ts`、15 个 i18n 文件、`help.md`（含 `src-tauri/help.md` 副本）、`website/help.html`、`package.json` 及新增测试。

**验证**：`npm test` 459 项全过；`cargo test doc_assets` 13 项全过；`npm run build`（含 tsc / 全部门禁 / vite build）通过。

### 鼠标 I 型光标偶发变白（2026-11-06）

**现象**：源码模式、亮色主题、光标设为「原生（默认）」时，鼠标移到正文上的 I 型指针会间歇变成白色，白底上几乎不可见；滚动、点选、切换文件都可能触发，与主题明暗无关。

**根因**：不是应用 CSS。原生档的 I-beam 是 Windows 系统「文本选择」指针，WebView2/Chromium 只按 `cursor: text` 选择形状，颜色和位图由系统提供；Windows 11 + WebView2 在硬件光标合成时会偶发丢失 alpha 通道（AMD/Intel 核显 + MPO 高发），把指针整块渲染成白色。Chromium/Edge 有多起同类报告，微软问答给出的处理也是换系统指针位图（`beam_r`），而非改网页样式。

**修复**：
- `themeCursor.ts` 新增 `--cursor-text`：自绘 12×26 细 I 型光标，亮色主题 `#111`、暗色主题 `#f5f5f5`，0.5px 明暗描边；形状对齐原生 I-beam，颜色由应用锁死。
- 消费点共 5 处 `cursor: text` 改为 `var(--cursor-text, text)`：编辑器 `.cm-content`（源码 / 实时 / 分屏）、实时模式 `.cm-live-block` 与行内注释 chip、`textarea` / `input` / `[contenteditable]` / AI 输入区；「加粗」档的 `--cursor-bold` / `--cursor-arrow` 不变。
- `:root` / `.dark` 补 `color-scheme: light / dark`，让 WebView2 的原生 UI（滚动条、表单控件、原生插入光标）跟随应用明暗，避免系统深色主题污染浅色界面。
- 规范同步：`check-themes.mjs` 的 `JS_INJECTED` 登记 `--cursor-text`；`docs/THEME-DESIGN-SPEC.md` → `src-tauri/docs/` 镜像 → 重新生成 `website/theme-spec.html`。

**改动文件**：`src/lib/themeCursor.ts`、`src/styles/globals.css`、`src/lib/cm-live-render.ts`、`src/lib/cm-live-blocks.ts`、`scripts/check-themes.mjs`、`docs/THEME-DESIGN-SPEC.md`（含镜像与生成页）。

**验证**：`npx tsc --noEmit`、`npm run check:themes` / `check:docs` / `check:docs-site`、`npm test`（450 项）全部通过；dev 手动核对：亮色主题细黑、暗色主题浅灰，滚动 / 点选 / 切换文件不再变白。

**后备**：若极个别情况下仍变白，说明硬件光标层连自绘位图也会被腐蚀，只能系统侧处理：更新 AMD 驱动，或在 `main.cpl → 指针 → 文本选择` 改用 `beam_r`。

### 云端文件树优化（2026-11-06）

**新增**：
- 顶部导航改为常驻图标，依次为：上级目录、根目录（WebDAV 根）、主目录（设置中的根目录）、新建文件夹、新建文件、一键展开、刷新。
- 文件/目录的右键菜单与行尾「…」菜单新增「移动文件 / 移动目录」，打开与「保存到云端」共用目录选择器的移动弹窗。
- 移动弹窗禁止选择源目录及其子目录；选回原目录时禁用确认，避免无效 MOVE。
- 一键展开递归拉取当前树根下的所有子/孙目录（并发 6，失败目录就地显示错误行）；展开后按钮切换为「收折全部」，箭头方向相反，再点一次即可全部收起。
- 新建文件/文件夹、移动成功后自动重新展开到目标目录，嵌套层级下的新条目也能立即看到。

**改进**：
- 文件夹点击改为 Obsidian 式展开/收折，不再切换树根；当前条目高亮显示。
- 新建文件/文件夹的目标目录跟随当前选中的文件夹（选中文件时用其父目录），不再固定写到树根。
- 15 种语言补齐新文案；`lib/remotePath` 新增 `isRemotePathWithin` 及单元测试。

**验证**：`npx tsc --noEmit`、`npm run build` 全部门禁通过；`npm test` 443 项全过（含新增路径判断用例）。

### 编辑器选区与宽度手柄修复（2026-11-06）

**修复**：
- 全选或部分选中后，点击选区内部可以正常退出选中状态，光标落在点击处。原因是实时模式把 `.cm-selectionLayer` 的 `z-index` 抬到正文之上，选区覆盖层拦截了 `mousedown`，CodeMirror 收不到点击事件；现在选区层与高亮块统一 `pointer-events: none`，只负责绘制。
- 宽度拖拽手柄的提示文案改为两行，新增「双击还原默认宽度」。
- 实时模式的 `[toc]` 目录块改为消费 `--toc-bg` / `--toc-border` / `--toc-radius` / `--toc-padding` 令牌，自定义 CSS 设 `--toc-border: none` 后预览与实时模式表现一致。

### TOC 导出样式（2026-11-06）

**修复 / 改进**：
- **HTML / PDF**：正文目录与预览一致，**不显示无序列表装饰**（层级只靠缩进）；边框/背景跟随目录右上角开关（导出文档带上 `toc-frame-off`），静态导出隐藏不可用的开关按钮。
- **DOCX**：目录仍使用 Word TOC 域 + TOC1–6 样式，不导出无序列表编号；开启目录边框/背景时用单格表格包裹（主题边框色 + surface 底色），关闭「导出主题色」或关闭目录开关时一律无边框、无背景。
- 带框 DOCX 的页码制表位会按单元格内边距收窄，避免页码顶到边框外；分页估算也计入表格上下内边距。
- 新增前端导出测试（`toc-frame-off`、静态导出隐藏开关）与 Rust 测试（带框/无框目录、无 `numPr`）。

### 导出完成后的打开操作（2026-11-06）

**新增**：
- PPTX / EPUB 等带导出弹窗的格式：导出成功后，「导出」按钮变为「打开」，并提供「打开所在目录」；点击后调用系统默认程序打开文件。
- DOCX / PDF / HTML / Markdown / TXT 等走保存对话框的格式：导出成功后弹出统一的「导出完成」弹窗，同样提供打开文件与打开所在目录。
- 新增 Rust 命令 `open_path`；「打开所在目录」复用已有 `reveal_in_explorer`。
- 15 种语言补齐 `common.open` / `common.openFolder`。
- 工具栏「导出」图标改为经典导出/上传语义的 `Upload`（托盘 + 向上箭头）。

### 代码块行号开关（2026-11-06）

**新增**：
- 代码块右上角在「换行 / 复制」旁新增「显示行号」图标：点击显示行号，再点关闭；状态持久化在 `settings.codeBlockLineNumbers`。
- 预览与实时模式共用同一偏好；HTML / PDF 导出会带上 `code-block-line-numbers` 根类，按当前开关显示行号。
- 行号由 `lib/codeBlockLines.ts` 按逻辑行预生成：语法高亮跨行的 `<span>` 会在换行处闭合、下一行重开；开启自动换行时行号只标在逻辑行首，不重复。
- 行号右侧增加一条细竖线，把行号列与代码内容隔开；竖线高度随行高伸展，自动换行时也保持连续。

### 表格与模板设置（2026-11-06）

**改进**：
- 新建 Markdown 表格只插入空白骨架，不再预填「列1 / 列2 / 列3」或「内容」占位文字；工具栏表格选择器、快捷键与斜杠菜单三条插入路径统一。
- 预览表格排版对齐实时模式：覆盖 prose 对 table 的 `.888em / 1.5` 缩小，字体/行高/内边距回到正文基准；空单元格补不可见行盒；全空表格不再被主题的 `max-content` / `auto` 宽度缩窄，强制回到满宽，空表格不再塌成细条。
- 「设置 → 模板」新增删除模板功能：选中模板后可删除，带确认弹窗；若删除的是当前默认模板，会同步清空 `defaultTemplate`，避免新建文件时读取不存在的模板。

**新增**：
- Rust 命令 `delete_template`（仅删除用户文档模板目录，不修改内置模板资源）；15 种语言补齐删除按钮与确认文案。

### TOC 目录块样式与开关（2026-11-06）

**改进**：
- 全局样式中的 `[toc]` 目录块改为默认无边框、无背景（`--toc-bg: transparent` / `--toc-border: none`），由预设主题各自声明边框与背景，主题作者拥有完全控制权。
- 预览与实时模式的目录块右上角新增 hover 显示的「边框/背景」开关（复用代码块按钮的样式与交互）：开启时按主题令牌绘制，关闭时强制透明无边框；状态持久化在 `settings.tocFrame`，两处模式与阅读模式同步。
- 新增 `src/lib/tocFrame.ts` 统一注入按钮与偏好；15 种语言补齐按钮提示文案。
- 目录条目增加无序列表装饰：按层级使用实心圆 / 空心圆 / 方块，标记色跟随主题强调色；预览与实时模式一致。
- 切换界面语言时同步刷新已存在的目录开关 tooltip，不再停留在按钮创建时的语言（实时模式 widget 不会因切语言重建）。

## v0.4.2

> **已发布**（2026-11-04）：合并社区 PR #7（Word 版式与上下标/高亮）及后续修复。`package.json` / `package-lock.json` / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` 已同步到 `0.4.2`，tag 与 GitHub Release 随本轮发布。

### 设置：品牌名称自定义（2026-11-04）

**新增**：
- 「设置 → 外观」新增「品牌标识」，可自定义左上角工具栏和底部状态栏显示的软件名称，仅支持文字。
- 留空回退 `YiziMarkdown`；超过 32 字符截断；窄窗口自动收为前 6 个字符（默认名仍显示 `YiziMD`）。
- 仅影响工具栏与状态栏，「关于」页面、窗口标题、帮助文档保持 `YiziMarkdown` 不变。
- 配置存于本地设置存档（localStorage），不写入用户文档目录。
- 15 种界面语言同步新增文案。

### DOCX / PPTX 导出：Mermaid 连线丢失修复（2026-11-04）

**修复**：
- Mermaid 的连线描边来自 SVG `<style>` 里的类选择器，部分消费方（WPS、LibreOffice、旧版 Word）解析图片时不执行该 CSS，导致只显示节点和箭头、连线消失。
- 导出前把 Mermaid SVG 的计算样式固化为元素内联 `style`（fill / stroke / stroke-width / font 等）；即使消费方忽略 `<style>`，节点、连线和文字也能完整显示。
- 实线的 `stroke-dasharray: 0` 改为显式 `none`：部分渲染器会把零长度虚线当成整线不可见，这是「节点和箭头在、连线没了」的直接原因。
- 该修复同时覆盖 DOCX 与 PPTX 的 Mermaid 导出。

### EPUB 阅读：公式样式保留与图表主题修复（2026-11-04）

**修复**：
- EPUB 阅读清洗不再删除 KaTeX 子树的内联 `style`（`height` / `vertical-align` / `margin` 等排版属性），避免公式塌陷、错位、看起来像黑块；仍继续拦截 `url()` / `expression` / `javascript:`。
- EPUB 阅读中的 Mermaid 改为按**当前阅读主题**重渲染，而不是沿用应用根主题或导出时的颜色，避免浅色书页出现深色图表/黑块。
- 阅读清洗保留 `.mermaid` 外层 div（含 `data-source`）：此前带预渲染 `<svg>` 的 div 会被当成普通容器展开，`data-source` 丢失，阅读器无法重渲染，旧深色 SVG 就原样留在浅色书页上。
- 阅读模式公式容器取消段落首行缩进，并允许横向滚动，避免公式被裁切或偏移。

### 演示模板：合并新旧模板并改为覆盖同步（2026-11-04）

**新增/变更**：
- 删除旧的 `Slide-Template.md`，把新版 `Slide-Template-new.md` 改名为 `Slide-Template.md`，只保留一份随包发布的演示模板。
- 内置模板同步策略从「只补齐缺失文件」改为「同名内置模板覆盖」：应用版本变化或内置模板内容变化时，用新版覆盖用户目录中的同名文件；用户自建的其他模板文件名不受影响。
- `templates.json` 增加内置模板树指纹；即使应用版本号不变，模板内容更新也会触发同步。旧版内置 `Slide-Template-new.md` 会在同步时清理。
- 重写模板中过时内容：Mermaid / KaTeX 已是核心渲染器，无需启用插件；补齐 `align: left|center|right`；修正页级 `<!-- fragments: on -->` 可覆盖 deck 级关闭的说法；补充 `slideshow-fragments: off` 默认值。
- 封面后新增「请先复制，再修改」提示页：建议把模板复制成新文件名后再改，不要把长期设定保存在会被升级覆盖的示例模板里。模板现为 37 页。

**文档**：
- `help.md` / 官网帮助中心同步模板文件名与新覆盖策略。

### 代码块换行偏好持久化（2026-11-04）

**新增**：
- 代码块右上角的「切换换行」改为全局持久化偏好（`settings.codeBlockWrap`），记录在设置存档中；切换文档、刷新或重启应用后保持上次选择。

**实现说明**：
- 预览、实时模式、阅读模式共用 `<html class="code-block-wrap">` 根类；换行状态由 CSS 统一控制，不再逐块写内联 `white-space`。
- 新增存档字段默认 `false`（横向滚动）；旧存档迁移时自动补默认值。

### 主题：六级标题字号与颜色体系（2026-11-04）

**新增**：
- 统一 H1–H6 六级标题字号：H1 2.0 / H2 1.5 / H3 1.3 / H4 1.2 / H5 1.1 / H6 1.0em；H6 与正文同字号，通过字重、颜色、字距保持标题感。
- 新增 `--editor-h4` / `--editor-h5` / `--editor-h6` 与 `--h4-color` / `--h5-color` / `--h6-color`，预览、阅读模式、演示模式共用同一套六级标题色。
- 全部 16 个预设主题补齐 H4–H6 元素规则，并按「H1 品牌色 → 正文色」过渡重新设计六级标题色：H2 90%、H3 80%、H4 68%、H5 54%、H6 40%。
- 演示模式补 H5/H6 字号变量与元素规则，H4 也接入标题色。
- `[toc]` 目录块的背景、边线、圆角与间距改为主题令牌：`--toc-bg` / `--toc-border` / `--toc-radius` / `--toc-padding` / `--toc-margin`；16 个预设主题都声明了 `--toc-bg` 与 `--toc-border`。自定义 CSS 设为 `--toc-bg: transparent; --toc-border: none;` 即可取消背景与边线。

**优化**：
- `magazine` 使用衬线标题并保留斜体、大写；`nature` 使用衬线标题并统一 H3–H6 字重。
- `typewriter` / `cyberpunk` 的 H1–H6 统一大写；暗色补对应发光。
- `matrix` / `sunset` 暗色 H4–H6 增加分层发光，H1–H3 颜色改由六级令牌统一驱动。
- `minimal` 统一 H3–H6 字重为 600，避免 H3/H5 偏细；`facebook` / `typewriter` 使用紧凑字号与间距。

**校验**：
- `check-themes.mjs` 扩展为八项检查：新增标题六阶完整性与标题对比度（H1–H4 ≥ 3:1，H5/H6 ≥ 4.5:1）。
- 全部主题的 H4–H6 对比度通过校验。
- 移除历史死令牌 `--editor-selection`（全仓无消费点），`check-themes --strict` 恢复零告警。

**文档**：
- `THEME-DESIGN-SPEC.md` 更新六级标题令牌、颜色阶梯、主题模板与检查清单。
- 主题元数据章节更新为 `builtin.json`（内置）/ `themes.user.json`（用户层），并补充 `custom/` 自建主题与 `overrides/` 覆盖内置主题的说明。
- `help.md` 与官网帮助中心补充主题六级标题说明。

### AI 助手：模型列表获取、供应商鉴权与缺失密钥提示（2026-11-04）

**新增**：
- 设置 → AI 助手「模型 ID」右侧新增「获取模型」按钮：请求当前供应商的模型列表，成功后以下拉框选择并自动填入、保存；手动输入方式保留。
- OpenAI 兼容端点读取 `{base}/models`，Base URL 不以 `/v1` 结尾时回退 `{base}/v1/models`；Anthropic 读取 `{base}/v1/models`；Ollama 读取 `{base}/api/tags`。
- 未填写输入框且系统钥匙串中没有该供应商密钥时，「获取模型」直接提示补填 API Key，不再发起无意义请求；15 种语言新增 `settings.aiFetchModels*` 与 `settings.aiFetchModelsNoKey` 文案。

**修复**：
- Rust `default_base_url` 补上 LongCat / MiMo 默认地址，避免 Base URL 留空时静默回退 OpenAI 端点并返回 401；其余 16 个供应商逐一核对无缺失。
- MiMo 模型列表、聊天与密钥验证统一附加 `api-key` 请求头（同时保留 `Authorization: Bearer`）。
- LongCat 模型列表兼容 `/openai/models` 与 `/openai/v1/models` 两种路径。

**实现说明**：
- 新增 Tauri 命令 `ai_list_models`，按 wire format 分派 OpenAI / Anthropic / Ollama，返回模型 ID 去重、排序。
- 前端在获取前用 `ai_has_key` 实时确认钥匙串状态，避免把「无密钥」误报成「未获取到模型」。
- 新增 Rust 单元测试覆盖全部 18 个供应商默认 Base URL，防止后续新增供应商时再次漏配。
- 帮助中心（`help.md` 与官网 `help.html`）补充「获取模型」说明。

### 社区 PR #7 合并与后续修复（2026-11-03）

**来源**：社区贡献 PR #7（`feat(docx): 规范 Word 版式并支持上下标/高亮`），合并后按 #8–#12 跟进。

**新增**：
- 行内语法 `^上标^` / `~下标~` / `==高亮==`，预览、实时模式与 DOCX 同语义；工具栏补上标 / 下标 / 高亮按钮。
- GitHub 风格提示块 `[!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]`，演示模式与 DOCX 同步生效。
- DOCX 导出弹窗：可选「导出主题色」「字号行距跟随预览」与「字体跟随预览」。
- Word 目录域补书签与 TOC1–TOC6 样式。

**修复**：
- `64K~512K、0~20` 不再跨区间配对，`^` 不再吞掉 `[^1]` 脚注引用（预览与 Rust 同一套内容约束）。
- `==**加粗**==` 预览与 DOCX 一致，高亮内保留粗体/斜体。
- 恢复 `[toc]` 带边框形态；导出含目录的 DOCX 时提示按 F9 更新域。

**其他**：
- 提示块未自定义标题时保持英文，与 GitHub 原版一致。
- 帮助中心与官网语法速查补充新语法说明。

### 提示块：自定义标题、工具栏入口与 Word 图标（2026-11-04）

**新增**：
- 提示块支持自定义标题：`> [!TIP] 小技巧` 中 `]` 后的文字作为标题（纯文本），类型仍决定图标与配色；不写标题时回退英文类型名。
- 格式工具栏在引用按钮右侧新增提示块菜单：hover 列出 Note / Tip / Important / Warning / Caution，点击插入「类型标记 + 默认标题 + 空正文」模板，光标直接落在正文行；默认标题随界面语言（15 种语言补齐 `toolbar.alert*` 键）。
- DOCX 导出同步渲染类型图标与彩色标题：内嵌 octicon SVG 矢量 + PNG 回退，旧版 Word / WPS 也能显示。
- DOCX 导出弹窗新增「字体跟随预览」：关闭后使用 Word 经典默认字体——正文 Calibri / 等线（DengXian），标题 Calibri Light / 等线 Light；等宽 Consolas。标题与正文在 `styles.xml` 中分别使用不同字族，字体缺失时按 `fontTable.xml` 的替代名回退到苹方 / 微软雅黑 / Helvetica Neue。

**修复**：
- 类型与标题之间没有空格时（`> [!IMPORTANT]重要提醒`），DOCX 预处理漏识别并导出为普通引用源码；现已与预览 / 实时一致，允许零空格。
- 格式工具栏中带下拉菜单的图标（代码、表格、公式、提示块）统一使用主题色。
- 导出/模板/代码/公式/提示块下拉菜单不再写死宽度：宽度按内容自适应并限制在 20rem，长语言标签自动换行，类型图标固定尺寸不被挤压。

**其他**：
- 术语沿用「提示块」，正式描述为 GitHub 风格提示块（alert）；通用组件领域也叫 callout / admonition。
- 帮助中心、官网语法速查与版本日志同步补充本轮说明。

### 设置：界面字号、偏好布局与 EPUB 文件关联（2026-11-04）

**新增**：
- 设置 → 通用中的「界面语言」模块改为「界面设置」，保留「界面语言」，新增「界面字号」80%–120%（步进 5%，默认 100%）。
- 用户看到的 100% 以当前推荐观感为基准（实际 CSS 倍率 1.1）；只缩放界面文字与图标，面板尺寸、工具栏布局、文档编辑 / 预览内容均不受影响。
- 常规 UI 字号收口为 11 / 12 / 13 / 14px 四档（100% 基准）：辅助说明 / 次要标签 / 控件正文 / 标题与主菜单；品牌字 15px、快捷键大标题 18px 作为特例。
- 设置页左右两列改为 1:1；左侧分类栏宽度从 180px 增加到 260px，避免德语等长语言把菜单项挤成两行。
- 设置分类「AI」更名为「AI 助手」，15 种语言同步。
- 文件关联新增「设为默认 EPUB 电子书阅读器」：Windows 写入 `YiziMarkdown.epub` ProgId 与 `.epub` 关联，macOS 使用 `org.idpf.epub-container` UTI；与 Markdown 关联互相独立。
- `tauri.conf.json` 增加 EPUB 文件关联声明（`application/epub+zip` / Viewer），安装包也会注册「打开方式」。
- UI 字体栈改为 `system-ui / Segoe UI / Microsoft YaHei UI / PingFang SC` 优先；移除全局 `antialiased`，Windows 下恢复系统抗锯齿。

**实现说明**：
- `uiTextScale` 持久化到设置存档（v19 迁移，越界值收敛到 80%~120%）；实际倍率 = 用户值 × 1.1。
- 界面字号通过根元素 rem 基准 + `--ui-text-scale` 实现；Lucide 图标按原始尺寸等比缩放，文档内容仍使用独立的 px/字号设置。
- 阅读 / 演示模式抽屉目录的字号与字体改为 UI 字号体系（11 / 13 / 14px 档，`--font-ui`），不再写死 px。
- EPUB 取消关联时 Windows 恢复关联前记录的原处理器；macOS 优先恢复其它处理器，找不到再退回 Apple Books。

## v0.4.1

> **已发布**（2026-11-02）：`package.json` / `package-lock.json` / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` 均已同步到 `0.4.1`，tag 与 GitHub Release 随本轮发布。本节记录本轮改动。

### DOCX 结构与 TOC 域 / 预览目录改造（2026-11-02）

**来源**：Issue #6 后续建议中的 P0（Word 打开报错与结构问题）和 P1（TOC 预览 + Word 目录）。

**DOCX 结构修复**：
- 按 OOXML `CT_RPr` 顺序重排 run 属性：`rFonts` 必须在前，`b/i/strike/color/sz/highlight/u/vertAlign` 依次排布；Heading 样式同样修正。此前 `rFonts`/`vertAlign` 的位置不符合规范，Word 365 可能报「发现无法读取的内容」。
- 修复水平分隔线的 `pPr` 顺序：`pBdr` 不再排在 `rPr` 之后。
- 同一脚注被引用两次时，第二处及以后降级为不可点击的上标文字，避免复用同一个 `footnoteReference w:id` 导致 Word 判文档损坏；脚注区仍只有一条定义。
- 表格/引用块之后统一补 1em 结构间隔段落：解决 Word 表格无段前/段后距、表格紧贴后续内容、相邻表格被合并的问题；引用块内部若以表格结尾，也会补段落满足 `w:tc` 必须以段落收尾。
- 去掉预览标题 H1–H3 的 `padding/margin-left` hack，修复主题覆盖后标题比 H4–H6 右移 6px 的问题。

**预览 TOC**：
- 标题 id 改为 core 阶段 `assign_heading_ids` 统一写入 token，目录直接读 token attrs，不再在渲染器和目录插件里各算一遍。
- 目录输出真正嵌套的 `<ul>`，按标题级别建树；CSS 层级交给 `ul ul`。
- 去掉引用块式的左侧粗竖线，保留 Typora 式细边框独立区块；目录链接加专属 class 提高选择器权重，避免主题 hover 双下划线。
- 空目录也会吞掉 `[toc]` 占位符，不再把原文漏到正文里。
- 实时模式的 TOC widget 同步改为嵌套结构、同一套边框/缩进/链接样式；条目的点击滚动逻辑不变。

**DOCX TOC 域**：
- `prepareMarkdownForDocx` 把 `[toc]` 替换成独占一行标记 `@@YIZI_TOC_FIELD@@`；Rust 侧识别后输出 `TOC \o "1-6" \h \z \u` 域，并补 `TOC1–TOC6` 样式（点线右对齐制表位、按层级缩进）。
- 目录标题与更新提示按界面语言传入（`tocTitle` / `tocHint`），默认「目录」；首次打开需右键目录 → 更新域（或按 F9）生成页码。
- 域代码和样式写入后，Word 自己维护标题、页码和跳转；不再导出静态项目符号列表。

**验证**：`npx tsc --noEmit`、`npm test`（410 通过）、`cargo test docx_export`（70 通过）、`npm run build`、i18n/docs 检查。

### 鼠标光标默认原生 / 加粗可选（2026-11-01）

**需求**：默认不要自绘光标，普通箭头、编辑器鼠标 I-beam、编辑位置闪动光标都使用原生样式；只有选择「加粗（高可见度）」时才启用主题色自绘箭头/I-beam 与块状插入光标。

**实现**：
- `cursorStyle` 默认从 `bold` 改为 `text`（语义为“原生”）；设置面板选项改为「原生（默认）」「加粗（高可见度）」。
- settings 版本升到 v16：旧存档里作为旧默认的 `bold` 统一迁移为原生，避免升级后仍显示自绘光标；用户之后仍可手动切回加粗。
- `body` 默认 `cursor: default`；只有 `body[data-cursor-style='bold']` 才使用 `--cursor-arrow`。App 监听 `cursorStyle` 并同步 body 属性。
- 编辑器：原生档 `.cm-content` 用 `cursor: text`， `.cm-scroller` 用原生箭头；加粗档才使用自绘 `--cursor-bold` 与主题箭头。
- 删除不再使用的 `--cursor-standard` 标准 I-beam；themeCursor 只生成加粗 I-beam 与自绘箭头。
- CodeMirror 插入光标：原生档显式使用 1.2px 细线（颜色跟随 `--editor-text`，暗色主题也可见）；加粗档保留块状光标，宽度从 `0.6ch` 收窄到 `0.45ch`。
- 设置面板预览同步：原生档预览使用系统 text 光标，加粗档才显示自绘 I-beam。
- 15 种语言的「原生」选项文案已更新。

**验证**：`npx tsc --noEmit`、`npm test`（410 通过）、`npm run build`、`check:i18n:strict`、`check:docs` 通过。

### 行号与正文垂直对齐修复（2026-11-01）

**问题**：正文 `.cm-line` 有上下各 2px 的呼吸内边距，行号 gutter 高度虽然由 CodeMirror 同步，但数字本身从顶部开始排，导致每行行号比正文基线高 2px。

**修复**：给 `.cm-lineNumbers .cm-gutterElement` 补同样的 2px 上内边距，并显式使用正文相同的 `--line-height`；行号与正文首行基线现在一致，换行后的多行行块也保持对齐。

**验证**：`npx tsc --noEmit`、`npm test`（410 通过）、`npm run build` 通过。

### EPUB 直接阅读 / 阅读模式接入（2026-11-01）

**需求**：既然能导出 EPUB，也应该能打开 EPUB；EPUB 不是 Markdown，打开后应直接进入阅读模式，而不是源码 / 实时 / 预览。

**新增 `src/lib/epubReader.ts`**：用 JSZip 解析 EPUB 容器与 OPF，按 spine 读取章节，输出阅读模式可直接分页的 HTML：

- 支持 EPUB 3 `nav.xhtml` 目录，回退 EPUB 2 NCX，再回退到标题推导；
- 跳过出版社的封面页、扉页与可见目录页，由阅读模式统一生成封面 / 扉页 / 目录；
- 读取 OPF `cover-image` / `meta name="cover"` / 封面文档首图，作为内嵌封面图；
- 章节 ID 加 `cN-` 前缀，跨章节锚点与脚注链接统一改写；
- 图片从 ZIP 提取为 blob URL，退出阅读时统一释放；
- 清洗 XHTML：移除脚本、表单、iframe、事件属性、危险 URL；忽略出版社 CSS 与内联排版样式，统一使用应用阅读主题；
- 保留内联 SVG（含 Mermaid 的 `<style>`）与 KaTeX 公式 HTML；阅读模式按需加载 KaTeX CSS；
- 明确拒绝 DRM / 加密 EPUB 与固定版式 EPUB（漫画、画册），并给出提示。

**阅读模式改造**：`Reader` 新增 `book` 来源。存在时跳过 Markdown 渲染、插件后处理与本地图片解析，直接把解析后的 HTML 交给现有分页引擎；封面、扉页、目录、主题、HUD、字号、阅读位置记忆全部复用。脚注识别扩展现有 `fn*` 规则，兼容带章节前缀的 ID。

**打开流程**：

- 文件对话框、最近文件、命令行启动、单实例二次打开、文件树点击均识别 `.epub`；
- 浏览器开发模式用 `File.arrayBuffer()` 读取；
- Tauri 新增 `read_binary_file`（base64），文件选择器增加 EPUB 过滤；
- EPUB 使用独立全屏阅读会话，不创建编辑器标签页，避免保存 / 脏标记 / 持久化语义冲突；退出后回到原文档，路径写入最近文件可再次打开。

**EPUB 导出同步调整**：可见目录页增加 `epub:type="toc"`，重新打开自己导出的 EPUB 时不会与应用生成的目录页重复。

**验证**：`npx tsc --noEmit`、`npm test`（410 通过）、`npm run build`、`check:i18n:strict`、`check:docs` 通过；headless Edge 用合成 EPUB 验证封面图、nav 目录、跨章节链接、脚注、图片、KaTeX、SVG `style`、脚本清洗，并渲染阅读模式确认分页与封面正常；再用 EPUB 导出器生成 EPUB 后回读，确认封面/目录页被跳过、章节与目录正确。

**修复**：真实书籍（含整页图片）实测时发现分页器 `fitImageBlock` 在图片换页判断里提前把节点从当前页移除，调用方随后再按“溢出”流程移除同一节点，触发 `removeChild NotFoundError`；异常被阅读模式捕获后表现为“没有可阅读的内容”。已移除这次提前移除，图片块统一交给调用方的溢出/换页流程处理。实测 5MB 中文 EPUB 从 0 页恢复为正常分页（含封面图与 83 条目录）。

**窗口状态修复**：从文件对话框打开 EPUB 时，原点击手势已经过去，HTML5 `requestFullscreen()` 可能失败；旧逻辑又在尝试前取消了最大化，并且失败后没有走 Tauri 原生全屏降级，结果留下一个“常规大小、无标题栏可拖动”的窗口。现在 HTML5 全屏未真正生效时会继续尝试原生 `set_fullscreen`，两种都失败则还原进入前的最大化状态；阅读层在非全屏时额外提供顶部拖动条和最小化/最大化/全屏/退出阅读按钮，避免用户被困在没有窗口控制的覆盖层里。

**阅读窗口体验优化**：阅读层右上角改为自己的窗口按钮——最小化、最大化/还原、进入全屏、退出阅读；关闭按钮只退出阅读回编辑器，不再直接关闭整个应用。窗口操作后立即刷新 `windowStateStore`，最大化/还原图标不再等 500ms 轮询。窗口从普通尺寸切到最大化/还原时，`ResizeObserver` 先做 140ms 防抖，避免最大化动画期间每一帧都触发整本重排；尺寸稳定后只重排一次，并立即显示“正在排版”，不再出现窗口已变化但书页停在旧尺寸的卡顿。全屏 effect 用 epoch 规避 StrictMode 双挂载导致的“刚进全屏又被退出”。

**EPUB 打开窗口策略**：EPUB 从原生文件对话框打开时无法可靠获得 HTML5 全屏手势，因此不再强行进入全屏；解析成功、挂载阅读层之前先把窗口最大化，阅读层第一帧就按最大化尺寸分页。退出阅读时若窗口是本次打开才最大化的，会还原到打开前的普通窗口尺寸；用户仍可在阅读中手动进入全屏。

**最大化 → 全屏中间态修复**：旧逻辑从最大化进入全屏时先取消最大化，再发 HTML5 fullscreen，导致窗口先缩回普通尺寸并触发一轮小尺寸重排（截图中的“正在排版…99%”）。现在最大化窗口优先走原生 `set_fullscreen`，全程不缩窗；只有原生全屏失败时才回退到“取消最大化 + HTML5 全屏”。阅读层的最大化/全屏按钮切换期间会冻结 ResizeObserver 重排，窗口状态落定后只按最终尺寸重排一次。

**文件对话框默认筛选**：打开文件对话框的默认筛选原来只有 `.md/.markdown/.txt`，EPUB 需要切到单独的过滤器才能看到。现在默认过滤器改为 `Markdown / EPUB`，直接包含 `.epub`。

**Mermaid 翻页变黑修复**：真正原因是翻页书叶复制页面 HTML 时用正则删除了**所有 `id`**，包括 Mermaid SVG 根节点。Mermaid 的配色写在 `<style>#mermaid-id .node …</style>` 里，ID 被删后选择器失效，翻动页里的图形退回 SVG 默认黑色。现在复制书叶时只移除 HTML 锚点 id，保留 `<svg>` 内部 id；同时阅读模式的 Mermaid 改用 `htmlLabels=false`（SVG `<text>` 标签），避免 `foreignObject` 在 3D 合成层里的额外兼容风险。预览/实时模式仍保持原样，EPUB 里已有的 Mermaid 会在打开时按当前主题重渲染。

### EPUB 导出控制面板 / 多章 / 封面 / 可见目录（2026-11-01）

**问题**：EPUB 直接从工具栏写盘，章节拆分完全自动推断，用户无法确认；生成的包只有 `nav.xhtml`（导航文档，不在 spine），没有封面页，也没有阅读顺序里的可见目录页。

**新增导出控制面板**：新增通用 `PluginExportDialog`，插件通过 `exportOptions` 声明字段，App 只负责打开面板、保存和进度。EPUB 面板提供：

- 书名 / 作者 / 语言
- 章节拆分：自动（优先 H2，其次 H1）/ 按 H1 / 按 H2 / 单章
- 生成封面页
- 生成可见目录页（EPUB nav 始终保留）
- 阅读主题：跟随应用 / 浅色 / 深色
- 移除正文中与封面重复的首行标题

**EPUB 结构改造**：`OEBPS/` 现在可包含：

```text
cover.xhtml
toc.xhtml
nav.xhtml
chapter-01.xhtml
chapter-02.xhtml
...
styles.css
images/...
content.opf
```

- 封面页与可见目录页进入 `spine`；`nav.xhtml` 始终作为 EPUB 导航文档保留；
- 章节按 DOM 顶层标题边界拆分，不切表格/列表/代码块内部；
- 跨章节 `#锚点` 链接会改写为目标章节文件；
- 图片、Mermaid SVG、公式仍随预览效果保留；
- 没有可拆标题时自动回退单章并给出告警。

**插件 API 扩展**：`PluginConfigField` 增加 `text`；`PluginExportContext` 增加 `options` 和 `onProgress`；`PluginExportResult` 增加 `warnings`；插件可实现 `exportOptions` / `getExportDefaults`，后续导出插件可复用同一面板。

**验证**：headless Edge 实测 EPUB ZIP 包含 `mimetype`、`cover.xhtml`、`toc.xhtml`、`nav.xhtml`、多个 `chapter-*.xhtml`，`content.opf` 的 spine/manifest 正确；`npm test`、`npm run build` 通过。

### Mermaid 预览 / 并排预览 / 实时模式主题同步修复（2026-10-31）

**现象**：演示模式的 Mermaid 已经按主题取色，但预览、并排预览仍是默认 Mermaid 配色；实时模式首次也不匹配，点击图表进入源码再移出后才变成主题色。

**根因**：主题 CSS 是由 `applyThemeStyles()` **异步读取并注入**的，而预览/实时的 Mermaid 在首次渲染时可能早于主题样式落位，`readThemePalette()` 读到的是兜底色；之后主题 class / CSS 变量已更新，但没有新的信号让 Mermaid 重新渲染。实时模式还多一层：widget 只有在代码或位置变化时才重建，单纯换主题不会触发 `toDOM`。

**修复**：

- `themeLoader.applyThemeStyles()` 在主题/用户 CSS 落位后派发 `yizi-theme-css-ready` 事件。
- App 监听事件并递增 `themeCssRevision`，通过 Editor → PreviewPane 的 effect 依赖触发预览与并排预览重新 postRender。
- `Editor` 的主题 effect 把 revision 传给 `liveThemeChanged` StateEffect；实时模式的 Mermaid widget 增加 themeKey（含 CSS revision），主题变化时强制重建并重新取色。
- Mermaid 本身不缓存旧 SVG；重渲染仍走串行队列，避免预览/导出并发改全局 initialize。

**验证**：`npm test`（404 项）、`npm run build`、`npx tsc --noEmit` 通过；手动检查预览 / 并排预览在主题 CSS 注入后 Mermaid 会重新取色。

### 核心渲染器 / Mermaid 跟随主题 / 插件 v2 + EPUB 导出（2026-10-31）

**数学公式与 Mermaid 从插件提升为核心渲染器。** 新建 `src/renderers/`：`katex.ts` 负责 KaTeX 动态加载、markdown-it 扩展与 postRender 兜底；`mermaid.ts` 负责 fence 占位、按需加载、串行渲染队列和导出 SVG；`index.ts` 提供 `ensureCoreRenderers / extendCoreMarkdownIt / postRenderCore`。`createMarkdownIt` 现在始终安装核心扩展，预览 / 实时 / 阅读 / 演示 / HTML / PDF / DOCX / PPTX 全部改走同一套实现，删除了 `enabledPlugins.includes('katex'|'mermaid')` 这类硬编码分支。

**Mermaid 跟随 YiziMarkdown 主题。** 新增 `src/lib/themePalette.ts`：从当前容器的 computed CSS 变量解析 bg/text/accent/surface/border/font，并把半透明色合成到背景。新增 `src/renderers/mermaidTheme.ts`，把 palette 映射为 Mermaid `theme: 'base'` 的 `themeVariables`（节点/连线/容器/时序/甘特/状态等），不再使用官方 default/dark/forest/neutral 预设。

- 预览：Theme / 明暗变化时重新 postRender，旧 SVG 会按新 palette 重渲染。
- 实时：`MermaidWidget` 带 themeKey，主题变化时通过 `liveThemeChanged` StateEffect 重建 widget。
- 演示：主题 CSS 注入完成后递增 `themeRevision`，清掉 `data-processed` 并重新处理窗口内页面。
- 导出：DOCX 用白底 `buildDocxPalette`；PDF 打印前用纸面 palette 重新渲染 SVG；PPTX 从幻灯片 iframe 读取 palette 后交给 resvg 栅格化。
- Mermaid 的 `initialize` 是全局状态，所有渲染进入同一个串行队列，避免预览/导出互相改主题。

**插件模块重新定位。** 删除内置 katex/mermaid 插件注册，插件列表只保留真正的可选插件。新增 manifest 字段（version / apiVersion / minAppVersion / activation / permissions / capabilities）、`activate/deactivate`、Markdown 能力过滤、导出能力注册、错误隔离与兼容性检查。设置迁移 v15 会把旧存档中的 `katex`/`mermaid` 开关和 `pluginConfigs` 清掉；插件页不再显示公式/图表开关。

**首个真正的内置插件：EPUB 导出。** `src/plugins/builtin/epub.ts` 声明 `capabilities.exportFormats: ['epub']`，导出 EPUB 3 包（mimetype 置首且不压缩、container.xml、content.opf、nav.xhtml、chapter.xhtml、styles.css），把预览中的 data URL 图片拆成 OEBPS 图片资源。工具栏导出菜单由 `getEnabledExporters(enabledPlugins)` 动态生成；EPUB 默认启用，可在插件页关闭。当前为单章 EPUB，公式/图表随预览效果保留。

**验证。** `npx tsc --noEmit`、`npm test`（404 项）、`npm run build` 通过；新增 `tests/mermaidTheme.test.ts`（主题到 Mermaid 变量、亮/暗色）、`tests/pluginRegistry.test.ts`（核心插件移除、EPUB manifest/导出能力）。另用 headless Edge 实测：Mermaid `base` + palette 能生成带主题色的 SVG；EPUB 插件导出 ZIP 包含 mimetype/container/opf/nav/chapter 与拆分后的图片资源。

### 演示模式长页回顶 / 金句作用域 / PPTX 导出审计修复（2026-10-31）

本轮把演示模式的长页滚动、金句页边界和 PPTX 导出放在一起修：它们都依赖「DOM 测量 → 场景图 → PPTX」这条链路，单改一个模块容易让演示与导出再次漂移。

**长页进入时停在底部**。演示里所有页面常驻 `.ys-deck`，长页滚到中段后离开，DOM 不会重建，`scrollTop` 会保留；再次进入（尤其是相邻页常驻窗口时）直接停在上次位置。`Slideshow.tsx` 现在在 `h` 变化后的 layout 阶段把当前 `.ys-slide.ys-active` 的 `scrollTop` 置 0。滚轮逻辑未动：仍然是「先滚内容，触底后翻页」，向上同理。

**金句页只放大 `>` 引用本身**。旧规则 `.ys-layout-quote > *` 把整页（包括引用块之后的普通文案）都放大到 1.7em，并把上引号挂首块、下引号挂末块，结果普通文案也被金句样式和大引号包住。现在：

- 首块是 blockquote 的金句页，只有引用块保留 1.7em 与一对大引号；引用块之后的普通文案恢复 1em / 400 字重 / 正文行高，并保持左对齐。
- 金句引用默认 `text-align: center`；引用块之外的普通文案不受影响。
- 大引号改挂到 leading blockquote 本身，不再依赖「页面第一块 / 最后一块」。
- 显式 `<!-- layout: quote -->` 且没有 blockquote 的页面保留原来的强制整页金句行为。
- `pptxScene.ts` 同步改为逐个直接子块检查 `::before` / `::after`，不再硬编码首块上引号、末块下引号，演示与 PPTX 使用同一套引号定位。
- 版式推导未改：仍然是本页第一个块为 `>` 引用才触发金句页。

**PPTX 自动压缩串页**。旧版 `shrinkToFit` 只给当前页设置 `--ys-font-scale`，下一页没有复位，导致超页页之后的普通页也继承缩小系数，而且不会出现 shrink 警告；如果下一页本身还超页，又会从 0.94 往上试，出现非单调。现在每页首次 render 前用既有的 `setFontScale(1)` 复位，`shrinkToFit` 接收当前页基础字号下的初始场景，压缩循环内补 AbortSignal 检查。这里刻意没有新增 `resetFontScale()` 方法：WebView HMR 可能保留旧版 `PptxFrame` 实例，调用新实例方法会报 `is not a function`。

**标题不参与缩放，正文页字号统一**。标题从 `em` 公式改成固定的 px/vw 规格，不再乘 `--ys-font-scale`：

- 正文页 h2 统一到 `--ys-page-title-size`（1280×720 下 53.76px），content / content-list / table / roadmap / figure 不再各自用 2em / 1.9em。
- 封面、章节、致谢保留各自的版式与推导逻辑，但字号同样不随字号旋钮/自动压缩变化。
- 正文页标题统一从内容区左上角起排：首块是标题时横向使用内容填充宽度内边距，纵向使用 `--ys-page-title-top`（默认 72px / 0.75in）；代码/图表/图片/公式/目录原本垂直居中，有标题时改为顶部起排。封面/章节/致谢/金句不在其列。

**PPTX 超页检测改为场景节点包围盒**。旧版用 `slide.scrollHeight`，只统计向下溢出，居中版式的顶部负溢出会被低估；横向溢出也不统计。现在 `measureSceneOverflow` 对最终要落进 PPT 的所有节点取并集，分别给出 top / right / bottom / left，顶部负坐标、底部、左右都能精确计量；金句大引号、章节大序号、agenda 数字等装饰元素不参与判定，避免装饰出血误报。`SlideScene` 新增 `overflow` 四边数据，`overflowPx` 取最大值继续供自动压缩与提示使用。

**验证**。`npx tsc --noEmit`、`npm test`（398 项）、`npm run build` 通过；新增 `tests/pptxOverflow.test.ts` 覆盖四边溢出、空场景与装饰元素排除。另用 headless Edge 实测金句页：blockquote 44.84px、普通段落 26.38px、普通末段 `::after` 为 `none`，标题页所有正文版式 h2 同字号同坐标、`--ys-font-scale` 降到 0.6 时标题不变而正文缩小。

### 实时模式：点击落点整体偏移（2026-10-29）

用户反馈：点任务列表 / 标题 / 列表 / 引用的行尾，光标却落在前几个字，常见要点两三次才准。

**根因不是行内记号本身，而是 CodeMirror 的高度表是错的。** `.cm-md-heading-line` 曾给 `font-size / padding` 加 0.18s 过渡；进入实时模式时标题行从 44px 长到 94px，CM 在动画**中途**读行高，把中间值写进高度图，动画结束后不会自动重测。之后 `posAtCoords` 按 44px/行换算 Y 坐标，整篇行号累计偏移 50px —— 点击直接落到下一行，甚至下一行行尾；每点一次都按错误的表重新换算，于是「点两三次才对」。行内记号的 `max-width` 过渡还会在展开时改变换行/行高，制造同类问题。

**改法**：

- `.cm-md-heading-line` 不再过渡 `font-size / padding`（标题入场动画由 `liveAnimKeyframes` 负责，只动颜色/背景）。
- `.cm-md-hiding-span` 只保留 `opacity` 过渡，去掉 `max-width` 过渡：源码记号**瞬时**显形，不再在动画中途重排。
- 光标行展开记号时 `max-width: none`（此前固定 5em，长链接 URL 会被裁掉一半）。
- 实测（Edge/WebView2）：切换实时模式后标题行 block 高度与 DOM 高度一致（94.34px），点击普通段落 / 任务 / 引用 / 有序列表行尾均落在行尾。

### 实时模式：分割线源码与预览线共存、编辑时来回闪（2026-10-29）

**根因**：`HorizontalRule` 同时加了「整行隐藏 mark」与「行边框」两个装饰；光标进入该行后 CSS 把隐藏 mark 展开成 `---`，边框还在，于是长线压着源码。编辑旁边内容时，每次装饰重建都会让这行重新走一遍「隐藏 → 展开」的样式过渡，看起来在线/源码之间跳。

**改法**：两者改成互斥。

- 光标/选区在该行：显示源码 `---`，**不加**行边框。
- 不在该行：整行源码用 `Decoration.replace` 覆盖成空（不留 0 宽度字符），只画一条背景渐变线；没有源码可与线共存，点击空行也稳定落到该行。
- 线改由 `background-image` 画在行盒垂直居中处，而不是 `border-top`：行高不再因 1px 边框在 45/44 之间变化，光标进出不会触发整篇重测。

### 实时模式：输入法合成期间后续任务列表方块/源码错位（2026-10-29）

**根因**：实时装饰是 ViewPlugin 提供的。为了保住输入法合成状态，插件在 `view.composing` 时**直接 return、不重建装饰** —— 但 **CodeMirror 不会自动把 ViewPlugin 的 decorations 映射到新文档**。合成期间文档已经右移，装饰仍停在旧坐标：行装饰（`cm-md-task-item` / `cm-md-caret-line`）与 checkbox widget 全部错位 —— 后续行的方块落到**前一行行尾**，本行行首露出 `- [ ] ` 源码；合成结束后才重建恢复，所以是「临时」错乱。

**改法**：合成期间仍不重建（避免替换正在合成的文本节点、候选词丢失），但必须自己映射：

- `if (u.view.composing) { if (u.docChanged) this.decorations = this.decorations.map(u.changes); return }`
- 合成结束（`compositionend` 带来正常事务）后再 `buildDecorations` 全量刷新。

**验证**：用 CDP `Input.imeSetComposition` 在 Edge 里真实进入合成态（`view.composing = true`）——修复前方块/行类整体错位，修复后合成期间每一行的 checkbox、隐藏标记、光标行类都保持在正确行上；提交后也无需额外事务即可保持稳定。

### 工具栏：插入分割线不再凭空多出空段（2026-10-29）

**根因**：工具栏/快捷键/斜杠菜单都直接往光标处塞 `'\n---\n'`。光标落在正文行中间时，`---` 紧贴上一行会被 CommonMark 解析成 **setext 标题**（线反而消失）；落空行上则前后各多一行空白。

**改法**：新增 `src/lib/horizontalRule.ts` 的 `planHorizontalRule`（纯函数、按行计算）：

- 当前行有正文：行后补**一个**空行（结构必需），再写 `---`，光标落到下一行行首；
- 当前行是空行、上方是正文：保留该空行，分割线放到它下面，不加第二个空行；
- 当前行是空行、上方也是空行 / 文档开头：直接把空行换成 `---`；
- 只在文档末尾补一个尾行给光标，不改动 `---` 下方已有内容。
- 工具栏按钮、`Ctrl+L` 快捷键、斜杠菜单统一走这条规则；配 `tests/horizontalRule.test.ts` 6 条。

### DOCX 导出：表格后空段、分割线两侧空行（2026-10-29）

- **表格后**：Word 要求表格后必须跟一个段落，此前用 `Normal` 段落占位 —— 继承整行高 + 1em 段后距，导出后就是一个可见空行。改成 `exact 1pt` 行高 + 2 号字 + 零间距的零高占位段。
- **分割线**：`Event::Rule` 此前只写 before/after 间距，行高仍继承 `Normal`（≈1.6em），边框画在这个整行高的空段落底部，看起来就是「线上下各多一个空行」。改为 `exact 1pt` 行高 + 2 号字，只保留 6pt 的上下间距。
- 配 Rust 回归测试：`horizontal_rule_becomes_bordered_paragraph` 增加「零高」断言，新增 `table_end_spacer_is_zero_height`。

### AI 技能：新增「Markdown格式化」（2026-10-29）

- 新技能 `markdown-format`（`skills/markdown-format.md`）：把任意纯文本 / 半结构化笔记 / 已带部分 Markdown 的内容整理成语法规范的 Markdown 文档。
- 只做格式规范化：补标题层级、段落空行、列表与任务列表、引用、表格、代码围栏、硬换行与必要转义；**不增删改任何文字**，不提炼、不总结、不润色、不翻译、不编造标题。
- `skills.json` 版本 5 → 6，随版本更新把新内置技能同步到用户目录（合并 manifest 时保留用户自定义技能）。
- 帮助文档、README、技能规范页（官网 `skill-spec.html`）同步补充条目。

### 粘贴：网页 / Word 富文本在内存中转成规范 Markdown（2026-10-29）

**问题**：复制网页内容粘贴后，前半段是纯文本、后半截是 Markdown，交界处没有换行，`# ` 标题被顶进行内不渲染。

**根因**：

- CodeMirror 的 paste 观察器绑在 `view.contentDOM` 上，先执行并原样插入 `text/plain`；旧监听器绑在父节点 `view.dom` 的**冒泡阶段**，之后再 `preventDefault` 已经晚了 —— 转换结果只是被追加了一遍，两段之间没有分隔。
- 旧转换器是一串正则 `replace`：`div/span` 没有块级边界、`<li>` 直接拼成 `- a- b`、表格缺分隔行、Word 的 `mso-list` / `MsoHeading` / CF_HTML 头完全没处理。

**改法**：

- 粘贴监听改为**捕获阶段**（`view.dom.addEventListener('paste', onPaste, true)`）：命中富文本时 `preventDefault + stopPropagation`，CodeMirror 的观察器不再执行，只插入转换结果（`userEvent: 'input.paste'`，撤销栈正常）。
- 引入 `turndown@7.2.4` + `@joplin/turndown-plugin-gfm@1.0.68`（MIT，浏览器构建不打包 domino），全部在内存中解析，不写临时文件。
- 新增 `src/lib/clipboardMarkdown.ts`：
  - CF_HTML 拆包（`StartFragment/EndFragment`、Word 条件注释）与脚本/样式清理；
  - Word 专用规则：`MsoHeadingN`/`mso-outline-level` → 标题、`mso-list` 多级列表（含 `• / – / 编号`）、`file://` 图片降级为 alt、`http(s)`/`data:image` 保留；
  - DOCX 兼容增强（第二轮）：没有 `<thead>` 的 Word 表格不再多出一行空表头（用首行数据当表头）；WPS / 无 `MsoHeading` 的「大字号 + 加粗」短段落识别为标题；负缩进 + 段首 `• / – / 编号` 的普通段落识别为多级列表；Word 剪贴板里的 `file://` 临时图片先写占位 token，粘贴时经 Tauri 读取为 data URL 嵌入，读不到才退回 alt 文本；
  - 上标/下标：`<sup>` / `<sub>` 与 `vertical-align:super|sub` 保留为 `<sup>…</sup>` / `<sub>…</sub>`；Word 的 `mso-special-character:footnote`、`class=MsoFootnoteReference`、`mso-text-raise` 与 `href="#_ftnN"` 引用转成 `<sup>N</sup>`（`[2]` 不再作为字面量残留）。刻意不生成 `[^N]`：Word 复制通常不带脚注正文，没有定义的脚注引用会渲染成字面量；
  - 真实 DOCX 选区可能**只有内联标签**（`<span><sup><span>[3]</span></sup></span>`，没有任何 `p/div`）：结构探测补上 `sup/sub/a/b/strong/i/em/code` 等语义内联标签，这类选区不再因为“没有块级标签”而被当成纯文本放行；
  - 输出规范化：列表统一 `- ` / `1. `、标题前保证空行、连续空行压缩、代码围栏内原样保留；
  - 纯 Markdown 源判别（行首标题/引用/围栏/链接），避免把 Obsidian / VS Code 复制的内容二次转换；
  - 块级落点整理：粘到已有文字行中/行尾时自动补空行，`# 标题` 不再变行内。
- 配 `tests/clipboardMarkdown.test.ts` 9 条（网页、Word、CF_HTML、决策、落点、规范化）。
- 帮助文档与 README 补充「智能粘贴」说明。

### 阅读模式：真实分页 + 目录 / 页码 / 脚注往返（2026-10-29）

- 新增 `src/lib/readerPagination.ts`：把渲染后的 Markdown 切成**真实页面对象**（不是 CSS 多列条带）。
  - 段落按行二分拆分，保留行内粗体/链接/脚注上标；标题与后续内容绑定，避免标题孤行；
  - 表格按行续排并**重复表头**，代码按行续排，列表按条目续排（`<ol>` 续页保留 `start`），整块图片等比缩放到版心；
  - 返回目录页码映射与全部 `id` → 页码（`fn1` / `fnref1` / 标题锚点）。
- 新增 `src/components/Reader.tsx` + `src/styles/reader.css`：
  - 全屏覆盖层、四边等边距的细边框书页；双页相连（中缝只保留一条分隔线）。
  - 书名左上、章名/页码左下、HUD 右下、进度条贴底，位置与演示模式统一。
  - 封面 / 扉页 / 目录页：从 front matter `title` 或首个 H1 提取书名，正文中重复的书名 H1 移入封面；目录按标题生成并按页面高度自动分页。
  - 正文段落段首缩进 `2em`；跨页续排段落标记 `reader-para-continuation`，续页不重复缩进。
  - 目录抽屉（`T`）、页码跳转（`G` / 左下页码）、脚注/内部锚点跳页 + 「返回引用」；
  - HUD 切换明暗/主题/字体（主题/衬线/无衬线/等宽）/字号/行距，只作用于本次阅读；
  - 按文档记忆阅读位置（`localStorage`），窗口尺寸/字号/主题变化自动重排并保持位置；
  - 键盘、滚轮、页面左右边缘点击翻页，`F` 全屏，`Esc` 退出。
- 3D 翻页（`src/components/Reader.tsx` 的 `LEAF_STRIPS` / `useLayoutEffect` + `src/styles/reader.css` 的 `.reader-leaf` 一组）：
  - 书叶不是一块刚性平板，而是切成 **12 条竖带**，每条带各自绕自己的左缘旋转，位置由角度积分（`x += s·cosβ`、`z -= s·sinβ`）逐帧算出——所以纸面是真的弯的；
  - **起手从右下角卷起**：整页先折起一小片纸（反向翻镜像到左下角、单页模式同），折角画在书叶的切片里，会跟着那条纸一起翻；前 14% 只折角，折角还没折满整页书叶就开始转，两段动作有重叠，不会出现「折角淡出 → 页面再启动」的断裂，转到 90° 时折角随正面一起被背面遮挡自然退场；
  - 「自由边先翻、脊柱后跟」：自由边的角度在 0.72 行程内就到 180°，脊柱按 smoothstep 跟上，中段弯曲最大，落定时整叶摊平；
  - 翻动中整片纸还会绕底边微微抬向读者（`rotateX`，两端归零），避免顶视压缩成一条的扁平感；
  - 受光用两片**全页宽渐变**（`--leaf-flat` / `--leaf-rise`）而不是每条带一个实色，纸面不会出现竖条纹；
  - 正面 / 背面与「垫在下面」的相邻页都用同一个 `BookPage` 组件渲染，版式、页码、主题色与静态页一致；背面每条带的切片偏移保证 180° 时与落定页逐像素对齐；
  - 翻页期间锁住导航（连按不会叠跳），目录/页码/脚注跳转不播动画；系统「减少动态效果」时直接落页；
  - 动画结束那一帧用 `is-instant` 关闭 `.reader-book` 的位移动画，避免落页后再滑一次。
- 长文档排版性能（此前几百页的文档进阅读模式会「卡住」）：
  - 根因是分页用的测量宿主里一直挂着**整篇正文**、且每次量当前页都会把已完成的页一起重排，复杂度接近 O(n²)；
  - 测量源改为**不挂进布局树**，已完成的页量完即序列化并从测量树摘掉；短段落（行数不足孤行/寡行下限）提前放弃二分；
  - 分页改成 `async` 分片执行：每 16 个块让出主线程，并通过 `onProgress` 在「正在排版…」后面显示百分比；
  - 书本只渲染当前跨页前后的一小段页（±10），不再把几百页全挂进 DOM。
  - 实测（1280×800，读模式整条链路）：1200 段 ≈ 0.43s（原 6.8s 量级），5000 段（约 20 万字）≈ 1.5s，600 个标题的目录页 ≈ 0.4s。
- 长文档排版死循环修复：
  - 根因是「标题 + 比一页还高的不可拆块」（典型是**长引用块**）：块放不下被摘出后，页底只剩标题，代码又把标题和块一起退回队列重新配对，`queue` 长度不变、进度停在某个百分比，表现为「正在排版… 91%」永远走完不了；
  - 修法：只剩标题时不再挪动标题（它已经在页首），只把大块推到下一页；同时给主循环加保险丝（迭代次数上限），任何未覆盖的边界情况都不会再把它锁死；
  - 顺带让 `BLOCKQUOTE` 也走按行拆分（以前整块换页），长引用现在能跨页续排，引用块的边框/底色在续页上保持。
- 主题配色修正：阅读样式改用主题真正提供的 `--editor-h1/h2/h3`、`--editor-accent`、`--editor-text`、`--editor-border`、`--editor-surface`、`--editor-bg`；此前用了只存在于全局基础样式的 `--code-heading` / `--code-link` / `--code-*`，导致切换主题时标题与链接颜色不变。
- 工具栏新增书本按钮 + `Ctrl+Alt+R` 快捷键（`toolbar.read` / `shortcuts.readingMode`，15 种语言齐全）。
- 演示模式新增目录/跳页抽屉：`T` 打开章节与幻灯片列表，点击直达；底部输入框跳到第 N 页（`G` 也可打开）。
- 帮助文档与 README 同步补充「阅读模式」和演示目录抽屉说明。

## v0.4.0

> **未发布**（截至 2026-10-26）：`package.json` / `package-lock.json` / `Cargo.toml` / `Cargo.lock` / `tauri.conf.json` 已升到 `0.4.0`，但**未打包、未打 tag**。用户向说明见 `docs/changelog/CHANGELOG-V0.4.0.md`。
>
> 原计划的 `0.3.7` 从未打包、未打 tag、未发过 release，其全部改动（实时模式列表逐行切换、嵌套列表输入法、界面文案多语言与硬编码门禁）已并入本节，不再单独保留 `## v0.3.7` 小节，`docs/changelog/CHANGELOG-V0.3.7.md` 同步并入 `CHANGELOG-V0.4.0.md`。

### 更新：macOS / 便携版新增启动时「有新版本」提示（2026-10-28）

**问题**：官方 updater 只能「查 + 下 + 装」，而 macOS 与 Windows 便携版恰恰**装不了**（`latest.json` 只有 `windows-x86_64*` 两个键，便携版又没有安装目录可覆盖）。于是这两类用户永远不知道有新版本，直到自己想起来去 GitHub 看。

**为什么不上前端 `fetch`**：抓的是 GitHub Release 资源，跨域头不由我们控制；改由 Rust 走 `reqwest`，没有 CORS 问题，也顺带绕开 WebView 的网络限制。

**改法**：

- Rust 新增 `check_manual_update`：端点直接读 `plugins.updater.endpoints[0]`（缺失时兜底 `.../releases/latest/download/latest.json`），与自动更新同源 —— 不会出现「自动更新指向 A、手动检查指向 B」。只取 `version` / `notes` / `pub_date`，**不碰**平台资源、不下载、不校验签名。`version` 缺省或非字符串一律报错，界面才能说「检查更新失败」而不是假装查过了。
- `src/lib/updateClient.ts` 新增 `ManualUpdateBlocker`（`not-windows` / `portable`）与 `isManualUpdateChannel`，判定只此一处；`AvailableUpdate` 增加 `mode: 'auto' | 'manual'`，`install()` 对手动通道直接 no-op（按钮根本不该出现，二次拦截防误调）。
- `src/lib/manualUpdate.ts`：`releasePageUrl` 指向**清单里那一版**的 tag（`/releases/tag/v0.5.0`）而不是 `/releases/latest` —— 用户看到「v0.5.0 可用」，晚几天打开也不该跳到 v0.6.0；版本号异常退回 latest。`notesExcerpt` 把 Markdown 更新说明去标记、按码点截断成一句（中文 / emoji 不被劈成半个）。
- `src/components/UpdateNotice.tsx`：右下角**不抢焦点**的卡片（不遮正文、不需要先处理才能继续工作）。「稍后 / 关闭」只在本进程内闭嘴（`dismissed` 记版本号，换到更新版本会重新出现），「跳过此版本」才持久化到设置（复用 `skippedUpdateVersion`）。Windows NSIS 安装版不会画这张卡。
- 设置「版本与更新」卡片：手动通道把「立即更新」换成「打开下载页」，并补一句 `update.manualHint` 说明怎么换包；「检查更新」按钮对这两类环境重新开放（此前 `blocker` 非空就整块隐藏，等于把唯一入口也关了）。「已是最新」时同样给出这条说明，免得用户以为功能坏了。
- 检查失败语义不变：用户主动检查 → 卡片显示失败原因并可重试；启动自动检查 → 静默（`autoCheckUpdate` 关闭时连请求都不发）。
- 配 `tests/manualUpdate.test.ts` 6 条（tag 链接、脏版本回落、去标记、代码块/图片剔除、空说明、码点截断）+ Rust 3 条（正常解析、可选字段缺失、version 必需）。
- i18n 新增 `update` 命名空间 8 个键，15 种语言全部补齐（含波兰语 / 乌克兰语）。

### 导出：PPTX 默认文件名与 DOCX 同口径推导（2026-10-28）

用户反馈：文档里明明有标题，导出 PPTX 的默认文件名却是「未命名新文件」；Word / DOCX 导出却能正确取到标题。

**根因**：PPTX 弹窗拿 `tab.name` 当默认文件名与演示标题。未保存文档的 `tab.name` 恒为「未命名新文件」，于是既污染文件名，也污染 PPTX 文档属性里的标题（`source.title` 是 `parseDeck` 的 fallbackTitle）。

**改法**：

- 新增 `src/lib/exportName.ts`（`deriveExportBaseName` / `baseNameFromPath`）：已保存文件沿用原文件名 → 文档标题（front matter `title` → 首个 ATX 标题行，规则见 `docTitle.ts`）→ 调用方兜底名（document / slides）。`App.handleExport` 与 PPTX 弹窗共用同一个函数，以后改口径只改一处。
- PPTX 弹窗新增 `source.filePath`；`source.title` 改为 `deriveDocumentTitle(content)`，不再用 `tab.name`（它同时是演示章节名与 PPTX 元数据标题）。
- `tests/docTitle.test.ts` 补 6 条用例：路径优先、去扩展名、未保存走标题、front matter 优先、兜底名、空路径回落。

### 安装包：品牌化安装向导 + 首屏选语言 + 装完即用该语言（2026-10-28）

**安装向导外观**（`tauri.conf.json > bundle.windows.nsis`）：

- `installerIcon` / `uninstallerIcon` 换成产品图标 `icons/icon.ico`（此前用 Tauri 默认图标）
- 新增 `scripts/make-installer-art.ps1` 一键生成侧栏图（164×314）与页眉图（150×57），产物 `src-tauri/installer/sidebar.bmp`、`header.bmp` 入库；配色取应用图标同一套橙色渐变，改品牌色时重跑脚本即可
- 安装语言从 2 种扩到 16 种：应用全部 15 种语言 + 巴西葡语，顺序与 `src/i18n/index.ts` 的 `LANGUAGES` 对齐（首项简体中文 = 系统语言不在列表时的回落）

**第一步是选安装语言**：`displayLanguageSelector: true`，Tauri 模板在 `.onInit` 里先弹语言框，选完才进欢迎页。对话框标题/说明默认是英文的 "Installer Language"，`installer.nsh` 里用 `LangString` 覆盖 `MUI_LANGDLL_WINDOWTITLE/INFO` 为 15 种语言。注意钩子文件在 `MUI_LANGUAGE` 之前被 include，此时 `${LANG_*}` 常量还不存在，只能写数字 LCID。波兰语的 Tauri 自带提示（维护页 / WebView2 / 降级保护）上游没有，补 `installer-lang/Polish.nsh`；该文件不能带 BOM，打包器会自己补。

**装完即用安装语言**（一次性交接，不覆盖用户后来的选择）：

- 全新安装判定放在 `NSIS_HOOK_PREINSTALL`：安装目录里已有主程序、或注册表已有卸载项 → 视为升级。升级/自动更新**绝不**重置语言（装完应用突然换语言比不换更糟）。
- `NSIS_HOOK_POSTINSTALL` 把 `$LANGUAGE`（NSIS 的 LCID）映射成应用语言 id 写进 `HKCU\Software\YiziMarkdown\Installer` 的 `Language` 值；卸载钩子清理该值（装完没启动过就卸载，也不会留下上次的语言）。**刻意放在独立子键**：Tauri 模板用 `Software\<manufacturer>\<product>`（本产品是 `Software\yizimarkdown\YiziMarkdown`）存安装目录与 `Installer Language`，Windows 键名不分大小写，直接写 `Software\YiziMarkdown` 会与它撞键，卸载时的 `/ifempty` 清理互相踩。
- Rust 新增 `take_install_language`：命令行 `--lang ja` / `--lang=ja` / `/LANG=ja` 优先（显式参数胜过安装器遗留），其次读注册表并**读后即删**。白名单 15 种语言（与 `src/i18n` 逐个对齐），外部写入的非法值直接忽略。
- `src/main.tsx` 在首帧渲染**前** await 一次 IPC 再挂载 React —— 非中文用户不会先看到一帧简体中文。
- 归一化逻辑抽到 `src/lib/localeCode.ts`（`zh_CN` / `zh-Hant` / `pt-BR` → 应用语言 id），配 `tests/localeCode.test.ts` 5 条。

### 设置-外观：主题卡改版为「迷你编辑器窗格」（2026-10-26）

用户反馈：两色渐变条既不像主题、也看不出主题是什么，主题名和诠释被挤在色块下面看不清。

**改法**：每张卡改成一块**该主题自己的迷你编辑器窗格**——左侧栏（首行强调色代表选中项）、标题栏（主题名用 `--editor-h1` 标题色）、正文（主题诠释 + 被主题上色的正文/选中/行内代码/链接示例）、底部状态栏。配色全部取自该主题真实 CSS 令牌，不再是写死的两色渐变。

- **单卡明暗预览**：标题栏右侧的日/月按钮只切这张卡自己的配色（`.is-dark`），**不写全局 `isDark`、也不激活主题**；点卡片其他区域才激活主题。图标用内联 SVG（11px 下 ☀/☾ 字形会糊）。
- **卡片语义**：由 `<button>` 改为 `<div role="button" tabIndex={0}>`，主题名可点击改名（写入用户层），Enter/Space 激活；新增「新版」胶囊，点开二选一（保留我的 / 用内置新版）。
- **面板放大**：780×560 → `min(1100px, 92vw)` × `min(760px, 88vh)`，主题网格 `auto-fill minmax(268px, 1fr)`，1280 宽屏上正好三列（每卡约 288px）。
- 去掉卡片里的闪动光标；删除改版后的死样式 `.settings-theme-card` / `.settings-theme-active` / `.theme-swatch-*`。
- 卡片令牌抽取是新模块 `src/lib/themePreview.ts`（`:root.theme-<id>[.dark]{}` → 卡片属性作用域，只取变量声明、丢元素规则），配 `tests/themePreview.test.ts` 6 条断言（含花括号逃逸、引号转义）。
- i18n 15 语言新增 9 个键（预览切换 / 新版 / 更新确认 / 示例文本），`themeEditHint` 改指 `~/Documents/yizimarkdown/themes/`。

### 主题资产分层：内置只读 + 用户层，升级不再覆盖用户修改（2026-10-26）

用户反馈：改过的主题名、改过的内置主题 CSS 一升级就没了（安装器把整份 `themes/*` 覆盖回旧版），装到 `C:\Program Files` 时改名还会静默失败。

**根因**：`themes/*.css` 与 `themes/theme.json` 都当随包资源直接落在安装目录，而 `list_themes` / `read_theme_css` / `write_theme_json` 也全读写安装目录——安装目录既是「内置资产」又是「用户数据」，升级必然二选一。

**新布局**（`src-tauri/src/theme_layer.rs`）：

```text
<安装目录>/themes/                 内置只读，随包升级
  builtin.json                     清单：id / file / name / desc / swatch
  *.css
~/Documents/yizimarkdown/themes/   用户层，安装器永不触碰
  themes.user.json                 { schema, renames, order, hidden, overrides }
  overrides/<id>.css               用户改过的内置主题（同 id 优先）
  custom/<id>.css                  用户自建主题
  legacy-import/                   升级瞬间由 NSIS 预安装钩子写入的一次性备份
```

- **内置 CSS 从不复制到用户层**，用户层只放用户自己的东西，「同文件覆盖」从根上不存在。
- **覆盖回避靠 sha256**：override 记录 `baseSha256`（依据的内置版本）；内置变了 → 卡片提示「新版」，用户二选一，**绝不静默覆盖**；哈希按当前内置现算，不写进清单，避免清单与 CSS 漂移。
- **一次性迁移**（仅 `themes.user.json` 不存在时）：旧 `theme.json` 的改名 → `themes.user.json.renames`；安装目录里与当前内置逐字节不同的 CSS → `overrides/`；清单外的自建 CSS → `custom/`；`user.css` / `keybindings.json` 一并迁到用户层（只在用户层仍是默认内容时才写入，不覆盖）。
- NSIS 新增 `NSIS_HOOK_PREINSTALL`：在安装文件覆盖前把旧安装目录的 `themes/*.css`、`theme.json`、`user.css`、`keybindings.json` 备份到 `legacy-import/`，应用迁移后删除该目录。
- **应用目录回落只在首次迁移时启用**：`user_layer_is_new()`（`themes.user.json` 不存在）在 `sync_theme_layer()` 之前求值，传给 `sync_legacy_user_files(first_run)`。否则用户以后把 `user.css` 恢复成默认，安装目录里遗留的旧副本又会被当成「用户内容」重新导入，迁移就不再是一次性的。真实升级时的 `legacy-import/` 永远算数。
- 命令面：新增 `get_theme_catalog`（前端唯一数据源，含 source/hasUpdate）、`rename_theme`、`resolve_theme_update`；`list_themes` / `read_theme_css` / `read_theme_json` 保留为兼容包装；删除 `write_theme_json`（不再有安装目录可写）。工具栏与演示的主题菜单也改用 catalog。
- 迁移约束写进模块注释：首次迁移把「与当前内置不同」的旧 CSS 视为用户修改，前提是本次发布未改动主题 CSS（本版本满足）。

**验证**：`cargo test theme_layer` 7/7 ✓（目录合并/排序/隐藏/改名归一/override 优先/幂等/保留与跟随）；`migrates_legacy_user_files_without_overwriting_user_content` 用临时副本目录仿真「旧安装 → 新版本」的六种情形（默认内容被备份替换、已有用户内容不被覆盖、无备份回落应用目录、默认内容不写入、非首次运行不回落应用目录、非首次运行仍迁移真实备份）✓；`check-i18n --strict` / `tsc` / `npm test`(356) / `npm run build` 全过 ✓。

### 设置-实时模式：动画预览与真实效果脱节——抽单一事实源（2026-10-26）

用户反馈：四种「点击显示源码」动画在实际 live 中体验有区别，但设置的动画预览点起来四个感觉都一样。

**根因**（两处独立手写的 keyframes 从未同步）：

- 真实动画在 `cm-live-render.ts` 的 CodeMirror theme（`live-txt-*`：blur 2px / flash 峰值 1.5 / glow 2px+0.9 / ripple 2.5px+0.85 多段）
- 预览在 `SettingsModal.tsx` AnimationDemo 里手写另一套 `demo-*`（blur 3px / flash 1.6 / glow 3px+0.8 / ripple 3px+0.8…），v0.1.4 起两份拷贝各自演化
- 卡片上的 CSS 说明文案（i18n anim*Css）写的是真实值 → 与下方预览同屏自相矛盾
- 结构性放大「趋同感」：预览把 blur/glow/ripple 的起始帧都夸大成 blur(3px)，起手几乎一样；flash 起始是零变化，在 13px 小字上不可见；预览的标记出现过渡 0.4s / opacity 0.6（真实 hiding-span 是 0.18s / 1），观感焦点被拖到标记滑入上 → 四个方案在预览里读作同一个「糊一下再对焦」

**修法（单一事实源）**：新增 `src/lib/liveAnimKeyframes.ts`，四种方案的参数（各帧 filter 值 / 时长 / easing）只定义一次；`cm-live-render.ts` 的 theme 条目（liveAnimThemeEntries）与设置预览 CSS（liveAnimPreviewCss）都由它生成，杜绝再漂移。预览的 `.demo-mark` 过渡同步真实 `.cm-md-hiding-span`（0.18s ease、max-width 0→5em、opacity 0→1，保留强调色作为标记示意）。同时校准 15 个语言的卡片 CSS 说明文案：`animFocusCss`/`animFlashCss` 本就带真实值，`animGlowCss`/`animRippleCss` 此前只有模糊词组（「blur + brightness 组合」），补上真实数值序列（glow `blur 2px→0.5px→0 + brightness 0.9→1.5→1`、ripple `blur 2.5px→1px→0 + brightness 0.85→1.6→1.25→1`），保留各语言描述性短语；断言脚本从 LIVE_ANIMATIONS 提取数值序列与 15 语言文案逐值比对，全部一致 ✓。

**验证**：esbuild 加载事实源模块，断言 CM theme 条目与预览 CSS 逐帧一致 ✓；filmstrip（负 animation-delay 冻结 0/25/50/100% 进度）对比修复前后——修复后预览与真实动画逐帧一致 ✓；实机 HMR 后设置面板预览渲染正常 ✓；tsc / build / test 全过 ✓。

### 设置-编辑器：底部预览改为「左源码 / 右预览」真实设定值（2026-10-26）

用户反馈：编辑器页设定了字体、字号、行距（源码侧/预览侧两套）、鼠标指针样式、行号、自动换行，但底部预览左侧是一段写死的 Consolas 代码片段（完全不随设置变），右侧只是标题+示例文字——真正该预览的「正文在当前设定下的样子」反而看不到。

**修法**：预览区改为左右双栏，两侧都渲染 i18n 的**正文示例**并实时套用当前设定值：

- 左「源码」栏：`fontFamily` / `fontSize` / `lineHeight` 按源码侧设定渲染 markdown 源码原文（`**加粗**`、`[链接](…)`、`` `行内代码` `` 原样显示）；行号 gutter 随「显示行号」开关显隐；`wordWrap` 切换 `pre-wrap` / `pre`（不换行时水平滚动）；鼠标移入显示当前「鼠标指针样式」——直接用真实编辑器同源的主题色 I-beam 变量（`--cursor-bold` / `--cursor-standard`，由 themeCursor.ts 注入 `<html>`）
- 右「预览」栏：`previewFontFamily` / `previewFontSize` / `previewLineHeight` 渲染渲染态正文示例 HTML（strong/a/code，`dangerouslySetInnerHTML` 直出词典内静态内容）

**i18n**：15 个语言新增 `settings.sourceSampleText`（源码态示例，`\n` 转义分行）；升级 `settings.sampleText` 为渲染态正文（原实现把 `<strong>` 标签当纯文本显示在预览里）；删除改版后的死键 `settings.headingSample`。

**验证**：`check-i18n --strict` / `tsc` / `test` / `build` 全过 ✓；实机 HMR 渲染正常，用户确认 ✓。

### 官网：一级导航新增「文档」下拉 + 帮助中心同步全屏行为（2026-10-26）

三个规范文档此前只靠帮助中心旁挂的二级标签栏（docs-tabs）曝光，一级导航没有独立位置。改 `site-chrome.js`（5 页共用外壳）：`LINKS` 增加「文档」下拉，子菜单 = 演示语法 / 主题规范 / 技能规范（帮助中心仍为独立一级项）；高亮逻辑改为「文档页点亮『文档』触发器、help.html 点亮『帮助中心』」（此前帮助中心在所有文档页都高亮）。桌面 hover 展开（CSS：菜单盒 `::before` 铺透明接力区跨过导航底边，保住 hover 不断开），触屏无 hover 走 JS 点按 + Esc 关闭；≤900px 移动端子菜单变缩进列表点按展开。缓存 bump：`site-chrome.js?v=3`、`style.css?v=1`（style.css 首次带版本号）。文档页内部 docs-tabs 未动，`check-docs-site` 通过；Edge headless dump DOM 三页冒烟验证高亮状态正确。

帮助中心同步全屏整治的用户可感知行为：界面总览新增「窗口控制」条目（按钮构成、全屏中只保留退出全屏、退出自动还原窗口状态）；演示「进入与退出」补充全屏中标题栏锁定（不可拖动 / 双击 / 右键最大化）与「最大化后进全屏退出仍回到最大化」。首页版本号 / 下载 / 更新日志保持 0.3.6（未发布不回显）；sitemap lastmod → 2026-10-26。

### 全屏与窗口状态整治：单一状态源 + 操作矩阵实测（2026-10-26）

用户报了 4 个全屏问题：全屏中拖动标题栏后窗口变得很大不还原、全屏中点最大化后底部出现黑带、最大化后进全屏退出不再回到最大化、全屏按钮图标状态不切换；另加一个 Esc 后窗口按钮残留绿色焦点框。

**根因**：窗口状态有 3 个互不同步的来源——DOM `document.fullscreenElement`、原生 `is_fullscreen` / `is_maximized`、`fullscreen.ts` 的模块级 `toggleSavedMaximized` 标记——彼此只靠 `WindowControls` 的 500ms 轮询勉强对齐。任何一条退出路径只要不经过 `toggleFullscreen`（Esc、演示卸载、原生事件），状态就分叉：

- **全屏中拖标题栏**：全屏态没有禁用拖动，`startDragging` 把 1920×1080 的全屏窗口整体拖到 (180,81)，大半个窗口出屏，退出全屏才恢复（实测 A2）
- **全屏中点最大化**：该钮直接 `toggleMaximize`，窗口变成原生最大化 `-8,-8,1928,1040`，底部露出 40px 任务栏/黑带（实测 A4）
- **最大化 → 全屏 → 退出**：Esc 退出不走 `toggleFullscreen`，`toggleSavedMaximized` 无人消费，窗口停在进入前被取消掉的最大化状态（实测 A7：退化回 1216×809）
- **图标状态不切换**：`WindowControls` 自带轮询 + 本地 state，与 DOM 事件各自为政

**修法（四层，职责单一）**：

1. **新增 `src/stores/windowStateStore.ts`** —— 窗口状态唯一数据源：`fullscreen`（DOM ∪ 原生取并集）、`maximized`、`preFullscreen` 进入前快照。`fullscreenchange` 事件即时刷新 + 500ms 轮询兜底（原生最大化变化没有 DOM 事件）；**「全屏 → 非全屏」转移钩子**消费快照统一还原——按钮 / Esc / 演示卸载等所有退出路径共享同一还原逻辑，快照先置 null 再异步还原（幂等，不会二次消费）
2. **`fullscreen.ts` 去模块状态** —— 删掉 `toggleSavedMaximized`；`enterFullscreen` 进入前（取消最大化之前）调 store 拍快照；`toggleFullscreen` 简化为纯进出，不再自带还原逻辑
3. **全屏态 UI 守卫** —— `Toolbar`：标题栏拖动、空白处双击、右键菜单「最大化」项在全屏中一律禁用/隐藏；`WindowControls`：改读 store（删组件内轮询与本地 state）；**Windows 全屏中隐藏最大化按钮位**（此时它与全屏钮都是「退出全屏」图标，两个相同图标并排无意义；mac 保留中键，mac 中键本身就是原生全屏切换）
4. **`Slideshow.tsx` 复用共享快照** —— 删掉自管的 `savedWindowState` 存/恢复（18 行），演示退出与手动全屏退出行为完全一致

**焦点框**：全局 `:focus-visible` 规则给窗口按钮也画了 2px 焦点框，点击触发 Esc（如退全屏）后焦点落在按钮上、按 modality 切换显示出来。修法：`btn` 通用样式与关闭钮加 `focus-visible:outline-none`（沿用 `slideshow.css` 的先例），全局规则保留，不影响键盘可达性。

**验证方式**（WebView2 调试端口开不了：wry 总是 `set_additional_browser_arguments` 覆盖 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` env，浏览器进程命令行里只有 wry 默认参数）：改用 **Win32 几何 + UIA 定位按钮 + SendInput + 截图** 在真实 dev 窗口上跑操作矩阵。UIA 细节：WebView2 按钮 `GetClickablePoint()` 抛 `NoClickablePointException`，用 `BoundingRectangle` 中心；按钮 Name 即 `title` 属性（`最小化/最大化/进入全屏/退出全屏/关闭/还原`）。修复前后各跑一轮对比：

| # | 操作 | 修复前 | 修复后 |
|---|------|--------|--------|
| A1 | F11 进/退全屏 | ✅ | ✅ |
| A2 | 全屏 → 拖标题栏 | ❌ 1920×1080 窗口被拖出屏外 | ✅ 拖动禁用，窗口不动 |
| A4 | 全屏 → 点最大化钮 | ❌ 原生最大化 + 底部 40px 黑带 | ✅ 钮隐藏；退出全屏还原原几何，无黑带 |
| A7 | 最大化 → 全屏 → Esc | ❌ 退化回 1216×809 | ✅ 回到最大化 |
| A12 | 还原 → Esc | ❌ 按钮残留绿色焦点框 | ✅ 无焦点框 |

`tsc` / `npm run build` / `npm test`（350 项）全过。

### 编辑区两处交互修复：滚动条悬停光标、宽度手柄避开滚动条（2026-10-26）

**滚动条悬停光标**：`.cm-editor-container[data-cursor]` 的容器级 I-beam 光标被 `.cm-scroller`（滚动条的命中元素）继承，hover 滚动条时光标仍是 I-beam。修法：`.cm-scroller` 显式回落 `var(--cursor-arrow, default)`；`.cm-content` 有自己的光标规则（更具体），正文区域不受影响。

**宽度手柄命中条盖住滚动条**：小窗口下正文列顶到面板边缘时，右边缘正好落在纵向滚动条上，以边缘为中心（±`STRIP_HALF` 8px）的命中条把滚动条整段盖住、点不到。修法：`ContentWidthHandles` 新增 `getScrollEl` prop（源码/实时 = `.cm-scroller`，预览 = 面板本体），实测滚动条占位宽（`offsetWidth - clientWidth`），把命中条往内推到「滚动条外沿 + 半宽 + 最小间距 6px」之外；横向滚动条同理抬高条的底端。宽窗口下正文列离边缘远，行为不变。

### 演示模式一键导出 PPTX（2026-10-25）

把演示模式导出成**原生可编辑**的 PowerPoint：文本、表格、图片、形状、列表圆点、原生 OMML 公式都是独立对象，只有 Mermaid 图表是位图（与 DOCX 导出同源，resvg 栅格化）。

**为什么不是截图**：整页 PNG 在 PPT 里不可编辑、不可选、不可换主题，与「演示即文档」的定位冲突；而 DOM 已经在演示里排好版，量出来就是坐标。

**架构（四层，职责单一）**：

1. `src/lib/slideDeck.ts` —— 从 `Slideshow.tsx` 抽出的**唯一**解析/渲染来源：`parseDeck` / `buildSlideHtml` / 主题作用域化 / 章节切分。演示与导出共用，避免两套排版漂移
2. `src/lib/pptxFrame.ts` —— 隐藏 iframe **1280×720 真实视口**复刻演示（`vw/vh` 只有这样才是 16:9 全屏的解析基准）；等样式/字体/图片就绪，Mermaid → PNG、本地图片 → data URL
3. `src/lib/pptxScene.ts` —— DOM 测量 → 场景图（inch 坐标 + 富文本 run + 形状/图片/表格/公式节点）；圆点与序号是**手绘形状**，几何/颜色/字号从伪元素 computed style 读
4. `src/lib/pptxBuild.ts` + JSZip 后处理 —— PptxGenJS 生成原生 PPTX，再补 OMML（`a14:m` + `mc:AlternateContent`）、`latin|ea` 字体拆分、渐变下划线（`gradFill`）、多余 `<a:pPr>` 清理、`xml:space="preserve"`

**换算**：13.333×7.5in，1px = 1/96in = 0.75pt；正文基准 26.88px → 20.16pt；`defineLayout` 用 `width: 40/3` 得到精确 12192000×6858000 EMU。

**入口**：工具栏导出菜单 + 演示 HUD 两处，共用一个 `PptxExportDialog`（弹窗打开时挂起演示的键盘/滚轮翻页，避免误翻页）；基准固定 1280×720，不跟随窗口。
**告警本地化**：`PptxWarning` 用结构化 `messageKey` + `messageArgs`（`pptxExport.warn*`，15 种语言），弹窗按当前界面语言渲染；`tests/pptxWarnings.test.ts` 从源码抽取所有 key 逐个语言核对，避免动态 key 拼错后把 `pptxExport.warnXxx` 原文抛给用户。

**验证**：临时端到端环境（headless Edge + 桩 Tauri 命令，见 `e2e-pptx/`，验证后删除）真实跑 `exportPptx`，导出 9 页样例（浅色 / 暗色 + 自动压缩各一份），LibreOffice → PDF → PNG 逐页目检：封面、章节页、列表页、表格、代码块、分栏卡片、Mermaid、图片、页脚、渐变下划线全部通过；52 个 XML part 全部良构。`npm test` 全部通过（新增 `pptxBuild` 9 项 + `pptxTheme` 8 项）；`npm run build` 通过。

**验证阶段揪出的 5 个真 bug**（都已修 + 加回归测试）：

1. **颜色解析**：Chrome 对普通颜色的 computed value 一律是逗号分隔的 `rgb(245, 248, 255)`，早先按空白切通道 → 解析失败 → `flattenColor` 静默返回 `000000` → 整个 deck 黑底黑字、整页空白。现已分别处理逗号 / 空格 / 斜杠三种语法，并对 `oklch()` 等用 canvas 兜底归一
2. **暗色表格行条纹**：`flattenColor(color, bg)` 的 `bg` 常常是本模块刚产出的 `0D1117`（无 `#`），`parseColor` 不认 → 退回白底 → 暗色主题里的半透明叠色全变成浅色。现在 6/8 位无 `#` hex 也能解析
3. **Mermaid 整块丢失**：栅格化后 `.mermaid` 里只有一个 `<img>`，既没有块级子元素也没有文本，`collectInline` 会跳过 `IMG`；现对「单图片容器」直接输出图片节点，并加了「既无图也无文字必须告警」的兜底。同时给 Mermaid 的 `<img>` 打 `data-ys-mermaid`，避免把主题给图片加的阴影/圆角照搬到 SVG 上
4. **圆角单位**：PptxGenJS 的 `rectRadius` 收的是**英寸**（内部再除一次短边得到 `adj`），早先传的是点 → 12px 圆角被放大成短边一半，代码块变胶囊形。现在按 `radiusPt / 72` 传入并封顶短边一半
5. **公式在 PowerPoint 里空白**：`mc:AlternateContent` 早先写在 `<a:p>` 段落内部，而 PowerPoint 自己的公式只把信封写在**形状层**；同时 OMML 缺失/为空时仍会生成空的 `<a14:m>`，PowerPoint 选中 Choice 后就是一块空白。现在按 PowerPoint 的写法把整个 `<p:sp>` 包进 `mc:AlternateContent`（Fallback 是同形状的 TeX 文本版），并在 OMML 没有可见文字时直接回退 `$TeX$`，绝不再产出空公式

**已知取舍**：表格单元格只保留纯文本（`\n` 分隔段落，不支持单元格内图片）；行内图片（与文字混排）不导出；`[toc]` 不生成超链接；超密内容在 warn 模式下会裁到页面外（改选自动压缩即可）。

### 实时模式修复：列表逐行、嵌套输入法、文案多语言（2026-10-25，原 0.3.7 计划内容）

> 这几组改动原计划作为 `0.3.7` 发布，但 `0.3.7` 从未打包、未打 tag、未发过 release；本版直接以 `0.4.0` 发布，以下内容全部并入，不再单独保留 0.3.7 日志。

#### 多级嵌套列表中中文输入法无法上屏（2026-10-25）

用户报：实时模式下在**多级嵌套**的有序 / 无序 / 任务列表里打中文，拼音字母（如 `nihao`）直接变成普通英文，候选词上不了屏；平级列表与普通段落正常。

**根因**：嵌套列表的外层 `BulletList` / `OrderedList` 与子列表节点会把同一行各扫一遍，同一行的 `- ` 被套上**两层** `cm-md-hiding-span`：

```html
<span class="cm-md-hiding-span"><span class="cm-md-hiding-span">- </span></span>
```

0.3.6 点进列表时整块显示源码、没有隐藏 span，所以没暴露；0.4.0 改成逐行后，**正在编辑的那一行也带隐藏 span**。重复的嵌套 span 让 CodeMirror 在每次输入时重排这层 DOM，输入法正在合成的文本节点被替换，合成被取消，拼音就留成了普通字母。

**修法**：

- 新增 `seenListLines`，与 `seenTaskLines` 同理按行去重：外层节点扫过的行，内层节点不再重复加装饰。嵌套行现在只有一个圆点类、一个隐藏 span
- `liveRenderPlugin.update` 在 `view.composing` 为真时直接返回，不在输入法合成期间重建装饰；`compositionend` 后的那次正常 update 再刷新

验证：多级嵌套（有序 → 无序 → 任务 → 有序任务）下微软拼音可正常上屏；`npm test` 329 项全过；`npm run build` 通过。

#### 实时模式列表逐行切换源码（2026-10-25）

用户报：实时模式下点击任务列表 / 无序列表 / 有序列表的任意一行，**整个列表一起变成源码**（`- `、`- [ ]` 全露，所有 checkbox 消失），期望只切换被点的那一行。

**根因**：`cm-live-render.ts` 用节点级 `caretTouches` 判断「光标是否在块内」。lezer 把整个列表解析成**一个** `BulletList` / `OrderedList` 节点，所以光标落在任意一行时该布尔值对整个列表都为真，列表里每一行都不再添加隐藏装饰。嵌套列表还被 `seenTaskLines` 去重放大：外层节点判定后，内层跟着整块不隐藏。

**修法**：新增 `liveSyntax.planListLine(lineText, caretOnLine)`，把无序 / 任务 / 有序任务的记号区间与 checkbox 位置收成纯函数，渲染层按**行号**调用：

- 记号隐藏与光标无关，始终添加；光标行由既有的 `.cm-md-caret-line .cm-md-hiding-span` 还原源码（与引用块、脚注、行内标记同一模型）
- checkbox widget 只在**光标不在该行**时插入；光标在本行显示 `- [ ]` / `[ ]`
- 光标行的列表圆点伪元素让位（`.cm-md-caret-line.cm-md-bullet-item::before { content: none }`），避免出现「• - 文本」
- 嵌套列表的行装饰按行去重（新增 `seenListLines`）：外层与子级列表节点不再重复给同一行加圆点类 / 隐藏 span，父子列表逐行判断互不影响
- 输入法合成期间（`view.composing`）不重建装饰，避免合成中的文本节点被替换

范围：无序列表、任务列表、有序任务列表与嵌套项。普通有序列表的编号本来就属于源码、始终可见，行为不变；引用块、脚注、围栏代码块、表格 / 公式 / Mermaid 等原子块均未改动。

验证：`tests/liveSyntax.test.ts` 新增 3 组用例（缩进、任务 checkbox 逐行开关、有序任务保留编号）；`npm test` 全过；`npm run build` 通过。

#### 实时模式文案接入多语言，补上硬编码门禁（2026-10-25）

0.3.6 发版时 `check-i18n --strict` 是通过的，但它只校验两件事：各语言键是否齐、`t()` 用到的键是否已定义。**它查不到「压根没走 `t()`」的中文字面量**。`cm-live-blocks.ts` 此前完全没有接入 i18n，0.3.6 新增的表格右键菜单、行列手柄、加行加列提示因此只有中文 —— 切换到英日韩等语言后仍是中文。

**① 表格右键菜单（25 项）**：剪切 / 复制 / 粘贴、文本格式子菜单（左 / 中 / 右对齐）、在上方 / 下方插入行、在左侧 / 右侧插入列、上移 / 下移该行、左移 / 右移该列、按此列升序 / 降序排序、清空选中的单元格、删除选中的行 / 列 / 单元格，以及行首 / 列首手柄与边缘「+」的提示。菜单在**每次打开时读取当前语言**，切换语言后无需重开文档。

**② 实时模式其他文案**：代码块「切换换行 / 复制代码 / 复制失败」按钮、`[toc]` 空状态「（当前文档没有标题）」；预览层代码块按钮标题与图片加载失败占位文字一并接入。

**③ 新增 `tableMenu` / `live` 命名空间**：`en.ts` 从 632 键增至 662 键，15 种语言全部补齐、零缺失。

**④ 为什么之前没暴露**：`src/i18n/index.ts` 的相对导入补上 `.ts` 扩展名 —— 否则 `node --test` 加载 `cm-live-blocks.ts` 时无法解析 i18n 模块（类型剥离不做扩展名补全），这条通路一直没被测试覆盖。

**⑤ 新增构建门禁**：`check-i18n` 增加第 4 项检查，扫描直接写进 `title` / `textContent` / `placeholder` / `aria-label` 的中文字面量，发现即失败。以后「键齐了但界面还是中文」会在 `npm run build` 阶段被拦住。

验证：`node scripts/check-i18n.mjs --strict` 662 键齐全、硬编码扫描通过；`npm test` 326 项全过；`npm run build` 通过。

> 同批推送还包含官网 0.3.6 内容更新（`cdc8d3c`：下载链接、更新记录面板、文档页适用版本），以及本次 i18n 修复提交（`623b0fc`）；官网仍以当前正式版 0.3.6 为准，不随 0.4.0 升版。

## v0.3.6

> 已发布（2026-10-25，`v0.3.6` = `53f6b25`）。用户向说明见 `docs/changelog/CHANGELOG-V0.3.6.md`。
>
> 本节覆盖 `v0.3.5`（`9af7392`）之后的全部应用侧提交：`45b9af9`（预览 / 实时 / 演示 / 导出九项修复 + 升版）与 `ba8db4b`（实时模式语法、表格交互与滚动）。同一区间的三个官网提交 —— `e665246`（演示语法 / 主题规范 / 技能规范三个频道）、`806ad26`（首页帮助中心锚点）、`ca57619`（主题规范令牌分层表折行）—— 已记在下面的 v0.3.5 节；`89103a0` 是 0.3.5 发布记录本身。两者不重复。

### 0.3.6 九项修复：预览 / 实时 / 演示 / 导出（2026-10-24，`45b9af9`）

来源是用户 10-22 记录的 8 条与 10-24 记录的 1 条，逐条修并补回归（`npm test` 267 → 295）。

**① 演示模式任务列表多画一个圆点，嵌套项挤在同一行**

演示页正文不在 `.editor-content` 里，预览那套 `.task-list-item` 重置没生效，`.ys-slide ul > li::before` 又给每个任务项画了一个圆点；任务项自身是 flex 容器，嵌套的 `ul/ol` 没拿到 `flex: 1 0 100%`，于是挤在勾选框右侧。现在 `.ys-slide` 下补一套与预览同构的规则：任务项 `::before` 取 `content: none`、嵌套列表独占整行，勾选框用主题强调色。

**② 预览「行高」设置对段落不起作用**

`--preview-line-height` 只写在容器上，`p` 与 `.task-list-item` 仍在吃主题里的固定行高。两处改为跟随该变量；任务项同时把 `gap: 0.5em` 拆成 `column-gap: 0.5em` / `row-gap: 0.15em`，避免多行任务文本被行间距拉开。

**③ 打开「编辑器设置」就卡住：系统字体全量枚举 + 全量渲染**

macOS 的 `system_profiler SPFontsDataType -json` 要枚举每个字体文件，动辄数秒；读回来上千项一次性挂 DOM，每个按钮还带 `font-family` 预览，面板直接僵住。改成**用户点「加载本地字体」才读取**，结果写 `localStorage`（键 `yizimarkdown.localFonts.v1`，读回时做类型校验），下次进入直接用缓存；列表每次只渲染 80 项 + 「显示更多」，搜索时重置分页。macOS 侧字体枚举优先走 `osascript` + JXA 调 `NSFontManager.availableFontFamilies`（几十毫秒），失败再回退 `system_profiler`。

**④ 大纲点击后高亮停在上一节，要点两次**

跳转把目标标题滚到视口中央，而 scroll spy 按「视口 1/3 处」判定当前标题 —— 跳转产生的滚动事件会把高亮改回目标的上一条。修法：`navigateToLine` 里先直接 `setActiveHeadingId(id)`，再设 700ms 抑制窗口（`spySuppressUntilRef`），窗口内编辑器 / 预览 / 并排三处滚动监听直接返回；用户主动滚轮 / 按下 / 触摸 / 按键会立刻把窗口清零，不拖住正常浏览。

**⑤ Mermaid 图导出 Word 后「有框无字」**

预览用 `htmlLabels: true`，节点文字装在 `<foreignObject>` 里；Rust 侧 resvg 不支持 foreignObject，复用预览 SVG 就只剩线条。新增 `renderMermaidSvgForExport()`：导出时用 `htmlLabels: false` 单独渲染一份纯文本标签的 SVG，再交给 Rust 转 PNG/SVG 嵌入。预览本身不调用它，外观不变；渲染失败 / 插件未启用时**保留原代码块**，不静默丢内容。

**⑥ `[toc]` / `[[toc]]` 只有预览能用**

新建 `src/lib/toc.ts`：markdown-it 插件把独立成段的占位行换成 `<nav class="markdown-toc">`，标题 id 复用渲染器的 `generateHeadingId`（含重复标题计数），所以预览 / PDF / HTML 导出的锚点都能跳，代码块里的 `[toc]` 原样保留。DOCX 走另一条路 —— Rust 只吃 Markdown，`docxPrepare.ts` 把占位行换成按标题层级缩进的项目符号列表（以最浅级别为基准，没有 H1 的文档不会整体缩进）。演示模式更特殊：每页独立渲染，页内根本看不到整册标题，所以改成「整册页面清单」，链接带 `data-slide`，由 Slideshow 的点击委托翻页，而不是页内锚点。

**⑦ 勾选任务后源码没变 / 改错行**

预览里的勾选框此前拿 `li.textContent` 去原文里全等匹配：行内公式被 KaTeX 渲染后文本已变、行内 HTML 带标签、重复文案、嵌套列表都会匹配失败或命中错行。改成渲染时给 `<li>` 带 `data-source-line`，点击后按 1-based 行号精确改那一行的 `[ ]` ↔ `[x]`（`taskList.ts` 纯函数，支持缩进、`*` / `+`、`1. [ ]` 等写法）。预览与实时模式都可点。

**⑧ 设置里没有文档入口**

新增「文档」分类（`BookOpen` 图标），四项直连官网：帮助中心、演示语法、主题设计规范、技能规范。15 个语言词典补齐文案，`check-i18n --strict` 通过。

**⑨ 工具栏「有序列表」给所有选中行都加 `1.`**

预览能把全 `1.` 顺序渲染，源码模式却原样显示。新增 `listFormat.ts` 的 `numberOrderedLines()`：多行选区按 1、2、3 连续编号，跳过空行、保留原缩进、已有编号整体重排（重复点击不会叠编号）。

**验证**：`npx tsc --noEmit` 无输出；`check-i18n --strict` 与其余 `check:*` 通过；`npm test` **295 passed**（新增 `docxPrepare` / `listFormat` / `taskList` / `toc` 四组）；`cargo test` **119 passed**；`vite build` 通过。版本号同步升到 `0.3.6`。

### 实时模式语法补齐：行内 HTML / 图片 / 注释 / 脚注 / 公式（2026-10-25，`ba8db4b`）

验收清单落在仓库根的 `live-syntax-test.md`，P0 / P1 逐项可勾。P2（`==高亮==`、`^上标^`、`~下标~`、`:emoji:`、定义列表、callout、wikilink、标题属性）按约定**本轮不做**，仍然显示源码。

**行内层**：行内 HTML 按白名单渲染（`sub/sup/u/ins/del/s/mark/kbd/small/b/strong/i/em/code/var/samp/cite/q/abbr/big` 等），`style` 只保留视觉相关属性、危险值丢弃；`<br>` 真的换行；`<a>` 只保留链接样式（点击落到编辑光标，不跳转）；`<img>` 行内显示。HTML 实体（命名 / 十六进制 / 十进制）与反斜杠转义按 Markdown 语义还原。

**图片**：行内 `![](…)`、引用式 `![alt][label]`、折叠式 `![alt][]` 都能渲染；`title` 带引号 / 括号的 URL、失败回退都有覆盖；独立成行的图片才升级为块级 widget，段落中「文字 + 图片」仍保持行内。

**链接与注释**：引用式链接解析 `[text][label]` 与定义行，定义行收成 chip（不占正文）；行内 `<!-- … -->` 与多行 HTML 注释 / 演示指令块都收成 chip，点击显形源码。

**脚注**：编号按定义顺序生成，定义块支持多行、多段续行；引用与定义共用一套 `analyzeFootnotes()` 分析结果，光标所在行仍显示原始语法可编辑。

**任务与围栏**：有序列表任务项（`1. [ ]`）与嵌套任务列表都识别；围栏代码块变为可编辑 widget —— 点击正文显形源码、带语言标签与复制按钮。

**公式**：块级公式与「整行只有一个行内公式」的行都会保留其余语法（不把整行吞成公式源码）；表格单元格内的内联排版一并走同一套行内渲染。

**`[toc]`**：实时模式新增 `TocWidget`，与预览同一观感；点条目滚动到标题、点空白回到源码。

实现上把可复用的解析逻辑沉到新文件 `src/lib/liveSyntax.ts`（849 行纯函数）：HTML 标签 / 实体 / 内联样式消毒、表格行与对齐、脚注分析、图片与引用定义、标题收集、行内公式切分、`TOC_LINE_RE` 等，UI 层只负责组装 decoration / widget。

### 实时表格：拖选、行列手柄、右键菜单、TSV 剪贴板（2026-10-25，`ba8db4b`）

表格 widget 从「能改单元格」扩到接近 Obsidian 的交互：

- **拖选**：鼠标按下拖过单元格形成矩形选区，`Ctrl+C` 按 TSV 复制（可直接粘进 Excel / 网页表格），`Ctrl+V` 按 TSV 回填，选区支持整行 / 整列 / 多格
- **行列手柄**：悬浮行首 / 列首出现 handle，点击选中整行 / 整列；表格边缘的 `+` 直接追加行 / 列
- **右键菜单**：剪切 / 复制 / 粘贴；文本格式（左 / 中 / 右对齐）；插入（上方 / 下方行、左侧 / 右侧列）；移动（上 / 下 / 左 / 右）；按此列升序 / 降序排序；清空选中单元格；删除选中的行 / 列 / 单元格 —— 菜单按选区形态动态出现，靠近窗口边缘会自动翻转
- **源码改写**：所有结构改写（插入 / 删除 / 移动 / 对齐 / 排序 / 追加）下沉到 `liveSyntax.ts` 的纯函数，补 20 项回归断言；`\|` 转义保持原样，不会被拆成新列

剪贴板优先走系统 `navigator.clipboard`，不可用时回退到进程内缓冲，避免「读不到剪贴板就整块失效」。

### 拖选底色「慢一拍」与写回后滚回顶部（2026-10-25，`ba8db4b`）

**底色慢一拍**：`table tr:hover > th/td` 的特异性是 (0,1,3)，高于 `td.cell-selected` 的 (0,1,1)，鼠标所在行的 hover 底色盖住了选中底色 —— 纵向拖选时必须先越过整行、进入下一行才看到变色。改成 `table tr:hover > td:not(.cell-selected)`，并给选中规则同级的 `table tr > td.cell-selected`；拖选期间（`.table-wrap.is-selecting`）把 hover 染色直接置透明。

**滚回顶部**：整张表是 `Decoration.replace` 的 widget，任何改写都会重建整块 DOM；此时焦点若在被移除的单元格 / 菜单按钮上，WebView2 会把 `.cm-scroller` 甩回顶部。新增 `withStableViewport()`：改写前记录 `scrollTop` 与 `window.scrollY`，改写后连续两帧校正（CM 的重新测量发生在 rAF 里），容差 2px，避免长文档里删一行就迷路。

### 预览图片排版、破图回退与表格长代码（2026-10-25，`ba8db4b`）

- **行内图片被强制独占一行**：Tailwind Preflight 给所有 `img` 设了 `display: block`。`.editor-content img` 改回 `display: inline`，并加 `vertical-align: middle`、`margin: 0 0.25em`；主题文件里有 `.editor-content.theme-x img { margin: 1em 0 }`（特异性 0,2,1，运行时后插入 `<head>`），所以用**叠一层的** `.editor-content.editor-content p img`（0,2,2）压住，保证每个主题下行内图都贴文字基线
- **图片独占段落仍要占整行**：CSS 的 `:only-child` 不数文本节点，「文字 + 图片 + 文字」也会被误判。改由 `Editor.tsx` 显式判断段落里有没有文字，只有纯图片段落才打 `p.img-para`，走块级排版
- **破图撑高行距、顶开表格列宽**：图片加载失败时浏览器破图标会撑高行盒。现在统一绑定 `error` 回退（并补查 `complete && naturalWidth === 0` 的缓存命中断言），把 `<img>` 换成 `.img-broken` 行内 span，显示 alt 文本（没有 alt 就显示「图片加载失败」），`title` 留原路径
- **SVG data URI 被当成非法链接**：markdown-it 默认只允许 gif / png / jpeg / webp 的 data URI，SVG 会退回源码文本、裸露在正文里并撑破容器。`validateLink` 只额外放行 `data:image/svg+xml`，其余 `data:` 仍拒绝；测试同时断言 `javascript:` 链接仍被拦截
- **表格里的长代码 / data URI 把列撑宽**：单元格内 `code` 改为 `white-space: pre-wrap; word-break: break-word`

### 大纲解析：跳过围栏、front matter、HTML 注释与缩进代码块（2026-10-25，`ba8db4b`）

`computeOutlineItems()` 原先是逐行正则，于是代码围栏里的 `# 注释`、开头的 `---` 元信息、HTML 注释块、四空格缩进的代码行都会被当成标题；重复标题的计数也被污染，导致大纲条目和锚点错位。改成状态机：跟踪围栏字符与长度（**更长的围栏不会被内部短反引号提前闭合**）、front matter、HTML 注释、缩进代码块；保留真实源码行号与唯一 id。新增 5 条回归（围栏内 `#`、围栏长度、front matter / 注释、缩进代码、代码块后标题的行号与 id）。

### 0.3.6 测试与门禁（2026-10-25）

`npm test` 从 **295 → 326**：`liveSyntax` 20 条、`imageData` 6 条、`outline` 5 条，共 31 条新增。`npx tsc --noEmit` 无输出，`npm run build`（含 `check-version` / `check-tauri-versions` / `check-i18n --strict` / `check-themes` / `check-docs` / `check-docs-site`）通过。另新增人工验收清单 `live-syntax-test.md`，覆盖实时模式 P0 / P1 的全部语法点与已知边界（P2 未实现项也列在里面，避免误判为回归）。

## v0.3.5

> 已发布（2026-10-21，`v0.3.5` = `9af7392`）。用户向说明见 `docs/changelog/CHANGELOG-V0.3.5.md`。

### 0.3.5 正式发布：CI 自动打包与在线更新链路核验（2026-10-21）

**① CI 一次通过，两条腿都成功**

推 `main`（`9af7392`）→ 打 `v0.3.5` 轻量标签 → `release.yml` 触发（run `39629095261`）。`Test & gates`（`npm test` 267 / `npm run build` / `check-updater`）✓；Windows 腿 10m54s ✓；macOS 腿（universal dmg）✓。没有踩到签名私钥、口令交互、产物名拼接之类的坑 —— 那几条在 beta 已验过。

**② 草稿里的 6 个资产逐项验过**

| 资产 | 实测 |
|---|---|
| `YiziMarkdown_0.3.5_x64-setup.exe` | 9,927,658 B；`FileVersion` = `0.3.5`（`ProductVersion` 同） |
| `..._x64-setup.exe.sig` | 424 B（非空） |
| `latest.json` | 5,088 B，见下 |
| `..._x64-portable.zip` | 12,772,910 B；解包根目录 `YiziMarkdown-0.3.5/`，包内 exe 同样是 `0.3.5`；`docs/` 17 个文件、**不含 `docs/changelog/`**、含 `THEME-DESIGN-SPEC.md` 与 `help.md`、**不含开发日志 `changelog.md`**；`themes/` 17 个文件、`user.css` 在 |
| `..._source.zip` | 7,227,523 B；394 条目，`git archive` 自 tag，**无 `node_modules` / `target`**；含 `src/lib/exportHtml.ts`、`tests/exportHtml.test.ts`、`docs/changelog/CHANGELOG-V0.3.5.md`；`tauri.conf.json` = `0.3.5` |
| `..._universal.dmg` | 28,522,064 B（macOS 腿产出） |

**③ 清单（latest.json）四项关键点**

- `version` = `0.3.5`，`notes` 与 `docs/changelog/CHANGELOG-V0.3.5.md` **逐字一致**（1683 字符；Release 正文也同源，三者不看长度看内容）
- 两个平台键 `windows-x86_64-nsis` / `windows-x86_64` **都指向同一个安装包**，URL 是 **tag 固定地址** `releases/download/v0.3.5/...`（不是 `latest/download/...`）
- `signature` 解 base64 后是完整 minisign 签名；**key id `dc8fce87f0e47235` 与 `tauri.conf.json` 里 pubkey 的 key id 完全一致**，trusted comment 里的文件名 = `YiziMarkdown_0.3.5_x64-setup.exe`
- 上传顺序正确：`latest.json` 排在便携版/源码包**之后**（工作流最后一步），客户端拿到清单时产物已就位

**④ Publish 之后按客户端视角复核**

- `gh release edit v0.3.5 --draft=false --latest` → Release 列表里 `v0.3.5` 成为 **Latest**
- `https://github.com/laoduu/YiziMarkdown/releases/latest/download/latest.json`（带/不带 cache-bust 各一次）→ **200，`version=0.3.5`**，`notes` 开头 `# v0.3.5`，两个平台键齐全
- 清单里的 tag 固定 URL 全部 **200**：setup 9,927,658 B / `.sig` 424 B / dmg 28,522,064 B（`release-assets.githubusercontent.com`）

**⑤ 遗留风险（与本次发布无关，但用户会遇到）**

- **用户自定义的 `user.css` / `keybindings.json` 可能被随包资源覆盖**：这两份是 bundle 资源，更新时安装器按"内容/时间戳差异"覆盖（beta 实测没被改写，是因为测试机没改过它们）。自定义过的用户升级前建议先备份
- GitHub Releases 不能给 `latest.json` 设 `Cache-Control`，CDN 可能有**短暂的旧清单**（几分钟）；客户端多检查一次即恢复

### 官网新增三个文档频道：演示语法 / 主题规范 / 技能规范（文档二级标签栏）

**需求**：把「主题设计规范」「Skill 设计规范」「演示模式语法」各做成官网频道，沿用帮助中心样式（左大纲 + 右正文）。原始想法是四个都进顶部导航。

**先算宽度，否掉「全塞顶部」**：现有 9 项 + GitHub 按钮在 1200px 容器里已占约 980px；再加三项约 330px ⇒ 约 1310px 溢出。汉堡菜单要到 `max-width:900px` 才出现，所以 900–1250px（最常见的笔记本宽度）会挤在一起；而且顶部已有「演示模式」「主题」两个首页锚点，再加同名频道会让人分不清去向。

**方案**：顶部导航保持 9 项不动，「帮助中心」作为文档入口；文档区加一条固定在导航下方（`top:64px`）的二级标签栏：

`帮助中心 | 演示语法 | 主题规范 | 技能规范`

以后再加频道只是多一个标签，不再挤压导航。首页三个对应区块、帮助中心三个对应小节末尾都加了交叉入口。

**实现**：

- `scripts/docs-site.config.mjs`：四个标签 + 三个页面的元信息（标题、副标题、SEO、图标序列、要跳过的章节）
- `scripts/build-docs-pages.mjs`：用项目已有的 `markdown-it` 把三份源文件渲染成 `help-section`（H2）/ `help-sub`（H3）两层，生成与帮助中心一致的骨架；生成物写入 `website/{slideshow-syntax,theme-spec,skill-spec}.html`
- 生成结果：演示语法 12 章 / 2 节 / 33 KB，主题规范 16 章 / 44 节 / 137 KB，技能规范 7 章 / 5 节 / 21 KB
- `scripts/check-docs-site.mjs`：校验源文件哈希（写入页面 `<meta name="docs-hash">`）、同页锚点是否都有目标、四个页面是否都挂了标签栏 —— **接进 `npm run build`**，源 Markdown 改了却没重新生成时门禁直接失败
- 锚点用 GitHub 风格 slug（保留中文、去标点、空格转 `-`），所以源文档里的 `#61-基础层令牌base` 一类锚点仍能对上；主题规范的「目录」章跳过（侧栏本来就会生成）
- 源文档的 `---` 在网页里不再渲染成 `<hr>`：章节之间已有边框、小节之间已有间距，重复画线反而多出空段
- 表格统一包 `help-table-wrap` 并加 `docs-table` 类：规范表格首列常是整句说明，不能沿用帮助中心「首列不换行」的规则
- `help.js` 增加 `data-icon` 支持（生成页的 section 自带图标名），`site-chrome.js` 增加标签栏、页脚四个文档入口、文档页统一高亮
- 补 `website/sitemap.xml`（5 个 URL）与 `robots.txt`（指向 sitemap）

**验证**：`npm run build` 全门禁通过（含新增的 `check-docs-site`）；1440px 与 390px 两档实拍检查——标签栏高 45px、移动端汉堡正常、`document.scrollWidth === innerWidth`（无横向溢出）、侧栏吸顶位置 132px；三个生成页的同页锚点 0 缺失。

**注意**：官网仍是手工部署，本次只改了仓库里的 `website/`。以后改 `docs/THEME-DESIGN-SPEC.md` 或 `src-tauri/skill-guide.md`，需要跑一次 `npm run docs:site` 再提交生成物。

### 官网文档锚点定位修正（首页 → 帮助中心）

**现象**：从首页各模块点「完整说明」跳到 `help.html#slideshow` 等位置时，落点偏高——真正的小节标题往往在视口下方，还要再滚一段。

**根因**：

1. 帮助中心的 23 张截图都没写 `width/height`，又用了 `loading="lazy"`。浏览器先按「图片高度 0」算锚点位置并滚过去，图片随后加载把目标整体往下推。实测 `#slideshow` 最终停在 `top=944px`（视口 900），比目标偏高约 820px。
2. 全站 `html { scroll-behavior: smooth }`，跨页带 hash 进入时会从页首一路动画到目标，加载过程中的中间态看起来也像「没定位准」。

**修复**：

- 给 `help.html` 全部 23 张图补 `width/height`（WebP 原始像素），`.theme-shot img` 补 `height:auto`：加载前后占位一致，实测渲染宽高比与原始比例误差 < 0.005。
- `help.css` 把 `scroll-margin-top:124px` 提升到 `.help-content [id]`，section、小节 div、小标题都能对齐到导航(64) + 标签栏(44) + 15px 间距。
- `site-chrome.js`：文档页带 hash 首次进入时临时关掉 smooth，落位后恢复；页内点目录仍然平滑。
- `help.css` / `help.js` / `site-chrome.js` 带 `?v=` 版本号，避免部署后命中旧缓存。

**验证**：从首页实际点击 6 个入口（edit / slideshow / ai / appearance / shortcuts / faq），1440 与 390 两档全部落在 `top=124px, gap=15px`；侧栏小节目录同样对齐。

### 官网主题规范：令牌分层总览表格折行修正

**现象**（用户反馈）：「5. 令牌分层总览」第一列只有「L0 基础」「L3 效果」这类短标签，却被挤成两行；同一张表「数量」列的 `3 + 3 + 2` 也被拆成 `3 + 3 +` / `2`。

**根因**：生成页为了让规范表格里的整句首列能正常换行，统一给 `td:first-child` 设了 `white-space: normal`。这个表第一列最短，浏览器按自动布局把列宽压到最小内容宽度，于是正好在「L0」和「基础」之间断开。

**修复**（`scripts/build-docs-pages.mjs` + `help.css`）：

- 生成时统计每张表首列的最大文本长度：不超过 12 个字符（层级、字段名、令牌前缀这类短标签）就加 `docs-table--nowrap-first`，首列不折行；整句说明的首列（超过 12 字）保持可换行。
- 数字 / 算式单元格（`6 + 1`、`3 + 3 + 2` 等）自动加 `docs-cell-num`，数量列也不折行。
- `help.css` 版本号提升到 `?v=6`，`help.html` 与三个生成页同步。

**验证**：主题规范页共 15 张短标签表、36 个数字单元格生效；「5. 令牌分层总览」首列与 `3 + 3 + 2` 均为单行，表格仍在容器内（816px，无横向滚动）；390px 下表格在自身容器内横向滚动，页面 `scrollWidth === innerWidth`。`check-docs-site` 与 `npm run build` 均通过。

### 导出 Word：项目符号变方框（根因＝Unicode 码位 + 强制 Symbol 字体）

**现象**（用户反馈）：导出的 docx 里无序列表项目符号变方框 / 错误字符，选中符号时字体栏显示 `Symbol`。

**根因**：`numbering_xml()` 的 bullet 层级把 **Unicode 码位**（`U+2022` / `U+25E6` / `U+25AA`）写进 `w:lvlText`，同时又用 `<w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/></w:rPr>` **强制 Symbol 字体**。实测本机 `C:\Windows\Fonts\symbol.ttf` 的 cmap 只有两段：

| 子表 | 覆盖区间 | `U+2022` | `U+25E6` | `U+25AA` | `U+F0B7` |
|---|---|---|---|---|---|
| `(1,0)` 传统 Symbol 编码 | `0x00-0xFE` | ✗ | ✗ | ✗ | ✗ |
| `(3,0)` Microsoft 私有区 | `0xF020-0xF0FE` | ✗ | ✗ | ✗ | ✓ |

→ 三个码位在 Symbol 里**一个都没有字形**。Word 自己生成 Symbol 项目符号时写的是 PUA `U+F0B7`（内部 F0xx→0xxx 的私有映射），我们写的是 Unicode 码位，于是取不到字形。一级看起来"正常"，其实是 Word 逐字回退到别的字体画出来的。

**为什么一直没被发现**：`CHANGELOG-V0.2.4` 里已写明「列表符号需 Word 查看，docx-preview 不支持 numbering」——这条路径**从未在真实 Word / 渲染器里验证过**，属于"没测到"，不是"没问题"。

**顺带发现的第二个缺陷**：`font_table_xml()` 给 Symbol 挂的替代名链 `Wingdings, Segoe UI Symbol, Arial Unicode MS` ——① 主名 `Symbol` 在 Windows / macOS 都存在，按 ISO/IEC 29500 只有主名找不到才读 `altName` ⇒ **在主流平台上是死代码**；② 万一在缺 Symbol 的环境触发，排第一的 `Wingdings` 同样没有 `U+2022`（实测 MISSING），而真正含全部三个字符的 `Segoe UI Symbol` 排第二 ⇒ **顺序反了，必然方框**。

**改法（方案 A）**：项目符号只写 Unicode 码位、**不指定字体**（继承正文字体 + 允许 Word 逐字回退）。

- `src-tauri/src/docx_export.rs:1617` `bullet_lvls` 改用转义码位；bullet 层级模板删掉整段 `<w:rPr>`
- 删除 `font_table_xml()` 里的 Symbol 条目及其替代名链（原 173-178 行，已随改法失效）
- 回归断言：新增 `bullets_use_unicode_without_forced_symbol_font`（`src-tauri/src/docx_export.rs:2344`）——三级 bullet 齐备、码位正确、`numbering.xml` 内不得出现 `Symbol`、bullet 层级不得写 `w:rPr`；`font_table_declares_alt_names_for_substitution`（`:2272`）改为反向断言（不得残留 `Symbol` / `Wingdings`）

**同版追加**：二级/三级符号由 `◦ U+25E6` / `▪ U+25AA` 换成 `○ U+25CB` / `■ U+25A0`。前者在 **MiSans 与宋体里没有字形**（cmap 实测 MISSING），只能靠 Word 逐字回退 ⇒ 不同机器上外观不一致；后两者在 MiSans / 微软雅黑 / 宋体里**都有**。一级 `• U+2022` 不变。

**后续被推翻（同版）**：`○ U+25CB` / `■ U+25A0` 虽然「有字形」，但**尺寸是 `•` 的 2.5 倍**（WPF 逐字形墨迹实测：MiSans `•` 29.0 / `○` 72.4 / `■` 70.0），用户看到的是「层级越低、符号越大」。最终方案改回小码位 `◦ U+25E6` / `▪ U+25AA` 并**显式指定微软雅黑**（该字体里 `◦` 27.5 / `▪` 24.5，与 `•` 同尺寸），跨平台靠 fontTable 的替代名链兜底 —— 详见下文「第一轮实机验收」一节。

**验收**：`cargo test docx_export` → 50 passed / 3 ignored ✓（含全部新增回归用例；0.3.5 收尾时总数见下文「导出 Word 全面对齐预览」一节的 81 passed）。

**人工验收探针**：新增 `write_bullet_probe`（`#[ignore]`，`src-tauri/src/docx_export.rs:2446`），产出 `target/bullet-probe-{misans,yahei,inter}.docx` 三份（Inter 为纯拉丁字体，是最差情况——符号只能靠 Word 逐字回退）。跑法：

```
cargo test write_bullet_probe -- --ignored --nocapture
```

已实跑生成三份文件；`numbering.xml` 里 bullet 层级确认无 `w:rPr`、码位为 `• ○ ■`，`document.xml` 中三级 `ilvl=0/1/2` ✓（注：这是当时的记录；本节之后 P1 又改成**每个列表各自一个 `w:num` 实例**，项目符号层级仍用 `ilvl=0/1/2` 表达，但不再共用一个 `numId`，与本条项目符号字形无关）。

**人工验收：已通过**（2026-10-20，真实 Word 打开三份样本）：逐级选中项目符号 —— 字形正确为 `• ○ ■`、**字体栏不再显示 `Symbol`**、无方框 ✓。本条闭环。

### 导出 Word：全面对齐预览（字号/行高/配色/内容完整性）

用户要求「尽最大努力让导出格式准确，而且和用户设定的预览字号准确匹配」。上一节只修了项目符号，本次把导出器**逐条对着预览 CSS 复核**一遍，按 P0→P4 修完。

**P0 内容丢失 / 不可读**

| 现象 | 根因 | 改法 |
|---|---|---|
| 元信息块（YAML front matter）漏成正文第一段 | 渲染器是白名单，`Event::Start(Tag::MetadataBlock(_))` 落进 catch-all 被忽略 ⇒ 块内文本当普通段落输出 | 新增分支整块消费丢弃（与预览/HTML/PDF 一致，两者都不显示元信息） |
| `$…$` / `$$…$$` 公式**整段消失**，块级公式还留一个空段落 | 未处理 `Event::InlineMath` / `Event::DisplayMath`；且 `$$…$$` 被解析器包在 `Paragraph` 里 | Rust 侧没有 TeX 引擎 ⇒ **保留 TeX 源码**：行内用等宽 run 输出 `$…$`，块级用居中段落输出 `$$…$$`（`display_math_paragraph()`，`:781`）。**（下一节已改为 Word 原生公式 OMML，此处的 TeX 源码降级为转换失败时的兜底）** |
| 脚注引用消失、定义文字外泄成正文段落 | 未处理 `FootnoteReference` / `FootnoteDefinition` | 输出**真正的 Word 脚注**：新增 `word/footnotes.xml`（含 `separator`/`continuationSeparator` 两个必需分隔符）、内容类型 Override、document.xml 关系、`FootnoteText`/`FootnoteReference` 样式；定义内部产生的链接/图片关系搬到 `word/_rels/footnotes.xml.rels`。用 `scan_footnotes()`（`:1673`）预扫描，只有「有定义**且**有引用」的才转脚注——未被引用的定义按普通段落输出（否则内容凭空消失），没有定义的引用按原文输出 |
| 工具条 `<sup>`/`<sub>` 丢格式；手写 `^x^` 把整段拆成 4 段 | `is_inline_start()` 不含 `Tag::Superscript`/`Subscript` ⇒ 被当成块级边界；行内 HTML 未映射 | 行内 HTML 走 `apply_html_inline_tag()`（`:365`）映射到 `w:vertAlign`/`w:u`/`w:highlight`/`w:b`/`w:i`/`w:strike` 与 `<br>`；`is_inline_start` 仍补上两者作兜底。后来复核预览发现 `^x^`/`~x~` **预览本来就不支持**（字面显示），于是索性关掉这两个拓展语法（见 P4），只让 `<sup>`/`<sub>` 生效 |
| `---` 分隔线整条消失 | 未处理 `Event::Rule` | 输出空段落 + 下边框（颜色取 `--editor-border`） |
| **暗色主题导出后不可读**：白纸上的荧光字（matrix `#00ff41`）+ 近黑底色 | `--editor-text`/`--editor-surface` 是给深色页面配的，docx 页面恒为白底 | 新增前端 `src/lib/docxPalette.ts`：暗色主题改用白底等效色，强调色**保留色相**压到白底可读亮度（WCAG 相对亮度 ≤ 0.3 ≈ 3:1）；顺带把 `rgba()`/`#rgb` 归一成 `#rrggbb`（Rust 侧只解析十六进制） |

**P1 列表编号**

- 此前**所有有序列表共用 `numId=1`**（无序 `numId=2`）⇒ 第二个有序列表接着上一个继续编号、`3. 第三项` 的起始值被忽略。现在**每个列表（含嵌套）各自分配一个新 `w:num`**（`numbering_xml(lists)` `:1617`），有序列表一律写 `<w:lvlOverride><w:startOverride>`（起始值 1 也写，否则共享同一 `abstractNum` 的多个实例在 Word 里会接着上一个继续数）
- **嵌套列表**：第一版让嵌套层复用最近同类型祖先的实例、用 `ilvl` 表达层级，理由是 `%1.%2.` 这种多级编号需要父子同属一个实例 —— 但预览里每个 `<ol>` 都是独立计数器（浏览器 UA 样式各级都是 `decimal`），复用的结果是 Word 显示 `1.1.`、与预览的 `1.` 不符。现在嵌套列表**也各自一个实例 + `ilvl=0`**（各级都从 `1.` 开始），缩进改由段落 `w:ind` 手写：`left = 720 × 总嵌套深度`、`hanging = 360`（不再依赖编号层级里的缩进，任务项与普通项因此对齐同一列）
- 项目符号的**层级差异**（• / ○ / ■）仍然靠 `ilvl` 表达，取值 = 祖先里「项目符号列表」的个数（对应 UA 的 `ul`(disc) / `ul ul`(circle) / `ul ul ul`(square)），有序列表不参与计数
- 任务列表项同时写 `numPr` + `☑` ⇒ Word 里是「项目符号 + 勾选框」**双重标记**。现在任务项**不写 `numPr`**，缩进手写成编号列表的文本位置（`left = 720 × 嵌套深度`、`hanging = 360`），只剩 ☑/☐

**P2 字号/行高（本次用户的核心诉求）**

- 此前 `DocxTheme` 只有颜色/字体，**字号行高根本没传**，导出固定「正文 11pt / 行高 1.5 / 单元格 240」——与预览的 20px / 2.0 完全不是一回事
- 新增 `Metrics`（`:43`）：`pt = px × 0.75`、`w:sz` = 半磅 = `px × 1.5`、行距 `w:line = 240 × lineHeight / 1.2`（`lineRule="auto"`，**不能用 `exact`**，否则行内图片会被裁掉）、1em = `body_pt × 20` twips
- 前端 `App.tsx:995` 传 `fontSizePx: previewFontSize, lineHeight: previewLineHeight`（预览容器 `Editor.tsx:501` 用的就是这两个设置——字号取「预览字号」、行高取「预览行高」；未设置时退回 CSS 缺省 16px / 1.8）。**一处需要知道的取舍**：应用自身的预览 CSS 里 `.editor-content p { line-height: var(--line-height) }`（＝「编辑器行高」）盖住了容器的「预览行高」，而 `li`/`blockquote`/`td`/`pre code` 没有自己的 `line-height`、继承容器的「预览行高」——即预览自己前后不一致。导出取**「预览行高」**这一项（它才是设置面板里那个滑杆的语义），并统一套用到正文/列表/引用/代码块/单元格；两者默认值相同（2.0），只有用户单独改一个滑杆时才会看出差别
- 标题字号改为**按预览的 em 比例**（`globals.css` h1-h3 = 2 / 1.5 / 1.25em，h4-h6 = 1em 仅加粗），不再用一套与预览无关的固定磅值（旧值 h6 10pt 比正文 11pt 还小）；段前 1.5em / 段后 0.5em / 标题行高 1.3、正文段后 1em、列表项 0.3em、代码块 0.9em 全部由字号推导
- 行高逐元素对照预览取：`p`/`li`/`blockquote`/代码块/表格单元格都是用户行高（预览里后三者继承容器值），标题 1.3；`styles_xml` 补 `w:docDefaults`（默认字体/字号/颜色/行距 + `w:lang en-US/zh-CN`）。脚注文字仍用单倍行距（240，Word 惯例，预览里没有对应元素）

**P3 图片**

- WebP：Word / WPS **都不能渲染**，内嵌后是空框；新增 `image` crate（`default-features=false, features=["png","webp"]`，仅 +6 个包）在嵌入前转码为 PNG，失败则告警并保留原图（`webp_to_png()` `:489`）
- 本地图片此前**只按扩展名**判类型 ⇒ `.jfif`、无扩展名的图片被静默丢弃，扩展名写错的图片以错误类型嵌入。现在以**文件头**为准、扩展名仅兜底（`sniff_image_ext()` `:459`），不支持的类型跳过并 `eprintln` 说明（**下一节起 SVG 改为支持**：按内容识别为 SVG，转矢量 + 回退位图）
- `data:` URL 同样按文件头判定（`data:image/svg+xml` 不能冒充 png）

**P4 其他一致性**

- 关闭 `ENABLE_SMART_PUNCTUATION`（预览 `typographer:false`）⇒ `"引号"`/`a--b`/`...` 不再被换掉；关闭 `ENABLE_SUPERSCRIPT`/`ENABLE_SUBSCRIPT` ⇒ `^x^`/`~x~` 与预览一致保持字面（应用自身的上标/下标走 `<sup>`/`<sub>`）。**已知残留**：pulldown 的删除线**同时接受单波浪线**（GFM 只认 `~~x~~`），关掉 SUBSCRIPT 后「前一个字符不是字母数字」的 `~x~` 会落到删除线（如 `空格后的 ~word~`）；无法只关单波浪线（关掉 `STRIKETHROUGH` 会连 `~~删除线~~` 一起失效），故取保住 `~~` 这一侧，已在全格式测试文件与版本说明里列为已知差异。脚注改用 GFM 语义（`remove(ENABLE_OLD_FOOTNOTES)` 会连带清掉 `ENABLE_FOOTNOTES` 位，故再 `insert(ENABLE_FOOTNOTES)` 补回）
- 裸 URL 自动链接（`find_bare_url()` `:401`，对应预览 `linkify:true`）；`[[wikilink]]` 不再写成 `TargetMode=External` 的无效外部链接，按 `[[原文]]` 输出
- 代码块从「每行一个段落」改为**一个段落 + `<w:br/>` 换行**（预览里 `pre` 是单一区块；逐行拆段会在末尾多出空段落、复制时被当成多个段落）
- 表格补 `<w:tblGrid>`（按列数均分正文宽度，缺它时 Word 自行推断列宽、容易宽窄不齐）；单元格行距随正文字号
- 任务字形 ☐/☑ 在 MiSans / 微软雅黑 / 宋体 / Segoe UI 里**都没有字形**（cmap 实测），显式指定 `Segoe UI Symbol` + fontTable 替代名链（`MS Gothic, Apple Symbols, Arial Unicode MS, Noto Sans Symbols 2, DejaVu Sans`）
- `esc()` 归一换行（换行一律用 `<w:br/>`，避免 XML 折叠语义把换行变成不可控空白）

**改动文件**：`src-tauri/src/docx_export.rs`（主体）、`src/App.tsx`（传字号/行高 + 白底配色）、`src/lib/docxPalette.ts` + `tests/docxPalette.test.ts`（新增）、`src-tauri/Cargo.toml`（+`image`）、`docx-export-test.md`（新增：全格式人工验收样本）。

**人工验收样本**：仓库根新增 `docx-export-test.md`，一次性覆盖 front matter、H1–H6、行内格式/转义/特殊字符、公式、分隔线、三级无序/有序/起始值/嵌套/宽松紧凑/任务列表、引用（嵌套 + 内含列表代码）、表格（对齐 + 行内格式 + 管道转义）、代码块（带/不带语言、缩进式、特殊字符、长行）、脚注（含未定义引用与孤立定义）、图片（相对 PNG / 相对 WebP / data URL / 远程 / SVG / HTML img）、行内与块级 HTML、已知差异样例，文末附《对照检查表》与差异汇总（下一节起增补为 27 项，含 SVG 矢量与原生公式两条），供人工在真实 Word / WPS 里逐项比对。

**验证（当时）**：`cargo test` → **81 passed / 0 failed / 6 ignored**（末节的 109 passed 含其后新增项）；`npm test` → **243 passed**；`npx tsc --noEmit` 无输出；`cargo build` ✓；`check-version` / `check-tauri-versions` / `check-tauri-args` / `check-i18n --strict` / `check-themes` 全绿。全格式样本另做包级校验：`docx-export-test.md` 导出后 13 个部件 XML 全部良构（0 错误）、WebP 已转 PNG、SVG 跳过、4 张图片嵌入、脚注 3 条（含孤立定义按段落保留）、有序列表 numId 100–123 各自独立且 `startOverride` 正确（`3.` → 3）。

**已知未做（明确留白）**：定义列表（`Tag::DefinitionList`）、块级 HTML 表格（降级为文本）、SVG 与 EXIF 方向矫正。这些都不属于「预览能看、导出看不到」，故不在本次范围。（其中 **SVG 与 LaTeX 公式已在下一节补做**。）

### 导出 Word：公式转 Word 原生公式、SVG 转矢量

上一节把「公式只留 TeX 源码」「SVG 跳过」列为明确留白。用户问「公式为什么不能转成 docx 支持的可编辑公式？受什么制约？」「svg 为什么不能导出到 docx 里呢？或者转换后导出呢？」——本节把两条都做掉，一起进 0.3.5。

**LaTeX → OMML（Word 原生公式）**

- 选型实测（临时 cargo 探针 `omml-probe`）：
  - **tex2word-math 1.0.6**（MIT，`github.com/yfyang86/rstex2word`，2026-07 发布、下载量数百，源码约 46 KB 且**零外部依赖**）：入口 `to_omath(latex) -> "<m:oMath>…</m:oMath>"`。**18/18 常规公式 + 40/40 边界/畸形输入全部良构、0 panic**；`&` `<` `>` 正确转义并带 `xml:space="preserve"`；覆盖 `\frac \sqrt[3] \sum \int`（含上下限）`\lim \alpha \mathbb \mathcal \vec \hat \bar \text{中文} cases aligned pmatrix align \binom \operatorname`。缺口：`{}^{14}C` 这类前置上标退化、未知宏静默丢弃
  - **deckmint-math 0.1.7 否决**：`aligned`/`cases` 直接失败，且 `\vec` 产出**结构不良的 XML**（`</m:groupChrPr>` 标签不匹配）
  - `mitex-parser` / `latex2mathml` 记在案（后者只到 MathML，而 MathML→OMML 没有可用的成熟 Rust 实现；`MML2OMML.XSL` 不可再分发）
- 做法：**vendor**（`src-tauri/src/omml/{mod,omml,parser,symbols}.rs` + `LICENSE-MIT`），只改两处 `use` 路径（上游按 lib 根写 `crate::parser` / `crate::symbols`）。理由：不在关键路径上依赖一个刚发布、下载量数百的 crate；源码零依赖、体量小，上游停更也不影响构建
- 接线：`Event::InlineMath` → `<m:oMath>`；`Event::DisplayMath` → `<m:oMathPara><m:oMathParaPr><m:jc m:val="centerGroup"/>`；`w:document` 根补 `xmlns:m`；`m:t` 统一补 `xml:space="preserve"`（与 `w:t` 同规则，否则首尾空格被吞）
- **不丢内容**：`omml_of()`（`:566`）用 `catch_unwind` 兜住第三方解析器的 panic，并且**结果里一个 `<m:t` 都没有时也判失败**（整段未知宏会被静默丢掉）→ 退回原来的等宽 TeX 源码。已知限制：公式编号 `\tag` 不支持

**SVG → 矢量 + PNG 回退**

- Word 的矢量路子是 `a:extLst` 里的扩展：`a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"` → `asvg:svgBlip`（命名空间 `http://schemas.microsoft.com/office/drawing/2016/SVG/main`）指向 SVG 部件；**必须同时给 PNG 回退位图** —— LibreOffice 缺回退图时整张空白（tdf#126084）
- 关系类型怎么定：先查 [MS-ODRAWXML] 规范（2.26 节 `svgBlip` / `CT_SVGBlip`）确认元素与命名空间，但规范里**没有** SVG 专用关系类型；于是直查本机 WPS 的 OOXML 二进制（`kso.dll`）：既有 `{96DAC541…}` + `asvg:svgBlip` + `xmlns:asvg`，又把 `image/svg+xml` 与 `media/image%d.svg` 放进同一张「媒体部件」表，而它的关系类型清单里**只有 `relationships/image`** ⇒ 两个部件都用标准 image 关系类型、靠内容类型区分（`[Content_Types].xml` 必须有 `<Default Extension="svg" ContentType="image/svg+xml"/>`）
- 栅格化：resvg 0.48（纯 Rust：usvg / tiny-skia / fontdb / skrifa / harfrust），**`text` + `system-fonts` 必开**（SVG 内的文字、中文靠系统字体渲染，否则文字静默消失）；字体库用 `OnceLock` 缓存一次（每次遍历系统字体会明显拖慢导出）；倍率取「宽约 1000px」（限制 1–3 倍，4096px 上限）
- 尺寸取 **SVG 固有尺寸**（96dpi：240×120 px → 180×90 pt，与 Word 自己插入时一致），不是放大后的回退位图像素
- 栅格化失败不丢图：只嵌矢量（Word 2016+ / WPS 仍能显示）并在日志里告警

**回归断言**（新增 7 项）

| 断言 | 覆盖 |
|---|---|
| `display_and_inline_math_become_native_omml` | 行内→`m:oMath`、上标→`m:sSup`、积分→`m:nary`、块级→`m:oMathPara` + `m:jc centerGroup`、`xmlns:m` 存在、TeX 源码不残留、文档良构 |
| `math_text_preserves_spaces` | `m:t` 带 `xml:space="preserve"` |
| `unparsable_math_falls_back_to_tex_source` | 未知宏整段转换不出 → 退回源码而不是空白公式 |
| `sniff_svg_recognizes_text_xml_shapes` | BOM / XML 声明 / DOCTYPE / 注释 / 大小写；二进制与普通文本不误判 |
| `svg_rasterizes_vector_and_text_to_png` | 固有尺寸、PNG 可解析、宽高比、失败返回 None；**有/无 `<text>` 两张图字节必须不同**（证明系统字体真的把文字画出来了） |
| `svg_is_embedded_as_vector_with_png_fallback` | `image1.svg` 与 `image1.png` 同时存在、`svgBlip` 结构与 rId 配对、EMU 取固有尺寸（2286000×1143000）、两条 image 关系、`[Content_Types]` 声明 svg、回退图 720×360 |
| `svg_extra_css_units_and_content_detection` / `invalid_svg_is_skipped_without_losing_text` | 扩展名不是 `.svg` 也按内容识别；`2in` 按 96dpi 换算；损坏/残缺 SVG 不 panic 且正文不丢 |

**自动化踩坑（教训）**：为拿「Word 官方产物」做依据，曾用 `New-Object -ComObject Word.Application` 起自动化。事后查明本机 `.docx` 归 **WPS**（`WPS.Docx.6`），`Word.Application` 是 WPS 兼容层提供的：它没有 `OMath.Type` / `BuildUp`（真 Word 有），所以此前「Word 识别 20 个公式」应更正为「**WPS** 识别 20 个公式」；更要紧的是它会在用户正开着的 WPS 实例里建文档/保存，弹出保存提示打扰用户。**决定：不再用 Office/WPS 自动化**；后续规格依据改为「公开规范 + 本机二进制字符串 + 包级校验」，人工验收交给用户。

**验证**：`cargo test` → **109 passed / 0 failed / 6 ignored**（+28，含 vendor 引擎自带用例）；`npm test` → 243 passed；`npx tsc --noEmit` 无输出；`cargo check --all-targets` 零告警。全格式样本重新导出（`target/export-test.docx`，239.8 KB）：17 个部件、6 张图（`image5` / `image6` 各有 `.svg` + `.png`，`svgBlip` → `rIdSvg5` / `rIdSvg6` 成对）、`m:oMath` 18 处、`m:oMathPara` 3 处、TeX 源码残留 0 处、`[Content_Types].xml` 含 svg 声明。

### 导出 Word：第一轮实机验收的 8 条问题（2026-10-21）

用户拿 `docx-export-test.md` 导出后在真实 Word/WPS 里逐节核对，回了 8 条问题（每条给「位置 / 预览里 / Word 里 / 期望 / 附注」，未标优先级 ⇒ 由我们按「内容是否丢失 / 结构是否错误 / 观感」排 P0→P4）。

**P0 换行整体失效（【1】【4】）**

| 现象 | 根因 | 改法 |
|---|---|---|
| 同段内的**软换行**（单个换行）、**硬换行**（行尾两空格、行尾反斜杠）在 Word 里都不换行，仍属一个自然段；代码块、多行引用被**合并成一行** | `const BR: &str = "<w:br/>"` 被直接拼进 `<w:p>` 的内容里。`w:br` 是 **run 级元素**（`CT_R` 的成员），挂在段落层级不是合法段落内容，Word/WPS 会**整段忽略**（XML 仍良构，所以日志和结构校验都看不到） | `BR` 改为 `"<w:r><w:br/></w:r>"`，三处调用（软/硬换行、行内 `<br>`、代码块行间）一次性修好 |

回归断言：`soft_and_hard_breaks_stay_in_run`（三种写法都换行、`\` 不残留、仍是同一段落）+ `assert_br_only_inside_runs()`（`<w:br/>` 计数 == `<w:r><w:br/></w:r>` 计数、不得出现 `</w:r><w:br/>`），并加进 `code_block_is_one_paragraph_with_line_breaks` 与端到端样本用例。**注意**：旧断言只查 `doc.contains("<w:br/>")`，裸写也能过 ⇒ 这类断言必须改成「包裹计数相等」。

**P0 首行缩进/层级错乱（【6】引用）**

- **现象**：三级嵌套引用导出后「没有层级」，且同一引用被看成多个断开的引用块
- **根因**：引用块此前是**逐段落**写 `Quote` 样式的 `w:pBdr` + `w:shd` + `w:ind`。相邻段落的边框在 WPS 里**不会合并**，段间距处露出缺口；嵌套只体现为 `ind left = 300 × 层数`
- **改法**：整块引用（含其内部的段落、列表、嵌套引用）先渲染到临时缓冲，最后整体裹进一个**单元格表格**：`w:tblW pct 5000` + `tblBorders/w:left sz=24`（3pt＝预览 4px，取主题强调色）+ `w:shd fill=--editor-surface` + `w:tblCellMar` 上下 0.5em / 左右 1em（＝预览 `padding: 0.5em 1em`）。嵌套引用就是**父单元格里的内层表格**，层级由单元格外边距自然递进 —— 因此不需要 `w:tblInd`，也不再有任何段落级边框。`Quote` 样式退化为「只保留文字色」，`p_start_ind` 里的引用缩进分支删除；仅当引用是文档最后一个块时补一个零间距空段落（Word 要求表格后至少一个段落）
- 空引用（`>` 单独一行）也要有合法单元格内容（`w:tc` 至少一个块级元素）⇒ 补一个 `Quote` 空段落

回归断言：`quote_is_one_continuous_container_with_nesting` —— 两层引用 = 2 个 `<w:tbl>` / 2 个 `<w:tr>`；嵌套表格的起始位置**在外层表格闭合之前**（真嵌套）；同一单元格里同时含「第一段」「第二段」（连续容器）；`<w:pBdr>` 计数为 0；`Quote` 样式里不得再有 `w:pBdr`/`w:shd` 且有 `w:color 666666`。**并补了 `xml_is_well_formed(&doc)`** —— 正是它抓到了首版 `format!` 的实参错误（`<w:top <w:val="none"/>`，标签名后直接跟 `<`）。

**P1 编号被嵌套列表带跑（【3】）**

- **现象**：`1. 第一章 / 1. 第一节 / 2. 第二节 / 2. 第二章` 里第二章显示成 **3**
- **根因**：P1 已经做到「每个列表各自的 `w:num`」，但**计数器挂在 `w:abstractNum` 上**：所有列表仍指向同一个 abstractNum（有序 0 / 无序 1），只靠 `w:lvlOverride/w:startOverride` 重置。WPS 的实现在「层级切换」时才重置 ⇒ 二级列表（第一节、第二节）把父级计数器推到了 3
- **改法**：**每个列表（顶层与嵌套）独占一个 `w:abstractNum`**（单 `w:lvl`、`ilvl=0`、`w:start` 写在 lvl 内），`w:num` 与 abstractNum **一一对应**，有序列表再额外写 `startOverride`（双保险）。`ListInstance` 增加 `bullet_depth`（字形层级 = 祖先里无序列表数）与 `depth`（`w:ind` 缩进层级 = 总嵌套深度）；`list_stack` 简化为 `Vec<usize>`（`lists` 的下标）
- 项目符号字形同时定稿（承接前两节的反复）：一级 `• U+2022` 跟随正文字体；二/三级 `◦ U+25E6` / `▪ U+25AA` **显式指定 `Microsoft YaHei`**（MiSans / 宋体没有这两个字形），`fontTable.xml` 为雅黑挂替代名链 `Segoe UI Symbol → PingFang SC → Apple Symbols → Arial Unicode MS → DejaVu Sans`；四级及以后循环。`BULLET_LEVELS` / `BULLET_GLYPH_FONT` 常量集中表达

回归断言：`every_list_gets_its_own_abstract_num`（3 个列表 → 3 个 abstractNum、`w:num 100/101/102` 分别指向 `abstractNumId 0/1/2`、`num_ids` 序列必须是 `[100,101,101,100,102]`——证明第一章/第二章**同一实例**而二级是另一实例）；`bullet_glyphs_stay_same_size_and_have_real_glyphs`（三级字形为 `• ◦ ▪`、**断言绝不出现** `○`/`■`、一级层级不得写 `w:rPr`、二三级恰好 2 处雅黑 `w:rFonts`、fontTable 有雅黑条目与替代名链）；`nested_list_under_bold_item_keeps_levels` / `nested_lists_get_own_instance_with_preview_levels` 改为断言 `w:ind 1440` 且**不得出现 `ilvl=1`**。

**P1 脚注字号参差（【8】）**

- **现象**：脚注里的列表项、多段脚注的第二段比脚注正文**大一圈**；行内代码甚至比脚注正文还大
- **根因**：只有脚注「首段」被改写为 `FootnoteText`（带 0.83 倍字号），其余段落沿用 `ListParagraph`（基于 `Normal` = 正文字号），行内代码的 0.9 倍也是按**正文字号**算的
- **改法**：引入脚注字号上下文 —— `Metrics::FOOTNOTE_RATIO = 0.83`、`sz_scale_from(base_sz, scale)`、`footnote_sz()`、`DocxBuilder::in_footnote` + `base_sz()`。脚注内：每个 run 显式写脚注字号（`run_with` 的非等宽分支）、段落级 `w:pPr/w:rPr` 写脚注字号（列表项/第二段），行内代码与 `CodeBlock` = 脚注字号 × 0.9。`styles.xml` 的 `FootnoteText` 用同一个 `footnote_sz()`

回归断言：`footnote_inner_paragraphs_use_footnote_size`（footnotes.xml 里只出现脚注字号 20、不得出现正文字号 24；行内代码必须是 18；≥2 处段落级 `<w:rPr><w:sz 20/></w:rPr>`；document.xml 里不得出现 20）与端到端样本用例（`word/footnotes.xml` 不得含 `w:sz 30`）。

**P2 预览侧：任务项行内元素被挤断 + 内容重复（【5】）**

- **现象**（用户明确说明「这是预览的渲染问题，不是导出问题」）：`- [x] 带 \`行内代码\` 与 **加粗** 的任务` 在预览里内容出现两遍，且 `code`/`strong` 在宽度不足时被「行内硬换行」
- **根因**（Node 里最小复现）：`markdown-it-task-lists@2.1.1` 在 `{label: true, labelAfter: true}` 下会把 **`token.content`（原始 Markdown 文本，含反引号与 `**`）** 再塞进一个额外 `<label for=…>`，而已渲染的行内节点仍在原处 ⇒ 内容两份；同时 `.task-list-item { display: flex }` 让「已渲染内容」与「追加的 label」各成一个 flex 项，宽度不足时被**逐个挤压**
- **改法**：`markdownRenderer.ts` 改为 `labelAfter: false`（`<label>` 包住勾选框与内容，只产生一个子项）；`globals.css` 给 `.task-list-item > label` 加 `min-width: 0` 并注释说明为什么必须是单个 flex 项。`labelAfter: false` 下 `li.textContent` 不变 ⇒ `Editor.tsx` 的勾选回写逻辑不受影响

回归断言（新增 `tests/taskList.test.ts`，已加入 `npm test` 列表）：行内内容只出现一次（计数 1）且不得泄漏 `` `行内代码` `` / `**加粗**` 原始文本；`<li class="task-list-item…"><label><input …>` 结构成立、不得出现 `</strong>…<label` 这种「追加式第二 label」；纯文本任务项仍是可点击 label；非任务项不得出现 `<label>`。

**P3 【2】字形尺寸**：见上文 bullet 三条（`•` `◦` `▪`，同尺寸 + 显式字体 + 替代名链）。

**P4 【7】语法高亮（已按用户决定实现）**：`代码块被合并成一行` 属 P0 的 `<w:br/>` 问题，已修。着色方案由用户选定「前端预着色、逐 token 与预览一致」，实现如下：

- **不在 Rust 侧另写分词器**：预览的着色 = highlight.js 的 token 划分 + 主题 `--code-*` 颜色，任何独立实现都必然有出入。改为前端**直接读预览 DOM**（`.editor-content pre.hljs > code`，该面板在 `Editor.tsx` 里「永远挂载」，各视图模式都在）：
  - 键：`<code class="language-rust">` 的 `language-*`（与 Rust 侧取围栏 info 第一个词的规则一致；预览的 `data-lang="auto"` 表示无语言 ⇒ 空语言）+ `U+001F` + **规范化代码**（`normalizeCodeText`：CRLF/CR → `\n`、去末尾换行 —— 必须与 Rust 的 `normalize_code()` 同规则，否则查表静默落空）；
  - 值：`[[类路径, 文本], …]`，**类路径是祖先链**（如 `hljs-meta hljs-keyword`）而不是单个类名 —— 主题里有 `.hljs-meta .hljs-keyword` 这类后代选择器，只看最内层会取错色；
  - 样式：每个路径取**真实元素的 computed style**（`color` / `fontWeight ≥ 600` / `fontStyle`），因此换主题、改自定义 CSS、`.hljs-strong` 的粗体都自动跟随；纯文本片段以 `<code>` 自身为宿主（继承 `.hljs` 的正文色）。
- **Rust 侧**：`DocxTheme.code_highlights`（`#[serde(default)]`，形状与前端一致：`styles` + `blocks`），`CodeStyle { color, bold, italic }`、`CodeHighlights`；`code_block_content()` 按片段写 run（等宽 + 0.9em + `w:color`/`w:b`/`w:i`），片段内换行仍走 `BR`（run 级 `<w:br/>`），**段落结构不变**（一个代码块一个段落）；查不到就退回原来的单色等宽（缩进式代码块、预览未渲染、语言不匹配、预览防抖未跟上）。颜色用现有 `css_color_to_hex()` 归一（`rgb(207, 34, 46)` → `CF222E`），读不出颜色时退回正文色，绝不让文字消失。
- **有用的副作用**：mermaid 这类被插件改写成 `<div>` 的围栏不会硬套代码配色（它压根不是 `pre.hljs`）；`pre` 里由 `Editor.tsx` 注入的悬浮按钮/语言标签也不会混进片段（收集从 `<code>` 开始）。
- **暗色主题的白底适配**：页面上按深底配的 token 是亮色（`liquidglass-prism` 暗色变体的 `--code-keyword` 是 `#67e8f9`，亮度 0.63），直接搬到白底 Word 就是「白纸上的荧光字」—— 与 0.3.5 修的「暗色主题导出不可读」同一类问题。现在暗色主题用 `darkenForWhite()`（**保留色相**、压到 WCAG 相对亮度 ≤ 0.3）逐 token 压暗，无着色片段直接用 docx 调色板算出的正文色；**浅色主题原样搬预览颜色**（预览本身就是白底，颜色本就合适）—— 这条界线与 `docxPalette` 一致：只有「底色变了」的暗色主题才需要换算。

回归断言：Rust 侧 `code_block_uses_frontend_highlight_spans_with_colors`（6 片段在换行处拆成 7 个 run、`rgb()`→`CF222E`、加粗/斜体、无类片段兜底色、`doc_text` 拼接等于原代码、`assert_br_only_inside_runs`）、`code_block_falls_back_to_mono_without_highlight_data`（**键含语言** ⇒ 同文本不同语言不串味；`normalize_code` 契约）、`frontend_highlight_payload_deserializes_and_colors_runs`（**JS↔Rust 接线**：把前端产出的 JSON 形状原样反序列化再渲染，字段名/数组形状一改就红）；前端新增 `tests/codeHighlight.test.ts`（7 条，用最小假 DOM 驱动收集函数）：键/规范化规则一致、片段带祖先链、注入的按钮与标签不混入、**片段拼接必须正好等于键里的代码**、取不到预览 DOM 时给空表、**暗色主题把荧光色压到白底可读且保留色相（浅色主题不动）**，以及用**真实渲染器**输出钉住「`pre.hljs > code[class=language-*]` + 围栏内容去缩进」的形状（渲染器改形状时会红，而不是静默丢掉高亮）。

仍未对齐的（写入 `docx-export-test.md` 「已知差异」第 9 条）：**超长代码行的横向滚动** —— Word 段落没有这个概念，导出按页面宽度折行。

**关于验收表头那行「预览 20px + 1.2 倍行高 → 导出 15pt、单倍、段后 15 磅」**：这是**正确换算**，不是没生效 —— 1px = 0.75pt（20px = 15pt = 小三）；Word 的「单倍行距」本身≈1.2 倍字号，所以 CSS 的 1.2 倍行高正好落在 Word 的「单倍」；段后 15 磅＝预览 `p { margin-bottom: 1em }` 的 1em。已写入正式版说明的「其他」一节。

**新增/加强的测试基建**

- `xml_is_well_formed()` 加强：先做「标签内不得再出现 `<`」扫描（quick-xml 默认**不**校验属性语法，`<w:top <w:val="none"/>` 它能读过去却会被 Word 判定损坏），再逐个解析属性；并补元测试 `xml_well_formedness_checker_rejects_broken_attributes` 守住校验器本身
- 新增端到端用例 `acceptance_sample_package_is_well_formed`：把仓库根的 **`docx-export-test.md`（用户逐项验收用的样本）**整份导出，逐部件做 XML 良构 + 「无裸 `<w:br/>`」+「front matter 不泄漏」+「脚注内不得出现正文字号」检查 —— 此前这条路径只有 `#[ignore]` 的人工探针

**验证（本轮结束时）**：`cargo test` → **118 passed / 0 failed / 6 ignored**（共 124 个用例，其中 `docx_export` 模块 67 个、含 4 个人工探针）；`npm test` → **254 passed**（+7，全部来自新增的 `tests/codeHighlight.test.ts`）；`npx tsc --noEmit` 无输出；`cargo check --all-targets` 零告警；6 个 `check:*` 全过。样本重新导出（`target/export-test.docx`，248 KB）→ 17 个部件（其中 9 个 XML/rels）全部用 .NET `XmlDocument.Load` 解析零失败、`<w:br/>` **27 处全部包在 run 内（裸写 0）**、24 个列表 → **24 个 abstractNum**、引用表格 8 个（含嵌套）、段落级 `pBdr` 仅剩 3 处（都是 `---` 分隔线）、`footnotes.xml` 字号只有 25（脚注字号）与 23（脚注内行内代码）、正文段落级字号只有 27；**6 个代码块的查表键全部命中**（含「列表项里缩进的围栏」与「引用里的围栏」），颜色是主题真色（`hljs-keyword` `0E7490`、字符串 `1D4ED8`、数字 `7C3AED` 且**带斜体** —— 该细节只有读 computed style 才能拿到），无语言的块与缩进式代码块按预期保持单色。

**语法高亮的端到端验证（无头浏览器探针）**：`scripts/probe-code-highlight.mjs` —— 往 Vite dev 服务器临时放一个探针页（真实 `renderMarkdown()` 渲染样本 + 复刻 `Editor.tsx` 往 `pre` 注入的按钮/语言标签），用 Chrome 无头 `--dump-dom` 跑完，断言「命中块数 == `pre.hljs` 数」「片段拼接 == 代码」「末尾无换行」「注入内容不混入」「围栏内容与页面读到的文本一致（跨实现契约）」「颜色是真 `rgb()`」「存在空类路径兜底」，产出 `target/highlight-payload.json` 供导出探针使用。实测：6 个 `pre.hljs` 全命中、6 个查表键在 Rust 侧全部命中（含列表里缩进的围栏与引用里的围栏）；再加 `--theme liquidglass-prism --dark` 验暗色主题的白底适配：预览里的亮色 token `#67e8f9`（亮度 0.63）被压成 `#3f8e99`（亮度 ≤ 0.3、色相不变），无着色片段取传入的 `#333333`，断言全过。

### 打包：`docs/` 整树随版分发（此前 THEME-DESIGN-SPEC.md 没进包）+ 开发日志不进安装包

**现象**（用户反馈）：`docs/THEME-DESIGN-SPEC.md`（主题设计规范，71 KB，14 章 + 2 附录）在仓库里，但安装版与便携版的 `docs/` 目录里都没有 —— 用户拿不到这份「关键文件」，官网又在引导「想给主题换一套气质，先看 docs/THEME-DESIGN-SPEC.md」，进了包才说得通。

**根因**：`src-tauri/tauri.conf.json` 的 `bundle.resources` 路径**相对 src-tauri/**，所以真正的打包源是 `src-tauri/docs/`；而它与根 `docs/` 是**两份拷贝**，历史上靠**手工挑一批文件**复制（i18n 多语 readme、index.png、slideshow-style-mapping.md），`THEME-DESIGN-SPEC.md` 就这么漏了。`scripts/make-portable.ps1` 的同步表里只有根目录四份 md，`docs/` 从未纳入 —— 脚本头部那句「手动同步极易漏，漏了就会把旧文档打进安装包」正是这个坑，只是当年没把 `docs/` 一起纳进去。

**反向的一处**：根 `changelog.md`（261 KB 完整技术记录）**被当资源打进了安装包与便携版**，但全仓**零引用**（应用运行时只读 `welcome.md` / `help.md` / `skill-guide.md`；更新说明来自 `latest.json` 的 `notes`）。它只对开发者有意义，进包只增加体积与「两份副本」的维护面。

**改法**：

1. **`docs/` 整树镜像进包**：`docs/THEME-DESIGN-SPEC.md` 补进 `src-tauri/docs/`；`make-portable.ps1` 新增 docs 镜像段（复制缺的 → 覆盖旧的 → 删掉包里多出来的 → 逐文件 MD5 校验），排除 `docs/changelog/`（发布说明只走 GitHub Releases 与官网，不进包）
2. **开发日志不进包**：`bundle.resources` 去掉 `changelog.md`，便携版清单 `$items` 同步去掉，`$bundledPaths`（未提交改动提醒）改成「根三份文档 + docs + src-tauri」；**删除只用于打包的副本 `src-tauri/changelog.md`**（留着就是第三份「改错目录」的坑）
3. **新增门禁 `scripts/check-docs.mjs`**（`npm run check:docs`，已挂进 `npm run build`；而 `tauri build` 的 `beforeBuildCommand` 就是 `npm run build` ⇒ **出安装包之前必然跑到**）：
   - `src-tauri/docs/**` ≡ `docs/**` − `changelog/`（文件集合 + 逐字节；缺失/多余/不同都报错并点名文件）
   - 根文档副本逐字节一致：`help.md` / `welcome.md` / `README.md` → `src-tauri/{help.md,welcome.md,readme.md}`
   - 开发日志不得进包：`bundle.resources` 里不得有 `changelog.md`，`src-tauri/changelog.md` 不得存在
   - 该进包的资源不能缺席：`bundle.resources` 必须含 `docs` / `help.md` / `welcome.md` / `readme.md`（镜像了却没进 resources ＝ 白同步）
4. **文档口径同步**：`help.md`（程序目录说明 + 自定义主题一节新增指向 `docs/THEME-DESIGN-SPEC.md` 的引导）、`README.md` 与 14 份 `docs/i18n/readme-*.md` 的目录树里 `changelog.md` → `docs/`，`website/help.html` 同改（`docs/i18n` 那 14 份按语种各写一句本地化注释，保持各语言目录树结构一致）

**为什么不只补这一个文件**：漏文件的机制是「两份拷贝 + 手工挑子集」——只补一份文件，下一个新文档还会漏。镜像语义把「仓库里有什么文档」与「包里有什么文档」交给同一条规则（`docs/` 减去 `changelog/`）决定，门禁保证它不被绕过；对偶的 `check-themes.mjs` 守的正是同一类坑（`src/assets/themes/` 副本）。

**验证**：

- `node scripts/check-docs.mjs` → `docs/` 17 个文件与包内副本一致（排除 `docs/changelog/`）、根文档副本 3/3 一致、开发日志未进包 ✓
- **反向逐条验证**（每改一处跑一次，全部 exit 1 且报错点名文件）：删 `src-tauri/docs/THEME-DESIGN-SPEC.md` → 「docs/ 有 1 个文件没进包：THEME-DESIGN-SPEC.md」；改一字节 `src-tauri/docs/slideshow-style-mapping.md` → 「内容不同」；`copy changelog.md src-tauri/changelog.md` → 「开发日志不进包」；改一字节 `src-tauri/help.md` → 副本漂移；新增 `src-tauri/docs/stale.md` → 「陈旧副本」；临时删掉 resources 里的 `"docs"` → 「缺少 docs」；每次复原后回到 exit 0
- **镜像语义实跑**：故意造三种漂移（删 `THEME-DESIGN-SPEC.md` / 改过 `slideshow-style-mapping.md` / 多出 `stale.md`）后 `pwsh scripts/make-portable.ps1 -SkipZip`：日志 `同步 docs/ -> src-tauri/docs/（17 个文件，排除 changelog；删除多余 stale.md）`，随后按预期停在 exe 版本校验（0.3.4 vs 0.3.5，需重新 `npm run tauri:build`），复检 exit 0 —— 同步段确实把三种漂移都修回来了
- **既有漂移顺带修掉**：`src-tauri/readme.md` 与根 `README.md` 在主题清单两行的对齐空格上不一致（打包时会被覆盖，但仓库里两份不同）；现已同步
- `npm run build` 全链（含 `check:docs`、`tsc`、`vite build`）通过

**留的尾巴**：`src-tauri/skills/` 与 `src-tauri/keybindings.json` 也是「根副本 → 包内副本」，但没纳入本门禁 —— `keybindings.json` 应用运行时会写（开发态就可能变），不是纯镜像；`skills/` 与本次改动无关。两者都不是文档，要守得各自定规则。

### 正文列宽度：边缘拖拽手柄（源码 / 实时 / 预览共用一个全局宽度）

**需求**（用户提出）：正文列左右边缘各有一个**默认完全不可见**的调宽手柄 —— 鼠标移到边缘才浮现一条主题色短竖线（上下两端渐变透明），按住左右拖改变正文列宽度；源码 / 实时 / 预览**共用同一个值**；窗口变窄时正文仍按原有自适应逻辑收窄，不做成固定宽度。

**改法**：

1. **设置项**（`src/stores/settingsStore.ts`）：新增 `contentMaxWidth`（默认 900），导出 `CONTENT_WIDTH_MIN / MAX / DEFAULT`（400 / 1600 / 900）给手柄与迁移共用；persist 版本 12 → 13，迁移用 `clampNumber` 收敛手改 localStorage 的越界值
2. **CSS 变量**（`src/App.tsx`）：在已有的字体变量 effect 里写 `--content-max-width`，三种模式共用这一个变量
3. **消费端**（`src/components/Editor.tsx`）：`.cm-content` 的 `max-width` 改为 `var(--content-max-width, 900px)`（源码 + 实时都走 CodeMirror）；预览 `.editor-content` 用**内联** `max-width: var(...)` —— 各主题文件里有 `.editor-content.theme-x { max-width: 800px }`（特异性 0,2,0），内联样式压过它且不需要 `!important`。打印规则补 `!important`，避免内联样式让打印不再满页宽
4. **手柄**（新文件 `src/components/ContentWidthHandles.tsx`）：16px 隐形命中条 + 88px 短竖线（`linear-gradient(to bottom, transparent, var(--editor-accent), transparent)`），竖线跟随光标上下移动；拖动时锁光标 / 禁选中文字；双击复位默认；并排（split）模式不渲染

**三个绕不过去的坑**：

- **位置不能纯 CSS 算**。看着正文列是 `margin: 0 auto` 的居中列，边缘位置 = `(面板宽 − maxWidth) / 2` 就够了 —— 但 CodeMirror 的 `.cm-scroller` 是 `display: flex`，行号 gutters 占着左侧空间，`.cm-content` 只在**剩余空间**里居中，实测中心比面板中心偏右 **10.5px**（gutter 21px 的一半）；预览面板的纵向滚动条同样会带来 8px 偏移。纯 CSS 推算会整体错位，所以改成实测 `getBoundingClientRect()`：源码 / 实时 118.5px、预览 8px 两种模式都精确贴边
- **重测时机比想象中难**。写变量的 `App` 是 **useEffect（passive）**，而子组件的 `useLayoutEffect` 先跑 —— 两者之间必然差一帧；`ResizeObserver` 也是按帧回调（本次无头验证环境里干脆一次都不触发，连普通 div 改宽都不回调）。最终加了一个 `MutationObserver` 直接盯 `<html>` 的 `style` 属性：谁改了 `--content-max-width`（拖动、双击复位、设置面板、存档迁移恢复）立刻重测，不依赖帧调度
- **拖动不能每帧写 store**。`App.tsx` 用的是无 selector 的 `useSettingsStore()`（订阅全部状态），`setField` 会让整棵树重渲染，每帧一次必卡。改成拖动期直接 `style.setProperty('--content-max-width')` + 实测重算，**松开鼠标才落库**持久化。顺带一个有用的性质：写变量后立刻读 `getBoundingClientRect()` 会强制同步布局，所以线与正文列在同一帧就能跟上光标

**宽度算法**：拖动用「光标位移 × 2」而不是「光标到列中心距离」—— 正文列居中、两侧对称外扩，光标移 1px 意味着两侧各外扩 1px。用增量写法可以让被抓的那一侧边缘精确跟随光标，也避免按下时光标没完全压在边缘上造成的起始跳变。实际宽度仍是 `min(设置, 可用宽度)`，所以窄窗口下手柄会贴到面板边缘（实测：设置 1100、面板 1116 − 21px gutter ⇒ 正文 1095，右手柄 `right: 0px` 贴边）。

**验证**：

- `npx tsc --noEmit` 无输出；`npm test` → **254 passed**；`npx vite build` 通过
- **无头 Edge + CDP 真实鼠标事件驱动**（点击 / 悬浮 / 拖拽 / 双击 / 切模式全部走 `Input.dispatchMouseEvent`）：
  - 源码：拖左边缘 −60px → 900 → **1020**，两条手柄中心 318.5 / 1338.5 与 `.cm-content` 左右边完全重合；落库 `"contentMaxWidth":1020`
  - 双击复位 → 900，手柄同步回到 378.5 / 1278.5（这一条正是发现「重测差一帧」的场景，加 `MutationObserver` 后才稳定）
  - 预览：`.editor-content` 268–1368（1100），手柄中心 268 / 1368 精确重合，线色 `rgb(0, 102, 204)` 取自主题 accent，悬浮时 opacity 0 → 1
  - 并排：`.cursor-col-resize` 数量 0（手柄不渲染）
- 截图确认竖线是主题色、两端透明、贴正文列边缘且不压文字

**已知取舍**：

- **默认 900px 会让部分主题的预览宽度变化**。源码模式改动前就是 900，不变；但预览模式下十几个主题原本自带 `max-width: 800px / 700px`，统一到全局值后会跟随 900 —— 这是「三处共用一个宽度」的必然结果（没有哪个默认值能同时等于 900 和 800），代码注释里写明了
- **并排模式不显示手柄**：两列各有各的居中列，一个相对整行的手柄对不齐两处
- 导出 / 打印不受影响：导出走独立构建的 HTML，本来就在 `extraCss` 里写 `max-width: none !important`

### 正文列宽度手柄：只显示被拖一侧 + 悬浮提示（2026-10-21）

**需求**（用户提出，三条）：① 拖动某一侧时**另一侧的竖线不能露出来**；② 悬浮到边缘、竖线出现时给出「按住拖动调整宽度」的提示；③ 提示放在竖线**外侧**。

**改法**（`src/components/ContentWidthHandles.tsx`）：

1. **只显示被拖一侧**：此前两侧的竖线都由同一个「指针在附近」状态驱动，一按下去两条线一起亮。现在多一个 `dragSide: 'left' | 'right' | null` —— `pointerdown` 记下被抓的是哪一侧，拖动期间只有那一侧渲染竖线与提示，`pointerup/pointercancel` 清空
2. **提示文案进 i18n**：新增 `editor.widthHandleHint`（15 个语言词典），`npm run build` 里的 `check-i18n --strict` 通过（623 个键）
3. **提示放外侧、放不下时翻到内侧**：提示绝对定位在竖线的外侧。编辑器容器是 `overflow: hidden`，窗口窄时外侧可能只剩几十像素，直接定位会被裁成半截 —— 所以渲染后用 `offsetWidth` **实测**提示宽度，外侧空间 < 提示宽度 + 24px 就翻到内侧（`is-flipped`），两侧都不会被裁

**验证**：`npx tsc --noEmit` 无输出；`npm test` → **267 passed**（新增 `tests/exportHtml.test.ts` 13 条，见下节）；`npm run build` 通过；悬浮截图确认右侧手柄的提示在竖线外侧、文字不截断。

### 导出 PDF：对齐预览的排版，纸面统一白纸（2026-10-21）

**需求**（用户提出，分三轮追加）：这一版主线是「导出文档的格式还原」，Word 差不多了，**PDF 还没适配** —— ① PDF 必须按预览设定的**字体与字号**排版；② 逐项检查各种 Markdown 格式能否还原。③ 第一轮要求「按明暗色区分，暗色主题导出继承暗色」；实机看过导出结果后改为：**PDF 背景不好看，不要背景了** —— 亮色主题也不铺主题底色，**暗色主题同样按亮色纸面导出**；但**字体、字号、公式、图表、有序/无序列表、代码块等排版还原仍按新方案**。④ 再追加：主题在预览里有**页面背景与页面边框**的（液态玻璃 Prism、Facebook 这类「卡片式」正文），导出 PDF 时**统一去掉背景和页面边框**。

**最终效果**：PDF = **白纸 + 版心**。字体/字号/行高/列宽跟随设置里的「预览字体 / 预览字号 / 预览行高」，公式、列表、代码块、表格、脚注、图片照预览还原；暗色主题按主题自己的亮色配色导出（深色字、强调色保留色相），没有深色纸面、也没有卡片外框。

**五个根因**（第 1/2/3/5 条在前端或构建期，第 4 条在 Rust 侧）：

1. **预览排版带不走**。预览的字体 / 字号 / 行高 / 列宽是**内联**在 `.editor-content` 元素上的（`style={{fontFamily: 'var(--font-preview)', …}}`），而导出只取了 `contentEl.innerHTML` —— 内联样式不在 `innerHTML` 里。于是导出的 PDF 与 HTML 一律回落到主题 CSS 的默认字体字号，设置面板里的「预览字号」完全不起作用
2. **设置变量也带不走**。`App.tsx` 把 `--font-preview` / `--preview-font-size` / `--preview-line-height` / `--content-max-width` 写在 **`<html>` 的内联 style** 上（`document.documentElement.style.setProperty`）。导出 HTML 里没有这些变量，上面第 1 条就算搬了内联样式，`var(--preview-font-size)` 也解析不出值
3. **纸面背景两头都不对**。`extraCss` 里原本写死 `body{background:#fff}` —— 浅色主题没问题，暗色主题就变成「白底 + 亮色正文」，几乎不可读；而把背景交还给主题（第一轮的做法）又变成整页深色，纸面上并不好看。根子在于「主题暗色变量」和「白纸」本来就不兼容：要么铺满暗底，要么白底配亮字。最终方案不是换色，而是**打印时不带 `dark` 类**，让主题自己落到亮色配色上（见「改法」），同一份 CSS 既给出深色字、又给出亮色系的局部底色
4. **WebView2 `PrintToPdf` 的默认参数与预览不符**：Letter 纸张、**不打印背景色**、带页眉页脚（URL/日期）。不印背景会让代码块/表头/引用这些**局部底色**全部消失（暗色主题下这些底色原本就是深色，去掉后连文字都可能看不清）
5. **KaTeX 字体在导出窗口里 404**。`katex.min.css?inline` 里的字体是相对路径（`./KaTeX_*.woff2`），导出窗口走自定义协议 `yiziexport://`、独立 HTML 文件旁边也没有 `assets/` —— 公式退化成回退字体（分数线、根号、字距全走样）

**改法**：

- **组装逻辑抽成纯函数** `src/lib/exportHtml.ts`（`buildExportHtml`），`App.tsx` 只负责把「预览现场」读出来：正文 `innerHTML` + 正文元素的 `class`/内联 `style` + `<html>` 的内联 style + 主题/用户/KaTeX/基础 CSS + 大纲条目。好处是可单元测试（见 `tests/exportHtml.test.ts`），这类「漏搬一个输入」的缺陷在 UI 上看不出来
- **属性值转义**：内联样式里可能带引号（`--font-preview: MiSans, "Microsoft YaHei"`），拼进 `style="…"` 必须转 `&quot;`，否则属性被截断
- **打印样式**（`PRINT_CSS`）：
  - **纸面一律白底**：`html,body{background:#fff!important}`，撤掉主题底色铺满纸面的规则（第一轮曾用 `html{background-color:var(--editor-bg)}` 让整张纸跟主题，实测暗色 PDF 是一整页深色，用户否决）
  - **页面背景与页面边框统一去掉**：有些主题（液态玻璃 Prism、Facebook）把 `.editor-content` 做成卡片 —— 渐变底 + 圆角 + `box-shadow` 描边/投影。打印时对容器 `background:none` / `border:none` / `box-shadow:none` / `outline:none` / `border-radius:0`（均 `!important`，压过主题的 `.editor-content.theme-x` 特异性），纸上只剩版心文字；**局部**元素（代码块、表头、引用）不动。全量扫过 16 个内置主题，只有这两个给正文容器加了页面级背景/边框，但这条规则对**自定义主题**一样生效
  - **打印不带 `dark` 类**：`buildExportHtml` 在 `print` 时把 `themeClass` 算成 `theme-x`（去掉 `dark`）。主题文件里亮色变量是 `:root.theme-x`、暗色是 `:root.theme-x.dark`，去掉 `dark` 就**自动落到该主题自己的亮色配色**，不需要另做一套「白底等效色」换算 —— 暗色主题导出的 PDF 因此是白纸 + 深色字，代码块/表头的局部底色也是亮色系。独立 HTML 导出仍按预览带 `dark`
  - `@page{size:A4;margin:18mm}`；`print-color-adjust:exact` 保证**局部**底色（代码块、表头、引用）照实印出来
  - `.code-block-actions/.code-block-lang` 等预览悬浮控件 `display:none`（编辑辅助，不该上纸）
  - 代码块 `white-space: pre-wrap` + `overflow: visible`：纸上没有横向滚动条，不折行就会被**裁掉右半截**
  - 分页保护：标题 `break-after: avoid`，`pre/table/blockquote/figure/img/.katex-display` `break-inside: avoid`，`thead{display:table-header-group}`（长表格每页重复表头），`orphans/widows: 3`
- **Rust `PrintSettings`**（`src-tauri/src/pdf_export.rs`）：`ICoreWebView2_2::Environment()` → `ICoreWebView2Environment6::CreatePrintSettings()`，然后 `SetShouldPrintBackgrounds(true)` / `SetShouldPrintHeaderAndFooter(false)` / A4（210×297mm，单位英寸）/ 四边 18mm / `SetScaleFactor(1.0)`。纸张与页边距与 CSS `@page` 取同一组数值，谁生效都不会出现两套版心
- **KaTeX 字体构建期内联**（`vite.config.ts` 新增 `inlineKatexFonts()`）：只处理 `?inline` 的那份 CSS，把 `url(…woff2)` 换成 `data:font/woff2;base64,…`（20 个字体共 254 KB，woff/ttf 是给老浏览器的回退，不搬）。应用自身的 KaTeX 样式不受影响

**验证**：

- `npm run build` 通过，日志 `[inline-katex-fonts] 20 个 woff2 已内联`；产物 `dist/assets/index-*.js` 里 20 处 `data:font/woff2;base64,`
- Rust 重新编译通过（`Finished dev profile`），tauri dev 自动重启
- `npm test` → **267 passed**（新增 13 条导出断言：`<html>` 变量与正文内联样式落位、引号转义、打印强制白底、打印去掉 `dark` 类、页面背景/边框清零、`@page` A4/18mm、分页规则、悬浮控件隐藏、PDF 不出大纲、HTML 导出带大纲）
- **无头 Edge 打印实测**（同一份 `buildExportHtml` 输出 + 真实主题 CSS + 真实 markdown 渲染，`docx-export-test.md` 全量用例），三轮都测了：
  - 页面 `595 × 842 pt` = **A4**；浅色 / 暗色各 14 页（卡片式主题 17 页）
  - 第一轮：暗色主题**整页深色**、亮色正文（技术上成立，但用户认为纸面上不好看 → 否决）
  - 第二轮：**暗色主题导出与浅色一样是白纸**，正文为深色字、标题强调色保留原色相，代码块/表头/引用的局部底色为亮色系（`print-color-adjust:exact` 生效）；字体、字号、行高与传进去的预览设置一致
  - 第三轮补测 **液态玻璃 Prism / Facebook**（浅色 + 暗色四份）：页面纯白、正文**不再有卡片底色/描边/投影**，只剩文字；液态玻璃的渐变标题（`background-clip:text`）仍正常显示，块引用/代码块等**局部**样式保留
  - KaTeX 公式正常（积分号、分式、上下标、`f(x)=…` 多行对齐），字体已内联
  - 表格跨页时表头重复；代码块长行折行不裁切；任务列表勾选框、脚注区、引用块、行内代码/上下标/高亮、远程图片均正常
  - 浅色主题与暗色主题的排版一致，只换配色

**已知边界**：

- **代码块不折行的长行会被折行**（预览可以横向滚动）：纸面没有滚动条，折行是唯一不丢内容的选择 —— 这一点与预览「长行可横向滚动」不同，属于必然差异
- **相对路径图片**依赖预览已经把 `src` 换成 data URL（`Editor.tsx` 的本地图片解析 effect）。导出瞬间预览还没渲染完（150 ms 防抖）或图片解析失败时，PDF 里会是断图 —— 与 Word 导出同一套限制
- **mermaid 等插件内容**由插件在预览 DOM 里渲染成 SVG 后随 `innerHTML` 带出（本轮未单独做图形级验收）
- **自定义主题要按「亮/暗两套变量」的约定写**：PDF 去 `dark` 类后直接使用 `:root.theme-x` 那一套，所以深色配色必须写在 `.dark` 块里；如果把深色配色直接写在 `:root.theme-x`（没有 `.dark` 变体），白纸上就会印出原本给深色屏幕配的浅色字 —— 这与 Word 导出不同（Word 会做「白底等效色」换算，PDF 不做，只做 `dark` 有无）

## v0.3.4

> 本节为**未开发完成的备忘**，仅记录待办，发布前需整理成正式版本说明。

### 0.3.4 发布 + 在线更新实测通过（批次 4-丁，2026-10-18 实测）

**① 0.3.4 走 CI 发布，资产与清单逐项核过**

6 个资产（NSIS `setup.exe` + `.sig` + `latest.json` + 便携版 + 源码包 + dmg），**没有任何 MSI** ✓。匿名（不带 token）拉取端点、签名、安装包全部 HTTP 200 ✓；清单两个平台键都是 **tag 固定 URL**（`releases/download/v0.3.4/...`，不是 `latest/download/...`）✓；清单里的签名与 Release 上的 `.sig` **逐字一致** ✓（不一致的表现是用户端"签名校验失败"）；Release 正文 == 清单 notes == `docs/changelog/CHANGELOG-V0.3.4.md`（三者 3216 字符完全相同）✓。

**草稿不是 Latest**：CI 产出的是草稿，必须先人工 Publish，否则 `/releases/latest/download/latest.json` 一直指向上一个 Latest（4-丙里写下的这条规矩，本次由实测确认）。

**② 本机清理：MSI 0.3.3 与 NSIS 0.3.1 遗留的"双记录"**

用户用系统卸载器卸掉 MSI 0.3.3 后，剩下 HKCU 的 NSIS 0.3.1 记录 + `D:\Program Files\YiziMarkdown` 残留。清理前发现一件要命的事：那个目录的 `themes/` 里有 **36 个 css 从没随任何版本发布过**（把全历史 `src-tauri/themes` 的文件名单抽出来比对确认），它们**是用户自己的主题** —— 因为 `list_themes()` / `read_theme_css()` 读的是 `get_app_root()`（exe 所在目录），往那儿放 css 就会生效。所以流程是**先备份再删**：

- 备份 `%USERPROFILE%\Documents\yizimarkdown-0.3.1-backup\`（40 文件，逐项字节对账）+ 注册表键 `.reg` 导出
- 备份后：删键、删残留目录、删指向已消失 exe 的开始菜单快捷方式
- **保留** `%LOCALAPPDATA%\com.yizimarkdown.editor\EBWebView`（标签页自动恢复与会话设置的载体）

**③ 安装形态实测判定为 `nsis` ⇒ 自动更新放行**

判据两条同时成立：注册表卸载项的 `InstallLocation` 与运行中 exe 所在目录一致 ✓。

**④ 0.3.5-beta.1 实测：0.3.4 应用内一键更新全链路通过（用户确认"很丝滑"）**

beta 的发布方式做到**不碰 main**：提版提交放在临时分支 `beta-0.3.5`，**只推 tag** `v0.3.5-beta.1`（远端 main 全程停在 `f68a118`）；CI 构建草稿 → 人工 Publish（`prerelease: false`）→ 占住 Latest。

- 清单核对：`version=0.3.5-beta.1`、两个平台键都是 tag 固定 URL、签名与 `.sig` 逐字一致、notes 与 `CHANGELOG-V0.3.5-beta.1.md` 相同 ✓
- **产物名带预发布后缀**（`YiziMarkdown_0.3.5-beta.1_x64-setup.exe`）—— CI 里"用 glob 取实际产物名、不拼字符串"的决定，被这一版证明是必要的
- 实测链路：状态栏「有新版本」→ 更新说明（与应用内文案同源）→ 下载约 8 MB → 签名校验 → **被动模式安装**（无向导、不问目录）→ **自动重开** → 版本号变 `0.3.5-beta.1` ✓
- 更新后复核：**原地更新**（目录没变）、exe `FileVersion` 已变、**用户自加的 36 个主题全部留存**、`user.css` / `keybindings.json` **未被重写**（mtime 仍是首次安装时间；二者内容与随包资源逐字节相同，说明安装器是"按内容差异覆盖"）、EBWebView 完好（标签页与设置没丢）
- ⚠️ **新发现的隐患**：`user.css` / `keybindings.json` 是**随包资源**，一旦用户自定义过，更新时会被随包版本覆盖（本例因为没自定义过才看不出来）。列入遗留
- 收尾：删除 beta Release（`--cleanup-tag`）、删除临时分支、版本号回退 `0.3.4`；`/releases/latest` 落回 `v0.3.4` ✓

**⑤ 三条开发期经验（都不是产品缺陷，但会浪费很多时间）**

- **dev 版与安装版不能同时开**：同一个 identifier ⇒ 同一个 WebView2 配置目录，后启动的那个拿不到用户数据目录而失败（本次表现就是 dev 客户端 exit code 1）
- 安装/更新时会**关闭同名进程**（都叫 `yizimarkdown.exe`）—— dev 客户端会被安装器顺手收走，不是它崩了
- 验端点的坑：GitHub 的 Release 资产响应是 `Content-Type: application/octet-stream`，PowerShell 下 `Invoke-WebRequest` 的 `.Content` 是**字节数组**，必须先 `[Text.Encoding]::UTF8.GetString()` 解码再解析，否则会得到"版本为空"的假象（一度误判成 CDN 缓存）

### 分发改用 GitHub Releases：端点落定、CI 补上 latest.json、MSI 彻底退场（批次 4-丙，2026-10-18 实施）

**① 端点从 TOS 换成 GitHub —— 这是「发出去就改不了」的那一类配置**

`plugins.updater.endpoints` 原本是占位地址 `https://REPLACE-BUCKET.tos-cn-beijing.volces.com/updates/latest.json`，现改为：

```
https://github.com/laoduu/YiziMarkdown/releases/latest/download/latest.json
```

选 `/releases/latest/...` 而不是固定 tag：客户端**只维护一个 URL**，由下一个版本的发布自动顶替。代价是「必须把 Release **Publish** 成非草稿、非预发布」—— GitHub 的 `latest` 会跳过草稿与预发布，退回上一个 Latest。这条写进了 `release.yml` 头部注释。

`scripts/check-updater.mjs` 会挡住占位地址（`REPLACE|PLACEHOLDER|example.com|YOUR-`）与非 https，且**故意不并入 `npm run build`**（本地构建不需要真端点，天天红着的门禁会被无视），由 release.yml 在昂贵的 Rust 构建之前调用。改完实测：`✓ 在线更新配置就绪（pubkey / endpoints / installMode）`。

**② CI 缺的正是 latest.json —— 没有它，应用内更新在这台机器上永远「没有新版本」**

`release.yml` 原先只构建并上传 NSIS 安装包与 `.sig`（注释里还写着「与安装包一起上传火山 TOS 供 latest.json 引用」），但**没有任何一步生成或上传 latest.json**。补上一步，放在便携版/源码包之后 —— 即整份 Release 的**最后**：

```bash
setup=$(ls src-tauri/target/release/bundle/nsis/*-setup.exe)   # 用 glob 取实际产物名
node --experimental-transform-types scripts/make-manifest.mjs \
  --version "${GITHUB_REF_NAME#v}" \
  --notes "docs/changelog/CHANGELOG-V${GITHUB_REF_NAME#v}.md" \
  --base-url "https://github.com/${GITHUB_REPOSITORY}/releases/download/${GITHUB_REF_NAME}" \
  --artifact "windows-x86_64-nsis=${setup}" --artifact "windows-x86_64=${setup}" \
  --out .release_tmp/latest.json
gh release upload "$GITHUB_REF_NAME" .release_tmp/latest.json --clobber
```

三个要点都是踩过才知道的：**产物名用 glob 取**（版本号带 `-beta.1` 时拼字符串极易对不上）；**base-url 必须是 tag 固定 URL**，不能用 `/releases/latest/download/<file>`（否则旧版本客户端会拿到新清单、下到与自身对不上的产物）；**清单最后上传**（客户端一拿到清单就去下产物，清单先到会撞 404）。另外加了 `${setup}.sig` 存在性检查：缺签名直接 `::error::` 失败，而不是静默产出一个「永远没有更新」的版本。

**③ MSI 从 v0.3.4 起彻底不发 Release —— 核对结果：CI 规则已经改到位**

`release.yml` 的 Windows 腿已是 `--bundles nsis`，头部资产注释也写明「v0.3.4 起不再发布 MSI」，本次只把资产清单更新到最新一版（5 个＋一份 `.sig`）。本地 `npm run tauri:build` 仍会产出 MSI（`bundle.targets: "all"` 无法按平台区分），这是既知待办，不影响发布。

顺手清掉文档里「MSI 还能下载」的残留口径：`docs/changelog/CHANGELOG-V0.3.4.md`（原文一边写「MSI 请手动下载」、一边写「不再提供 MSI」，自相矛盾）、`help.md` + `src-tauri/help.md` 各两处。

**④ 页签改名后的口径清理**

「关于」→「版本与更新」之后，仓库里还有一批把该页签称作「关于」的**注释与帮助文案**：`help.md`（两处，随包进应用）、`App.tsx`、`StatusBar.tsx`（两处）、`updateStore.ts`（两处）、`settingsStore.ts`、`SettingsModal.tsx`、`check-version.mjs`、`upload-tos.mjs`。**技术日志里的历史条目一律不动** —— 那是当时决策的现场记录，改它等于篡改记录。

**⑤ 已知限制：GitHub Releases 不能给 latest.json 设响应头**

按 TOS 方案定的规矩是「清单 `Cache-Control: no-cache`、产物 `max-age=31536000, immutable`」。GitHub Release 资产由平台托管，**设不了响应头**，客户端与 CDN 可能缓存旧清单若干分钟。所以「发布 → 立刻验证」之间要留出这个窗口；真要精确控制缓存，得回到对象存储那条路（`.tos/config.json` 与 `scripts/upload-tos.mjs` 已保留可用）。

### 设置面板三处改动：更新说明不再内滚、「关于」→「版本与更新」、新增「其他产品」（批次 4-乙，2026-10-18 实施）

界面与文案为主，但过程中踩到两个真问题：**主题的卡片装饰会随 `.editor-content` 一起进设置面板**，以及**按字符串切片批量改 15 个语言文件时的行尾接缝**。

**1）更新说明的内滚动条是「主题卡片 + 内联限高」叠出来的**

说明区一直写着 `maxHeight: 200, overflowY: 'auto'`，长说明就出现**第二根滚动条**（面板本身已有一根）。去掉限高交给外层 `.settings-content-scroll` 统一滚 —— 滚动能力一点没少，只是不再「面板里滚一段、里面还套一段」。

那圈看着很重的边框也不来自我们的 CSS：默认主题把 `.editor-content.theme-x` 画成一张玻璃卡（`box-shadow: 0 0 0 1px rgba(120,152,205,0.4)` + 3 层阴影 + 18px 圆角）。说明块借这个类是为了**跟主题一致的排版**（标题/链接/列表色），于是卡片装饰也一起借来了；现在只留排版，卡片换成一根 token 淡边（`color-mix(in srgb, var(--editor-border) 50%, transparent)`）。

覆盖它的选择器必须**四层类名**：主题 CSS 注入在 `head` 末尾，亮色版 `.editor-content.theme-x` 是 (0,2,0)、暗色版 `.dark .editor-content.theme-x` 是 (0,3,0)，写一层 `.update-notes` 会被「后注入者胜」压回去；`.settings-modal-container .settings-content-scroll .update-notes.editor-content` 是 (0,4,0)，亮暗都稳。**没有用 `[class*=]`** —— `check-themes.mjs` 把属性选择器列为反模式，用了会让发布前自查（`--strict`）变红。

**2）dev 下这段说明根本不渲染，只能靠临时补丁「按出」一个更新来验收**

`getUpdateBlocker()` 在 dev 下返回 `dev`，卡片只渲染「开发版不能自动更新」，说明区永远不出现。所以加过一段标了 `TEMP-PREVIEW-STYLE` 的临时补丁：同时按掉 blocker 与「update 为空」两个条件，用 `docs/changelog/CHANGELOG-V0.3.4.md?raw` 当假说明。它不联网、点「立即更新」也不动文件（store 里的 `update` 仍是 null）。**用户看过样式后已删除**（`grep TEMP-PREVIEW-STYLE` 为空），正式包不带它。

**3）批量补 15 种语言时，切片插入点带出了 `\r\r\n` 与裸 `\n`**

「其他产品」要 15 个语言文件各加 7 个键（`settings.products`、5 个产品简介、`settings.authorHome`），并把 `settings.about` 的值改成「版本与更新」。手改 15 个文件必漏，所以写一次性脚本按**命名空间收尾行**定位插入。

插入点实现踩了行尾：切片 `seg` 本身带着上一行结尾的 `\r`，我又补了一个 `\r\n` → 接缝成了 `\r\r\n`；收尾处只补 `\n` → 成了裸 LF。`git diff` 因此显示每文件 1279 行变动，看着像把整份字典重排了一遍。**教训：按字符串切片插入，先想清楚切片端点有没有吃掉 `\r`。** 修好后 `\r\n` 接 `\r\n`，`git diff --ignore-cr-at-eol` 回到每文件 42 行新增（本次 7 行），各语言只剩 1 处**既有**裸 LF（`core.autocrlf=true` 会在提交时归一，仓库内容不受影响）。

**4）「其他产品」的数据来源与打包**

清单/图标/官网全部取自作者自己维护的 YiziVoice 仓库（`src/components/hub/AboutPanel.tsx` 的 `PRODUCTS` + 该仓库 `public/*.png`）：YiziVoice、YiziShare、YiziStudio、一路狂标、荔书，外加作者主页 `https://www.1ziai.com/`（YiziMarkdown 自己**不在**列表里）。5 个图标拷进 `src/assets/products/` 一起打包（约 150KB），不引外链、不在运行时下载，离线可见；卡片右侧标出域名，点之前就知道会跳到哪。

名字与官网属于品牌信息**不翻译**，只有简介走 i18n（15 种语言齐全，`check-i18n --strict` 0 缺失、461 静态键全部有定义）。门禁：`tsc --noEmit` 0、`check-i18n --strict` 0、`check-themes` 0 失败、`check-tauri-args` 18/18；dev 里已逐屏核对（页签名、5 个图标、域名、作者主页）。

**用户面向的版本说明同步改了两处**：`docs/changelog/CHANGELOG-V0.3.4.md` 里「关于」的引用改为「版本与更新」（该文件同时是 GitHub Release 正文与应用内更新说明），并新增「设置：其他产品」小节。

**5）作者主页的头像是下载后打包的，不是外链**

`https://www.1ziai.com/media/logo/logo-235c7fcd.svg`（935×1215 竖版插画、573 条 path、115KB）下载进 `src/assets/products/1ziai.svg`。核对过里面**没有** `<image>` / `xlink:href` / `url()` / `<script>` / 外链字体 → 在 `<img>` 里能独立渲染，不需要网络。图标位用 `object-fit: contain` + 一层主题底色（`--editor-hover`），竖版放进 36px 方块里显示为约 23×30，不会裁掉头部。构建产物已确认：`dist/assets/1ziai-*.svg`，115370 字节。

**验证方式的一个更正**：这一轮本想用合成鼠标点击去点开设置面板，实测**点不动** —— 连点宽按钮「设置」齿轮和左侧「文件」页签都毫无反应，说明当前会话注入的鼠标事件到不了应用窗口（之前几次「点开了」其实是用户自己在点）。顺带发现截图脚本拿窗口矩形原点当客户区原点，而 Tauri 无边框窗口的窗口矩形含约 8px 的 DWM 隐形边框，真实客户区原点要用 `ClientToScreen(0,0)`（实测偏 +8,+1）；脚本已改。后续实机验证（更新按钮）由用户手点，不依赖合成输入。

**收尾（用户已逐屏确认）**：状态栏那条提示的 tooltip（`statusbar.about`）**按用户决定保持「关于 YiziMarkdown」不变**，本次只改页签名；「其他产品」页的成品外观（5 个产品图标 + 作者主页 + 域名行）也确认通过 —— 作者主页最终用的是站点自己的 logo（`media/logo/logo-235c7fcd.svg`，下载后打包），不是占位图标。

### 发版管线打通：npm↔Rust 版本错配、签名环境的两个坑（批次 4-甲，2026-10-18 实施）

TOS 桶还没到手，但**发版链路上能先撞的坑都可以先撞一遍**：这轮把「构建 → 签名 → 上传脚本」逐段验到可复现，撞出来的两个问题都属于**本地门禁全绿、只有真正打包才现形**的类型。

**坑 1：npm 侧与 Rust 侧的 Tauri 版本已经飘开，`tauri build` 第一步就退出（在已提交状态里就已存在）**

```
Found version mismatched Tauri packages.
  tauri (v2.11.2) : @tauri-apps/api (v2.12.4)
  tauri-plugin-updater (v2.12.0) : @tauri-apps/plugin-updater (v2.14.0)
```

`package.json` 里写的是 `"^2"` 这类范围 —— 一次普通 `npm install` 就把 JS 侧抬到 2.14，而 Rust 侧由 `Cargo.lock` 钉在 2.12；CLI 要求两侧 major.minor 一致，于是**打包直接失败**。`npm run build`（tsc / i18n / themes 全是前端检查）完全看不出来，CI 的 `release.yml` 同样会炸。

- 处理：npm 侧改为**精确版本**并降到与 Rust 同 major.minor（`@tauri-apps/api` 2.11.1 / `@tauri-apps/plugin-updater` 2.12.0 / `@tauri-apps/cli` 2.11.2）。方向选「降 npm」而不是「升 Rust」：Rust 这套是路由 B 实测过的行为，升它会换进一段没人验过的更新器代码。
- 防守：新增 `scripts/check-tauri-versions.mjs`（读 `Cargo.lock` + `package-lock.json`，复刻 CLI 的判定规则、**只比 major.minor**），接进 `npm run build` 的链尾；另给一个 `npm run check:tauri-versions`。

**坑 2：签名要的是「私钥内容」不是路径；空口令也必须显式给**

- bundler 只认 `TAURI_SIGNING_PRIVATE_KEY`（**内容**）。`TAURI_SIGNING_PRIVATE_KEY_PATH` 只对 `tauri signer` 子命令有效；只给 PATH 时打包**成功**，只在最后报 `A public key has been found, but no private key`，产物**没有 `.sig`** —— 而没带 `.sig` 的包传上去，客户端会永远「查不到更新」。
- 私钥本身无口令，但 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 不给时 CLI 会走**交互式口令询问**（本地实测卡住 180s）。CI 没有 TTY，同理 = 不报错的等待 ⇒ `release.yml` 补 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ""`，并改掉原来「绝不能设」那句注释。
- 验证：`Finished 1 updater signature at: YiziMarkdown_0.3.4_x64-setup.exe.sig`（exe 8,221,230 字节 / sig 424 字节），exit=0。

**签名自检：唯一「错了就不可远程修复」的一环，做进上传脚本**

`tauri signer` 只有 sign / generate、**没有 verify**，所以 `upload-tos.mjs` 自己用 `tauri.conf.json` 里烧进去的 pubkey 验本次产物的 `.sig`。格式要点：两侧都是「文本文件的 base64」（外层解一次取文本、取第 2 行再解一次取二进制）；rsign 用 `ED` = 对消息的 **BLAKE2b-512 预哈希**做 ed25519（`Ed` 才是直接签消息），两种都试。实测：真 8.2MB 产物通过；把第 5000 字节改掉立刻被拒并 exit=1（自检有没有牙也验了）。

**`scripts/upload-tos.mjs` + `.tos/config.json`（桶分发端）**

`.tos/` 已进 `.gitignore`（里面放 AK/SK，绝不入库）。脚本的几个决定：

| 做法 | 为什么 |
|---|---|
| 产物先传、`latest.json` **最后**传，且 `Cache-Control: no-cache` | 顺序反了、或清单被 CDN 缓存住 ⇒ 客户端抱着旧清单一直「已是最新」，**且无法远程修复** |
| 产物名带版本 ⇒ `max-age=31536000, immutable` | 同版本产物永不变，吃满缓存 |
| 对象打 `public-read`，传完用**匿名** HEAD/GET 复验（长度 / `version` / 平台键） | updater 是匿名拉取；「桶不给公共读」的表现正是「永远查不到更新」，本地怎么试都正常 |
| 默认拒绝覆盖同版本产物（`forbidOverwrite`） | 防手抖重发同一版 |
| `npm run tos:endpoint` 打印端点 | 端点要写进 `tauri.conf.json` 且**发出去就改不了**，让它只从配置派生一次 |

**顺带查证（读源码与产物，不靠印象）**

- 生成的 `installer.nsi` 里有 `MULTIUSER_INSTALLMODE_FUNCTION RestorePreviousInstallLocation`，被动模式跳过目录选择页 ⇒ 更新**落在原目录**；模板还写明 *"In update mode, always proceeds without uninstalling"* ⇒ 不会出现第二份、也不会卸载重装。
- 构建日志有 `Patching … with bundle type information: nsis` ⇒ 清单里 `windows-x86_64-nsis` 键**一定命中**（双键只是保险）。
- Rust 侧 `base64::engine::general_purpose::STANDARD.decode()` **不 trim** —— 签名串带 `\n` 会把正确签名判成失败；而 `updateManifest.ts` 是 `signature: artifact.signature.trim()`（且拒空）⇒ `make:manifest` 与上传脚本都安全。
- `capabilities/default.json` 含 `updater:default`，且没有 dev 专用 capability ⇒ 发布版权限与开发版一致。
- 插件 2.12.0 的 `restart_after_install` **默认 true**（`updater.rs:197`）⇒「装完自动重开」不靠我们实现。

**仍未完成（等桶）**：端点写进 `tauri.conf.json` → `check:updater` 过 → 构建**真端点**的 0.3.4（占位端点那份冒烟产物已删，避免误装）→ 0.3.5-beta.1 入桶 → 真机点「立即更新」实测。

### 本地缓存的「自救出口」：状态栏 ⚠ 可点开清理（2026-10-18 实施）

批次 3-乙把配额满从「静默丢数据」变成了「报警」，但**只报警不给出口**等于只做了一半：普通用户没有开发者工具，撞上配额满只能看着 ⚠ 干着急（本轮用户就是这样撞上的，靠手工删 localStorage 键才恢复）。本批次补上出口。

**交互**：状态栏那个红色 ⚠ 变成按钮 → 打开「清理本地缓存」弹窗（`Dialog`），里面有当前占用（`{chars}` 字符 / 上限约 `{limit}`）与两个动作：

| 动作 | 做什么 | 为什么安全/危险 |
|---|---|---|
| 清理已保存文件的缓存 | 删掉「磁盘上已有权威副本」标签页的正文键 | 文件本身不受影响；未保存的正文（唯一副本）**一个不动** |
| 清空全部缓存 | 清单 + 全部正文键一起删 | 未保存内容的本地副本会消失 ⇒ 二次确认（复用 `common.confirm`/`common.cancel`） |

**存储层新增三个方法**（挂在 `createEditorStorage()` 返回的**同一个实例**上，`EditorStorage` 接口）：

- `usage()`：`measureStorage()` 统计整个来源的键数/字符数（把 `describeStorageUse` 的统计逻辑抽成数值版，诊断日志与弹窗共用一份口径）。**注意统计的是整个 localStorage**：别的键（如测试残留的 `filler`）同样吃配额，弹窗只清理本应用的键，所以文案说的是「本地存储已用」而非「应用缓存」。
- `dropRecoverableContent()`：只清 `isRecoverableFromDisk()` 的正文键。
- `clearAll()`：清清单 + 全部正文键（`known` 一并清空 ⇒ 下一次写入按新策略重建，未保存的正文会重新落盘）。

**三个必须记住的坑**：

1. **清完必须进入降级（`degraded = true`）**，否则下一次按键立刻把空间填回去：`planEditorStorage` 对「`known` 里没有的正文」判定为「正文变了」而重写，用户会觉得「清理没用」。这是本批次最容易漏的一条，已单测覆盖。
2. **清单里不认识的正文键一律不动**。清单写入失败时会留下这种「看起来像孤儿」的键，而它可能正是一篇未保存内容的唯一副本 —— 宁可少清一个键，也不能误删救不回来的正文。真正的孤儿键由写入路径自己回收（`planEditorStorage` 的 `deletes`）。
3. **`useEditorStore` 里的存储层实例必须是模块级单例**（`export const editorStorage = createEditorStorage()`）。它内部记着「磁盘上已有哪些正文键」（`known`）与 `degraded`；界面若另建一个实例去删键，这个内存映射就成了「清单说在、键已不在」的假象。为此把原来内联在 `persist({ storage: … })` 里的一次性调用提了出来。

**清理成功后**：撤掉状态栏常驻警示，并调用新增的 `resetEditorStorageWarning()` 复位「每级只报一次」—— 不复位的话，用户清理完再撞上配额满就永远收不到提示了。**一个键都没删掉时保留警示**（占用来自本应用之外的数据，问题还在，提示不该消失）。`resetEditorStorageWarning()` 与单测用的 `resetEditorStorageWarningsForTests()` 的区别是前者**保留订阅者**。

**界面**：`StatusBar` 的 ⚠ 由 `<div>` 改为 `<button>`（复用 `.statusbar-item`），悬停提示追加「清理本地缓存」；`App.tsx` 持有弹窗状态（`usage` / `reason` 在打开时捕获 —— 清理成功后状态栏文案会被撤掉，弹窗里仍要能说明来由 / `result` / `confirmingAll`）。i18n 新增 8 个键 × 15 语言（`app.storageCleanup*` / `app.storageUsage`）。

### 在线更新界面：状态栏提示 + 「关于」卡片（批次 3-甲，2026-10-18 实施）

**分层**（判断逻辑一律不进组件，组件只画）：

| 文件 | 职责 |
|---|---|
| `lib/update.ts` | 纯判断：版本比较、要不要提示、进度比例、体积格式化。有单测（`tests/update.test.ts`） |
| `lib/updateClient.ts` | 薄胶水：环境 / 安装形态探测、检查、下载安装。直接调插件与后端命令，不测 |
| `stores/updateStore.ts` | 状态机：`idle / checking / latest / available / skipped / downloading / installed / error` |
| `StatusBar.tsx` / `SettingsModal.tsx` | 状态栏一行提示；「关于」里的更新卡片 |

**环境闸门收在一处**（`getUpdateBlocker`）—— 散在界面里迟早出现「这个入口拦住了、那个没拦住」，
后果是把 MSI 用户装出**第二份程序**。六种「不能自动更新」的原因，任何一步拿不到答案都按保守处理：

- `dev`（开发模式：热更新的是源码，装包没有意义）、`not-tauri`
- `not-windows`（清单里没有 darwin 键，macOS 走 dmg 手动更新）
- `msi`（NSIS 安装包会装出第二份 ⇒ 给出「手动安装新版」的引导）
- `portable`（没有安装位置，覆盖不了自己）
- `unknown`（探测不出安装形态 ⇒ 宁可不更新）

探测链：`import.meta.env.DEV` → `__TAURI_INTERNALS__.invoke` → `get_platform` → `get_install_kind`（注册表）。
界面按探测结果换文案（`settings.updateBlocker*` 五条，映射表而非拼字符串 —— 拼的键漏一个就会把
`settings.updateBlockerXxx` 直接显示给用户）。

**打扰策略**：自动检查的失败与「已是最新」**全部静默**，只有「有新版本且没被跳过」才留下痕迹 ——
状态栏版本号右侧一行提示，点击打开「关于」（安装动作不在状态栏里做）。手动检查失败把原因留在卡片上
并可重试。启动检查延迟 3 秒，错开恢复标签页 / 加载主题 / 插件；若用户在这 3 秒内已打开「关于」
（卡片挂载时会查一次），启动检查直接跳过，不重复问网络。

**实现中发现并修掉的真问题**：`Update` 在 Rust 侧是资源，必须 `close()`。最初 `skip()` 里顺手把它
释放了 ⇒ 用户「跳过此版本」后再点「立即更新」只会拿到 `installUpdate: 没有待安装的更新`。
改为：只在 `checkForUpdate()` 开始时释放**上一次**的（反复检查不累积资源），跳过**不**释放
（用户随时可能改主意）。

**安装前清自动保存（上一轮定的口径，这里落地）**：给自动保存 effect 的依赖加上
`updateBusy`（下载 / 安装中）并在开头 `return` —— React 在依赖变化时先跑清理函数，
待执行的 `autoSaveTimerRef` 自然被清掉，不需要让更新模块反向去够 `App.tsx` 的 ref。
手动 `Ctrl+S` 仍然允许（明确意图；且安装器替换的是程序文件，不碰用户文档）。

**「装完谁把应用拉起来」查证过**（不是猜的）：读 `tauri-plugin-updater-2.12.0` 的 Rust 源码与
JS 类型定义 —— `downloadAndInstall(options)` 的 `restartAfterInstall` **默认为 true**，
为真时安装器参数里才会带 `nsis_restart_after_install_args()`；也就是说**安装器自己会把应用重新拉起**，
不需要我们做「重启」按钮。我们仍**显式传** `restartAfterInstall: true`（不依赖默认值，
将来插件改默认值时行为不会悄悄变），文案也从「装完请重新打开」改成「会自动关闭并重新打开」。

**两个界面细节**：① 总大小未知时不画假的进度条（只显示「已下载 X」），停着不动的 0% 只会让人以为卡死；
② 更新说明直接用 `renderMarkdown()` 渲染 `docs/changelog/CHANGELOG-V*.md`，与 GitHub Release 同源。

**上一轮留下的开放问题就此结案**（持久化降级到 `lost` 时，更新提示要不要更硬）：**不加拦截、不加摩擦，
只把文案改诚实**。卡片原来那句「编辑内容已实时保存」在 `lost` 状态是**假的**，改为按
`getLastEditorStorageWarning()` 的等级切换成「安装前请先按 Ctrl+S」。理由：① 该状态的常驻警示就在
状态栏上、离更新提示一行远，toast 也明确要求 Ctrl+S；② 硬退出与正常关窗在数据上等价（上一轮已证），
拦一道保护不了任何东西；③ 安装过程只动程序文件 —— 真正会丢内容的动作是「关掉应用」，那条路已经警示过了。

**i18n 两个坑**（都是本次踩到的）：① `scripts/check-i18n.mjs` 的 `parseDict` 只认**两层**
（命名空间缩进 2 空格 + 键缩进 4 空格），写成嵌套对象（`settings.update.title`）会让所有键报成
「用到但未定义」；本项目约定是**扁平点号键**（`settings.updateTitle`）。② `t(cond ? 'a' : 'b')`
里**两个键都不会被识别**（正则只匹配 `t('字面量')`），会落进 `--unused` 的「死键」名单 ——
写成 `cond ? t('a') : t('b')` 才看得见。

**门禁与文档**：新增 23 个键 × 15 语言（含五条 blocker 文案与 `statusbar.updateAvailable`），
用一次性脚本插入、未入库。`check-i18n --strict` 静态 450 / 动态 26、0 缺失；
`tsc` 干净；`npm test` 230 通过 / 0 失败；`npm run build` 通过。
`docs/changelog/CHANGELOG-V0.3.4.md` 补「在线更新」小节（用户向，含「0.3.4 是第一个带在线更新的版本、
一键更新从 0.3.5 起生效」这句必须说清的话）；`help.md` 补「通用设置 → 在线更新」与一条 FAQ，
**两份副本（根目录与 `src-tauri/`）已同步为 byte-identical**（`make-portable.ps1` 的头注释写明
打包读的是 `src-tauri/` 那份，手动同步极易漏）。

**仍未完成**：批次 4（TOS 桶 + `latest.json` 上传）。`tauri.conf.json` 的 `endpoints` 还是占位，
`npm run check:updater` 会因此失败 —— 该检查只在 `release.yml` 的 test 里跑，不进 `npm run build`，
所以本地门禁全绿而发版会被拦住，这正是设计意图。

### 本地假清单实测：三处修正（2026-10-18 实施）

**为什么值得单独记一笔**：TOS 桶还没到手，但更新的**全部软件路径**（除「装成功」那一步）都能在本地验完 ——
只靠 `make:manifest` 造的假清单 + 一个本地 http 服务。这一步最大的价值不是「确认能用」，而是**把只在真实运行时
才会暴露的问题逼出来**：下面三条在开发模式下都属于「看起来没问题」。

**测法**：`.release_tmp/latest.json`（版本谎报 0.3.5、签名是假的、`windows-x86_64-nsis` 与
`windows-x86_64` 两个键都给）由 `npm run make:manifest` 生成，临时 node 静态服务（带请求日志）监听
`127.0.0.1:8899`；开发模式临时放行环境闸门（`getUpdateBlocker` 的 dev 分支改为 `return null`）
+ `tauri.conf.json` 的 `endpoints` 指向本地。**debug 构建对 `http://` 只告警不拦**
（`tauri-plugin-updater` 的 `validate_endpoints` 只在 `#[cfg(not(debug_assertions))]` 下报错），
所以不需要 `dangerousInsecureTransportProtocol`。两处临时改动测完即还原（`endpoints` 回到占位）。

| # | 现象 | 根因 | 处理 |
|---|---|---|---|
| 1 | 「关于」卡片明明写着「发现新版本 v0.3.5」，状态栏那行提示**完全不显示** | 提示用 `--editor-accent` 当文字色，而**16 个主题里 11 个的 `--statusbar-bg` 与 `--editor-accent` 是同一个颜色**（实测 `liquidglass-prism` 两边都是 `#2563eb`）⇒ 同色写同色底，等于隐形 | `StatusBar.tsx` 新增 `chipStyle()`：状态栏芯片的**文字一律用 `--statusbar-text`**（主题保证它与底色有对比），强调改用 `color-mix` 出来的半透明底衬。⚠ 缓存警示同款修法（`--danger` 撞底色的风险同理：`lychee` 的状态栏底色本来就是红的） |
| 2 | 点「立即更新」下载/校验失败后，卡片写「**检查更新**失败」 | 检查失败与下载安装失败共用 `status: 'error'`，卡片分不清阶段 —— 用户会以为是自己网络的问题，跑去重试检查 | 状态机加 `errorPhase: 'check' \| 'install'`：查不到 →「检查更新失败」+「检查更新」；装不上 →「更新失败」+「重试」（更新信息还在，原地重装即可）。i18n 加 2 键 × 15 语言 |
| 3 | 安装形态探测在「双记录」机器上会误判成 `nsis` | 先判 NSIS、后判 MSI，而同一台机器可能**同时**留着旧 NSIS 卸载项与后来 MSI 覆盖装的卸载项，两者 `InstallLocation` 指向同一目录（开发机实测：HKLM 是 MSI 0.3.3、HKCU 是 NSIS 0.3.1 遗留）⇒ 双记录时先判 NSIS 就会让 MSI 用户被装出第二份 | `detect_windows_install_kind()` **改为一律先判 MSI**。反向误判（真 NSIS 被判成 `msi`）只是少提示一次更新、要求手动安装，代价比装出第二份小得多 |

**顺带验到的行为**（请求日志 + 逐屏截图，不靠印象）：

- 启动后 **3 秒**才请求清单（`STARTUP_UPDATE_DELAY_MS` 生效）；打开「关于」**不重复请求**（`status !== 'idle'` 直接跳过）。
- 点状态栏提示 → 打开「偏好设置 → 关于」；点「跳过此版本」→ 状态栏提示消失、卡片显示「已跳过 v0.3.5」，整页重载后仍然如此。
- 「启动时自动检查更新」关掉后重载 → 日志**没有任何清单请求**；重新打开后重载 → 3 秒后恢复请求（对照组）。
- 假签名的 8MB 产物**下载完成后卡在校验阶段** ⇒ 安装器没有被执行（顺带证明「先验签、后安装」这个安全前提）。

**没验到的**：装成功 + 自动重启那一段 —— 要真签名产物并真装一份，按路线 C 留到批次 4 之后。
**副作用已清**：测试期间被记下的「已跳过 v0.3.5」已复位（否则 0.3.5 真发布时不会提示）。

### 既定分工：`changelog.md` 记过程，`docs/changelog/` 记结果（2026-10-18 定）

> 原「发布流水线产出的正文需手工替换」（2026-10-09 记）由本次分工**消解**：
> 采下面第 2 案，`docs/changelog/CHANGELOG-V*.md` 自身改为用户向简短定位。

**两份 changelog 读者不同，不要互相替代：**

| 文件 | 读者 | 内容 |
|---|---|---|
| `changelog.md`（根） | 开发者 / agent | **完整技术记录**：根因、方案取舍、被否的方案与原因、实现细节、测试与门禁数据、踩过的坑 —— 为下一个改动的人服务 |
| `docs/changelog/CHANGELOG-V<ver>.md` | **用户** | **简短用户向**：只讲用户能感知的变化，按 新增功能 / 优化 / 修复 三个维度罗列，弱化技术表述 |

- **风格基准**：GitHub Release 正文 / tag 说明的写法 —— 一句话一条，简短直白；
  不写根因、不写实现、不出现内部文件与函数名。**自查标准：用户看完能否知道
  「这个版本让我多做了什么 / 少受了什么罪」**
- **同一份文件两处复用**（这正是它必须用户向的原因）：
  1. `.github/workflows/release.yml` → GitHub Release 正文（**不再需要手工替换**）
  2. `scripts/make-manifest.mjs --notes` → 写进 `latest.json` 的 `notes`，
     **直接显示在应用内更新弹窗**（v0.3.4 起首次生效）
- **命名沿用现有**：`docs/changelog/CHANGELOG-V<ver>.md`（大写 `CHANGELOG` + `V`）——
  上述两个消费点都按此路径拼字符串，改名要同时改两处（Linux CI 区分大小写，别只改本地）
- **维度取舍**：三个维度按需出现，没有内容的直接不写；若整版都是用户无感的内部重构，
  就写一句「本版以内部改进为主，界面无变化」
- **迁移状态**：
  - `V0.1.7 ~ V0.3.3` 保持现状（**技术版**），**不做回填**。2026-10-18 实测核查推翻了
    「精简它们很安全」这个初始判断：逐版本比对行数后发现**8 个版本的 `docs/changelog/`
    比根 `changelog.md` 的对应小节还长**（0.2.3 差 103 行 / 0.3.0 差 68 行 / 0.3.1 差 60 行 /
    0.2.1 与 0.2.4 各差 23 行 / 0.3.3 差 18 行 / 0.1.10 差 4 行 / 0.1.9 差 1 行）。
    内容是同一版本的两种写法：根里把「踩坑记录」压缩成一句话一条，这些文件里则展开成
    `现象 / 根因 / 解决方案 / 教训` —— **事实根里有，展开的细节只在这些文件里**
  - 而它们的**唯一消费者是按 tag 发布的那个版本**（`release.yml` 读 `CHANGELOG-V${ver}.md`、
    `make-manifest.mjs` 读 `--notes`），历史文件**没有任何自动化读取者**。
    回填只有「目录口径统一」一个收益，却要付出真实的细节损失 —— 不划算，故不做
  - 用户向正文**已在 GitHub Release 上**长期可查（那也是用户实际读到的位置）；
    另注 `v0.1.10` **没有对应的 GitHub Release**（tag 列表从 v0.1.9 跳到 v0.2.1），无从回填
  - **`V0.3.4` 起按新标准写**。它又是第一个带在线更新的版本，
    这份文件会**首次出现在应用内更新弹窗里**，用户向定位必须贯彻

### 在线更新（方案定稿）+ 废弃 MSI 线（2026-10-18）

**① 方案定稿**

- **形态**：Tauri 官方 `tauri-plugin-updater` + 火山 TOS 上的静态 `latest.json`；整包下载
  （Windows NSIS 实测 7.6MB）→ 签名校验 → 一键静默安装 → 自动重启
- **「逐文件增量」被否**：前端 8.5MB 被编进 20.8MB 的 exe，UI/逻辑任何改动都会改变 exe；
  exe 同级的散资源（themes/templates/skills/docs 等）总共只有 ~0.8MB，且本来就在安装包内。
  逐文件增量省不下东西；真正能压下载量的只有二进制差分，而它**会破坏 macOS 的 app 签名** ——
  高风险低收益，不做
- **覆盖范围**：只做 **Windows NSIS 安装版**。便携版与安装版用的是同一个 exe，
  且便携版无法走官方 updater ⇒ 便携版用户在界面侧被识别（注册表卸载项）后**静默不检查**，
  并在「检查更新」处给出「便携版请手动下载新版」的诚实说明
- **更新说明**：复用 `docs/changelog/CHANGELOG-V*.md`，由 `scripts/make-manifest.mjs` 写进 `notes`
- **平台键两个都给**：`windows-x86_64-nsis` 与 `windows-x86_64` 指向同一个安装包。
  updater 按 `{os}-{arch}-{installer}` → `{os}-{arch}` 查找，而 installer 来自**编译期烙进 exe 的
  bundle_type**；便携版与安装版同源，这个值是否可靠不能确定，所以两个键都写、不赌它
- **⚠️ 发布顺序**：已发布版本是 **0.3.3**，0.3.4 尚未发布 ⇒ **0.3.4 就是第一个带 updater 的版本**
  （当前工作版顺势带上即可）；用户手动装过 0.3.4 之后，**0.3.5 起才真正自动更新**。
  在 0.3.4 之前的版本里补 updater 是无效的——它们已经发出去了
- **签名密钥**：`tauri signer generate` 生成；公钥进 `tauri.conf.json`、私钥进 CI secret
  **并离线备份**。私钥丢失 = 已安装用户**永久**无法更新，只能手动重装

**② 废弃 MSI 线**（Windows 用户只需要一种安装包，MSI 一直多余；为在线更新也只留 NSIS 一条路）

- `.github/workflows/release.yml`：`--bundles nsis,msi` → `--bundles nsis`，资产注释 5 个 → 4 个
- README（根 `README.md` + `src-tauri/readme.md` + 14 语言 × 2 份副本，共 30 个文件）的
  「构建产物」列表删掉 MSI 一行
- **待办**：本地 `npm run tauri:build` 仍会产出 MSI —— `bundle.targets: "all"` 无法按平台区分，
  动它会连带 macOS 的 dmg。要一并停掉需新增 `tauri.windows.conf.json` 写
  `{"bundle":{"targets":["nsis"]}}`，并同步上述 30 个文档。本次「谨慎起见」只动了 CI

**③ 批次 1 已落地**（不依赖密钥的部分）

- **`scripts/check-version.mjs`**：package.json / tauri.conf.json / Cargo.toml 三处版本号一致性门禁，
  已接进 `npm run build`。不查的后果非常隐蔽 —— 界面显示的版本读 Cargo.toml，
  而 updater 比较版本读 tauri.conf.json，不一致就会出现「提示有新版，更新完版本号却没变」
- `src/lib/update.ts` + `tests/update.test.ts`：版本比较（含预发布与 v 前缀）、是否提示、
  跳过指定版本、下载进度（总大小未知返回 null，界面画不确定态而不是假装 0%）、大小格式化
- `src/lib/updateManifest.ts` + `tests/updateManifest.test.ts`：`latest.json` 构造与校验
  （版本号去 v、平台键去重、签名/地址非空 —— 宁可构建期报错，也不要发出一份客户端读不懂的清单）
- `scripts/make-manifest.mjs`：读 `.sig` 内容（不是路径）+ 更新说明 → 生成 `latest.json`
  （`npm run make:manifest`；签名缺失、产物缺失、版本号与 tauri.conf.json 不一致都会明确提示）
- 单测 184 → 210

**④ 批次 2 已落地：插件与配置接入**（2026-10-18 实施）

- `src-tauri/Cargo.toml` 加 `tauri-plugin-updater`；`main.rs` 注册
  `tauri_plugin_updater::Builder::new().build()`
- `tauri.conf.json` 的 `plugins.updater`：真实 pubkey + `endpoints`（**暂为占位地址，待 TOS 桶地址**）
  + `windows.installMode: "passive"`；`capabilities/default.json` 加 `updater:default`
- ⚠️ **pubkey 的格式是个坑**：`tauri signer generate` 产出的 `.pub` 文件内容**本身就是 base64**
  （单行 152 字节、无尾换行）。插件侧是「base64 解码 → minisign 公钥文本 → `PublicKey::decode`」，
  所以配置里要填的是**文件内容原样**，绝不能再 base64 一次 —— 双重编码解出来不是 minisign 文本，
  而公钥会被编进 exe，发出去就改不了
- ⚠️ **`pubkey` 在插件配置里是必需字段**（`Config` 的 `pubkey: String` 没有 `#[serde(default)]`）：
  一旦注册该插件而配置里没有 pubkey，应用会**启动失败**。所以「注册插件」与「填 pubkey」必须同批完成
- **不做 `tauri-plugin-process`**（推翻原计划）：`updater.rs::updater_parameters()` 给 NSIS 传的是
  `/P /UPDATE /R /ARGS …`（`restart_after_install` 默认 true），**装完安装器自己会重启应用**，
  前端不需要调 `relaunch()`。少一个依赖、少一条权限
- ⚠️ **`on_before_exit` 不能当「未保存内容」守卫**（推翻原计划）：类型是 `Arc<dyn Fn()>`，
  **不能取消安装**；而且插件的 `updater_builder()` 已用 `cleanup_before_exit()` 占了它，
  `UpdaterBuilder::on_before_exit` 是 **replace** 语义，用了还会顶掉 Tauri 自己的清理。
  守卫必须放在**前端**、且在调用安装之前。另注意 Windows 上安装走 `std::process::exit(0)`，
  没有任何优雅退出
- **`createUpdaterArtifacts` 只在发版时打开**：新增 `src-tauri/tauri.updater.conf.json`，
  CI 用 `--config src-tauri/tauri.updater.conf.json` 合并。若写进 `tauri.conf.json`，构建会强制要求
  签名私钥，连带把本地 `npm run tauri:build` 也卡死（已实测 `--config` 同时支持内联 JSON 与文件）
- **新命令 `get_install_kind`**（取代原计划的布尔 `is_installed_build`）：返回
  `nsis` / `msi` / `portable`。判据是「注册表里有卸载项 **且当前 exe 确实跑在那个安装目录里**」——
  实机核查发现本机同时存在 **HKCU 的 NSIS 0.3.1** 与 **HKLM 的 MSI 0.3.3**，只认 HKCU 一把键会判错
- ⚠️ **MSI 安装版必须单独识别**（原计划只区分「安装版 / 便携版」）：NSIS 安装包按用户级装到
  `%LOCALAPPDATA%`，而 MSI 的 `InstallLocation` 是 `D:\Program Files\…`；若对 MSI 版放行，
  用户会被**装成第二份**而不是被更新
- ✅ **但 NSIS 安装器自己会处理旧 MSI**（读 Tauri 的 `installer.nsi` 模板确认）：安装器枚举
  `HKLM\…\Uninstall`，按 `DisplayName` + `Publisher`（实机值 = `YiziMarkdown` + `yizimarkdown`，正好命中）
  找到 WiX 安装项、且 `UninstallString` 含 `msiexec` 时，**先卸载旧 MSI 再装**（模板 L190–215）。
  所以**不需要**让老用户先手动卸载；界面与发行说明可以照实写「安装时会自动卸载旧版」
- **安装目录**：NSIS 默认按 `currentUser` 装到 `%LOCALAPPDATA%\YiziMarkdown`，但会
  `RestorePreviousInstallLocation` 复用旧的 NSIS 安装目录（模板 L509–528）。只有「此前只装过 MSI」
  的机器会落到 `%LOCALAPPDATA%`，属正常迁移
- **`scripts/check-updater.mjs`**：发版前门禁，校验 pubkey（解 base64 后必须是两行 minisign 公钥、
  第二行 56 字符）、endpoints（非占位、https）、installMode。**故意不并进 `npm run build`**
  —— 本地构建不需要真实 endpoint，天天红着的门禁只会被无视；它由 `release.yml` 的 `test` 作业调用，
  在昂贵的 Rust 构建之前挡住
- **验证**：新增 Rust 测试 `updater_config_is_loadable_and_pubkey_is_minisign` —— 把
  `tauri.conf.json` 的 `plugins.updater` 交给**插件自己的 `Config`** 反序列化（能过即说明运行期不会因
  缺字段而启动失败），再校验 pubkey 解 base64 后的 minisign 结构。Rust 58 passed / JS 210 pass，
  `npm run build` 通过
- **待办**：① `endpoints` 仍是占位地址，需 TOS 桶真实地址；② `requireSignedVersion` **暂不开启**
  —— 它要求签名里带版本号，而我们的签名产物还没实际见过。等首个 `.sig` 出来、确认 tauri-cli 2.11.2
  确实记录了版本号之后再开，否则会变成「永远拒绝更新」，同样不可远程修复

### 持久化两处老问题：写入放大 + 配额静默失败（2026-10-18 实施）

**两个问题是同一个根因**：`editorStore` 的 `partialize` 把**所有**标签页正文拼成一份 JSON，
而 zustand 默认持久化每次 `set` 都把它整串 `JSON.stringify` + 整串写入。于是：

1. **写入放大**：每敲一个字符都要把所有打开文档重新序列化并整串落盘，成本随
   「打开的文档数 × 文档大小」线性增长，而真正变化的只有那一个字符。
2. **配额静默失败**：localStorage 有配额（WebView2 按来源计量）。超限时 `setItem` 抛
   `QuotaExceededError`；`createJSONStorage` 的 `setItem` 里**没有任何 try/catch**，
   zustand 4.5.7 的 `persistImpl` 还会把它**同步抛回调用 `set` 的地方**（CodeMirror 的
   updateListener ⇒ 每个字符抛一次）。抛也好吞也好，**界面毫无提示**：持久化事实上停了，
   用户继续打字，重启后才发现内容没了。

**方案：给 `editorStore` 换一个自定义 `PersistStorage`（新增 `src/lib/editorStorage.ts`）**

- **正文按标签页拆键**：`yizimarkdown-editor` 只放清单（标签页元信息 + 活动页 + 最近文件），
  正文各自放 `yizimarkdown-editor:doc:<tabId>`。
- **只写正文真正变化的那个**：`planEditorStorage` 拿「已知内容键 → 正文」做 `===` 比较。
  未变化的标签页其正文是**同一个字符串引用**（展开对象保留原引用），比较是 O(1) ——
  不能为了判断"变没变"反而把所有正文读一遍比一遍，那等于没修。
- **配额失败按「内容的可替代性」降级**（`level: degraded | lost`）：先放弃磁盘上**已有权威副本**的
  正文（已保存文件的内容、云端文档的本地镜像 —— 镜像在 config 目录，是持久目录，见
  `remote_cache.rs:99`），保住真正不可再生的部分（未保存 / 未命名文档），再重试一次。
  `isRecoverableFromDisk()` 是这条判据的唯一出处。
- **绝不允许「键里没有、清单里也没有」**：正文要么在独立键里、要么内嵌进清单兜底（写入失败时），
  读取时**内嵌优先**（内嵌的一定更新）。**为什么必须这么严**：标签页若「显示为空、却标记已保存」，
  用户顺手一个 Ctrl+S 就把磁盘上的文件截断成 0 字节 —— 修「静默丢数据」绝不能引入「静默毁文件」。
- **旧数据自动迁移**：清单里内嵌的正文在 `getItem` 时就地迁到独立键；写不进去就先留在清单里，
  下次再迁。迁移失败不能反而把正文弄丢。
- **界面必须看得见**：降级/失败经 `onEditorStorageWarning` 报到状态栏（常驻警示标记，悬停给全文）
  并弹一次 toast。**只在「首次降级」与「升级为 lost」各报一次** —— 配额满时每个字符都会写失败，
  每次都报会把界面刷爆，反而让用户学会无视它。另有 `getLastEditorStorageWarning()` 供界面补报
  「订阅之前就已降级」（启动期那次写入就可能失败，那时界面还没挂载，纯事件会丢掉这条）。
- **正文没缓存的标签页**（只会在降级后出现）：`merge` 把它们收进 `pendingContentLoads`（**不持久化**），
  界面从磁盘恢复。恢复期间**不挂编辑器**（编辑器有焦点时外部同步会跳过 dispatch，让空内容先进
  CodeMirror，恢复回来的正文就和视图对不上了）、**禁止保存与自动保存**（内容是占位空串）。
  恢复失败或超时（10s：网络盘/已拔出的移动盘可能长时间不返回）就移除该标签页并说明；
  磁盘上只剩旧版本的（未保存的修改真丢了）改成载入磁盘版本并**明确告知**，不装作什么都没发生。

**被否的方案**（记下免得下次重走）：

- **干脆不缓存「已保存文件」的正文**（稳态占用最小，连配额压力都没有）：会改变所有人的恢复语义 ——
  重启后每个干净标签页都要读一次盘，网络盘/已拔出移动盘会卡住甚至失败；而这些标签页今天靠缓存
  瞬间恢复。降级是少数派路径，不能拿多数派路径去换它。
- **事前估容量**（如 `navigator.storage.estimate()`）：它量的是 Cache/IndexedDB 配额，不是
  localStorage 的，估不准反而会得出错误的"够用"结论。
- **把降级状态持久化**（下次启动直接进降级模式）：没有可靠的解除条件，会永久停在降级。改为进程内
  状态 —— 每次启动重新尝试，最多每会话报一次。

**测试与门禁（第一轮）**：新增 `tests/editorStorage.test.ts`（17 例）。其中配额这条少数派路径用带配额的假存储
**真跑**：断言「可省正文被放弃、未保存正文照旧落盘」「腾不出空间时正文退回内嵌清单并升级为 lost」
「降级只报一次、升级严重程度才再报」。`npm test` 227 通过 / 0 失败；`npm run build` 通过。

**顺带定下（批次 3 用）**：更新前的「未保存内容守卫」**不做**阻断式弹窗。证据：
(1) 正文是**每次按键同步**落 localStorage 的（`Editor.tsx` 的 updateListener → `App.tsx`
→ `updateContent`；那个 150ms debounce 只作用于预览渲染）；(2) 全仓**零** `beforeunload`/`pagehide`
监听，而 Windows 安装走 `std::process::exit(0)` ⇒ 硬退出与正常关窗在数据上**等价**，弹窗保护不了任何东西。
改为：更新卡片里一行说明「编辑会自动恢复」，且**安装前清掉待执行的 `autoSaveTimerRef`**。
**注意联动**：若持久化已降级到 `lost`，重启有可能真的丢未保存内容 —— 那种情况下更新提示要不要更硬，
留给批次 3 决定。

**实测复验（用户手动跑配额路径，2026-10-18，第二轮）**：把 localStorage 用一次性键填满后再打字，
发现**每个字符都在控制台报一条「清单写入失败」**，界面上却没有任何提示。暴露出三个新问题，都已修：

1. **清单写失败只记录、不报警**（第一轮的设计）。而清单比单份正文大 ⇒ 配额快满时会出现
   「正文挤得下、清单挤不下」这种组合：正文键照旧写成功（于是不触发降级），清单却每次按键都失败，
   用户侧完全静默 —— 正是这轮要消灭的那种失败模式。
   ⇒ **正文键与清单键任一写失败都走同一套**：降级 + 放弃可省正文腾空间 + 重试一次 + 报一次警。
   清单写失败同样是配额满的信号，没理由区别对待。
2. **失败日志逐字符刷屏**：`console.error` 每个字符一条（打二十个字符就是二十条堆栈），真正的现场
   被淹掉。⇒ 清单写失败只记**第一次**（恢复后允许再记一次）；报警本身早就是「每级一次」。
   首次降级时另打**一条**诊断：`当前占用 N 个键 / M 字符，已放弃 K 个可省正文键`。
3. **内嵌兜底没有体积上限**：把一大段正文塞进清单，等于把刚修掉的写入放大又请回来（清单每次按键都要
   重写）。⇒ 内嵌只对 `INLINE_CONTENT_LIMIT`（4KB）以内的正文生效，超出的只报警（`lost`）。

**WebView2 实测配额**：二分法测 `localStorage.setItem('filler', 'x'.repeat(lo))` 的最大
`lo ≈ 5,238,000` 字符 —— 即 Chromium 的 10MB 按 **UTF-16 码元 2 字节**计（10MB / 2 ≈ 5,242,880
字符，差额被应用自身数据占掉）。此前只写「约 5–10MB」，现在有准确数字。

**测试与门禁（第二轮）**：`tests/editorStorage.test.ts` 增至 20 例，新增「清单写失败同样按配额耗尽
处理」「清单写失败不再逐字符刷日志（断言 `console.error` / `console.warn` 各只调一次）」
「内嵌兜底有体积上限」。假存储加了 `failFor` 钩子，用来复现「正文挤得下、清单挤不下」。
`npm test` 230 通过 / 0 失败。

### 提词备注：同屏可见改为可控 + 模板改动曾被覆盖（2026-10-18 实施）

**① 演讲者备注的定位问题**（用户反馈：不像 PPT 有副屏演示者视图，我们是**同屏显示**，单屏投影时观众必然看得到）：

- **A. 诚实定位**：改名「**提词备注**」（×15 语言；英文等简化为普通 `Notes`，
  不再用 `Speaker Notes` 这类暗示副屏的词），`help.md` 与模板明确写出「与幻灯片同屏、观众可见」
  及适用场景（第二块屏幕 / 平板放另一份文档、背对观众时自看）
- **B. 单屏可控**：面板默认**收在屏幕左缘之外**（`translateX(-110%)` + 淡出），
  两种展开方式 —— 鼠标移到左缘 24px 热区（`.ys-notes-edge`，**纯 CSS `:hover` + 兄弟选择器**，不占 JS 监听）、
  或按 `S` 锁定常显（`.ys-pinned`）。再按 `S` / 点「关闭」/ 按 `Esc` = 收回
- 讲到不想让观众看的内容时一按就藏；不碰左缘时观众完全看不到
- `Esc` 分支新增「先收起锁定的备注，再退出演示」，与「Esc 先关浮层」的既有约定一致

**② 模板改动曾被覆盖，已恢复**：

- 现象：`src-tauri/templates/Slide-Template-new.md` 的分栏区间改写丢失，退回旧版
- 根因：**有一个应用实例持有该文件的旧内容**，auto-save 周期性回写 ——
  日志里 5 次 `Info File src-tauri\templates\Slide-Template-new.md changed. Rebuilding application...`
  全部对应它，**这同时也是那次「窗口频繁自动重启」的真正原因**（写入触发 tauri dev 重建 → 杀窗口）
- 教训：dev 期间不要在客户端里打开 `src-tauri/` 下的内置资源，否则同时触发「重启循环」与「覆盖编辑」
- 已逐条重做并用真实管线复验：34 页版式、4 个分栏页的栏内容、实体转义残留 0、渲染问题 0

**③ AI 技能文档补齐新语法**：`skills/slides-outline.md`（含 `src-tauri/skills/` 副本）
此前教 AI 的是旧的「`***` 依次分栏」，已改为圈定写法（N 栏 = N+1 条），
并明确「说明性文字一律放栏外」；同时保留最简写法（N−1 条）作为无栏外文案时的等价写法。

### 分栏区间：`***` 同时是栏区边界与栏分隔（2026-10-17 实施）

**动机**：`splitColumns` 只机械地按 `***` 切，说明性文案全被塞进栏里 —— 引言落进第 1 栏顶部、
脚注变成最后一栏末尾的一行孤字（模板第 21~24 页实测）。而「带引言的分栏页」恰恰是分栏最常见的形态。

**新语法**（纯 Markdown，不引入任何新记号 —— 注释指令与 `:::` 围栏都会增加使用成本）：

```
引言（栏外）
***
左栏
***
右栏
***
落款（栏外）
```

`***` 同时承担**栏区边界**与**栏分隔**两种身份，类比表格的 `|`：既是左右外框，也是内线，靠位置决定。
⇒ **N 栏写 N+1 条**，首尾两条圈住栏区，栏区之外是页级文案。

- **退化规则**（不是兼容垫片，是语义逼出来的）：条数 ≤2 时圈定读法退化成
  「空栏区」（1 条：首尾是同一条）或「单栏」（2 条：中间没有分隔），作者不可能是那个意思
  ⇒ 这两档按**分隔**读（旧语义：条数 + 1 = 栏数），**存量文档完全不受影响**
- **代价（静默，无法检测）**：写满 4 栏（3 条）会被读成「2 栏 + 栏外文案」。
  这是 1 条规则下唯一真正需要取舍的一档，两种读法都产生有意义结果，语法上无法区分意图
- **`ColumnSplit` 扩展**：`{ intro, parts }` → `{ intro, before, parts, after }`；
  `getSlideHtml` 渲染顺序 = 页标题 + 栏前 + `.ys-cols` + 栏后
- **栏外文案包一层 `.ys-col-aside`**：它是页级内容、落在 `.ys-cols` 之外，
  因此「栏内对齐 / 卡片 / 分隔线」天然碰不到它 —— 跟随版式与页标题，不跟随栏内对齐
  （避免出现「页标题左对齐、引言居中」的新割裂）。刻意不加任何视觉样式，长相由作者的 Markdown 决定
- **围栏感知**：围栏内的 `***` 不参与计数，否则代码块里一条星号就会破坏圈定
- **插入口改造**：工具栏与斜杠菜单的「分栏线」改名「**分栏区间**」（×15 语言），
  插入的不再是 `\n***\n` 而是**三条 `***`**，并把光标落在第一个空档（左栏）——
  填完左栏，下面那个空档自然就是右栏。为此给 `insertMarkdown` 加了 `block` 模式
  （原样插入，光标落在片段里第一个空行），斜杠菜单走同一对常量
  `COLUMN_REGION_SNIPPET` / `COLUMN_REGION_CURSOR`
- **单测 +7 例**（圈定 / 退化 / 围栏不计数 / 空栏 / 插入片段自洽），共 184 例全绿
- 模板 4 个分栏页已改用圈定写法，实测栏内**只剩栏内容**，引言与落款都在栏外

### 演讲者备注：本页无备注时按 S 给出提示（2026-10-17 实施）

**问题**（用户反馈「软件里已经没有演讲者备注了吧」——功能其实一直在，是**可发现性**问题）：

HUD 的「备注」按钮是 `cur?.notes &&` 才渲染的 ⇒ 只有当前页写了备注才出现。
播放一个普通文档时既没有按钮、按 `S` 又毫无反应，据此判断「没有这个功能」非常自然。

- **改法**：按 `S` 而本页无备注时，左下角短暂提示「本页无备注」（2.2s 自动消失，带 180ms 淡入上浮）
- 提示的视觉语言与备注面板一致（同一套 surface / border / radius / shadow），
  但抬到 `bottom: 56px`，不盖住左下角的章节名与页码；`pointer-events: none` 不拦翻页
- 有备注时行为完全不变（开/关面板）；定时器在卸载时清理
- i18n 新增 `slideshow.notesEmpty` × 15 语言，`check-i18n --strict` 全绿

### 指令提取不再误触 + 图片高度自动封顶（2026-10-17 实施）

**修：在文档里「提到」指令会被真的执行**（写模板时踩到，实测四种上下文全中）：

- 旧实现 `extractDirectives` / `extractNotes` 直接在**原始文本**上跑正则，分不清正文与代码块
  ⇒ 只要页面上出现 `<!-- layout: xxx -->` 的字样，它就会被**真的执行 + 从正文剥掉**。
  实测：正文里提到 ⚠️、代码围栏里 ⚠️、行内代码里 ⚠️、表格单元格里 ⚠️ —— 全部误触。
  任何想写「怎么用指令」的用户都会被自己讲的内容坑到，而且是**静默**的（内容变少、版式变错，无报错）
- **修法与 `---` 分页 / `***` 分栏对齐**（它们早就做了 fence 感知）：新增 `fenceMask` 逐行标记围栏内行；
  指令必须**独占一行**（`DIRECTIVE_LINE` 要求 trim 后整行就是这条注释），备注块的起始行同理
- 一条规则同时挡掉正文、表格、行内代码三种误触（它们的行都以别的字符开头）；
  多行 `<!-- notes\n...\n-->` 形态照常支持；备注文本里出现 `-->` 也不会再被提前截断
- 副作用是**行为变更**：指令写在文字末尾（`文字 <!-- layout: quote -->`）不再生效。
  仓库内 help / 模板 / 技能文档本来就全是「独占一行」的写法，实测无一受影响
- 单测 +7 例（误触防护 5 例 + 备注 2 例），共 177 例全绿

**修：图片把同页文字顶出画面**（模板第 13 页实测发现）：

- 图片是 `width:auto + max-width:100%`，浏览器按**宽度**等比缩放 ⇒ 原图接近方形或偏高时，
  缩到内容区宽度就会吃满整屏，把同页标题/正文顶出可视区（`.ys-slide` 是 `overflow:auto`，
  内容还在，只是没滚动就看不见 ⇒ 观感就是"被挤出去了"）
- 新增高度封顶 = **内容区高度的 78%**（`calc(var(--ys-fill-h, 0.84) * 78vh)`），留 22% 给同页其它内容
- **并入两处写死的旧值**：`.ys-layout-image img` 的 `76vh` 与 `.ys-layout-figure > :first-child img` 的 `64vh`
  —— 它们是「内容填充高度」旋钮加入**之前**写的，不跟旋钮走，而且图片页后面跟文字时照样会挤出画面。
  现在高度上限只有 `.ys-slide p > img:only-child` 一个来源，跟着旋钮一起变
- **修上一轮的死规则**：`.ys-slide > img` 一次都没命中 —— markdown-it 会把单独成行的图片包进 `<p>`
  （实测 DOM 是 `<p><img></p>`），img 从来不是 `.ys-slide` 的直接子元素。
  正确选择器是 `p > img:only-child`（`:only-child` 保证段落里夹文字的行内图片不受影响）；
  顺带把栏内**右对齐**时的图片位置也接上了，避免「文字贴右、图片悬在中间」
- 模板里为绕开指令误触而写的 `&lt;!-- ... --&gt;` 实体转义**全部改回自然写法**，
  并在「四种显式指令」页把「指令必须独占一行」写成了明文规则

### 图片排版重做 + figure 退出自动推断 + 演示模板重写（2026-10-17 实施）

**三个相关问题一起收**：图文并排是被引擎「猜」出来的、图片默认被拉满整行、以及 figure 版式的叠印 bug。

- **图片默认居中**（`.ys-slide > img` 新增）：
  根因是 `.ys-slide > *` 把所有直接子块钉成 `width:100%`，图片跟着被拉满整行 ⇒ 只能左贴。
  现在单独成块的图片收缩回原生尺寸，靠 `.ys-slide` 的 `align-items:center` 落到中线。
  「单独一张图」「标题 + 一张图」「图片 + 说明文字」三种写法都居中。
- **`figure`（图文页 / 左图右文）移出自动推断**（`LAYOUT_RULES` 删一条）：
  并排是「想要才要」的版式，不该由引擎猜 —— 想并排用 `***` 分栏（还能指定几栏、栏内对齐与卡片）。
  **`figure` 仍作为 `<!-- layout: figure -->` 的合法取值保留**（`LAYOUT_KINDS` / CSS 一处未删），
  所以 i18n 的 `helpLayouts` 与存量文档都不受影响；自动路径由 14 种变 **13 种**。
- **修：图文页右侧多段文字叠印**（v0.3.4 模板第 13 页实测发现）：
  `.ys-layout-figure > *:not(:first-child)` 原本写的是 `grid-column:2; grid-row:1`，
  于是右栏第 2 个及以后的块与第 1 个**占同一栅格格子**、完全叠在一起。
  改为只钉列不钉行 —— 自动布局会把它们依次放进第 2 列的第 1/2/3… 行。
  同时 `gap` 改成两值 `0.7em 2.5vw`：行距按段落节奏，列距仍是图文栏距
  （否则多段之间会被拉开 2.5vw 那么宽）。
  全文件只有 figure 这一处显式写 `grid-row`，**其它版式不受影响**。
- **`Slide-Template.md` 重写为 34 页的「演示模式完全指南」并改名 `Slide-Template-new.md`**：
  - 既是使用说明也是示范：每页末尾标出「这一页为什么会是这个版式」，结构就是版式
  - 覆盖 13 种自动版式的真实示例页 + 两张对照表、分栏四页、四种指令、备注、片段、front matter、HUD 与排版面板、12 种动画、常见误区
  - 改名原因：内置模板同步是 `copy_missing`（不覆盖已有文件），老用户升级拿不到新内容 —— 换个文件名才能让存量用户也看到。旧文件保留，可自行删除
  - 用真实管线逐页校验过：`splitSlides → extractNotes → extractDirectives → splitColumns → detectLayout` + 模拟 `getSlideHtml`，34 页版式、对照表里的页码引用、分栏容器、图片路径全部核对一致
  - 修掉旧模板的一个 bug：结尾页写的是 `# 谢谢观看`，而结尾页判定是**整串相等** ⇒ 它一直回落成封面页，从来不是结尾页。新模板用精确的 `# 谢谢`
- **`help.md` 修正两处与实现不符的描述**：
  - 片段逐步显示：原文写「单页开启 / 关闭：`<!-- fragments: on -->` 或 `off`」。
    实际页级 `on` 只是「该页允许分段」，而默认就是允许 ⇒ 单独写它**不会生效**，
    真正的开关在 deck 级（front matter 或 HUD）。页级能做的只有「关」。
  - 自动版式表：移除图文页行、14 种改 13 种，补「图片默认居中」与「想并排用 `***` 分栏」
- **已知问题（待定）**：指令提取（`extractDirectives` / `extractNotes`）不区分正文、代码块、行内代码与表格 ——
  文档里只要**提到** `<!-- layout: xxx -->` 的字样，它就会被真的执行并从正文剥掉。
  `splitSlides` / `splitColumns` 都已是 fence 感知，唯独指令提取没对齐这个约定。模板侧先用 HTML 实体转义绕开。

### 演示分栏：栏内对齐 + 分栏样式（分隔线/卡片）（2026-10-17 实施）

**修的问题**：分栏是等宽栅格 ⇒ 第 2 栏的左边线**恒等于屏幕中心 + gap/2**，与「内容填充宽度」无关
（代数上 W 被完全消掉）。栏内容少、又左对齐贴着这条不动的线时，用户拖滑杆只看到左栏在飘，
会觉得「右边没反应」—— 右栏其实也在变宽，只是感知不到。

- **HUD「演示排版」新增两个旋钮**（持久化，`settingsStore` v11 迁移补默认值）：
  - **栏内对齐** `left` / `center` / `right`（默认 left）：栏**内**的标题、正文、列表、引用、图片、代码块一并对齐
    —— **页标题不参与**：它是页面层级，继续跟所属版式走（内容页左对齐、封面/章节页居中）
  - **分栏样式** `card`（**默认**）/ `line` / `none`：`card` = 每栏一张**等高**主题卡片；`line` = 栏间中缝细线
- **对齐治「栏内怎么排」，卡片治「栏在哪里」**：卡片外框随填充宽度两侧同时伸缩，
  把看不见的栏宽变化变成看得见的框 —— 这是感知问题的主药方
- **新增 `src/lib/slideColumns.ts`**（纯函数、零依赖，可 `node --test`）：
  `resolveColAlign` 负责「**页级 `<!-- align -->` 覆盖 HUD 全局默认**」的合成，
  CSS 只认 `.ys-slide.ys-col-align-*` 一个来源，不必跟既有的 `.ys-align-*` 争夺优先级；
  单测 `tests/slideColumns.test.ts`（+7 例，共 170 例全绿）
- **CSS 两段新增**（`slideshow.css`，均只作用于 `.ys-has-cols` 页的**栏内**，页标题 / 非分栏页零影响）：
  - 栏内的标题/列表/引用在基础排版里被写死为 `text-align:left`（`.ys-slide h1` / `ul` / `blockquote`）
    ⇒ 用 `:is()` 抬特异性一并翻过来，否则选了「居中」只会看到正文段落居中
  - 中/右对齐给栏的直接子块加 `width:fit-content` + `margin:auto`：
    只写 `text-align` 对图片/代码块/表格这些**块盒**无效（`.ys-cols > .ys-col > *` 已把 width 钉成 100%）；
    对文本则无损 —— 需要折行的段落 max-content > 栏宽仍取栏宽，折行位置不变
  - 右对齐时列表内边距与项目符号一起翻到右侧（比页级 `.ys-align-right` 更彻底：
    它只改 `ul` 的 padding，`li` 仍留 1.5em 左内边距，右对齐后左边空一截）
  - **页标题（`intro`）刻意不参与栏对齐** —— 它是页面层级（`.ys-slide` 的直接子元素、在 `.ys-cols` 之外），
    继续跟所属版式走；让页标题跟着栏内走会打散「一屏一个标题」的层级
  - 卡片复用主题既有令牌（`--editor-surface` / `--editor-border` / `--editor-accent` / `--radius-lg` / `--shadow-1`）
    + `color-mix` ⇒ 明暗与主题自动跟随；内边距用 `em`，随「字号」旋钮一起缩放；
    卡片开启时 `.ys-cols` 由 `align-items:start` 转 `stretch`（等高，对比才有参照）
  - 分隔线画在栏间 gap 正中（`left:-1.2vw`），不改栏宽与间距；`position:relative` **只在该样式下加** ——
    它会改变栏内绝对定位后代的包含块，默认样式必须一个属性都不动
- **默认值的取舍**（刻意不对称）：
  - 对齐默认 `left`：无对应规则 ⇒ 逐像素零变化
  - 样式默认 **`card`**：会产出 `ys-col-style-card` —— **有意的默认观感升级**（卡片是这组旋钮的价值所在，
    默认藏起来等于没做）。存量用户升级后分栏页会直接看到卡片，v11 迁移即按此补默认值；显式选「无」才退回旧观感
- i18n：新增 8 键 × 15 语言（`slideshow.colAlign*` / `colStyle*`），`check-i18n --strict` 全绿
- 文档同步：`help.md`（+`src-tauri/help.md` 副本）、`welcome.md`、`docs/slideshow-style-mapping.md`

### 「*** 分栏」插入入口（2026-10-17 实施）

- 补上 v0.3.3 加 `***` 分栏时遗漏的插入入口（当时只能插 `---`）：
  - **斜杠菜单**：新增「分栏线」项（`slashmenu.columnBreak` + 关键词，文案 ×15 语言），与「分割线」并列；图标 Columns2
  - **工具栏**：「分割线」旁新增「分栏线」按钮（`toolbar.columnBreak`），同样插入 `\n***\n`
- 两处入口均插入单独成行的 `***`；`---` = 分页、`***` = 分栏的语义分工不变
- 工具栏两按钮 hover 文案为双行（原生 `title` 支持 `\n` 换行，×15 语言）：
  分割线 =「演示模式下控制分页」，分栏线 =「演示模式下分栏，预览模式下等同于分割线」

### 格式工具栏收折策略重构 + 动画（2026-10-17 实施）

- **修的 bug**：旧实现里 resize 直接覆盖收折状态 ⇒ 用户主动收折后，窗口放大/最大化/全屏会被「自动展开」顶开
- **阈值 900 → 1320**：playwright 实测全量展开需 ≈1310px（brand 109 + 文件按钮区 + 格式条 533 + 右组 +
  窗口控件 144 + 间距/内边距），低于必然拥挤 —— 口径是「放得下才展开」，收折发生在拥挤之前
- **修的历史遗留 · 压缩不均匀**（playwright @1000px 实测定位）：
  - 5 个下拉宿主 div（模板/导出/代码/表格/公式）`min-width:auto` 兜底在 28px，
    裸按钮却能压到 16px ⇒ 收窄时只有部分 icon 收窄、「最右边几个 icon 间距不参与」。
    修法：宿主加 `flex min-w-0`，下限与裸按钮一致（全部 16px）
  - `.fmt-strip` 刻意不加 `flex-shrink:0`：压缩带（窄窗手动展开）里格式条整体参与 flex 压缩，
    1fr 轨道跟随被压窄的容器、内部按钮等比收窄，而非右侧被硬裁切。
    修后 @1000px 实测：所有按钮统一 19px，完全均匀
- **品牌名参与收窄**：压缩带（格式条展开 && 物理窄窗）时 YiziMarkdown ⇄ **YiziMD** ——
  两段文本同叠一个网格单元，长名走 0fr↔1fr 轨道收放（首四字母 Yizi 重叠，「Markdown 缩为 MD」），
  短名交叉淡入；空间不紧张的场合（收折态、宽窗）恒显全名
- **两态策略**（`isFormatCollapsed = widthCollapsed || formatManuallyCollapsed`）：
  - `widthCollapsed`：宽度自动策略，只随窗口 resize 变化
  - `formatManuallyCollapsed`：用户主动收折，**持久化**（settingsStore v10），无视宽窄保持收起，直到用户主动展开
  - 主动展开 = 两者同清，当下展开；宽度策略自**下次 resize** 重新接管（避免窄窗下展开被立刻压回）
- **动画**（简洁低调优雅，细节见 `globals.css` 格式工具栏节）：
  - 宽度揭幕：`grid-template-columns` 0fr↔1fr 过渡，收/开同为 260ms（收折 = 展开的逆向，同一节奏）
  - 内容行：展开时迟 70ms 渐显（宽度先行给空间）；收起时迟 30ms 淡出、宽度后合拢（镜像）；`visibility`
    延迟隐藏防隐形可聚焦按钮
  - 级联：展开按 `--i` 自左向右依次浮现（+5px 微移，像从收折按钮里「流」出来）；收折按 `--ri`
    自右向左依次退回 —— 同一动画逆向播放；应用启动不播
  - 收折按钮雪佛龙：双图标叠放交叉淡换 + 90° 微旋，方向切换不硬切
  - 静止态一律 `transform: none`（动画结束即回归）—— 保住内容区 `position:fixed` 下拉菜单的定位
  - `prefers-reduced-motion: reduce` 全部关停

### 菜单回归修复 + 公式菜单 hover 化 + 上标按钮（2026-10-17 实施）

- **修回归 · 代码块/公式/表格菜单「打不开」**（hover/点击均无反应）：
  级联动画 `animation-fill-mode: both` 结束后，Chrome 把 transform 计算值保留为**单位矩阵**
  （`matrix(1,0,0,1,0,0)`，而非 `none`）⇒ 为内部 `position:fixed` 菜单制造包含块，
  菜单坐标从「视口」变成「相对宿主」（playwright 实测弹到 1076，应为 538）⇒ 视觉上等于没反应。
  修法：fill-mode 改 **`backwards`** —— 结束后回归自然样式（transform 真正归 none），
  延迟期间的 from 态照常保留，动画观感不变
- **菜单定位弃 ref、改 `e.currentTarget`**：收折/展开重挂载（`key={animSeq}`）后 ref 可能失联
  （实测公式菜单落到 (0,0) 初始位）；currentTarget 永远是事件路径上的活节点，三个菜单宿主统一
- **公式菜单 hover 化**：与代码块/表格同一模式 —— 悬停打开、移入菜单保活、100ms 宽限延迟关闭；
  删除点击模式专用的 `fixed inset-0` 全屏遮罩（hover 模式不需要，且它会挡住相邻按钮的 hover）
- **新增 · 上标按钮**：删除线右侧（lucide `Superscript` 图标，tooltip ×15 语言 `toolbar.superscript`）。
  `insertMarkdown` 新增 **`tag` 模式** —— 按 `><` 边界拆标签对：无选中插入 `<sup></sup>`、
  光标落在标签中间；有选中包裹选中内容并保持选中（playwright 实测两路径均通过）

### 脚注（学术引用）支持（2026-10-17 实施）

- **术语**：即「论文上标引用 + 文末参考文献 + 点击互跳」，Markdown 生态标准名**脚注（Footnote）**；
  「交叉引用」是 Word 的更大概念（含图表/章节号引用），此处采用标准脚注语法 `[^n]`
- **渲染**：`markdown-it-footnote` 挂入 `markdownRenderer.ts` 基础链（taskLists 之后）——
  预览/演示/导出 HTML 全场景生效。`[^n]` 渲染为上标链接（点击跳文末定义），定义进
  `section.footnotes` 带 ↩ 返回链；重复引用同号；无定义的悬空引用保持字面不渲染区块
- **插入流**（论文写作式）：`EditorRef.insertFootnote()` —— 正文光标/选区末尾插 `[^n]`（选中文本保留），
  文末确保 `[^n]: ` 定义行，**光标直达定义行尾**直接写文献条目；编号取现有 `[^n]` 最大值 +1；
  光标在文档尾随空白区时引用贴正文末、定义吸掉尾随空白紧跟正文（避免 CM 重叠变更）
- **入口 ×2**：工具栏「脚注」按钮（上标右侧，TextQuote 图标 —— 初版用 BookMarked，
  书签语义+笔画偏密与周围线型图标不搭，换 TextQuote「引号+文本行」直接读作「引用」）+ 斜杠菜单「脚注」
  （关键词：引用/参考文献，×15 语言 `toolbar.footnote` + `slashmenu.footnote(+Keywords)`）
- **测试**：新增 `tests/footnote.test.ts` ×8（锚点互指、按出现顺序编号、同号复用、
  悬空引用不动、front matter 隔离）
- **演示模式语义**：脚注定义跟随所在幻灯片页渲染；引用与定义分在不同页时，跳转仅页内有效
- 顺手修：`markdownRenderer.ts` 的 `./headingId` 导入补 `.ts` 扩展名（node 测试解析器要求）

### 脚注悬浮预览 + live 模式渲染（2026-10-17 实施）

- **live 模式脚注渲染**：lezer-markdown 的 GFM 扩展集不含 footnote ⇒ `[^n]` 不产生树节点、
  装饰迭代看不见它。修法：树迭代之外**按行正则扫描**（与任务列表同款手法）——
  行内 `[^n]` 隐藏 `[^`/`]` 记号、编号加 `cm-md-footnote-ref` 上标样式；定义行 `[^n]: `
  隐藏记号 + `cm-md-footnote-def` 弱化样式。遵守 caret-reveal 模型：光标所在行还原原始语法
  （playwright 实测：光标移到引用行 → 引用变回 `[^1]` 可编辑、定义行同时渲染）
- **预览悬浮预览（维基百科式）**：hover 上标 → 浮窗显示文末定义（免跳转），点击仍走锚点跳转。
  实现于 PreviewPane：委托 mouseover/mouseout，取材直接克隆文末定义 `<li>`
  （去返回链、去 id）注入；fixed 定位 + 近视口底边自动上翻 + 右缘钳制；
  宽限 120ms（移入浮窗保活），滚动（window capture）/内容重渲染即刻收起
- **修悬浮窗不关闭**：mouseout 挂宽限定时器后，任何 mouseover（含非脚注目标）都会清掉它
  ⇒ 浮窗永不收。修法：只有进入脚注锚点才取消定时器（playwright 实测开/关均正常）
- 动画只用 opacity —— place-above 的 `translateY(-100%)` 定位不能被 keyframes 的 transform 覆盖

### 脚注样式全面对齐（2026-10-17 实施）

用户反馈三连：live 上标没渲染/该有下划线/脚注没序号，预览脚注区块与正文同大。定位与修法：

- **live 上标 widget 化**：行内 `[^n]` 不再用 mark 装饰拼装，改为 `Decoration.replace` + widget
  直接渲染与预览同款的 **`[1]`**（带方括号、上标、链接色、无下划线）
- **编号规则对齐**：markdown-it-footnote 按「引用**首次出现顺序**」重编号（字面标签 [^abc] 也渲染为 [1]）。
  live 增加同款全文映射（逐行扫 + 代码围栏感知 + 定义行自身标记不计数）⇒ 两模式永远同号
- **live 定义行**：`[^n]: ` 记号替换为序号 widget「n.」（蓝色、行首槽位），字号 0.92em、opacity 0.9
- **预览**：上标链接 hover 不再加下划线（上标本身已是「上移+缩小+加粗」高亮，下划线误读为强调）；
  文末区块 `section.footnotes` 0.85em / line-height 1.55（原与正文同 20px/40px），
  列表内边距收紧 1.6em、条目间距 0.3em，返回链同样去下划线
- 视觉交叉验证（vision 模型，含高倍裁剪复核）：两模式引用均为蓝色上标 [1]、定义均为「序号+文本」，
  预览区块显著小于正文且行距紧凑
- 排查教训：live 装饰「未生效」的两次误报 —— 一次是忘了按 F3 切进 live（split 下本无 live 装饰），
  一次是 caret-reveal 光标所在行本就显示原始语法；验装饰前先确认模式与光标位置

### live 模式行内 HTML + 脚注区视觉收尾 + 光标定位修复（2026-10-17 实施）

- **行内 HTML 配对标签渲染**：live 此前不渲染 `<sup>2</sup>` 等行内 HTML（lezer 有 HTMLTag 节点但无处理）。
  按行正则配对（白名单：sup/sub/u/mark/kbd/small/del/ins/b/strong/i/em/s/strike）——
  光标不在行上时隐藏开/闭记号、内容按语义加装饰类（`.cm-md-html-*`）；白名单外标签保持原文。
  行内代码区间跳过（与预览的 html 行为一致）
- **脚注区分隔线**：全文预扫定位**第一个定义行**，其上加顶部边框线（对齐预览 footnotes-sep）
- **定义行字号/行距对齐预览**：0.85em / line-height 1.55（原 0.92em/默认行高）
- **修光标定位漂移**（用户报「点第一行/第二行定位有问题」，确认与分割线有关，两个成因）：
  1. 分割线用 `margin-top` ⇒ 行盒之外的间隙不属于任何行，点进间隙时 CM posAtCoords 只能就近吸附；
     改用 **`padding-top`**（属于行盒，点击必命中本行）
  2. 定义行小字号只在「光标不在该行」时套用 ⇒ 光标进出定义区行高 44↔26px 跳变、下方内容位移；
     改为行类/分隔线**恒定套用**（caret-reveal 只管显示原始语法，字号不再随光标变化）⇒ 高度稳定
- 视觉交叉验证（3 模型 + DOM 快照）：`<sup>2</sup>` 渲染为上标 2、`[^1]` 渲染为上标 [1]、
  定义行「1. + 分割线 + 小字号」恒定保留；点击三行均精准落位（0/1/2）

### 脚注规格三模式统一（2026-10-17 实施）

- **脚注区规格基准 = live 定义行**（0.85em / line-height 1.55），预览与演示对齐到同一组数字
- **修预览行距仍偏大的根因**：`.footnote-item p` 的 line-height 被 prose 段落规则显式顶成 2.0×
  （显式规则击败继承），条目行盒 34px。修法：p 上**显式** line-height 1.55 + li 外距清零 ⇒
  条目 26px，与 live（26.35px 行盒）一致
- **演示模式**（slideshow.css）：`.ys-slide` 脚注区同款规格（0.85em/1.55、li 清零、分割线收紧、
  返回链去下划线）—— p 行高同样需要显式声明（`.ys-slide p` 规则同样会击败继承）
- **插入流补齐**：`insertFootnoteAtView` 的文末间隔改为条件式 —— 文末已是定义行 → 单换行
  （脚注区成块、条目间不空行）；否则空一行与正文分隔
- 实测三模式：live 17px/26.35px、预览 17px/26.35px（条目 26px）、演示 22.8px/35.4px（0.85em 比例同）

### 修脚注行距「客户端高、浏览器正常」——脚注规则特异性压不过主题（2026-10-17 实施）

- **现象**：同样的文档，浏览器（localhost:1420）预览紧凑，Tauri 客户端里**有内容**的脚注条目
  （含 `<p>`）行距很大，**空条目**（无 `<p>`）正常
- **根因链**（三层叠加，此前每次只修一层）：
  1. `markdown-it-footnote` 把每个条目包进 `<p>`；空定义**没有 `<p>`** —— 这就是「有内容的高、空的正常」的分界
  2. 主题 CSS（head 末尾注入）用 `.editor-content.theme-x p` (0,2,1) 给**每段**加
     `paragraph-spacing` —— 与旧脚注规则 `.editor-content .footnote-item p` (0,2,1) **同特异性**，
     后到者胜 ⇒ 脚注 p 被顶出大行距
  3. 浏览器无 Tauri invoke ⇒ 主题 CSS **根本不加载** ⇒ 只有 globals.css ⇒ 旧规则生效
     —— 所以「浏览器紧凑、客户端高」，并非 HMR/缓存问题
- **修法**：脚注规则全部再加一层类抬到 **(0,3,1)**（`.footnotes-list .footnote-item p` 等），
  稳压主题；上标引用 `.footnote-ref a` 同步抬到 `p .footnote-ref a` (0,2,2)
- **验证**：在浏览器手动注入 `.editor-content.theme-x p`（margin 1.8em / line-height 1.9）
  模拟 Tauri 主题环境 —— 脚注条目稳定 26px；`tsc` + 162 测试全过
- 教训：`!important`/同特异性后到者胜 —— 主题注入永远在 head 末尾，**基础排版规则必须比主题多一层类**

### 修格式工具栏收折无动画——过渡被 `.theme-transition *` 覆盖（2026-10-17 实施）

- **现象**：展开有「向右渐显」动画，收折却是「瞬间没了」，没有镜像的向左渐隐
- **根因**（两层，playwright 逐帧采样定位）：
  1. **过渡被覆盖**：`.theme-transition *`（0,1,0，源顺序靠后）给所有后代统一设
     `transition: background-color...`，覆盖了 `.fmt-strip`(0,1,0) 的
     `grid-template-columns` 过渡 ⇒ 收折宽度瞬间跳到 0，`overflow:hidden` 把正在渐隐的按钮裁没。
     而 `.fmt-strip.open`(0,2,0) 特异性更高没被覆盖，所以「展开有过渡、收折没有」的精确不对称
  2. **内容行出生即隐形**：收折会 `key={animSeq}` 重挂载内容行，新元素直接吃基础态 `opacity:0`，
     级联渐隐全被父级透明度埋掉
- **修法**：
  - 基础态规则提特异性到 **`.toolbar .fmt-strip`(0,2,0)**，压过 `.theme-transition *`
  - 收折用基础态 transition 加 **300ms 延迟**（展开仍用 `.open` 的 260ms 无延迟）——
    收折时宽度在级联期间保持全宽，按钮才能被看见向左渐隐，播完再收宽
  - 内容行收起态显式 `opacity:1` 起步 + 子项 `fmt-btn-out` 用 `forwards`（停在 opacity:0 不弹回），
    340ms 后整体隐藏恢复不可聚焦
- **验证**（playwright 逐帧采样）：收折时宽度 0→330ms 稳在全宽、330→590ms 平滑收窄；
  150ms 时子项跑 `fmt-btn-out` 反向级联（延迟 0.22/0.21/0.2s）、透明度 0.8 渐隐 —— 向左渐隐完整可见
- 教训：给「基础态/默认态」加过渡时，务必确认没有更靠后的通配符规则（`.x *`）覆盖它 ——
  同特异性下源顺序靠后者胜

### 修 live 模式插入图片不渲染（2026-10-17 实施）

- **主因 · 插入不带换行**：图片确认后走 insertMarkdown 默认模式原样插在光标处 →
  图片落在文本行内，而 live 的块级图片 widget 只认「整行纯图片」（IMAGE_RE）⇒ 原文显示；
  且光标停在图片行尾，caret-reveal 把独立成行的图片也显示为源码 ⇒ 双重「没渲染」
- **修法**：图片插入改为 `\n![alt](src)\n` 包裹（与 mermaid/表格的插入惯例一致）——
  图片独立成行 + 光标落到下一行 ⇒ **插入后立即渲染**，无需点击别处
- **次因 · 本地路径未解析**：live 的 ImageWidget 直接 `img.src = 原文`，本地路径（`E:\..`、相对路径）
  被 WebView 当相对 URL 解析必然 404（预览有 resolveLocalImageSrc + read_image_base64 转 dataURL，
  live 缺失）。修法：widget toDOM 补同款解析（baseDir 取当前文档目录；云端文档走本地镜像同款）；
  网络/data/blob 地址直接用原 src；解析失败回落 onerror 占位
- **二次修复 · onerror 竞态**（首版补解析后仍不生效的真实原因）：首版实现先 `img.src = 原始本地路径`
  再异步解析 —— 无效路径让 WebView 立即 404 触发 `onerror`，占位逻辑 `textContent=…` 把 `<img>`
  从 DOM 里销毁，随后异步 dataURL 赋 src 已无对象。mock 瞬间返回能抢赢、真实 Tauri IPC
  几十毫秒必输（headless 测试因此假通过）。修法：**本地路径解析成功后才第一次赋 src**，
  解析失败才走占位；网络/data/blob 仍直接赋。慢速 mock（200ms 延迟）实测：解析期间无占位、完成后 dataURL 渲染 ✓
- 导入链补 `.ts` 扩展名（editorStore→remotePath、localImages→tauri）保持 node --test 可加载
- 已知限制：正文行内手写的 `![x](y)`（非独立成行）live 仍显示原文 —— 块级 widget 不覆盖行内
  场景（cm-live-blocks 既有注释：inline replace 在混合 decoration 场景不可靠），为与预览的
  已知差异，后续需要时做行内图片 widget

### 右键菜单体系（2026-10-16 实施）

- 全应用屏蔽 webview 原生右键；**编辑器内容与所有输入框豁免**（复制/粘贴依赖原生菜单，WebView2 无法用 JS 可靠复刻粘贴）
- 各功能区自定义菜单：
  - 侧栏「文件」：空白处 = 新建文件（自动补 `.md`）/ 新建文件夹 / 刷新（**只刷新目录树、保持展开态**，替代原「整界面刷新」）；
    行上 = 打开 / 重命名 / 在资源管理器中显示 / 删除（**移入回收站**；正在编辑的文件拒绝改名/删除，防 tab 路径失效）
  - 侧栏「云端」：空白处 = 新建文件（If-None-Match，已存在报冲突不覆盖）/ 新建文件夹 / 刷新；行菜单迁移共享组件
  - 文件 tab：关闭 / 关闭其他 / 关闭右侧 / 关闭全部（未保存的逐个弹确认）；tab 栏空白 = 新建文件
  - 顶栏：最小化 / 最大化|还原（**macOS 无此项**）/ 全屏切换 / 关闭
- 新增 Rust 命令：`create_directory` / `rename_path` / `delete_to_trash`（trash crate，走系统回收站）/
  `reveal_in_explorer`（Windows 资源管理器定位选中 / macOS Finder 显示）
- 共享组件 `ContextMenu`（zustand store + 全局 Host 渲染一次）；外点关闭走 **capture 阶段**
  （内容区既有 `onMouseDown` stopPropagation 不再拦住关闭）
- i18n 15 语言同步（sidebar ×7 / tabbar ×4 / window ×2）

### 全屏逻辑修复（2026-10-16 实施）

- **修复「最大化状态下进全屏是假全屏」**（实测：任务栏变黑但窗口底部不顶满）：
  `toggleFullscreen` 进入前先取消最大化（与 `enterFullscreen` 对齐——WebView2 的 HTML5 fullscreen
  从最大化窗口触发只能小窗全屏）
- 退出全屏后**恢复进入前的最大化状态**；演示模式恢复改 set 语义（`plugin:window|maximize`），
  防止与 toggle 的恢复互相取消
- 右上角新增**全屏按钮**（顺序：最小化 / 最大化 / 全屏 / 关闭——全屏紧邻关闭左侧；间距收紧 w-9）；
  macOS 中键**如实标注「进入/退出全屏」**（其实现即原生全屏切换），右键菜单 mac 隐藏「最大化」项
- **修复双击顶栏空白切换最大化从未生效**（mousedown 立即启动 OS 拖动循环吞掉双击第二击
  → 改为位移超 4px 才启动拖动，与 TabBar 拖拽同款手法）
- 新增 **F11** 切换全屏快捷键（keybindings 体系，可在设置-快捷键自定义）

### 同日批次其他（2026-10-16）

- 代码块悬浮控件重构：右上角「换行 / 复制」（Typora 风格，悬停显现，去掉常驻背景条）+ `editor.copied` 词条
- 文档标题派生 `docTitle.ts`（含 `tests/docTitle.test.ts`，测试 9 文件 / 154 pass）
- 「保存到云端」对话框组件化为 `CloudSaveDialog.tsx`，记住上次成功保存的目录（`webdavSaveLastDir`，persist v9）
- 云端目录树行结构统一为本地同款「三角展开 + 名称进入」（点三角就地展开、点名称进目录）

## v0.3.3

> 本版主题：**自定义 CSS 升级为「自定义主题」** —— 保存即生成、自动选中、立即生效；
> 激活态与观感永远一致。另有实时模式点击定位错位修复（根因：block widget 的 CSS margin
> 不进 CodeMirror 高度图）、保存前自动清洗、清除按钮二次确认、主题设计规范文档等。

### 追加（2026-09-24）：自定义 CSS 升级为「自定义主题」

**背景（为什么重构）**：原「自定义 CSS」的设计意图是「以更高优先级注入」，但实测
**注入后毫无反应**。诊断出两层根因：

1. **保存路径与加载路径是两套实现**：`App.tsx` 启动加载会做 `:root` → `:root.theme-x`
   特异性提升，而 `SettingsModal` 保存时注入的是**原始文本**（少了这一步）⇒
   `:root { --x }` 的 (0,1,0) 被主题 `:root.theme-x { --x }` 的 (0,2,0) 压过，
   必须重启（走加载路径）才生效——提示语「保存并重启后生效」掩盖的正是这个 bug
2. **「最高优先级」从未真正落地**：「排在最后」只能赢**同特异性**的平局；主题普遍用
   更高特异性的选择器（变量 `:root.theme-<name>` (0,2,0)、元素
   `.editor-content.theme-<name> <el>` (0,2,1)），用户写最自然的 `:root{}` / 
   `.editor-content h1{}`（(0,1,0) / (0,1,1)）必然输

**产品语义重构（用户拍板）**：自定义 CSS 不再是「全局补丁」，而是**定义「自定义主题」**：

- **自定义主题 = 基底主题 + user.css**：基底 = 保存时的当前主题（`settingsStore.customCssBase`）。
  「在织锦上只改一个强调色」得到的是「织锦 + 新色」而不是「默认底 + 新色」
- **保存即生成并自动选中**：主题列表首位出现「自定义主题」；激活态与观感从此永远一致
- **user.css 只在自定义主题下生效**（其它主题不叠加）——这是修掉「选了 A 看到 B」恍惚感的关键
- **清空回落**：清空并保存 ⇒ 条目消失，回落基底主题
- **三个消费点对齐**（全部「user.css 非空才显示」）：设置面板列表（首位）/
  右上角调色板菜单（末条 + 分隔线）/ 演示 HUD 菜单（首条）

**实现要点**：

- **选择器归一 + 提权**（`src/lib/userCss.ts`）：粘贴整份主题时 `:root.theme-brocade` 归一为
  `:root.theme-custom`（只归一不加前缀——双主题类永不匹配，这是首轮实现踩的坑）；微调时
  裸选择器追加 `:root.theme-custom` 前缀提权。**不用 `!important`**：作用域前缀已能稳定胜出，
  且用户自己后面的规则仍能覆盖前面的。`@media`/`@supports` 递归改写；
  `@keyframes`/`@font-face`/`@page` 原样保留（块内容不是选择器）
- **单一注入入口**（`src/lib/themeLoader.ts` 的 `applyThemeStyles`）：启动加载与保存共用，
  杜绝「两条路径各写一份、保存那条漏提权」的历史重演
- **保存前自动清洗**（`sanitizeUserCss`）：剥离行首行号（真实踩坑：从聊天窗口复制主题带着
  行号，裸数字让 CSS 解析在第一处断掉、其后全部静默失效）与零宽字符。行号剥离带防误伤
  门槛（>50% 非空行命中才动手；纯数字行保留；`12:` 时间戳形态不匹配）；清洗结果回写文本框
- **清除按钮 + 二次确认**：复用关闭未保存 tab 的弹窗样式（`tab-close-dialog`）
- **右上角菜单即时性**：Toolbar 的 `hasUserCss` 原本只在挂载时读一次，设置面板里的保存/清除
  它感知不到 ⇒ 改为每次打开主题菜单时重读（同模板菜单「打开即刷新」先例）
- **演示模式**：HUD 主题菜单同样出现「自定义主题」；变量 = 基底变量块 + user.css 变量块
  （归一后合并），元素规则照旧丢弃
- persist v5 → **v6**（新增 `customCssBase`，存量存档补默认值）
- 测试：`tests/userCss.test.ts` 24 条（归一 / 提权 / 清洗），`npm test` 90 → **114 条**

### 修复（2026-09-24）：实时模式点击定位错位一行

**症状**：实时模式点击内容时焦点大概率落到下一行（点第一行、激活第二行），引用、代码块、
图片等块级元素尤其明显；源码模式正常。

**主根因：block widget 的 CSS `margin` 不进 CodeMirror 高度图**（源码级定位）：

- CM6 高度测量只取 `getBoundingClientRect().height`（**不含 margin**，
  `@codemirror/view` 的 `measureVisibleLineHeights`）；其 margin 补偿（`spaceAbove`）只在嵌套
  `BlockWrapperTile` 内部递归时计算，顶层块 widget 恒为 0
- `cm-live-blocks.ts` 给所有块 widget 宿主设了 `margin: 0.6em 0`（±19px）⇒ heightMap 与视觉
  **逐 widget 累积偏移** ⇒ `posAtCoords` 按 heightMap 命中 ⇒ 点击视觉第 N 行、焦点在第 N+1 行
- 未测量区域按 `estimatedHeight`（默认 -1 → 1 行高）估算，图片实际 200–400px ⇒
  刚滚动到新区域时偏差最大——解释「大概率」而非恒定
- 引用行本身无 widget（走 lineClass 装饰），但上方有图片/代码块时累积偏移传导——
  解释「引用也错位」

**次根因**：点击 widget 下半部走 `posAtCoords` 对非 Text block 的 `PosAssoc(block.to, -1)` 分支，
被替换行 DOM 不存在时 `inlineDOMNearPos` 的 `before` 落到上一行 ⇒ 光标重映射到上一行。

**修法**：

1. `.cm-live-block` / `.cm-live-block--properties` 的 margin 改为等值 padding
   （padding 在 rect 内 ⇒ 间距进入高度图）；properties 用 `calc()` 保持原占位
2. block replace 范围注册进 `EditorView.atomicRanges` ⇒ 点击 widget 中间时光标确定推到
   范围边界，不再走重映射路径

**A/B 实测**（Playwright + 真实 dev server + 真实扩展链路，21 采样点）：margin 版复现
**14 处错位（全部 +1 行，与用户报告完全一致）**；padding 版 **21/21 全过**。
用户验收：「测试了，点击定位准了，很好」。

### 追加（2026-09-24）：主题设计规范文档 + 织锦测试主题

- **`docs/THEME-DESIGN-SPEC.md`**（14 章 + 2 附录）：令牌分层总览、每模块的
  定义/清单/指引/效果/示例、check-themes 六项门禁、反模式清单、明暗双模式规范、
  新增主题检查清单；附录 A 令牌总表标注状态（`●` 已接入 / `○` 已声明待接入）
- **织锦（`brocade.css`）**：纹路 / 流光能力的**开发用测试主题**——第一个使用
  `--<region>-deco-*`（四区域纹路）与 `--<region>-sheen-*`（工具栏/状态栏流光）的主题，
  `--texture-grid/dots/paper` 预设的首次真实引用。**不注册 `theme.json`、不随版本发布**
  （用户明确：测试主题，不作为正式主题发布）；经真实渲染验证（计算样式 + 像素差分）
- README / help.md 及镜像同步「自定义主题」说明；主题清单保持 15 个口径

### 追加（2026-10-09）：演示模式三项 —— 行内代码折行修复 + HUD 排版旋钮 + `***` 分栏

**来源**：用户 issue #5（标题「过长的行内代码会被截断」）—— 正文同时提出了
「演示模式字体/字形/大小/边距自定义」与「moonslide 式分栏」两项诉求。

**① Bug 修复：演示模式行内代码被截断**

- **根因**：`.ys-slide code` 只声明了颜色/内边距/字号/字体，**没有任何折行属性**。
  `"{:=^20}".format("python")` 这类无断点 token 会形成一个不可断的行盒，在
  `.ys-slide{overflow:auto}` + `.yizi-slideshow{overflow:hidden}` 下表现为「被截断」
- **为什么预览能折行、演示不能**：主题里写的是
  `.editor-content.theme-<id> code { word-break: break-all; overflow-wrap: break-word;
  box-decoration-break: clone }`，而演示根节点带 `theme-<id>` 却**不带 `editor-content`**
  ⇒ 该规则永不命中。修法：把这套属性补到 `.ys-slide code` 上（取值与预览侧逐字一致）
- **必须的复位**：`.ys-slide code` 的选择器更宽，会连带命中 `pre` 内的 code；
  `.ys-slide pre code` 显式复位 `white-space: pre` / `word-break: normal` /
  `box-decoration-break: slice`，否则长代码行会折行、缩进与行号全部错位
- 长 URL 等无断点**纯文本**同样加了 `overflow-wrap: break-word`（同根因）；
  `.ys-slide pre` 加 `max-width: 100%` 使分栏内也能正常横向滚动
- `.ys-title`（左上角文档名）被单行省略号截断 ⇒ 补 `title` 属性，悬停可看完整值

**② 新增：演示 HUD 排版与内容区（字体 / 字重 / 字号 / 内容填充宽度 / 高度）**

- HUD 新增 `Aa` 图标，面板内可实时调整：字体（跟随主题/无衬线/衬线/等宽）、
  字重（300–700）、字号（70%–160%）、**内容填充宽度/高度（50%–95%）**，带「恢复默认」
- **内容填充宽度/高度 = 内容区占整屏的比例**，它是内容区大小的**唯一**依据。
  用户反馈「只调整页边距是不改变视觉效果的」——根因是各版式写死了行宽上限：
  宽窗口上内容宽度被 rem 上限钉住，页边距怎么调都看不出来。修法：把 **9 处**
  行宽上限（`.ys-slide > *` 66rem、内容页 `p/li` 58rem、目录 `ol` 56rem、
  列表页 `ol/ul` 54rem、路线图 `ul` 50rem、封面副文 42rem、引用 `> *` 56rem、
  代码 `> *` / 图表 `> *` 72rem）**全部改为 100%**，并把 **4 处**写死的
  `padding-top: 10vh` 改为按填充高度换算 ⇒ 拉动滑杆一定能看到变化
- **默认值不产出任何行内变量** ⇒ 没调过的演示与本次改动前**逐像素一致**：
  默认 82%×84% 恰好等于原来的 `9vw` / `8vh` 页边距；4 处 `padding-top` 换算后默认仍为 10vh；
  `.ys-layout-quote` 的多余留白（左右 +2vw、下方 +6vh）也原样保留
- 变量写成 `.yizi-slideshow` 根节点的**行内 style**（而非 `documentElement`）：
  作用域限定在演示子树、退出演示自动失效、不污染预览/编辑器。默认值声明在 `globals.css` 的 `--ys-*`
- 字体存 **id 而非字体栈**：字体栈将来改名不会让存量存档失效
- **键盘守卫**：面板里的下拉框/滑杆需要方向键，不能被翻页快捷键抢走（`Esc` 仍关闭面板）；
  滚轮悬停在面板/菜单上不再误翻页（顺带修掉 `.ys-theme-menu` 的既有问题）
- persist **v7 → v8**：「页边距缩放」被「内容填充宽度/高度」取代 —— `slidePadScale` 已无消费点，
  migrate 里显式 `delete`（否则会被 persist 反复写回存档）；新键收敛到 50~95。
  `clampNumber` 只接受数字与数字字符串，`null`/`''`/布尔一律视为「未设置」
  —— `Number(null) === 0` 会把缺失的存档静默归零
- **连带修掉滚轮翻页的一个坑**：内边距也计入 `scrollHeight`，而填充高度会把上下内边距做得很大
  （50% ⇒ 上下各 25vh）。于是「内容已完整显示」时 `scrollHeight` 仍大于 `clientHeight`，
  滚轮判定为「可滚动」⇒ 只滚那段**空白内边距**而不翻页（用户实测发现）。修法：
  可滚动量改为 `max(0, scrollHeight - paddingBottom - clientHeight)`（扣掉底部内边距，
  即按「内容底部对齐视口底部」判断），并把向下滚动夹在该上界内，不再滚进空白

**③ 新增：`***` 分栏**

- 页内用**单独成行的 `***`**（标准 Markdown 主题分割线）分栏；与 `---` = 分页并列，
  二者都是标准分割线，语义分开，**零新语法**
- **不做任何结构推断**（如「同级小标题自动分栏」）：真实文档里同级标题常常只是层级，
  误判率高且用户无法关闭；显式标记比智能猜测更可预测
- `splitColumns()` 与 `splitSlides()` 对称：fence 感知（围栏内的 `***` 是内容）、
  逐字匹配（前导空格不触发）；空栏丢弃；**返回长度 1 = 未分栏**
- **页标题不参与分栏**：页内**第一个标题块**（`#`~`######`）由 `splitColumns()` 抽成
  `intro`，作为整页标题渲染在分栏之上。用户反馈：标题若落进第 1 栏，会表现为
  「左栏带标题、右栏内容顶端高于标题」的错位。页标题**不包 div**、直接作为
  `.ys-slide` 的直接子元素 ⇒ 各版式的 `h2` 规则与 `> :first-child` 装饰仍能命中它，
  标题样式与不分栏时完全一致。想给每栏各写标题 ⇒ 把页标题写最前，再在页标题之后 `***`
- 栏首尾的**空行**会被裁掉（不动行首缩进 —— 缩进的代码块/嵌套列表是合法内容）
- 最多 4 栏，超出时后续内容**并入最后一栏**并 `console.warn`（内容不丢）
- `columns` 是 `Slide` 的**独立字段**，不新增 `SlideKind` ⇒ 与 14 种版式正交，
  `LAYOUT_KINDS.length === 14` 的口径不变
- `BlockType` 新增 `'columns'` 且**独占一块不参与合并**：否则 `scanBlocks` 会把跨栏的
  两个同类型块（如两个列表）合并成一个，版式推断结果随之改变
- 版式推断用「各栏重拼回去」的源，`columns === 1` 时与改动前逐字节一致
- 片段逐步显示扩展到栏内列表项（分栏页多包一层 `.ys-cols > .ys-col`，
  选择器抽成 `FRAGMENT_ITEM_SELECTOR` 常量防止两处漏改）
- `.ys-slide.ys-has-cols` 让页面容器退回单列 flex，避免与 `figure` 版的
  `display:grid`（45/55 栅格）冲突导致栏容器被塞进右半边
- **取舍**：`***` 不再渲染为字面 `<hr>`（需要页内分隔线请用 `___` 或 `- - -`）
- **修掉既有文档 bug**：`docs/slideshow-style-mapping.md` 此前把 `<!-- layout: two-col -->`
  当示例，而 `two-col` 并不在 `LAYOUT_KINDS` 里（只会 warn 并回落）—— 已改为合法值

**文档与校验**

- `help.md` / `src-tauri/help.md`（两份逐字节同步）：演示模式新增「分栏」「排版与页边距（HUD）」两节
- `README.md` / `src-tauri/readme.md`、`website/help.html`（`data-kw` 补 分栏/字体/字号/字重/页边距）
- 新增 `src/lib/slideTypography.ts` + `tests/slideTypography.test.ts`；`tests/slides.test.ts` 扩展
  `splitColumns` / `scanBlocks` / `detectLayout` 用例（测试总数 131 → 131+15）
- i18n：15 个语言文件各 +11 键（`check-i18n --strict` 通过，占位符一致）
- check-themes 无需改动：`--ys-*` 已在 `globals.css` 声明，而该脚本只校验**主题文件**里引用的变量

## v0.3.2

> 本版主题：**实时模式属性面板 + 主题令牌体系** —— front matter 按 Obsidian 式属性面板渲染
> （三模式规范显示 + 严格判定 + 属性类型系统）；主题扩展出区域 / 装饰 / 效果三层令牌并新增
> `check-themes` 六项门禁；默认主题改为「液态玻璃 Prism」并排列表第一位。
> 另有 HTML 导出大纲侧栏、WebDAV 加载预设、云端面包屑折叠与目录树逐层展开、Tab 拖动排序、
> 字体三通道、引用块与公式渲染修复等。

### 追加（2026-09-22）：WebDAV 设置面板「加载预设」 + 云端目录树增强

- **加载预设**：设置 → 云端存储，服务器地址框聚焦时出现「加载预设」按钮，
  一键填入坚果云地址 `https://dav.jianguoyun.com/dav/`（i18n 新增 `settings.cloudLoadPreset` × 15 语言）
- **面包屑折叠**：云端目录层级深时上级折成「…」并消除横向滚动，点「…」可下拉跳转隐藏层级
  （`MAX_CRUMBS = 2` + `min-w-0` 收缩）
- **目录树逐层展开**：点文件夹图标懒加载展开子层级（不再整页跳转），逐层浅色引导线

### 追加（2026-09-22）：Tab 标签拖动排序

- `editorStore` 新增 `moveTab`；TabBar 用**指针事件**拖拽而非 HTML5 DnD
  （Tauri 默认 `dragDropEnabled: true` 会把拖拽事件拦给原生文件拖放）
- 插入指示线 + 跟手浮层（透明度经三轮调整：太实像错误提示、太虚看不见）

### 追加（2026-09-22）：切换视图模式时不再被动下滚

- **根因**：跨模式「阅读锚点补偿」把旧视口 1/3 处那行在新模式里也摆到 1/3 处，
  但两模式**顶部留白不同**（预览有 margin/padding，源码有元信息行 + CM padding）⇒ 明明在顶部却被滚走
- **修法**：快照时记 `atTop`（`scrollTop <= 1`），顶部时整段跳过补偿
  （位置本身即语义时，补偿必须让位）。用户验收：「非常好，改的很好」

### 追加（2026-09-23）：HTML 导出新增左侧大纲侧栏

- **仅 HTML 导出注入**（`src/styles/export-toc.css` 经 `?inline` 内联），PDF / 打印不带 ——
  屏幕导航元素不该印到纸面
- 大纲取自**渲染后的** `h1[id]..h6[id]`（与正文同源 ⇒ 锚点必然对得上，无需重跑 Markdown）；
  heading 文本过 `esc()` 转义，防文档内 HTML 在导出文件里执行
- **悬浮圆角卡片**：sticky 吸顶、背景/阴影读 `--editor-surface` / `--menu-shadow`（随主题）；
  `top` 由导出页内小脚本**实测首个标题底部**对齐（各主题留白/字号不同，写死必偏）；
  `max-height: calc(100vh - var(--toc-top))` 兜底超长大纲，不撑出屏幕下边缘
- 窄屏（≤720px）媒体查询把侧栏收窄到 140px，不抢正文宽度

### 追加（2026-09-22）：默认动画改为「卡片推换」+ 动画选择持久化

- **默认切换动画**：水平滑动 → **卡片推换**（`cube`）。同时把「卡片推换」提到动画菜单**第一位**，其余顺序不变（菜单顺序 = 默认 → 柔和型 → 强烈型）
- **动画选择持久化**：原先 `anim` 是 `Slideshow` 组件内的 `useState`，每次进入演示模式都退回默认值；现改为 `settingsStore.slideAnim`（zustand persist → `localStorage` 的 `yizimarkdown-settings`），选过就记住
- `SlideAnim` 类型从 `Slideshow.tsx` 移到 `src/lib/slideTiles.ts`（动画注册表所在模块）：持久化字段在 store 里也要用它，避免在 store 里退化成 `string`
- 无 persist 版本号变更：新字段由 zustand persist 的默认浅合并从初始值补齐，存量存档不受影响


### 追加（2026-09-22）：主题体系扩展 —— 区域 + 装饰 + 效果三层令牌

**背景（为什么要做）**：`liquidglass-prism` 主题（529 行）一个新变量都没引入，全靠
`.theme-x .toolbar` / `.sidebar` / `.statusbar` 选择器 + 字面量硬怼，甚至要用
`[class*="menu"]` + `z-index: 99999 !important` 才够得着下拉菜单。根因是**顶部工具栏没有自己的变量**：
`.toolbar` 与编辑器内容区共用 `--editor-surface`，主题只能借用 `--sel-toolbar-bg`（本意是划词工具栏）。

**三层令牌（全部纯增量 + fallback 链 ⇒ 现有 16 个主题一行不改、视觉逐像素不变）**

- **区域令牌**：`--toolbar-*` / `--tabbar-*` / `--sidebar-*` / `--statusbar-*` / `--menu-*` /
  `--dialog-*` / `--overlay-bg`，值全部回退到既有基础层。菜单/弹窗/遮罩此前**完全没有令牌**
- **装饰层**：`--<region>-deco-image/size/repeat/blend`（走区域自身背景图层，天然在内容之下）
  + `--<region>-sheen-image/size/anim`（走区域 `::after`，z-index:1，在下拉菜单 z-50 之下）。
  配 4 个通用 keyframes（`deco-sweep` / `deco-sweep-back` / `deco-pulse` / `deco-drift`）⇒
  主题**只给值就能加纹路与流动光影**，不必写选择器、不必自带动画、不必抢层级。
  刻意**不用 `isolation: isolate`**：那会把区域的层叠上下文封起来，区域内的下拉菜单就压不过编辑器内容了。
  装饰动画遵循 `prefers-reduced-motion`（系统开启"减少动效"时静止）
- **效果令牌**：`--radius-xs/sm/md/lg/xl`（`--radius-md` 接 `--border-radius`，兑现各主题注释里
  "全局圆角半径"的承诺）、`--shadow-1/2/3`、`--dur-*`、`--ease-*`，以及纹理预设
  `--texture-diagonal/grid/dots/paper/shine`（用 `currentColor` 派生，自动跟随区域文字色）
- **代码 / 语法令牌**：`--code-*` 共 28 个。此前实时编辑与源码模式的 **25 种 token 全挤在
  `--editor-accent` / `--editor-text` / `--editor-border` 三个颜色上 ⇒ 所有主题的代码都是单色的**。
  同时用 `src/styles/hljs-theme.css` 取代全局引入的 `highlight.js/styles/github.css`
  （后者把预览代码块颜色写死成 GitHub 浅色主题，完全不受主题影响）。
  默认值取法刻意分开：语法 token 用 GitHub 调色板（预览代码块零变化）、markdown 角色 token
  保持强调色（实时编辑正文零变化）⇒ 两套配色首次统一且各自都不回退
- **预览排版令牌**：`--h1-color` / `--quote-*` / `--inline-code-*` / `--table-*` / `--hr-color` /
  `--link-color`，经 Tailwind prose 的 `--tw-prose-*` 注入 —— **没有特异性之争**，prose 本来就靠变量驱动

**修掉的"假旋钮"（定义了但全仓无人消费）**

- `--editor-text-muted`：`Toolbar.tsx` 引用了它但全局从未定义 ⇒ 颜色静默回落为继承值
- `--border-radius`：16 个主题都声明"全局圆角半径"，但 UI 层零消费（工具栏/弹窗/菜单全用写死 px）
- `--editor-h1/2/3`：16 个主题都声明，但全仓只有 `slideshow.css` 消费 —— 预览区标题色被各主题自己的
  `h1 { color: … }` 规则接管。逐主题审计（`h1` 规则里是否写死颜色）：**3 个主题（magazine / minimal / tech）
  规则不设颜色，变量本来就已经生效**；**11 个主题写死的颜色恰好等于其声明的 `--editor-h1`**
  ⇒ 删掉这行冗余写死值是零视觉变化、变量随之生效；2 个玻璃主题（liquidglass / liquidglass-prism）
  的 h1 走渐变文字填充（`-webkit-text-fill-color: transparent` + `background-clip: text`），
  没有 `color:`，单个颜色变量对它们本就不适用
- `.settings-modal-container` 写死 `'Inter'` 字体栈，绕过 `--font-sans`

**新增护栏 `scripts/check-themes.mjs`（已接入 `npm run build`）**

CSS 变量写错名字不报错、只静默失效 —— 这是主题作者最大的坑（`--editor-h1/2/3` 就是实例）。
六项检查：变量白名单（拼错即失败）、亮/暗一致性、死声明、命名一致性、反模式计数、双目录漂移。
三处假阳性防护（都是实际踩出来的）：字体/圆角/装饰几何类变量不参与亮暗一致性检查；
主题文件自身算消费点；**扫描反模式前先剥掉注释**（否则文档里提到 `!important` 会被算成反模式）。

**liquidglass-prism 用新令牌重写**：529 → 411 行，**反模式 14 处 → 0 处**。
工具栏/侧栏/状态栏/菜单的选择器硬怼全部消失，改为给令牌值；剩下的是预览排版的结构性装饰
（渐变文字、多重内阴影、伪元素光带）与令牌声明，这些无法用单个值表达。

**未做（有意）**：`--editor-selection`（选中文字色）**没有接线** —— 实测暗色主题下接上后
选中文字对比度从 7.65:1 掉到 3.05:1（低于 WCAG AA 4.5:1）。问题在令牌语义本身
（它与 `--editor-selection-bg` 同色相），需先重新定义语义再接线。

**跟进（同日）：接线三处遗留项**

- **`--editor-h1/2/3` 接线**：逐主题审计后发现 16 个主题里 3 个（magazine / minimal / tech）的 h1 规则
  本来就不设颜色（变量早已生效），11 个把颜色写死在规则里。删除其中 **48 条**「写死值恰好等于同模式
  声明值」的声明（亮色 33 + 暗色 15）：
  - 亮色全部零变化（值逐字符相同）
  - 5 个主题（cyberpunk / facebook / lychee / mint / violet）暗色也零变化
  - 3 个主题（academic / nature / vibrant）**没有暗色标题规则**，亮色值泄漏进暗色模式 —— 例如
    academic 暗色 h1 是 `#002FA7` 深藏蓝叠在 `#0d1117` 近黑底上（对比度约 1.4:1，几乎不可见）。
    删掉后走变量、取到主题声明的暗色值 `#5a7ce3` ⇒ **修好了**
  - 3 个主题（matrix / sunset / typewriter）各有两套暗色 h 规则，层叠顺序无法静态判定 ⇒ **只删亮色**
  - 迁移脚本的两条判据都是踩坑后才加的（值必须同模式相同；同级同模式存在多条规则一律跳过）：
    第一版没考虑"后一条覆盖前一条"，把 matrix 暗色 h2、sunset 暗色 h3 意外改掉了；同时删声明时
    吞掉了闭合花括号前的换行，造成缩进损伤
- **字体：`--font-mono` 不再被编辑器字体覆盖**：`App.tsx` 原先把用户选的编辑器字体（默认 MiSans，
  **比例字体**）写进 `--font-mono`，而该变量语义是"等宽编程字体"（globals.css 注释与各主题都按此声明）。
  已移除该写入 —— 编辑器正文字体本来就由 CodeMirror 主题直接应用（不经 CSS 变量），故编辑器显示不受影响。
  连带 Tailwind 的 `font-*` 工具类改为指向 `var(--font-sans/mono/serif)`（原先硬编码 DengXian 等，
  与变量完全脱钩）。实际影响面 **20 处**（`var(--font-mono)` 12 处 + `font-mono` 工具类 8 处），
  效果是代码与等宽输入框从比例字体变成真等宽。
  **更正**：此前口头估计的"90 处"是错的 —— 那个数字把 `--font-sans` 这类**声明**也算进了 `font-sans` 匹配
- **`liquidglass` 主题试点令牌化**：工具栏与侧栏的 `.theme-liquidglass .toolbar` / `.sidebar` 选择器硬怼
  改为给区域令牌值（新增 `--sidebar-shadow` / `--sidebar-blur` 并接进 `.sidebar`）。菜单那段
  （`[class*="menu"]` + `!important`）**刻意保留**：菜单表面写在各组件的 Tailwind 类里，没有集中
  CSS 规则可挂，需先把那些组件改读 `--menu-*` 才能安全删除 —— 先删会让该主题的下拉菜单丢玻璃样式

**修复（同日）：字体三角色解耦 —— 修掉上一轮「字体拆分」引入的回归**

上一轮把编辑器字体从 `--font-mono` 里摘出来时判断错了，造成两个问题：

- **源码字体设置失效**：`Editor.tsx` 里编辑器字体写的是 `var(--font-mono, ${fontFamily})` ——
  设置值只是**回退值**，而 `--font-mono` 一旦有定义（globals.css `:root` 里本来就有），
  那个回退永远用不到。删掉 App.tsx 写 `--font-mono` 那行后，编辑器被冻结在 CSS 声明的等宽栈上，
  改设置无效。当时的错误假设是"编辑器字体由 CodeMirror 主题直接应用、不经 CSS 变量"。
- **预览字体越权改界面**：`--font-sans` 被写入「预览字体」，而 `body { font-family: var(--font-sans) }`
  ⇒ 全应用界面文案跟着内容字体变。另外上一轮 P0 把 `.settings-modal-container` 的硬编码 `'Inter'`
  改成了 `var(--font-sans)`，让设置面板也一起吃到了这个泄漏（**这一处是本轮引入的**）。

**改法：拆成三个互不越权的角色**（`globals.css` 里逐个注释了用途）

| 变量 | 作用域 | 来源 |
| --- | --- | --- |
| `--font-ui` | 软件界面：设置面板 / 侧边栏 / tab / 状态栏 / 菜单 | **固定**，不由用户字体设置写入；主题可覆盖以获得风格差异 |
| `--font-editor` | 源码模式「可编辑的源码内容」 | 设置里的「编辑器字体」 |
| `--font-preview` | 预览 / 实时 / 演示模式「内容」 | 设置里的「预览字体」 |

- `body` / `.settings-modal-container` / `.selection-toolbar` 改读 `--font-ui`
- 预览面板与 `slideshow.css` 改读 `--font-preview`
- CodeMirror 主题按模式取变量：`var(--font-${实时 ? 'preview' : 'editor'}, …)`
  ⇒ 实时模式的内容字体跟随预览字体，源码模式跟随编辑器字体
- 结果：`var(--font-sans)` 现在**零真实消费**（只作为两个默认回退），预览字体不可能再泄漏到界面；
  `--font-mono` 回归"纯等宽"语义，不再被用户字体覆盖

**补充（同日）：实时模式的标题字体与预览对齐**

实时模式的定位是「可编辑的预览」，但它的标题此前只继承正文字体 —— 主题为设计指定的标题字体
（magazine / nature 用 `var(--font-serif)`）只在预览里生效，于是实时与预览观感不一致。

- 新增 `--font-heading` 令牌作为**单一来源**，预览与实时共用：默认 `var(--font-preview)`
  （即用户设置的预览字体），主题可在变量块里覆盖 ⇒ **主题优先**；没设主题的就回退到内容字体
- `cm-live-render.ts` 的 `.cm-md-h1..h6` 补上 `fontFamily: var(--font-heading)`
- magazine / nature 的 h1/h2/h3 规则由 `var(--font-serif)` 改为 `var(--font-heading)`，
  并在变量块里声明 `--font-heading: var(--font-serif)` ⇒ 两处共用同一来源
  （magazine 的 `th` 表头字体仍用 `--font-serif`，属另一处设计，未动）
- 分工明确为：用户设置管「正文字体」，主题管「标题字体」—— 后者优先


### 追加（2026-09-22）：元信息块（front matter）在三个模式下的规范显示

**根因：三个症状同源。** `@lezer/markdown`（CodeMirror 的 Markdown 解析器）**不认识 YAML front matter**
（包内搜不到任何 frontmatter / yaml 代码）。于是文档开头的 `---` / `title: …` / `---` 被按 CommonMark
解析成「第 1 行 = 分隔线」+「第 2~3 行 = setext 二级标题」（CommonMark 规定"文本行 + 紧跟 `---` 下划线"
就是 H2）。这一个事实同时解释：

- **源码模式"第二个 `---` 下面多一根下划线"**：`defaultHighlightStyle` 对 heading 标签就是
  `text-decoration: underline` + 粗体，而 setext 标题节点**跨越两行** ⇒ 下划线画在 `---` 那行下面
- **实时模式"顶部一根分割线 + 第一行变成 H2"**：第 1 行被渲染成 `<hr>`、`title:` 行被套上 `.cm-md-h2`
- 预览模式走的是另一条路：内联正则把整块删掉，所以什么都不显示

**为什么不写 lezer 块解析器**（看起来最"正统"）：块解析器的 `parse` 一旦调用 `cx.nextLine()` 消费了行，
就**不能再返回 false**（内置解析器全都遵守这条）。而"文档以 `---` 开头、却没有闭合 `---`"（就是普通
分隔线）是最常见的情况之一 —— 那时必须能退回原状。故改用 `StateField`：它拿得到全文，能安全判定。

**改动**

- 新增 `src/lib/frontMatter.ts` 作为**唯一事实源**：`splitFrontMatter(src) → { meta, body, range }`
  （额外给出字符偏移，供 CodeMirror 使用）。此前 `slides.ts` 与 `markdownRenderer.ts` **各有一份规则
  不一致的正则**（一个允许前导空行、一个不允许；对结尾换行的处理也不同）⇒ 同一份文档在演示模式与
  预览模式下可能给出不同判断。两者现在都委托给它，公开 API 与既有测试不变
- 新增 `src/lib/cm-frontmatter.ts`：`frontMatterField`（区间）+ `frontMatterLines`（给区间内每行套类），
  挂在**基础扩展**里 ⇒ 源码与实时模式同时生效
- `cm-live-render.ts` 的装饰构建在元信息区间内**整块跳过**（`enter` 返回 false 连子节点一起跳）
  ⇒ 分隔线与 H2 一起消失
- 样式（`globals.css`）做成"属性面板"观感：弱化文字色 + 0.92em + 淡背景 + 左侧强调色细线。两处刻意为之：
  ① 选择器**重复写一遍类名**提升特异性 —— CodeMirror 主题样式是运行时注入 `<head>` 的，与 globals.css
  的先后顺序不可控，单类会被它的 `.cm-line` padding 吃掉；② 下划线**必须命中 span** —— highlight 的
  下划线作用在生成的 `<span>` 上，而后代自己的 `text-decoration` 不会被祖先的 `none` 取消
- 新增 `tests/frontMatter.test.ts`（8 条），重点盯"不能误判"的边界：**没有闭合 `---` 时必须当正文**
  （否则整篇会被吞掉）、CRLF、只有元信息、前导空行、非键值行；`npm test` 纳入该文件，62 → **70 条**

**三模式的最终分工**：源码 = 原样（只去掉了错误的"标题"观感）；实时 = 弱化的元信息面板（仍可编辑）；
预览 = 隐藏（解析改为结构化，与另两个模式共用同一份实现）


### 追加（2026-09-22）：元信息判定改严格档 + 实时模式属性面板

**修掉的误判（用户实测）**：原规则 `/^\s*---…/` 有两处过宽 —— `^\s*` 允许前导空行；
对块内内容**不做任何校验** ⇒ 只要出现第二个 `---`，中间所有内容（哪怕整章正文）都被当元信息。
反例：
```md
---
第一段正文
---
第二段正文
```
⇒ 整块被套上元信息样式。**测试盲区**：原用例只覆盖了"没有闭合 `---`"，没覆盖这个更常见的反例。

**严格判定规则**（`src/lib/frontMatter.ts`）

```
是元信息 ⟺ 三条同时成立：
1. 第 1 行第 1 列就是 ---（不允许前导空行；与 Jekyll / Hugo / Obsidian 一致）
2. 存在闭合行 --- 或 ...
3. 块内每行 ∈ { 空行, # 注释, key: value, 缩进续行 }，且至少有一行 key: value
```

- 为什么不是"每行都必须 `key: value`"：合法 YAML 的列表与嵌套（`tags:` 换行缩进 `- a`）会被**误杀**
- 为什么"至少一行键值对"必需：`# 第一章` 在 YAML 里**就是注释**，光靠"注释行合法"挡不住散文
- key 必须是 ASCII 标识符 ⇒ 顺带把中文散文（`注意: 正文`）挡在门外
- 已知固有歧义（与 Obsidian 相同，不特殊处理）：`Note: this is prose` 本身就是合法 YAML 映射，只能当元信息

**新增 `parseProperties()`**：逐条给出属性名/值 + 字符偏移（键、值、整行），属性面板写回要用。

**实时模式属性面板**（`src/lib/cm-properties.ts`，仅实时模式挂载）

照抄项目已有的 `EditableTableWidget` 模式：Shadow DOM 隔离事件、原生控件、事件全部 `stopPropagation`、
**提交走 `view.dispatch` ⇒ 撤销/重做自动可用**、不 `preventDefault` beforeinput ⇒ **输入法可用**。

- 表格：第一列属性名（可改，类型跟随改名）+ 类型下拉，第二列按类型换控件，行尾删除，底部「+ 添加属性」
- 类型：自动（按值推断）/ 文本 / 数字 / 复选框 / 日期 / 日期和时间 / 列表
- **「常驻」与「编辑源码」靠同一个光标守卫共存**：点表格内部的事件被 `stopPropagation` 拦下
  ⇒ CM 光标不会进入块内 ⇒ 表格常驻可编辑；点「编辑源码」显式把选区放进块内 ⇒ 表格让位、
  原始 YAML 可编辑。**不需要额外状态**
- 类型按**属性名全局**存（`settingsStore.frontMatterTypes`，与 Obsidian 的 `types.json` 语义一致）。
  刻意不按文件路径索引：项目里没有任何按路径索引的持久化，且未命名新文件与云端文档都没有可靠本地路径

**两处 CodeMirror 约束（读 CM 源码确认，不是猜的）**

1. **跨行替换装饰必须由 StateField 提供，不能是 ViewPlugin**。CM 源码即
   `if (this.disallowBlockEffectsFor[index]) { if (deco.block) throw new RangeError("Block decorations may not be specified via plugins") }`
   —— 第一版写成 ViewPlugin 会**直接抛错**；已改为 StateField（与 `cm-live-blocks.ts` 的 `blockDecorField` 一致）
2. 行装饰与替换装饰**重叠不报错**（CM 源码里没有 "Overlapping" 这个错误）⇒ 不必为源码模式的行装饰加抑制逻辑
3. 属性面板**自己从文档算区间**（`frontMatterOf`），不读 `frontMatterField`：StateField 之间互相读取
   依赖扩展注册顺序，而两者挂在不同 compartment 里，顺序不保证

**i18n**：新增 `properties` 命名空间 12 个键 × 15 语言（走 `scripts/apply-i18n.mjs`），`check-i18n --strict` 缺失 0

**测试**：`tests/frontMatter.test.ts` 扩到 18 条，`npm test` 70 → **78 条**。其中两条旧断言按严格档
**有意改写**（原先断言"允许前导空行""忽略非键值行" —— 那两条宽松行为正是误判来源）

**未做（有意，记为后续）**：文档没有元信息时"创建元信息块"（需往第 1 行插入 `---` 空行 `---`，
涉及光标与撤销语义）；块状 YAML 列表的完整编辑（当前标记为只读，避免写坏结构）

**跟进（同日）：实测后修三个问题 + 属性表按 Obsidian 观感重做**

用户实测 5 项，其中 3 项有问题：

1. **「编辑源码」没反应**：光标守卫是 `sel.to > range.from`，而按钮把**折叠光标**放在 `range.from`（位置 0）
   ⇒ `0 > 0` 为假 ⇒ 判定为"在块外"、属性列表不消失。
   注意**不能**简单改成 `>=`：刚打开文档时光标本来就在 0，那样会一打开就看不到属性列表。
   正解是让按钮**选中整个块**（区间选区），守卫便明确判定为"在块内"
2. **判定规则过严（连带导致演示模式 title/author/date 全丢）**：用探针测 12 个真实样本，发现 4 处误杀 ——
   `publish.date:`（Hugo/Jekyll 常见的点号键）、`标题:`（YAML 允许非 ASCII 键）、`my key:`（plain scalar key 可含空格）、
   开头 BOM（Windows 常见）。放宽为「key 不要求 ASCII，但冒号后必须有空白或行尾」——
   后者专门挡掉 `https://example.com` 这类"看着像键值对其实是 URL"的行（`https:` 后面是 `/`）。
   误判防护仍在：仍需"块内至少一行键值对"，用户原反例依然正确拒掉。
   **已知固有歧义**（与 Obsidian 一致，已在测试里写明）：`注意: 这是正文`（半角冒号 + 空格）本身就是合法 YAML 映射
3. **front matter 的 `title` 从未接线**：`Slideshow.tsx` 只取了 `author`/`date`，左上角 `.ys-title`
   与章节名用的都是 `title` 属性（文档名）。改为 **front matter 的 title 优先，没有才用文档名**

**属性表按 Obsidian 观感重做**（用户反馈"现有属性值是生硬的下拉菜单、且在属性名右侧、属性名一栏极窄"）

- 行布局改为 **`[类型 icon] [属性名] [值]`**：类型 icon 在**行首**，点它弹出菜单（每项 = icon + 名称），
  取代原先摆在属性名右边的原生 `<select>`
- **去掉所有表格线**，改为 hover 时当前行出现圆角框 + 淡背景（与 Obsidian 一致）
- **属性名宽度按内容自适应**（`min-width: 5em; max-width: 45%`），修掉"极窄无法显示完整"
- 类型图标内联自 lucide 的图标节点数据（ISC）。**刻意不用 `lucide-react` 组件**：
  那是 React 组件，在 widget 里渲染要挂 React root，而 React 18 的 `createRoot` 是异步渲染，
  与 CodeMirror 在 `toDOM` 时同步测量 widget 高度的做法冲突（会闪会跳）；内联 SVG 保持纯 DOM，
  与 `EditableTableWidget` 的做法一致
- 保留左侧强调色竖线 + 淡背景（与源码模式的元信息块观感一致）

**顺带**：清掉 `slideshow.css` 里 **7 处幽灵变量** `--editor-text-muted`（从未定义，一直回落成硬编码灰色、
与主题脱钩）—— 与之前修 `Toolbar` 那处同类。全仓现已无残留。

**测试**：`tests/frontMatter.test.ts` 增至 22 条（新增点号键/中文键/BOM/URL 行/全角冒号），`npm test` **83 条**

**再跟进（同日）：类型菜单移到 light DOM + 属性名列对齐**

用户复测后剩两点，根因都不是"调参"，而是**结构性**问题：

1. **类型菜单太宽、且颜色与其它菜单不一致** —— 两个根因：
   - **颜色**：菜单原先渲染在 **Shadow DOM** 里，而主题对菜单的定制写在 **light DOM**
     （如液态玻璃主题的 `[class*="menu"] { … !important }`）。**样式不跨 shadow 边界**
     ⇒ 放在 shadow 里就拿不到主题的菜单外观，自然与其它菜单不一致。
     改为把菜单挂到 `document.body`，类名 `properties-type-menu`（**含 "menu" 以命中主题那类规则**），
     样式基线写在 `globals.css`，主题定制照常覆盖 ⇒ 与其它菜单同源
   - **太宽**：面板继承的是**编辑器字号**（默认 20px），而菜单里用 `em` ⇒ `0.88em ≈ 16px`，
     比应用 UI 菜单的 14px 大一圈。改为**绝对 px**（13px），宽度 `max-content` + `max-width: 200px`
   - 顺带用 `position: fixed` + 出屏翻转（下方/右侧放不下就向上/向左），
     避开 `.cm-scroller` 的 `overflow` 裁剪 —— 之前担心的"编辑器底部菜单被切掉"一并解决
2. **值列没左对齐**：属性名列原先**逐行按自身内容**定宽（`flex: 0 0 auto`），行与行宽度不同 ⇒
   值列起点参差。改为**取所有属性名里最宽的那个**（按显示列宽算，CJK 算 2 列）作为**共用的 `size`**，
   既对齐又不会为短名留出过多空白

**另一个交互坑（自测发现）**：「点外面关闭」原先用 **capture 阶段**监听，会在图标自身的 click 处理器
**之前**先关掉菜单 ⇒ 再点同一个图标会"关了又开"（切换失效）。改为 **bubble 阶段**
（图标与菜单项都已 `stopPropagation`，document 监听不会误触发），并加上"点另一个图标直接切换"
（`openFor` 记录菜单归属）。widget 被销毁时通过 `WidgetType.destroy` 收走挂在 body 上的菜单，避免残留。

**修复（同日）：切换视图模式时被被动下滚一段**

**现象**：明明已在页面最顶部，切换源码/并排/实时/预览后会自动下滚一点 —— 元信息显示不全，
液态玻璃 Prism 专门为预览设计的顶部留白也被吃掉。

**根因**：跨模式切换的「阅读锚点补偿」——它把"旧模式视口 1/3 处的那一行"当作锚点，
在新模式里把该行也摆到 1/3 处。但**两种模式的顶部留白并不相同**：预览有 `.editor-content` 的
`margin: 1.5em + padding: 2em`，而源码/实时里元信息还占着几行；且两边取锚点的判据也不同
（预览按"元素 bottom 越过 1/3 线"，编辑器按 `lineBlockAtHeight`）。于是同一 source line 在两边的 y 不同
⇒ 补偿时被被动下滚，正好把元信息与预览顶部留白顶出视野。

**修法**：记录「旧模式是否本来就在顶部」（`scrollTop <= 1`），**在顶部时完全不做补偿** ——
新模式本身就从顶部开始（CodeMirror 视图实例跨模式复用、scrollTop 保留；预览面板重新挂载也是 0）。

**顺带排除一个猜测**：怀疑是"大纲与页面对齐"导致的滚动，**不成立** —— `activeHeadingId` 只用于
大纲项高亮（`Sidebar.tsx:379`），不驱动任何滚动；其余 `scrollIntoView` 都在搜索跳转、
大纲点击（`navigateToLine`）与 `insertMarkdown` 里，均为用户触发，不在切模式路径上。

**修复（同日）：引用块渲染 —— 上下留白统一 + 去掉强加的引号**

**问题**：引用块在预览/并排右侧有两个毛病 —— (a) 下方多出一段边距，看起来像"引用里多了个空行"；
(b) 内容被强制加上首尾引号。

**根因**：
- 引号来自 Tailwind prose 的 `blockquote p:first-of-type::before { content: open-quote }`（及 last-of-type 的 close-quote）
- "多出的空行"来自两层叠加：prose 给 `p` 的 `margin: 1.25em` 在引用块内部变成**可见**的上下留白；
  各主题又各自写了 `margin: 1em 0` + 纵向 `padding 0.5~1em` ⇒ 合计 1.5~2em（就是那"一行"）

**改法**（统一为"半行左右"）：
- prose 基线（`tailwind.config.ts`）：`margin: 0.5em 0`、首尾段落外边距归零、`quotes: none` + 两条 `content: none`
  —— 引号用两道保险：`quotes: none` 让 `open-quote` 关键字不产生内容（不依赖特异性），
  `content: none` 直接改掉那两条伪元素规则
- 16 个主题：`margin` 纵向统一 0.5em、`padding` 纵向统一 0.5em（横向保留各自设计 1em/1.2em/1.5em）
  ⇒ 纵向合计 **1em ≈ 半行**（line-height 默认 2.0）

**⚠️ 过程中的事故（如实记录）**：批量改主题文件时我用了 PowerShell，而
`Get-Content -Raw` 会按系统 ANSI 解码 UTF-8 文件 ⇒ **16 个主题文件的中文注释全部变成乱码**
（含未跟踪的 prism）。这正是本 changelog 早先记过的坑（"PowerShell `Set-Content` 破坏 UTF-8 编码"），
我重复踩了一次。恢复过程：

- **受版本控制的 15 个文件**：`git checkout` 完美还原 ✓，再用 **Node 脚本**重新施加本会话的主题改动
  （标题色 48 条、`--font-heading`、引用块间距、liquidglass 区域令牌）
- **prism（未跟踪、无 git 副本）**：从 `src-tauri/target/debug/themes/` 的副本恢复结构
  → 逆转编码（UTF-8 当 GBK 读的逆运算，恢复代码与大部分注释）
  → **逐行**修补残留受损字符。逆转**有损**（47 处不可逆，主要是注释里 `═` 与换行），所以只能逐行修
- 中途还犯了第二个错：用 `[\s\S]*?` 做**跨文件**正则替换横幅，结果从文件头一路匹配到预览区横幅，
  **把中间的令牌块整段删掉**（文件从 14692 字符掉到 7401）⇒ 从备份恢复后改为逐行处理
- 最终状态：**全仓主题文件 0 乱码**、prism 变量声明数与备份一致（118 个）、`check-themes` 0 失败

**教训（写进流程）**：改这些文件**一律用 Node 脚本或编辑工具**（显式 UTF-8），
不用 PowerShell 的 `Get-Content`/`-replace`/`WriteAllText` 链路；批量替换**不做跨行/跨文件正则**。

**跟进（同日）：引用块"多一个空行"没修干净 —— 真因是各主题自己的 `p` 规则**

用户复测：13 个主题仍多一个空行（学术蓝/赛博朋克/Facebook/液态玻璃/杂志感/黑客帝国/极简风/
薄荷冰沙/自然风/落日熔金/科技感/复古打字机/活力橙），只有 prism、荔枝红、紫罗兰修好了。

**我上一轮的判断不完整**：我以为改 `tailwind.config.ts` 的 prose 覆盖就够了，但真正压住它的是**各主题自己**的
段落规则 —— `.editor-content.theme-x p { margin: 0 0 var(--paragraph-spacing) }`，特异性 **(0,2,1)**，
与 prose 生成的 `p:last-of-type{margin-bottom:0}` **同级**；而主题 CSS 是**运行时注入、排在后面**
⇒ **主题赢**，于是首尾段落的 `--paragraph-spacing`（1.5em）在引用块内部变成"多出来的一行"。
这解释了 13/3 的分布：荔枝红与紫罗兰的规则写作 `.theme-x p`（(0,1,1)），低于 prose 那条 ⇒ 它们被修好了。

**修法**：在 `globals.css` 里加一条**更高特异性**的规则（(0,2,2)）压住所有主题：

```css
.editor-content blockquote p:first-of-type { margin-top: 0; }
.editor-content blockquote p:last-of-type { margin-bottom: 0; }
```

已核对：没有任何主题存在 3 个类的 `p` 规则（即无更高特异性），所以这条在 16 个主题上都能赢。

**顺带修复**：`theme.json` 里 prism 的注册信息在上一轮 `git checkout` 时被一并回退了
（该目录整体还原），导致主题列表显示文件名而不是「液态玻璃 Prism」⇒ 已补回。

**⚠️ 为什么第一次修复"看起来没生效"**：Vite dev server 的文件监视器是 **2026-09-22 13:25** 启动的
（跑了两天），它**漏掉了 `globals.css` 这次写入的通知** —— 结果规则已在磁盘与 `dist/` 里、
HTTP 接口也能拉到，但 **HMR 从未推送给客户端**，客户端仍持有旧 CSS。用户那次的测试**无效**。
已重启 dev 进程树（仅本项目：`tauri dev` + `vite`，不动另一项目的 `next dev`），
重启后确认服务端已包含全部四条修复：`blockquote p:first/last-of-type`、`quotes: none`、区域令牌。

**修复（同日）：实时模式里公式块之后的内容不渲染（用户复测通过）**

**根因**在 `cm-live-blocks.ts` 的**多行 `$$…$$` 区间计算**，两处确凿缺陷：

1. **`endLine = j` 的兜底**：找不到闭合行时 `endLine` 会一路推到**文档最后一行**
   ⇒ `if (endLine > i)` 几乎恒真 ⇒ 生成了「从 `$$` 到文档末尾」的替换区间，
   把公式之后的全部内容一并盖掉
2. **闭合检测过严**：只认「整行恰好是 `$$`」，`\sqrt{\pi}$$`（闭合挂在行尾）这种写法
   **永远匹配不上** ⇒ 必然走上面那条兜底

**改法**：
- `endLine` 初值改为 `-1`，**找不到闭合就直接不生成替换** —— 宁可公式块显示为原始文本，
  也绝不能吞掉正文
- 闭合检测放宽为「**行尾是 `$$`**」，同时认「`$$` 独占一行」与「`…$$` 挂在行尾」两种写法

修复后用户复测：公式正常渲染、其后内容恢复渲染 ✓

**跟进（同日）：元信息行的 H2 折叠徽标（源码模式）**

用户反馈：源码模式下把鼠标移到元信息的 `title: …` 那行会冒出可折叠的 `H2` 胶囊，
而元信息不该有标题。**与前面同一根因** —— `@lezer` 把 `title: x` + 下一行 `---` 当成 setext 二级标题，
于是 `cm-heading-fold.ts` 的 `headingLevelAtLine()` 认成了 2（那个胶囊还会执行 `toggleFold`，
即**能折叠掉元信息**）。已在两个调用点跳过元信息区间：mousemove 判定 + `refreshIndicators()` 批量扫描。

顺带核对了其它标题消费点：实时模式的标题装饰早已用 `frontMatterOf` 跳过；
**大纲面板不受影响** —— 它用正则 `^#{1,6}\s+` 只认 ATX 标题，setext 根本进不去
（所以大纲里从来不会出现 `title:` 这种伪标题）。

**跟进（同日）：主题精简 —— 删除旧的液态玻璃，prism 成为默认并排第一**

- 删除 `src-tauri/themes/liquidglass.css`（含 `theme.json` 条目、`globals.css` 里
  `.theme-swatch-liquidglass` 死 CSS）
- **默认主题**改为 `liquidglass-prism`：`settingsStore.currentTheme` 与「恢复默认」的
  `DEFAULTS_APPEARANCE` 都指向新的 `DEFAULT_THEME` 常量
- **展示顺序**：`list_themes()`（Rust）按文件名排序，prism 排不到最前 ⇒ 新增
  `src/lib/themeOrder.ts` 的 `orderThemes()`，在**三个消费点**统一归位
  （工具栏主题菜单 / 设置面板 / 演示模式主题菜单）
- **persist 升到 v5**：迁移 `currentTheme === 'liquidglass'` → 默认主题 —— 该主题文件已删除，
  不迁移会让 `read_theme_css` 取不到文件、**整块主题空白**。只动这一种被删值，用户选过的其它主题不动
- 新增 `tests/themeOrder.test.ts`（顺序归位 + 兜住"改了 DEFAULT_THEME 却漏建主题文件"的手误）
  ⇒ `npm test` **90 条全过**；`check-themes` 由 2 项告警降至 **1 项**
- **⚠️ 删除主题文件必须连带清掉 `target/**/themes/` 里的副本**：`get_app_root()` 返回的是
  **可执行文件所在目录**（`main.rs:331`），dev 模式即 `target/debug/` ⇒ `list_themes()` 实际读的是
  **资源拷贝**而非 `src-tauri/themes/`。而 Tauri 的资源拷贝是**增量覆盖、不会删除源里已不存在的文件**，
  所以删了源文件，旧主题仍会出现在列表里（已全盘清理 `target/debug` / `target/release` /
  `target/release/bundle/portable` 三处，现均为 15 个）。
  注：这也是 `check-themes` 只扫 `src-tauri/themes/` 而不扫 `target` 的原因 —— 源才是事实源。
  **更正**：此前我说"运行时只读 `src-tauri/themes/`"不准确，dev 下读的是资源拷贝。

**跟进（同日）：`check-i18n.mjs` 补第三个方向的检查 —— "用到但未定义"**

原本只查「各语言之间的键齐不齐」，**查不到「代码用了、字典没有」** —— 而那才是更隐蔽的一类：
界面会直接显示 `settings.foo` 这种原始键名（不崩溃，等于没翻译）。现已补上：

- **静态** `t('ns.key')` → 必须存在于 `en.ts`，缺失即**退出码 1**（挡住构建）
- **静态裸键经局部包装器**：`const t = (k) => translate(lang, \`properties.${k}\`)` 之后的
  `t('editSource')` 不带命名空间 ⇒ **按本文件里定义的包装器补全前缀**再比对。
  （第一版漏了这一环 —— 我用"临时改名破坏测试"才发现新检查没抓到，是被另一条校验兜住的）
- **无命名空间且无包装器的裸键** ⇒ 报错（本项目约定所有键都带 `ns.`）
- **动态键**：模板字面量无法静态求值，按「前缀 + 取值来源」显式展开后比对：
  `i18nKey: 'xxx'` → `settings.xxx`（17 家 AI 供应商 + 插件配置）；
  `cm-properties.ts` 的 `TYPES` 枚举 → `properties.type{Auto,Text,Number,…}`
- **未声明来源的动态键前缀** ⇒ 告警（提醒补一条，否则是新的盲区）

当前：**静态 388 + 动态 26 全部已定义，缺失 0**。已用破坏性测试验证：临时把 `en.ts` 的 `editSource`
改名 → 报出 `静态 properties.editSource` 且退出码 1 → 已还原。

## v0.3.1


> 本版主题：**演示模式（幻灯片）体系重做** —— 版式推断改为注册表驱动、新增片段逐步显示与懒渲染；切换动画从"整页 mask 过渡"升级为**瓷砖转场**（每格持有前后两页的真实 DOM 克隆），动画菜单扩到 12 种。

**演示模式：瓷砖转场（本版核心）**

- 整页（背景 + 内容）切成 N 个单元，每格 = `overflow:hidden` 的窗口 + 一份【整页克隆】负偏移对齐（正面旧页 / 背面新页）⇒ 每格可独立做 2D/3D 变换与独立时序。CSS 无法对单个元素做分区变换，这是唯一解
- 克隆取【活 DOM】（`cloneNode`）而非 HTML 字符串：活 DOM 已含 postRender 产物（mermaid SVG、katex）与已转好的图片 data URL，字符串两者都缺
- 克隆必须滤掉状态类（`ys-active / ys-past / ys-future / ys-leaving`），否则命中隐藏规则、窗口里是空的
- 新增 `src/lib/slideTiles.ts`（纯函数、零依赖）：切割形状（方块 / 竖条 / 六边形）、延迟节奏（随机 / 波 / 行扫）、单格时长、收尾融合、3D 冲量全部配置化，CSS 只负责"怎么动"
- 12 种动画：柔和型 4（水平滑动 / 淡入淡出 / 轻微缩放 / 无动画）+ 强烈型 8（高斯溶解 / 百叶窗格 / 棋盘格子 / 百变立方 / 六角蜂巢 / 爆裂卡片 / 纵深穿梭 / 卡片推换）
- 重做三个：**百叶窗格**（旧版整页 mask 竖叶，背景与容器同色 ⇒ 背景完全隐形）、**高斯溶解**（12 个软边水渍互相吞并，替换原像素溶解）、**卡片推换**（原"立方体"改纯 2D 三阶段，方向语义修正为大众翻页直觉）
- 动画名统一四字（15 语言同步），"无动画"排菜单最后；删除"波浪"（与棋盘格子重复）与"三角"两个变体

**演示模式：版式注册表 / 片段 / 懒渲染**

- 版式推断改为**有序规则表** + 唯一事实源：新增版式 = 注册一条规则 + 一段 CSS；`scanBlocks` v2 供版式推断与片段标记共用
- 片段逐步显示**默认关闭**（优先级：页级注释 > HUD 运行时开关 > front matter；生效版式限 content / content-list / roadmap）；理由：目录页也要用户频繁点击才显示，不够人性
- 懒渲染：元数据全量、HTML 惰性（Map 缓存 + 窗口 `|i-h| ≤ 2`），section key 含窗口态 ⇒ 进出窗口即重挂载，顺带清理 postRender 与片段残留

**官网**

- `index.html` / `help.html` 两页接入百度统计

**本版踩坑（续号 13–20）**

- **`animation-delay` 未到时元素取【基值】**，基值必须等于关键帧 0% —— 一处没对齐就是"起手帧露出新页 / 影 / 被放大"。本版被它咬到四次（阴影层 opacity、爆裂背面、立方体卡片、纵深 0%）
- **`mask-image` 是离散属性**，切换点按【缓动后】的进度算：99% 偏移在 ease-out 下约 150ms 就触发，水渍只存在一瞬就退化成单个大圆。正解是让 mask 终值本身铺满，不做切换
- **`@keyframes` 只写 `to` 时 `from` 取底层值** ⇒ "收尾清 filter"的动画退化成 none→none 空操作，压不住前一条 `forwards`；正解是该属性单独一条动画、不设 `fill`
- **逐格 `filter: drop-shadow` = 每帧 N 次高斯模糊**：88 格让帧率从 60 掉到 34fps
- **正六边形铺砖**必须补出界格（`r`/`c` 从 -1 起），且 `h` 与行距不能取整，否则留空洞或相邻行互相压叠
- **变体类挂在容器自身**时，容器级规则要用 `.ys-deck.ys-anim-*`（无空格），后代写法静默不生效
- **3D 转场里改 `position`** 会让容器高度塌成 0、子页 `inset:0` 全塌（内容被顶到顶部溢出）
- **全屏尺度的 3D 立方体透视收益不足**：五轮迭代均被否决（"还是和横向滑动很像"），拆成"每格一个小立方体"反而成立 —— 单元尺度小，透视相对量才够

**修复**

- 目录页被误分段（片段标记范围过宽）
- 翻页时窗口内 DOM 末页透出闪现（用户报"以最后一页的谢谢观看作为过程动画，可是按顺序根本没到最后一页"）⇒ `ys-leaving` 机制（state 驱动，可见集合恰为 {旧页, 新页}）
- mask 类动画背景不参与（页面背景与容器同色 ⇒ mask 孔洞露出同色背景）
- 六角蜂巢铺砖空洞（奇数行左缘楔形 + 顶部三角未补格）；六角蜂巢的影是矩形 `box-shadow` ⇒ 每格外面勾出方角，整片看起来是一格格方块
- 卡片推换暗色主题下变白刺眼；白色 / 黑色舞台色按用户反馈去掉，回归主题背景色

**测试与门禁**

- 新增 `tests/slides.test.ts`（分页 / 版式推断 / 指令解析，46 条）与 `tests/slideTiles.test.ts`（瓷砖几何与时序，14 条）；`npm test` 改为 `node --test` 三文件
- 瓷砖几何的判据强调"不变量"：方块 / 竖条的**无缝覆盖**、六边形的**恰一覆盖**（射线法逐点判"恰在一个六边形内"—— 正是能抓住空洞 bug 的那条）、延迟模式的单调性
- `check-i18n --strict` 接入 `npm run build`：15 语言零缺失 + 占位符一致才允许构建
- 多语言独立交叉审计：15 语言 × 515 键，缺键 / 多余键 / 空值 / 占位符不符全部为 0

**其他**

- 版本号 0.3.1（五载体同步：`package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml` / `src-tauri/Cargo.lock` / `package-lock.json`）
- `help.md` / `docs/slideshow-style-mapping.md` 更新动画双表格与片段说明；`src-tauri/` 镜像同步
- `skills/slides-outline.md` + `skills/skills.json` v4：AI 提炼策略改为"默认零标记，用户明确要求分段演示才加 front matter"

### 追加（2026-09-21）：切换动画平台分离 + 小格闪烁

**平台分离架构（本次追加的核心）**

- 用户要求**两平台各自独立**：Windows 冻结在最初方案（实测"已经很好了"），macOS 用修复后的方案。做法是把基础 CSS 恢复为最初 Windows 方案（`dd0827d` 原样），文件末尾新增**平台分离层** —— 所有 `.ys-mac` 前缀规则仅 macOS（WKWebView）生效
- 配置层新增 `TileConfig.mac?: Partial<TileConfig>` + `tileConfigFor(cfg, isMac)`：同一变体可让两平台走不同模式 / 格尺寸 / 时序（如棋盘 Windows=flip+192px、macOS=shimmer+96px）
- JS 层按平台决定构件：`needsShade = isMac && anim === 'blinds'`（Windows 的影本来就在 keyframes 里，不需要独立影层）

| 变体 | Windows | macOS |
| --- | --- | --- |
| 棋盘格子 | flip + 192px（原方案，未动） | shimmer + 96px 小格 |
| 六角蜂巢 | shimmer + 112px（与 macOS 统一） | shimmer + 112px |
| 百叶窗格 | flip + 120px 竖条（原方案，未动） | flip + 120px（仅 CSS 层：noshadow + 独立影层） |
| 百变立方 / 爆裂卡片 / 纵深穿梭 | flip 原样 | flip 原样（未改动） |
| 高斯溶解 | `@property` mask 原样 | 淡入降级 |

**小格闪烁（shimmer，新增动画模式）**

- 新增 `TileMode = 'shimmer' | 'flip'`。shimmer 下**每格是一块纯色贴片**（不克隆页面、不做 3D）⇒ 无左右异色、无方块、无克隆开销，旧方案"140 个整页克隆打爆 WebKit tile 缓存"的问题从设计上消失
- **随机同主题异色**：每格随机取 `--editor-surface` 或 `--editor-accent`（约 55% / 45%）；**轻微渐显**：峰值透明度随机 0.14~0.40；**随机延迟错开** ⇒ 网格逐片亮起又消退，整体呈闪烁感
- 新页由**真实页面自身淡入**承担（与旧页交叉溶解），格子只作闪烁层
- 蜂巢两平台统一用此效果（按用户要求同步到 Windows）；棋盘在 macOS 使用

**macOS（WebKit / Safari 15）修复**

- **翻面黑块**：`preserve-3d` 层内用 keyframes 动画 `box-shadow`，WebKit 强制逐帧重绘 face，重绘间隙 `backface-visibility: hidden` 判定失效 ⇒ 背面被画成不透明黑块（亮色主题尤其刺眼；Chromium 无此问题）。macOS 改为 card 只动 `transform` + 影交给独立 shade 层（本体透明、静态 `box-shadow`、随延迟淡入）
- **影全部消失（computed `box-shadow: none`）**：`--ys-flip-shadow` 用 `color-mix()` 派生，而 `color-mix()` 需 Safari 16.2+；旧引擎上该声明无效会让自定义属性变成 **guaranteed-invalid**，导致所有消费点的 `box-shadow` 整条失效。macOS 改静态 `rgba(31, 41, 55, 0.3)`
- **溶解完全失效**：原方案用 `@property --ys-blob` 驱动 12 层 mask 动画，`@property` 需 Safari 16.4+（macOS 13.3+）⇒ 旧系统属性注册失败、mask 恒为初始值。macOS 降级为整页淡入
- **"只见内容动、不见方块"**：face 背景与页面背景同色 ⇒ 给 tile 铺 `--editor-surface` 作实体底座
- **蜂巢"叠出正方形"**：tile 是【矩形】窗口，铺色后 card 缩小时露出矩形块 ⇒ macOS 的 hex tile 改透明，六边形轮廓由 `clip-path` 保证
- **亮色下百叶窗叶片翻转变黑**：`preserve-3d` 的 card 是独立合成层，WebKit 在重绘间隙可能让 `backface-visibility` 判定失效、或背面纹理尚未光栅化完成就被 GPU 采样 —— card 自身无背景时露出的就是未初始化的黑色纹理。macOS 给 card 铺主题背景色作保险丝（Windows 走原方案不受影响）。此修复此前存在，在把基础 CSS 恢复为 dd0827d 原版时被一并清掉，本次恢复

**本次追加踩坑（续号 21–26）**

- **同类挂同一元素 ⇒ 必须复合选择器**：`.ys-mac` 与 `.ys-anim-*` 都在 `.ys-deck` 上，但覆盖被写成后代形式 `.ys-mac .ys-anim-hex ...` ⇒ 同元素永不匹配，全部 macOS 覆盖成为死代码（连续八轮"修复"从未进入渲染）。**规则：同元素多类一律 `.a.b`（无空格）**
- **CSS 自定义属性没有"双声明回退"**：无效值（如旧引擎不认的 `color-mix()`）会让变量本身 guaranteed-invalid，`var()` 的整条属性失效。**正解是整条替换变量值**
- **平台隔离铁律**：用户要求"两平台各自独立"时，任何修复都必须落在 `.ys-mac` 门控内；写进基础规则就等于改了另一个平台（本版曾把棋盘 shimmer / 百叶窗回退 / 溶解降级全写进基础规则，Windows 一并被改，被用户发现并指出）
- **不要让用户盲测**：macOS 12 上 Playwright WebKit 不可用，但**系统 WKWebView 就是应用真实引擎** —— 用 `swiftc` + `WKSnapshotConfiguration` 离屏快照最小复现页，页面内 `window.__runDiag()` 由 Swift 侧 `evaluateJavaScript` 调用回传 `getComputedStyle`，一轮即定位"覆盖未生效 / 影为 none"；配合像素扫描器检测**水平直边**（尖顶六边形铺砖不应有水平边）量化验证：修复前 tile 行边界跳变 42–45%，修复后 ≤3.6%
- **复现页要内联整份 CSS**：正则抽取规则会因注释里的花括号错位而丢规则（丢的正是关键的 `.ys-mac` 覆盖），一度误判复现失真
- **影的可见性由绘制层级决定**：影挂 card 之外的平层会被相邻格 face 遮挡 + 合成层排序压制；挂 face 自身溢出部分仍被相邻 face 盖住、且 hex 的 `clip-path` 会裁掉自身 `box-shadow`；放大 shade 本体则会在 face 缩小时大面积露出。**影色本体绝不能比 face 更大或错位**

**测试**

- 62 条（`node --test` 四文件）；新增平台矩阵与 `tileConfigFor` 覆盖合并语义两条判据
- 单元数上限按模式分档：shimmer（每格一个纯色贴片）≤600，flip（每格 2 份整页克隆）≤160

## v0.3.0

> 注：**v0.2.5 曾提交代码但从未发布**（无安装包、官网也未更新），其改动实际是随 v0.3.0 一起发布的，故已并入本条目，不单独成篇。

**WebDAV 云端存储（新功能）**

- **侧边栏新增「云端」标签页**：浏览服务器目录树（懒加载、面包屑、刷新），支持新建文件夹 / 重命名 / 删除（二次确认，删文件夹明确提示内容一并删除）
- **打开云端文档**：正文 + 文档中相对引用的图片一并镜像到本地缓存；缺图只提示数量，不阻断打开
- **保存到云端**：本地文档输入路径上传（相对引用的图片一并上传、**保持目录结构不改写 Markdown**）；已是云端文档则默认填它自己的远程路径，回车存回原处，也可改路径另存
- **Ctrl+S 写回云端**：云端文档的保存与自动保存都走「先写本地镜像、再 PUT 服务器」，**两步都成功才标记已保存**
- **冲突检测**：打开时记 ETag，保存带 `If-Match`；远程被改过则弹窗让用户选「覆盖服务器版本」或「放弃本地修改并重新加载」，**绝不静默覆盖**
- **云端目录自动刷新**：保存到云端后若正浏览该目录，自动重拉列表（事件解耦，不把列表状态提升为全局）
- **凭据存系统凭据库**（Windows 凭据管理器 / macOS 钥匙串）：不落配置文件、不进 localStorage、**不经过前端 IPC 边界**；设置页有「测试连接」并给出可操作的中文失败原因

**架构：本地缓存镜像 + 显式远程身份**

- 远程文档落地到 `~/Documents/yizimarkdown/webdav/<host>-<hash>/` 镜像，`FileTab.filePath` 指向镜像文件，另挂 `remote: { path, etag }` 作远程身份 → 自动保存判据、DOCX 导出的图片基准目录、侧边栏文件树、状态栏**全部零改动复用**
- 镜像是**可丢弃的派生物**（打开时总是重新 GET，服务器为真相），远程身份才是持久化的那一份
- 对比「纯内存 + filePath=null」：后者要在自动保存门控、导出、目录推导、保存分支四处加远程分支，还会与「未命名文档」去重冲突，且 DOCX 导出静默丢图
- 新增 `src-tauri/src/webdav.rs`（协议层）+ `src-tauri/src/remote_cache.rs`（镜像路径运算 + 相对引用解析 + 图片双向同步 + 打开/保存编排），12 个命令全为 `async`
- `quick-xml` / `percent-encoding` 由传递依赖提升为直接依赖，**未引入新 crate 树**
- `ai_keystore` 的 `entry()` 泛化为通用账号名，AI 密钥与 WebDAV 凭据共用一套 `*_secret` 实现

**文件对话框死锁修复（macOS 实测）**

- **同步命令 + blocking 对话框 = 主线程死锁**：`save_file_dialog` / `pick_and_read_file` / `pick_image_file` 是同步 Tauri 命令（运行在主线程），其内部 `blocking_save_file` / `blocking_pick_file` 会 `recv()` 阻塞主线程 → macOS 上保存面板一弹出就冻结、全应用转圈无法保存，**另存为 / 导出 DOCX / 导出 PDF / 插入图片 / 打开文件全部受影响**；改为 **async 命令 + `tauri::async_runtime::spawn_blocking`**，让对话框跑在阻塞线程池
- 与 v0.2.4 的 `export_pdf` 主线程死锁**同源**（同步命令里做阻塞等待），属同一类错误

**DOCX 导出字体降级机制**

- **新增 `word/fontTable.xml`**：为所用字体声明 `w:altName` 替代名链——正文 `Microsoft YaHei → PingFang SC → Noto Sans SC → Segoe UI → Arial`；等宽 `Cascadia Mono → Consolas → Courier New → DejaVu Sans Mono`；项目符号 `Wingdings → Segoe UI Symbol → Arial Unicode MS`；并按 `is_cjk_family()` 写 `w:charset`（86/00/02）、`w:family`、`w:pitch`，子元素顺序遵循 ECMA-376 `CT_Font`
- **接线**：`[Content_Types].xml` 加 Override + `document.xml.rels` 加 `rIdFontTable` + 打包 `word/fontTable.xml`（部件数 6 → 7）
- **`first_family()` 重写**：修两个缺陷——原实现取 CSS 栈里「第一个**带引号**的族」而非第一个族（`system-ui, 'MiSans'` 错取成 MiSans、`Inter, 'Microsoft YaHei'` 错取成微软雅黑）；且会把 `system-ui` / `sans-serif` 这类**非字体名**原样写进 `w:rFonts` → 新增引号感知切分 `split_font_stack()` + 关键字映射 `css_generic_to_font()`（→ `Microsoft YaHei` / `SimSun` / `Consolas`），空栈兜底 `Microsoft YaHei`
- **补齐脚本字体属性**：CodeBlock 样式与 `run()`/`code_run()` 的 mono 分支补 `w:eastAsia`，标题补 `w:cs`（默认 body==mono==MiSans 时是 no-op）
- **装有该字体时输出不变**：`w:altName` 只在主名称找不到时被读取 → 已装 MiSans 的机器导出结果与之前一致（已验证：样本 docx 里 `w:rFonts` 只出现 MiSans / Consolas，无任何替换名）

**踩坑记录（重点）**

1. **Tauri 参数名 camelCase ↔ snake_case 对不上只在运行时炸**：Rust 的 `remote_path` 要求前端传 `remotePath`，写成 `path` 时 **TS 拦不住**（invoke 参数无类型）、**Rust 单测也拦不住**（直接调函数、不过 IPC 边界），只在用户点「保存到云端」时抛 `missing required key` → 新增 `scripts/check-tauri-args.mjs` 静态比对两侧参数名并接入 build。**跨语言边界的契约要么有静态检查，要么就会在用户手里炸**
2. **WebDAV 不会隐式创建目录**：PUT 到不存在的目录返回 409 → 上传图片到 `images/`、或另存到多层新路径时直接失败 → 上传前逐级 MKCOL（已存在 405 视为成功）。**这个 bug 是接真实服务器（wsgidav）跑集成测试才发现的 —— 单测永远测不到，因为那是服务端行为**
3. **服务器返回的 href 带结尾斜杠**：集合 URL 必须以 `/` 结尾，故目录路径是 `/Notes/`，而 `parentPath()` 算出的是 `/Notes` —— **语义相同但字符串不相等**，直接比较会让自动刷新静默失效 → 新增 `normalizeRemotePath()` 统一用于路径比较
4. **朴素拼接路径产生双斜杠**：`` `${dir}/${name}` `` 在 dir 带尾斜杠时得到 `/Notes//doc.md`；服务器会折叠空段，文件落在 `/Notes/doc.md`，于是 tab 记的远程身份与云端列表不一致 → 去重失败、**重复开 tab**。**这是「路径未规范化」第二次咬人**，因此补了带回归测试的路径工具模块
5. **quick-xml 把 XML 实体作为独立事件**：`a&amp;b.md` 是 `Text("a")` + `GeneralRef("amp")` + `Text("b.md")` 三个事件，逐段**赋值**只剩最后一段（解析成 `b.md`）→ 必须**累积**并单独解析实体
6. **PROPFIND 属性可能跨 propstat 拆分**：Apache mod_dav 会把命中/未命中的属性拆到 200 与 404 两个 `<propstat>`，只读第一个会丢 `<resourcetype>` → **把目录误判成文件**；正确做法是按 `<response>` 合并、不关心 propstat 边界
7. **保存 ≠ 关闭**：实现「另存到云端」时套用「新建 tab + 关掉原 tab」，当目标就是该文档自己的远程路径时新建逻辑命中同一个 tab、紧接着被关掉 → 保存成功、文档消失（用户直接指出「保存操作不代表用户想关闭」）→ 改为**就地更新** tab。**把「转换身份」实现成「关掉再新建」是错的，即使最终状态看起来一样 —— 用户可见副作用（文档消失、滚动位置与撤销历史丢失）完全不同**
8. **静态检查脚本自己也会有 bug**：i18n 检查器最初只认单引号值，把 `en.ts` 里用双引号写的 `discard: "Don't Save"` 误判成「英文缺失」，差点去修一个不存在的 bug。**工具的输出也要先验证再行动 —— 尤其当它说某处有问题时，先读一眼原文**
9. **`w:altName` 在 WPS 下不被采纳**：按 ISO/IEC 29500-1 声明替代名链后，**WPS 打开仍提示「没有字体」并要求手动替换**，没有降级为微软雅黑——规范原文用的是 "should"（建议）而非强制 → **教训：规范里存在某机制 ≠ 实现会使用；投入前必须先让用户用探针实测**。WPS（国内主力环境）真正需要的是「字体内嵌」，本次未做（体积 / 字形子集化 / 字体授权待定）
10. **本机装了字体就测不出降级**：主名称命中时 `altName` 不会被读取 → 降级路径在开发机上永远不触发 → 必须另造一份**使用不存在字体名**的探针 docx（已固化为 `#[ignore]` 测试 `write_font_fallback_probe`，产出 `target/font-fallback-probe.docx`）
11. **同步命令里调 blocking 对话框 = 主线程死锁**（macOS 实测）：保存面板弹出即冻结、全应用转圈；`blocking_save_file` / `blocking_pick_file` 内部 `recv()` 阻塞主线程 → async 命令 + `spawn_blocking`
12. **CSS 通用族不是字体名**：`system-ui` / `-apple-system` / `BlinkMacSystemFont` / `sans-serif` / `serif` / `monospace` 原样进 `w:rFonts` 会被当成缺失字体 → 必须先映射为具体字体名

**Bug 修复**

- **重复打开同一云端文档会多开 tab**：按规范化路径去重（见踩坑 3、4）
- **保存到云端后文档被关闭**：改为就地转换 tab（见踩坑 7）
- **「保存到原处」被误报「文件已存在」**：原来一律用 `If-None-Match: *`（新建语义），对已存在文件会被判 412 → 按目标是否等于当前远程路径区分更新（`If-Match`，带冲突检测）与新建
- **在云端列表点开已打开且未保存的文档会丢编辑**：原无条件用服务器内容覆盖 → 现在只有本地无未保存修改时才覆盖，冲突弹窗的「放弃本地修改并重新加载」才强制覆盖
- **自动保存失败却显示「已保存」**：原自动保存用吞错误的调用且不 await 就无条件 `markAsSaved()` → 离线或 401 时显示已保存但实际没写成功。三处保存入口（Ctrl+S / 自动保存 / 另存为）收敛到同一实现，失败一律保持未保存并提示
- **另存为写盘失败被静默吞掉**：改用会抛错的调用并提示原因
- **文件大小提示文案错误**：云端文件悬停显示「N 项」配字节数，改为 `1.2 MB`
- **文件对话框主线程死锁（macOS 实测）**：`save_file_dialog` / `pick_and_read_file` / `pick_image_file` 原为同步命令，其内部 blocking 对话框调用会阻塞主线程 → 保存面板弹出即冻结，**另存为 / 导出 DOCX / 导出 PDF / 插入图片 / 打开文件全部受影响**；改为 async + `spawn_blocking`（见踩坑 11）
- **DOCX 字体名提取错误**：原实现取 CSS font-family 栈中「第一个**带引号**的族」而非第一个族（`system-ui, 'MiSans'` 会错取成 MiSans；`Inter, 'Microsoft YaHei'` 会错取成微软雅黑）→ 改为引号感知切分后取第一个族
- **DOCX 把 CSS 关键字当字体名**：`system-ui` / `-apple-system` / `sans-serif` / `serif` / `monospace` 等被原样写进 `w:rFonts`，会被阅读器当作「缺失字体」触发替换 → 映射为具体字体（`Microsoft YaHei` / `SimSun` / `Consolas`）
- **DOCX 代码块与标题的脚本字体缺失**：CodeBlock 样式与行内代码 run 未声明 `w:eastAsia`、标题未声明 `w:cs` → 补齐（默认配置下为 no-op，仅当源码字体与预览字体不同才生效）

**安全边界**

- **绝不上传用户本地文件**：图片只同步「相对路径」；绝对路径（`/…`、盘符）、`file://`、`data:`、`http(s)://` 一律跳过
- **路径穿越防护**：`..` 越出根目录一律拒绝，且本地与远程两侧允许层数**完全对称**（以远程文档目录层级为准）
- 远程文件名落地本地做**可逆**转义（Windows 非法字符、保留设备名、结尾点/空格），并用测试证明不同远程路径不会撞到同一个本地文件

**技术改进 / 测试**

- Rust 单测 **57 项通过**（新增 webdav 17 + remote_cache 14），dev 构建零警告
- 新增 `#[ignore]` 真实服务器集成测试：MKCOL → PUT → PROPFIND → GET → **过期 ETag 断言 412** → MOVE → DELETE；用 `wsgidav` 验证，覆盖匿名与 Basic 认证，并验证错误密码时的可读提示
- 前端新增 `tests/remotePath.test.ts`（**12 项**，`npm test`），含两条针对重复 tab bug 的回归测试
- 新增 `scripts/check-tauri-args.mjs`（18 个调用）与 `scripts/check-i18n.mjs`（498 键 × 15 语言，含**占位符一致性硬校验**），两者均接入 `npm run build`
- 测试放在 `tests/` 而非 `src/`：Vite 监视 `src/` 并对其中的文件变更触发页面重载，测试文件放里面会无谓打断热更新
- 15 种语言同步新增 62 个云端字符串；**顺带补齐历史欠账**（11 种语言各 11 键 + 西语另 15 键），15 种语言现已 **100% 完整**，`npm run check:i18n:strict` 零缺失并接入构建卡口；清掉 8 个已无引用的死键
- 手写 OOXML 部件 6 → 7（新增 `word/fontTable.xml`）：`content_types()` 加 Override、`doc_rels` 加 `fontTable` 关系；fontTable 以字体名为键，等宽与正文同名时跳过重复条目
- 单测从 27 项扩到 **57 项**（新增 webdav 17 + remote_cache 14 + 路径工具 12 项前端单测）；dev 构建零警告
- 新增 `scripts/make-portable.ps1` 组装便携版：**打包读的是 `src-tauri/` 下的文档副本**（`bundle.resources` 路径相对 `src-tauri/`），脚本先同步根目录文档并校验哈希，再校验 exe 版本号与 `tauri.conf.json` 一致，避免把旧文档或旧 exe 打进安装包

**其他**

- 官网：新增 WebDAV 功能卡片，hero 徽标 / JSON-LD / 三个下载链接一并升到 v0.3.0，更新日志面板补上 v0.3.0（v0.2.5 从未发布，其内容并入 v0.3.0 条目）；help.html 新增云端章节与 3 条 FAQ，设置分类由 8 个更正为 9 个
- 文档：根 README + 15 个本地化 README 新增云端章节；help.md 新增完整云端章节 + 5 条 FAQ；welcome.md 新增云端引导
- 与本次无关的既有缺陷（建议单独立项）：PDF 导出的 HTML 构建函数只依赖主题与明暗两个依赖项、且从预览 DOM 取内容，故 PDF 导出本就忽略图片的 data URL 替换

## v0.2.4

**光标可见性优化**

- **主题色 I-beam 光标**：编辑区鼠标竖线跟随当前主题色（动态 SVG，明暗适配描边），提供「纤细（原生样式）/ 加粗（高可见度）」两档
- **块状插入光标**：加粗档下插入光标为主题色半透明块，输入位置一目了然
- **点击涟漪反馈**：编辑区点击扩散 1px 细线三圈涟漪（默认开启）
- **全站主题色箭头**：非编辑区基础光标改为主题色箭头，文本输入/链接/按钮语义不变
- **设置项**：设置 → 编辑器 → 光标（样式选择 + 涟漪开关）

**导出 DOCX / PDF / HTML**

- **DOCX**：Rust 后端生成（pulldown-cmark → 手写 OOXML），Word 原生语义（标题/列表/表格/代码块/引用/任务列表），主题色跟随；本地图片按路径嵌入、网络图片（png/jpg/gif/bmp/webp）自动下载嵌入、按原图比例排版
- **PDF**：WebView2 `PrintToPdf` 静默打印，隐藏窗口 + 自定义协议加载纯文档 HTML，与预览还原度一致，支持多页分页
- **HTML**：导出为自包含文档，内联主题/KaTeX/用户 CSS，与预览显示一致
- **本地图片渲染修复**：markdown-it 将 Windows 路径反斜杠编码为 `%5C` 导致本地图不显示 → 解析入口还原编码

**标题折叠（Obsidian 风格）**

- **H 层级标签替代三角符号**：折叠指示器改为 `H1`–`H6` 层级标签（药丸形），悬停标题行显示，点击折叠，折叠后常显并以主题色高亮
- **滚动锁定**：折叠标签绝对定位浮层跟随标题滚动（scrollDOM 监听 + rAF 节流重定位），滚出视口跟随滚走、滚回自动恢复

**窗口边框跟随主题（Windows 11）**

- 无边框窗口被 Windows DWM 画的 1px 强调色外框（本机默认 `#0078D4`，系统强调色而非应用代码）改为跟随当前主题背景色：`DwmSetWindowAttribute` + `DWMWA_BORDER_COLOR`，主题/明暗切换同步；Win10 自动忽略

**DOCX 排版还原度增强**

- **嵌套列表修复**：`- 外层` + `  - 内层` 不再塌陷成同一段落，嵌套列表独立成段、层级正确（行内渲染曾吞掉块级起始）
- **多级列表**：numbering 扩到三级（有序 `1. / 1.2. / 1.2.3.`，无序 `• / ◦ / ▪`），`ilvl` 随嵌套深度
- **bullet 字体回退**：无序符号加 Symbol 字体（Word/pandoc 标准），避免字体缺失时显示方框
- **加粗/斜体**：补充 `<w:bCs/>` / `<w:iCs/>` complex-script 变体

**设置面板整体优化**

- **全即时生效**：通用/编辑器移除「保存」按钮，所有设置改动即生效并自动持久化（zustand persist）；AI 面板 model/baseUrl/prompt 由 onBlur 改为即时保存；「恢复默认」即时生效；快捷键面板保留保存式（写 keybindings.json + 冲突校验）
- **布局统一**：各设置页左列固定 160px、右侧控件（下拉/滑条/输入框）等宽对齐（将 AI 页的固定列布局泛化为全面板规则）
- **配置目录双项显示**：通用设置显示「程序运行位置」与「用户配置存储位置」（`~/Documents/yizimarkdown/`，新增 Rust `get_user_config_dir`）
- **涟漪反馈默认勾选**：persist 升至 v3 对存量存档强制默认开启；修复「恢复默认」后涟漪被取消的问题（DEFAULTS_EDITOR 漏改）

**图标可识别性优化**

- **新建文档 / 从模板新建分工**：新建 `FilePlus2`、从模板新建 `LayoutTemplate`，不再混淆
- **导出主按钮**：`FileUp` → `Download`（导出语义清晰）
- **导出菜单格式徽标**：5 种格式改为无衬线大字字母（H / M / T / W / P，SVG text 19px@24 视口、weight 800、currentColor 跟随主题），小尺寸可读性优先
- **TXT 文案**：「导出为纯文本」→「导出 TXT 纯文本」（15 语言）

**本地图片**

- **支持 `file:///D:\...` 形式**：图片解析入口兼容 file:/// 前缀路径（浏览器禁止直接加载，转为 Tauri 读取）

**DOCX 列表与表格还原（用户实测反馈驱动）**

- **列表项加粗开头修复**：无序/有序列表项以 `**加粗小标题**` 开头时整项内容丢失（只剩一个空项目符号）——紧凑列表项没有 `Paragraph` 包裹，`Tag::Item` 分发把内联起始标签当块级事件消费后丢弃，事件流错位后 `End(Strong)` 又被误当 `End(Item)` 提前终止；改为子事件先分类（EndItem/Para/Inline/Block/Other）再分发，内联起始交行内渲染
- **松散列表续段修复**：列表项第 2 段起退回 `Normal` 样式（丢失列表缩进）、后续列表项丢编号——`render_inlines` 的 level=0 不消费配对 `End(Paragraph)`，外层把 `End(Paragraph)` 误当 `End(Item)`/`End(List)`；改为「谁消费 Start 谁消费配对 End」，Item/List/BlockQuote 只认自己的闭合标签
- **续段与空项**：续段用 `ListParagraph` + `w:ind left=(ilvl+1)*720` 对齐文本；空列表项保留编号/项目符号
- **表格对齐预览样式**：整表 100% 宽、网格线用主题 `--editor-border`（原硬编码灰 `BFBFBF`）、表头行主题 `--editor-surface` 底色 + 加粗 + 跨页重复（`w:tblHeader`）、单元格紧凑间距（覆盖 Normal 的段后距/行距）+ 顶对齐、支持 GFM 列对齐（`:--:` → `w:jc`）

**DOCX 图片增强**

- **HTML `<img>` 标签支持**：块级 `<img src="...">` 与行内嵌在段落里的 `<img>` 都能嵌入（此前行内 HTML 被直接丢弃、块级被当纯文本把标签打进文档）；图片与文字混排的 HTML 块会保留文字，不丢内容
- **`width` 属性生效**：`width="600"` / `600px` / `300pt` / `50%` 决定导出宽度；按预览语义**忽略 `height`**（预览 CSS 的 `height:auto` 会覆盖 HTML 高度属性），因此始终保留宽高比、不会拉变形
- **网络图修复**：不再依赖 URL 扩展名（无扩展名/带缩放参数的图床 URL 此前被直接跳过）、支持引用式 `![a][id]`、按响应内容魔数判定类型（避免把 403/404 的 HTML 当图片嵌入）、带浏览器 UA 规避 403、失败写日志不再静默丢图

**文档模板持久化**

- **模板迁移到用户目录**：模板从安装目录迁至 `~/Documents/yizimarkdown/templates/`（与 v0.2.3 技能同理），卸载/重装/升级都不丢，也不再受安装目录无写权限限制
- **启动自动同步**：内置模板在首次启动或应用版本变化时同步到用户目录，**只补缺失、绝不覆盖**用户已有/已改的模板；用 `templates.json` 记录已同步版本，用户删掉的内置模板不会被反复塞回
- **模板面板改写**：设置 → 模板 的新建/编辑改走新增的 `write_template` 命令写入用户目录（此前直接拼安装目录路径）
- **菜单即时刷新**：工具栏「从模板新建」在每次打开菜单时重新读取列表，设置里新建模板后无需重启即可使用

**踩坑记录（重点）**

1. **`invokeTauri` 静默吞错**：命令 Err 被吞导致"假成功" toast → 导出改用 `invokeTauriOrThrow` 如实报错
2. **同步命令 + `recv_timeout` 主线程死锁**：`export_pdf` 同步命令阻塞主线程 30s、UI 冻结 → 改 async 命令 + tokio oneshot + timeout
3. **wry 不支持 data URL 导航**：`WebviewWindowBuilder` 加载 data URL 页面永不加载 → 改用 tauri 自定义协议
4. **PrintToPdf 提交后立即关窗**：打印被取消、回调永不触发 → 回调内关窗 + 超时兜底
5. **`html,body{overflow:hidden}` 锁死打印视口**：PDF 只出一页 / HTML 无法滚动 → 导出样式解除锁定
6. **serde camelCase/snake_case 不匹配**：`monoFont` vs `mono_font` → `#[serde(rename_all = "camelCase")]`
7. **`PrintToPdf` 在 `ICoreWebView2_7`**：版本化接口需 `cast`；tokio `oneshot::Sender` 不可 Clone → `Arc<Mutex<Option<_>>>`
8. **CM6 `update()` 中同步调用 `coordsAtPos` 导致插件崩溃**：折叠指示器定位在 update 事务里测坐标 → `CodeMirror plugin crashed` 插件被禁用、标签滚动冻住 → 全部定位延迟到 `requestAnimationFrame`
9. **DOCX 嵌套列表塌陷**：行内渲染吞掉块级起始，内层项与外层项并成一段 → peek 边界检测 + level 区分 End 归属，docx-preview 真实渲染验证
10. **1px 系统边框是 Windows 强调色**：无边框窗口被 DWM 画 1px 强调色边框（AccentColor=#0078D4），与应用无关 → DWMWA_BORDER_COLOR 染色跟随主题
11. **设置面板保存式/即时式混存**：通用/编辑器要「保存」、外观/实时即时、AI 用 onBlur，且 persist 已自动持久化、「保存」冗余 → 全面板改即时生效，仅保留有副作用的操作（快捷键/API Key/CSS/模板）
12. **设置布局左列不定宽**：`max-width:55%` 只限上限，右列控件宽度随 label 长短变化 → 固定左列 160px（泛化 AI 页规则），Playwright 实测各页控件等宽
13. **SVG text 字母小字号发糊**：字母徽标手绘 path 几何不标准、text 字号过小发糊 → 改用无衬线字体大字（19px@24、weight 800、明确字体族）
14. **涟漪「恢复默认」漏改**：store 默认值已改 true，但 DEFAULTS_EDITOR 仍 false，点恢复默认后涟漪被取消 → 同步为 true + persist v3 强制存量开启
15. **配置目录语义错误**：显示的是程序运行目录（appDir），用户配置实际存于 `~/Documents/yizimarkdown/` → 新增 `get_user_config_dir` 并双项显示
16. **紧凑列表项没有 `Paragraph` 包裹**：`- **加粗小标题** 正常文本` 的行内事件直挂在 `Item` 之下，`Tag::Item` 分发却把 `Start(Strong)` 当块级事件消费后丢弃（`render_block_event` 对内联标签无匹配臂）→ 加粗内容消失、事件流错位、`End(Strong)` 被误当 `End(Item)`、整项内容被吞掉 → 子事件先分类再分发，内联起始不消费
17. **`render_inlines` 的 level=0 不消费配对 `End` 反噬外层**：消费 `Start(Paragraph)` 后 `End(Paragraph)` 残留，外层误把它当 `End(Item)`/`End(List)` → 松散列表续段退成 `Normal`、后续列表项丢编号 → 「谁消费 Start 谁消费配对 End」+ 闭合标签精确匹配（`End(TagEnd::Item)`）
18. **网络图被扩展名白名单拦在门外**：`download_md_images` 先按 URL 扩展名判断是否下载，而大量图床/CDN 的 URL 无扩展名或带缩放参数（实测 unsplash `?w=800` 返回 `image/jpeg`）→ 根本不发请求、导出无图 → 改为解析器采集 URL + 按响应内容魔数判定类型 + 浏览器 UA + 状态码校验
19. **行内 HTML 图片被静默丢弃**：`render_inlines` 没有 `Event::InlineHtml` 分支（行内 `<img>` 直接消失），块级 `Event::Html` 则把标签当纯文本写进文档 → 两处都接上图片渲染，并按预览语义处理 `width`
20. **CSS 颜色 ≠ OOXML 颜色**：OOXML 只接受 6 位 hex，而主题变量格式不一（`rgba()`、`#rgb`、**不带 `#` 的裸 hex**）→ 颜色归一化最初只认带 `#` 的形式，导致 `border`/`surface` 整套静默回退默认灰（被单测抓到）
21. **文档模板写在安装目录**：设置 → 模板 的新建/编辑直接把路径拼成 `${appDir}\templates\...` 写安装目录 → 卸载/重装即丢失，装在 Program Files 时还可能无写权限 → 迁到用户文档目录 + 新增 `write_template` 命令
22. **常驻组件的文件列表会过期**：`Toolbar` 常驻挂载，模板列表只在挂载时读一次 → 设置里新建模板后菜单要重启才显示 → 改为「打开菜单时重新读取」

**技术改进**

- `themeCursor.ts` 统一生成三档主题色光标，MutationObserver 监听主题 CSS 异步注入重算
- 新增 Rust 依赖：`pulldown-cmark`、`zip`、`webview2-com`、`windows-core`（安装包增量约 1MB）
- `DocxTheme` 新增 `border` / `surface` 主题字段（前端传 `--editor-border` / `--editor-surface`）+ `css_color_to_hex` 把 `#rgb` / 裸 hex / `rgb()` / `rgba()`（alpha 按白底合成）统一成 OOXML 6 位 hex
- 远程图改为两段式：「解析器采集图片 URL → 下载为 `RemoteImages` 映射 → 生成器按 `dest_url` 查表嵌入」，一套逻辑覆盖行内式/引用式/HTML 标签三种写法，且与生成器解析结果逐字一致
- 模板同步：`copy_missing` 递归复制（含模板内 `images/` 相对图片目录）+ `templates.json` 版本门控；`get_dev_project_root()` 统一 dev 资源定位（兼容 `target/debug/deps` 的测试二进制），skills 的 3 处 dev fallback 一并复用
- 单测扩到 22 项：表格保真（边框色/表头底色/跨页重复/列对齐/紧凑间距）、HTML 图片（块级/行内/混排）、`width` 尺寸与宽高比、颜色归一化、模板同步端到端（播种/不覆盖/升级不覆盖/路径穿越）
- 手写 PNG/JPEG/GIF/BMP/WebP 头部尺寸解析，零新依赖，DOCX 图片按比例嵌入
- 单测：DOCX 生成、serde 契约、图片头解析、本地图端到端嵌入、嵌套列表层级
- 折叠滚动锁定与 DOCX 排版用 Playwright + Edge / docx-preview 真实浏览器验证（加粗 fontWeight 700、嵌套拆段）

## v0.2.3

**划词助手 + AI 深度集成**

- **划词浮动工具栏**：源码编辑器和预览模式中选中文本后，选区上方显示浮动操作栏（左对齐），提供 6 个操作按钮（演示稿、摘要、改写、翻译、复制、添加到 AI 对话）
- **CM6 扩展**：CodeMirror 6 ViewPlugin 监听选区变化，锚点锁定避免拖拽时工具栏跟随移动；`requestAnimationFrame` 延迟读取坐标避免 `readMeasured` 崩溃
- **预览模式支持**：通过 `selectionchange` 事件委托，在 preview 和 split 模式下也能触发划词工具栏
- **划词 + 技能联动**：从划词工具栏触发技能时，输入区同时显示文本胶囊（📄）和技能胶囊（⚡），AI 只处理选中文本而非全文；`fromSelection` 模式跳过全文注入，用户消息标注"请直接对以下选中文本执行操作"
- **文本胶囊 hover 预览**：hover 文本胶囊时显示完整内容预览卡片（`position: fixed`，最大 200 字 + 省略号），用 `Map<string, string>` + 唯一 CSS class ID 存储完整文本
- **多 AI 供应商**：新增小米 MiMo（`mimo`，默认模型 `mimo-v2.5`）和美团 LongCat（`longcat`，默认模型 `LongCat-2.0`），i18n 覆盖全部 15 种语言
- **技能存储迁移**：技能文件迁移至 `~/Documents/yizimarkdown/skills/`，启动时自动同步内置技能；新增 `skill-guide.md` 定制指南，AI 面板底部"管理技能"按钮直接打开
- **AI 面板状态持久化**：`aiPanelOpen` 和 `aiPendingAction` 持久化到 settings store

**划词工具栏主题适配**

- **专属 CSS 变量**：每个主题定义 `--sel-toolbar-bg` / `--sel-toolbar-text` / `--sel-toolbar-border` / `--sel-toolbar-hover` / `--sel-toolbar-accent`，暗色模式不覆盖，工具栏始终亮色
- **两套主题文件同步**：`src/assets/themes/` 和 `src-tauri/themes/` 同步更新
- **顶部工具栏恢复主题适配**：`.toolbar` 背景改用 `--editor-surface`，正确跟随明暗切换

**踩坑记录（重点）**

1. **contentEditable 剥离 `data-*` 属性**：`dataset.fullText` 被浏览器静默移除 → 改用 `Map<string, string>` + CSS class ID
2. **contentEditable DOM 重建致 WeakMap 引用失效**：`appendChild` 进 contentEditable 后浏览器重建 DOM 树，原始元素引用不再匹配 → 改用字符串 key 的 Map
3. **CM6 `coordsAtPos` update 阶段崩溃**：`readMeasured` 不能在 update 事务中调用 → `requestAnimationFrame` 延迟
4. **Portal 脱离主题容器**：`createPortal` 到 `document.body` 后暗色模式覆盖 CSS 变量 → 主题专属 `--toolbar-*` 变量，暗色模式不覆盖
5. **两套主题文件不同步**：`src/assets/themes/` vs `src-tauri/themes/` 运行时只加载后者 → 必须同步修改
6. **foldGutter 挤压标题文字**：`foldGutter()` 永久占据 gutter 空间 → 改用绝对定位 ViewPlugin
7. **Decoration.widget 挤压标题文字**：widget 在内容流中占空间 → 改用 `position: absolute` 脱离文档流
8. **`--toolbar-*` 变量名冲突**：划词工具栏和顶部工具栏共用 `--toolbar-*` 变量，暗色模式下顶部工具栏也被锁定亮色 → 划词工具栏改用 `--sel-toolbar-*` 专属变量
9. **PowerShell `Set-Content` 破坏 UTF-8 编码**：批量重命名 CSS 变量时 `Set-Content` 默认用系统 ANSI 编码写回，中文注释变乱码 → 改用 `[System.IO.File]::WriteAllBytes` + `Encoding.UTF8`

**标题折叠（Obsidian 风格）**

- **hover 三角图标**：鼠标 hover 到标题行时，标题左侧出现 `▸` 折叠图标，移开隐藏；已折叠标题常显 `▾` 图标
- **绝对定位浮层**：`coordsAtPos` 计算标题文字实际位置，定位在标题左侧，不插入内容区，不挤压标题文字
- **折叠范围**：从当前标题到下一个同级或更高级标题；快捷键 `Ctrl+Shift+[` / `Ctrl+Shift+]`
- **新增 `cm-heading-fold.ts`**：自定义 ViewPlugin，用绝对定位 `div` 替代 `Decoration.widget`，避免 DOM 拆入内容区

**实时模式分割线修复**

- **修复 `---` 分割线**：`cm-live-render.ts` 新增 `HorizontalRule` 节点处理，隐藏原文 + `border-top` 水平线样式

## v0.2.2

**工具栏交互重构**

- **悬浮菜单全面改造**：导出菜单、表格选格器、代码块菜单、模板菜单由点击展开改为鼠标悬浮展开（100ms 延迟防抖），移除全屏遮罩层，交互更流畅
- **格式工具栏折叠**：窗口宽度 < 900px 时自动折叠格式工具栏；新增展开/收起按钮（ChevronsLeft/ChevronsRight 图标），支持手动切换；`expandFormat`/`collapseFormat` 翻译覆盖全部 15 种语言

**链接/图片对话框**

- **通用对话框组件**：新增 `Dialog.tsx` 模态容器，统一背景遮罩、居中弹窗、ESC 关闭
- **链接插入对话框**：`LinkModal.tsx`，工具栏链接按钮改为打开对话框（输入 URL + 文本）
- **图片插入对话框**：`ImageModal.tsx`，支持网络 URL 和本地文件两种方式；本地文件通过 Tauri 原生文件选择器（`pick_image_file` 命令），非 Tauri 环境自动降级为浏览器 `<input type="file">`
- **对话框 i18n**：`dialog.*` 命名空间（标题、按钮、占位符、提示文字）翻译覆盖全部 15 种语言

**AI 功能增强**

- **上下文轮数配置**：设置 → AI → 上下文轮数（0/1/2/3/5/10/20，默认 3），控制引用文档时发送的历史对话轮数；翻译覆盖全部 15 种语言
- **供应商名称 i18n**：`ProviderConfig` 新增 `i18nKey` 字段，设置面板和聊天面板均显示本地化供应商名称；17 个 `provider*` 翻译键覆盖全部 15 种语言
- **供应商配置缓存**：切换供应商时自动保存当前配置（模型、Base URL、协议格式），切回时自动恢复，避免重复填写
- **聊天提示 i18n**：输入框下方提示文字 `Enter 发送 · Shift+Enter 换行` 改为 `t('ai.hint')` 调用，翻译覆盖全部 15 种语言

**代码块增强**

- **语法高亮**：集成 highlight.js，预览/并排/实时模式下代码块自动语法着色
- **代码块头部**：左上角显示语言标签，右上角新增复制按钮和自动换行切换按钮
- **复制到剪贴板**：一键复制代码块内容
- **代码块内光标定位**：插入代码块后光标自动定位到代码区域内（第 4 个字符处）

**演示模式改进**

- **退出按钮**：鼠标活动时右上角显示半透明退出按钮（含 X 图标 + 文字），1.5 秒无操作自动隐藏
- **窗口状态还原**：进入演示前记录窗口状态（全屏/最大化），退出时自动还原到之前的窗口状态
- **Frontmatter 过滤**：预览/并排/实时模式下自动过滤 YAML frontmatter（`---...---`），不再显示原始 YAML 内容

**主题与样式优化**

- **Liquid Glass 主题增强**：玻璃效果透明度提升（背景 40%→60%，边框 12%→25%），新增内发光和阴影层次；菜单不透明度提升至 96%（不再半透明）；工具栏移除 `backdrop-filter` 避免下拉菜单被遮挡
- **标签栏分隔线**：非首个标签左侧添加 1px 分隔线，视觉区分相邻标签
- **AI 聊天面板可调宽度**：拖拽左边缘调整宽度（默认 380px，最小 280px，最大 min(600px, 40% 窗口宽度)），宽度设置持久化

**AI 技能列表 UX**

- **悬浮介绍面板**：技能菜单中 hover 技能名称时，右侧弹出固定定位的详细介绍面板（不再替换摘要行）
- **颜色区分**：技能名称使用 `sidebar-text`（次要色），摘要和描述使用 `editor-text`（主色），层次更清晰

**AI 消息结构修复**

- **修复 AI 上下文注入顺序**：技能提示词和文档上下文 system 消息从「对话历史之前」移到「对话历史之后、当前用户消息之前」，确保 AI 按时间顺序理解对话；技能用户消息增加技能名称标注（`【已选择技能：xxx - 摘要】`）
- **修复已安装版本技能加载失败**：`tauri.conf.json` 资源映射由 glob `skills/*` 改为目录 `skills`，确保打包后技能文件完整；Rust 后端新增 dev-mode 路径回退
- **修复 AI 思考内容不显示流式效果**：思考区块在流式传输期间自动展开，内容后显示脉冲光标；正文区光标在流式传输期间始终显示（不再仅在空内容时显示）
- **修复 AI 思考内容自动滚动**：思考区块流式传输期间移除内部 `max-h` 限制，由聊天容器统一滚动，确保持续自动滚到底部；思考内容命名统一为「深度思考」（15 种语言）
- **Frontmatter 前导空行容错**：`---` 前允许空白行，Frontmatter 解析和预览过滤不再因空行失效
- **发送后清空技能标签**：消息发送后自动移除输入区的技能 tag 并重置技能状态

**其他修复与优化**

- **应用图标更新**：`app-icon.png` 替换为最新版设计
- **README 恢复**：从 GitHub 仓库重新拉取完整 README.md
- **文档 i18n 补全**：`toolbar.codeBlock` 翻译覆盖全部 15 种语言

## v0.2.1

**多语言国际化（i18n）**

- **15 种界面语言**：简体中文（默认）、繁體中文、English、日本語、한국어、Deutsch、Français、Español、Português、Italiano、Polski、Nederlands、Türkçe、Svenska、Українська
- **轻量 i18n 引擎**（无第三方库）：`src/i18n/` 语言字典 + `useI18n()` hook，缺失词条自动回退英文
- **语言切换**：设置 → 通用 → 界面语言，即时生效，`<html lang>` 同步更新
- **全组件改造**：工具栏、标签栏、状态栏、侧边栏、设置面板（全部 9 页）、编辑器、斜杠菜单、演示模式、快捷键面板、插件等 27 个文件的中文硬编码全部替换为 `t()` 调用
- **快捷键系统 i18n**：action 改为 labelKey/categoryKey，快捷键大全与设置页随语言切换
- **插件 i18n**：KaTeX / Mermaid 插件的名称、描述、配置项均支持多语言

**AI 大模型接入（侧边 AI 聊天面板）**

- **Rust 流式代理**：新增 `ai_proxy.rs` / `ai_keystore.rs`，支持 OpenAI Chat Completions / Anthropic Messages / Ollama 三种 wire format 流式 SSE 输出，事件驱动推送（chunk / done / error），支持协作式取消
- **密钥安全存储**：API 密钥存 OS keychain（Windows 凭据管理器 / macOS Keychain / Linux libsecret），绝不落盘 localStorage
- **17 家供应商目录**：OpenAI、Anthropic、Gemini、xAI、Mistral、Groq、DeepSeek、通义千问、智谱 GLM、Moonshot Kimi、火山方舟、硅基流动、MiniMax、OpenRouter、OpenCode Go、Ollama（本地）、OpenAI 兼容端点，各自默认模型与端点
- **AI 设置面板**：设置 → AI，可选供应商 / 模型 / Base URL 覆盖 / 系统提示词，密钥保存、清除、一键验证（带脱敏指纹诊断）
- **侧边 AI 聊天面板**：工具栏机器人按钮开关，与左侧栏对称的右侧面板；流式回复、停止生成、清空对话、复制、插入到文档光标处、创建新文档
- **引用当前文档**：勾选后把当前文档内容作为上下文发送给 AI，支持文档引用上限配置（64K~512K/不限，默认 200K，模型窗口再大也不怕）
- **修复 AI 调用链路**：Tauri 2 命令参数 camelCase 适配；供应商默认端点映射（DeepSeek 等不再误连 OpenAI）；密钥粘贴引号清理；流式监听器生命周期（done/error 到达才注销）

**其他优化**

- **自动保存间隔**：1~10 秒 → 5~180 秒，默认 60 秒；旧配置自动迁移
- **「源代码模式」更名为「源码」**：15 种语言同步
- **AI 面板层级**：改为 app-body 内右侧布局面板，不再遮挡工具栏与视图模式按钮

**v0.2.1 补充 · AI 增强与修复**

- **自定义服务接入**：AI 设置合并为「自定义服务」入口，协议二选一（OpenAI 兼容 Chat Completions / Anthropic 兼容 Messages API），自填 Base URL、模型 ID、API 密钥；本地端点（llama.cpp / LM Studio / vLLM 等）密钥可留空；旧「OpenAI 兼容」本地条目与别名自动迁移
- **思考过程展示**：提取推理模型的思考内容（OpenAI 系 `reasoning_content`/`reasoning`、Anthropic `thinking_delta`、Ollama `reasoning_content`），AI 面板以可折叠「思考过程」区块展示，默认收起、不影响正文
- **AI 设置面板优化**：控件宽度统一对齐、标签与输入框上沿对齐；API 密钥输入独占一行全宽 + 等宽字体 + 显示/隐藏切换；「模型」更名为「模型 ID」
- **AI 助手头部**：服务商 + 模型 ID 紧跟标题左对齐显示，自定义服务简写为「自定义服务」
- **修复 AI 长回复截断**：前端 10 秒兜底误杀长流，改为与后端 180s HTTP 超时对齐；done 事件始终以完整文本覆盖，自愈个别 chunk 丢失
- **修复中文回复乱码**：流式分块按 UTF-8 字符边界安全解码，跨网络块切碎的多字节字符不再产生 � 缺字
- **修复自定义服务密钥被跳过**：验证与发送回退 OS keychain（有则用、无则 keyless），此前保存密钥后验证仍报 401 missing_api_key
- **修复 Anthropic 兼容验证**：同时发送 `x-api-key` 与 `Authorization: Bearer`（兼容只认 Bearer 的网关）；验证请求改用用户填写的模型 ID（不再硬编码）
- **修复赛博朋克主题状态栏**：`background-color` 不接受渐变导致主题色丢失、文字不可见，改用 `background`
- **修复验证错误撑宽设置页**：长错误文本（JSON/URL）强制换行
- **依赖与构建**：npm audit fix 修复 2 个高危漏洞（browserslist）；移除 package.json UTF-8 BOM 修复 Vite 构建失败

**v0.2.1 补充 · AI 技能系统（Skill）**

- **技能系统框架**：新增 `skills/` 目录（`skills.json` 清单 + 各技能 `.md` 提示词），运行目录自动创建；后端新增 `list_skills` / `read_skill_file` 命令（含路径穿越防护），`tauri.conf.json` 打包 `skills/*` 资源；用户把技能文件放入 `skills/` 目录即可扩展新技能，无需改代码
- **技能选择交互**：AI 面板输入框上方新增 ⚡ 闪电按钮，点击弹出技能菜单（名称 + 一句话简介，hover 展开详细介绍）；选中技能后以胶囊 tag **插入输入框光标处**，与文字混排、可像普通文字一样退格删除；hover 时 ⚡ 原位淡出、❌ 原位淡入，点击取消技能
- **技能上下文注入**：发送时技能提示词作为独立 system 消息注入，引导大模型按技能执行；`needsDoc: true` 的技能自动勾选并锁定「引用当前文档」，删除技能后自动恢复勾选
- **内置 3 个技能**：演示稿提炼（提炼为演示模式文稿）、文档摘要、润色改写
- **演示稿提炼技能细化**：按演示模式真实渲染规则（`src/lib/slides.ts`）逐条写明 14 种版式的触发结构与指令语法，AI 输出的演示稿每页可被引擎正确识别版式
- **输入框激活态**：主题色光点沿 1px 边框环绕流动（conic-gradient + `@property` 动画），仅线框变色、背景不变、无双层框
- **技能相关样式**：技能菜单字体与行距优化、技能 tag 字号与正文一致

**v0.2.1 补充 · 其他修复**

- **修复 CRLF 行尾文档大纲无法提取**：标题正则 `.` 不匹配 `\r`（JS 行终止符），CRLF 文档（Windows 常见）的所有标题匹配失败、大纲显示「文档没有标题」；提取前剥离行尾 `\r` 修复。此问题自 V0.1.0 起存在，LF 文档不受影响，本次定位修复

## v0.1.10

**幻灯片版式系统升级（整页结构 → 14 种自动版式）**

在 v0.1.9 的纯 Markdown 演示模式基础上，将版式推断从「只看首块」升级为「分析整页块结构」，补齐 PPT 常见版式，观感全面接近专业幻灯片。

- **整页结构推断**：不再只看页面第一块，而是分析整页的标题层级、块类型与组合方式，自动选择最合适的版式
- **14 种自动版式**：
  - `cover` 封面页（`#` 标题 + 副标题段落，居中大标题 + 渐变下划线）
  - `section` 章节过渡页（`##` 单独成页，大号序号 + 居中标题）
  - `thanks` 结尾页（`# 谢谢/Thanks/Q&A`，居中收尾）
  - `agenda` 目录页（`## 目录` + 有序列表，大号数字双列网格）
  - `content` 内容页（标题左上 + 强调下划线，正文左对齐）
  - `content-list` 列表页、`table` 数据表页（表头主题色 + 斑马纹）、`roadmap` 路线图页（大号勾选框）
  - `figure` 图文页（左图右文双栏）、`image` 图片页、`quote` 金句页、`code` 代码页、`chart` 图表页、`formula` 公式页
- **金句页重设计**：去掉左侧竖线；内容上下居中；大引号改为对角装饰——上引号定位在文案左上角外侧、下引号定位在右下角外侧（6em、35% 透明度）
- **封面 meta**：front matter 提供 `author`/`date` 时，封面页底部自动显示「作者 · 日期」
- **显式指令**：`<!-- layout: xxx -->` 强制指定版式、`<!-- align: left|center|right -->` 整页对齐，覆盖自动推断（HTML 注释，渲染不可见）
- **装饰层**：左下角章节名 + 页码页脚，底部主题色进度条随翻页增长
- **鼠标滚轮翻页**：内容可滚动时先滚动内容，滚到上/下边界再翻页；翻页后短暂锁定防惯性连翻
- **文档更新**：`docs/slideshow-style-mapping.md` 重写为整页结构对照表，`Slide-Template.md` 模板覆盖全部新版式

**应用图标更新 + 演示模板图片资源修复**

- **主程序图标更新**：`icon.png` 替换为最新版，重新生成 `icon.ico` / `icon.icns`（exe、安装包同步生效；文件关联图标 `md-icon.ico` 保持不变）
- **演示模板更新**：`Slide-Template.md` 内容置换为 `slideshow-test.md`（版式推断测试示例，覆盖封面/目录/章节/内容/列表/表格/路线图/图文/引用/代码/图表/公式/显式指令等全部版式）
- **模板图片相对路径**：示例图片迁入 `templates/images/`，模板改为相对路径引用，可移植到任意机器
- **新增 `src/lib/localImages.ts`**：演示模式与编辑器预览的本地图片统一解析，支持相对路径（基于模板目录）、绝对路径（含盘符/`/`）
- **修复打包丢图**：资源映射由 `templates/*` 改为目录形式 `templates`，递归打包 `templates/images/` 子目录，安装包内图片完整
- **模板图标同步**：模板引用的 `app-icon.png` 换成新图标（256×256 缩小版）

## v0.1.9

**演示模式（幻灯片）**

将任意 Markdown 文档按 `---` 分页渲染成**应用内全屏幻灯片**，模拟 PPT 播放，无需导出。参考 solomd 演讲模式的分页思路，围绕 Yizimarkdown 自身产品风格自研轻量引擎。

- **进入演示**：工具栏「放映」按钮、标签栏「演示」按钮、快捷键 `Ctrl+Alt+P`，三种方式均可
- **分页语法**：`---`（单独成行）分页，代码围栏内不切分，front matter 自动忽略
- **纯 Markdown 驱动**：不需要任何额外格式，引擎根据内容结构自动选择版式，用户零学习成本
- **6 种自动版式**：封面（`#` 标题开头）、内容（`##`/段落/列表/表格）、图片、引用、代码、图表（mermaid）
- **居中排版**：块居中、文字居中，列表和引用保持左对齐；标题一律居中，h1/h2/h3 仅字号递减
- **封面强调**：一级标题开头的页面自动放大标题 + 主题色渐变下划线
- **标题位置稳定**：内容页采用固定顶边距对齐，翻页时标题不再上下跳动
- **大气引用页**：大引号（6em，50% 透明度）+ 居中大字 + 左对齐
- **跨平台全屏**：HTML5 Fullscreen 优先 + Tauri window API 降级；最大化窗口可靠进入
- **主题继承**：进入继承当前主题与暗模式，演示内可切换；15 个主题标题颜色精确继承
- **播放交互**：`→/←` 翻页、`F` 全屏、`S` 备注、`?` 帮助、`Esc` 退出；右下角页码 HUD
- **示例与文档**：演示模板 `templates/Slide-Template.md`（纯 Markdown），`help.md` 补充完整幻灯片语法章节

**模板功能完善**

- **「从模板新建」入口**：工具栏「新建」右侧新增「从模板新建」下拉菜单，选择模板即按该模板的 Markdown 结构创建新文档
- **修复默认模板 bug**：此前设置默认模板后，新建文档只会把模板文件名当作内容；现改为正确读取模板内容作为新文档结构
- 设置 → 模板 可新建/编辑/删除模板，设置 → 通用 可设默认模板

**Bug 修复**

- 修复 `tauri dev` 启动崩溃（EBUSY）：Vite 监听 cargo 写入中的 `src-tauri/target` 导致文件锁冲突，`server.watch.ignored` 排除 src-tauri
- 修复幻灯片列表不渲染：Tailwind preflight 重置了 `list-style`，显式还原 `ul/ol` 列表符号
- 修复 `Esc` 退出不彻底：操作系统截获 Esc 退出全屏时无法收到按键，新增全屏状态丢失检测，退出后恢复打开前视图
- 修复切换主题文字色不跟随：主题元素级规则作用域为 `.editor-content`，注入时改写为幻灯片作用域
- 修复荔枝红/紫罗兰 H1/H2 字号不正确：未加作用域的 `.theme-x h1` 泄漏进幻灯片，改为仅注入 `:root.theme-*` 变量
- 修复无序/有序列表内容宽度不一致：统一用 CSS 计数器 + `::before` 自定义标记
- 修复最大化窗口进入全屏底部黑条：先 `unmaximize` 再 HTML5 Fullscreen
- 修复 F 键全屏切换失灵：Tauri `set_fullscreen(false)` 在 borderless 窗口静默失败，改用 HTML5 Fullscreen API

## v0.1.8

**macOS 支持与跨平台适配**

- **macOS 客户端构建**：修复 Windows 专属依赖 `winreg` 在 macOS 上编译失败的问题，将其移入 `[target.'cfg(windows)'.dependencies]`；用 `iconutil` 从 icon.png 生成 `.icns` 并加入 `tauri.conf.json` 打包配置，打通 Tauri 在 macOS 的编译与打包
- **通用二进制（Universal Binary）**：新增 `aarch64-apple-darwin` 目标，以 `--target universal-apple-darwin` 构建，一份安装包同时含 x86_64 与 arm64 双架构，Intel 与 Apple Silicon 均原生运行
- **应用资源目录适配**：macOS `.app` 包中主题/模板等资源位于 `Contents/Resources`，而 exe 位于 `Contents/MacOS`。`get_app_root()` 增加 bundle 识别，正确返回资源目录，修复打包后主题、模板全部缺失的问题
- **全屏逻辑平台适配**：macOS 上 `toggle_maximize` 仅缩放不进入全屏。新增 `toggle_window_size` 命令，macOS 切换原生全屏、其他平台保持最大化；前端按平台轮询 `is_fullscreen`/`is_maximized` 状态
- **默认编辑器平台适配**：macOS 通过 LaunchServices（`LSSetDefaultRoleHandlerForContentType` / `LSCopyDefaultRoleHandlerForContentType`）设置/取消/检查 `.md` 默认处理器，Windows 保留注册表实现
- **系统字体获取跨平台**：`get_system_fonts` 由仅 Windows 的 PowerShell 调用改为分平台实现（Windows PowerShell / macOS system_profiler / Linux fc-list）
- **修复 macOS 启动白屏**：KaTeX 行内公式正则使用 lookbehind 断言 `(?<!\$)`，旧版 WebKit（macOS < 13.3）不支持导致 React 渲染崩溃。经排查该断言在行内渲染路径中冗余（含 `$$` 的行已被跳过），直接移除，行为不变且兼容旧引擎
- **修复 macOS 12 Mermaid 图表渲染失败**：mermaid 依赖 Constructable Stylesheets API（`new CSSStyleSheet()`，需 Safari 16.4+），旧 WebKit 抛 `Illegal constructor`。引入 `construct-style-sheets-polyfill`，仅在原生不支持时生效，不影响的 Windows/新版 macOS 的原生路径

**斜杠菜单输入触发**

- 新增输入 `/` 或 `、` 自动唤起斜杠菜单（此前仅支持 Ins 键唤起）
- 修复触发链路三处根因：
  - **IME 组合态下检测失效**：原 `view.composing` 守卫会在中文输入法（含英文模式）下跳过触发检测，导致中英文输入 `/` 均无反应。改为读取本次交易实际插入文本判断触发字符，中英文均可触发
  - **update 期间派发/读布局崩溃**：CodeMirror 禁止在更新期间调用 `view.dispatch` 与 `coordsAtPos`，原逻辑一触发即抛异常使插件失效。改为 `queueMicrotask` 延迟派发 `showSlashMenu`，坐标用 `requestAnimationFrame` 延迟测量
  - **关闭/定位事件不冒泡**：插件在子节点派发 `CustomEvent` 而 React 在父节点监听，默认不冒泡导致继续输入不关闭、菜单位置停在左上角。为 `slash-menu-close`、`slash-menu-update` 加 `bubbles: true`
- 交互行为：菜单在光标位置弹出；继续输入任意字符（如"我/你"）自动关闭，符合直接输入斜杠文本的使用场景

**HTML 渲染支持（预览模式）**

- 修复文档含大量 HTML 时预览/并排预览仍显示源码的问题：markdown-it 默认 `html: false` 会把 HTML 转义成源码。改为 `html: true`，让预览透传并渲染原始 HTML（表格、行内样式等）

**实时模式 HTML 渲染（所见即所得）**

- 块级 HTML（`<table>`、`<div>` 等，语法树 `HTMLBlock` 节点）在实时模式渲染为真实内容，光标落到块上自动还原源码可编辑
- 单独成行的行内 HTML 元素（如 `<span>…</span>`）同样按块级渲染
- 新增 `htmlBlockLines` 行集合，让 mermaid/公式/图片行扫描跳过块内内容，避免把表格单元格里的文本误判为独立块导致装饰重叠崩溃
- 为 HTML 块内的表格补充与预览一致的边框样式

**超链接外部打开**

- 修复预览中点击超链接在应用内导航（变成"无头浏览器"、用户无法返回）的问题：拦截预览内所有 `<a>` 点击，阻止应用内跳转，统一通过 `open_url` 调用系统默认浏览器打开

## v0.1.7

**实时模式任务列表优化**

- 实时模式任务列表改用 CM6 Widget Decoration，插入真实 `<input type="checkbox">` 替代 `::before` 伪元素，与预览模式视觉效果完全一致
- TaskCheckboxWidget 继承 WidgetType，实现 toDOM/eq/ignoreEvent 完整接口
- checkbox 与文字间距调至 0.5em，与预览模式对齐

**斜杠菜单优化（Ins键）**

- 重写 SlashMenu 为 Notion 风格全 icon 网格，16 个选项统一为图标+标签卡片
- 代码块无作用问题修复，添加 codeBlock case 到 handleSlashMenuSelect
- 菜单宽度从 220px → 320px，图标和文字尺寸调大，内边距优化

**6款全新主题（17→20款）**

差异化风格，涵盖多种设计语言：

- **Kindle电子墨水**：暖灰纸张底色，衬线字体，段落首行缩进2em，三点星分隔线，模拟电子阅读器排版
- **莫兰迪**：意大利静物色彩哲学，标题左侧粗竖色条，整面粉藕色块引用，表格交替色行，虚线链接
- **故宫朱砂**：中式宫廷美学，标题朱砂红双底线，引用块「」装饰，琉璃金链接，金色渐变分隔线
- **Aurora极光**：标题渐变色流动动画，彩虹光带分隔线横向流动，引用块呼吸光晕脉动
- **Vaporwave蒸汽波**：深色透视网格滚动，CRT扫描线分隔线闪烁，链接悬停故障glitch，霓虹脉冲标题
- **Chalkboard黑板粉笔**：深绿黑板底色，粉笔颗粒text-shadow质感，手写体标题，便签纸代码块（旋转+暖黄），波浪线SVG分隔线

**字体设置优化**

- 修复系统字体列表中文乱码：PowerShell 输出添加 UTF-8 编码
- 新增6款推荐互联网字体（需联网，选中后自动从国内CDN加载）：
  - 霞鹜文楷 LXGW WenKai（手写楷体）
  - 思源宋体 Noto Serif SC（Google开源宋体）
  - 思源黑体 Noto Sans SC（Google开源黑体）
  - Lora（优雅英文衬线）
  - Source Han Serif SC（Adobe思源宋体）
  - MiSans 小米字体（现代无衬线）

**其他**

- Tauri 窗口前置技巧（always-on-top）
- 双击标签关闭文档

## v0.1.6

**单实例多标签**

- 集成 tauri-plugin-single-instance，双击 .md 文件或通过文件关联打开时，不再启动新窗口，而是合并到已有实例中以新标签页打开
- 已打开的文件重复打开时，自动切换定位到该标签页，路径匹配做了归一化处理（统一分隔符 + 忽略大小写），避免因路径格式不一致导致匹配失败
- 已有窗口最小化时，自动恢复并聚焦到前台
- Rust 端通过 serde_json 序列化路径后 eval 调用前端全局函数，绕过事件系统的时序问题，确保每次调用都可靠到达前端

**快捷键系统优化**

- F1 改为弹出快捷键大全面板，方便记不住快捷键的用户随时查阅（再次按 F1 关闭）
- F2 改为切换深浅模式（原 F1）
- F3 改为循环切换视图（原 F2）
- 新增 Ins 键触发斜杠菜单，通过自定义 DOM 事件桥接全局 keydown 和 CM6 ViewPlugin
- keybindings.json 默认配置同步更新，设置-快捷键页新增 showShortcuts 和 slashMenu 两个可配置项
- 快捷键大全面板为横宽卡片网格布局（3 列），按分类展示，读取实时配置而非写死，支持 Esc 和点击遮罩关闭

**查找替换修复**

- 修复按 Ctrl+F 时同时弹出 CM6 内置英文搜索面板的问题，过滤掉 searchKeymap 中 Mod-f 的 openSearchPanel 绑定

**液态玻璃主题修复**

- 修复预览模式下长行内代码换行后模糊的问题，添加 word-break: break-all + overflow-wrap: break-word + box-decoration-break: clone
- 修复实时模式下列表中行内代码高亮不按主题色渲染的问题

**其他修复**

- 修复版本号不一致：Cargo.toml 中 0.1.5 → 0.1.6
- 设置-外观页恢复"自定义 CSS"选项

## v0.1.5

**快捷键系统全面重构**

- 快捷键从摆设改为真正生效的配置系统：keybindings.json 后端存储 + 前端运行时反转匹配
- 新增 keybindings.ts 中央模块，管理 action 定义、加载、保存、冲突检测、按键匹配
- App.tsx handleKeyDown 通过 resolveAction(event) 统一匹配，覆盖全部 30 个 action
- 设置页改为可视化配置面板：按分类分组、按键录制、冲突检测、恢复默认，替代旧 JSON 编辑器

**快捷键覆盖扩展**

- action 从 5 个扩充到 30 个，覆盖文件（新建/打开/保存/另存为/关闭/导出 HTML/导出 MD/导出文本）、编辑（撤销/重做/搜索/切换侧边栏）、格式（粗体/斜体/删除线/行内代码/三级标题/无序列表/有序列表/引用/链接/图片/代码块/表格/分割线）、视图（深浅切换/视图循环/开发者工具）
- 默认快捷键方案：Ctrl+B/I/-/+/1/2/3/./0/'/K/`/T/L/H/M 及 F1/F2/F12
- 新增 image 和 exportTxt 两个未绑定 action（留空供用户自定义）

**快捷键录制与冲突检测**

- 按键录制使用 e.code 取物理键名，不受输入法影响
- 录制要求必须带修饰键或功能键才触发，Escape 取消
- 冲突检测：设置重复快捷键时显示琥珀色警告框 + 红色边框，冲突时禁止保存
- 恢复默认功能同步更新 map 和 originalMap，hasChanges 计算正确

**视图与主题优化**

- 视图切换合并为 viewCycle 单键循环：源代码 → 并排 → 实时 → 预览，与页面按钮顺序对齐
- 深浅模式双向切换：同一快捷键在明暗间切换，修复闭包 bug（改用 store 实时值）

**表格行列选择器**

- 工具栏表格按钮改为 8x8 行列网格下拉选择器，点选即插入对应行列的 Markdown 表格

**插件系统**

- 新增插件架构：EditorPlugin 接口 + Registry 注册表，支持 load/destroy/extendMarkdownIt/postRender/injectCSS 完整生命周期
- 插件按需动态加载（import()），未启用不占用资源
- 设置面板左侧菜单新增「插件」分类，支持启停开关 + 配置 UI
- settingsStore 新增 enabledPlugins、pluginConfigs 字段，跟随 persist 持久化

**KaTeX 数学公式**

- 内置 KaTeX 插件，支持行内 `$...$` 和块级 `$$...$$` LaTeX 公式渲染
- CSS 通过 Vite ?url 导入内联注入，避免打包后路径失效
- markdown-it-katex 解析语法 + katex.render 后处理兜底
- 工具栏新增公式按钮（Sigma 图标，选中文字自动包裹 `$`）

**Mermaid 图表**

- 内置 Mermaid 插件，支持流程图、时序图、甘特图等图表渲染
- 自定义 fence 渲染器输出 `div.mermaid`，postRender 调用 mermaid.render() 生成 SVG
- 支持主题配置（默认/深色/森林/中性），设置中即时切换
- 工具栏新增 Mermaid 图表按钮（Workflow 图标）
- 实时模式下通过 CM6 Widget（MermaidWidget）异步渲染 SVG，300ms 防抖

**焦点修复**

- 修复语音输入法无法获取编辑器焦点的问题（e.preventDefault → e.stopPropagation）
- 保留浏览器原生焦点分配机制，仅阻止事件冒泡

**Bug 修复**

- 修复 Mermaid 实时模式不渲染（cm-live-blocks.ts 新增 MermaidWidget）
- 修复刷新/启动后 Mermaid 渲染消失（App 启动时自动加载已启用插件）
- 修复 Mermaid 主题切换不即时生效（移除跳过已渲染逻辑，data-source 存原始代码）
- 修复公式变形严重（KaTeX CSS 多回退加载策略）

**工具栏优化**

- 新增公式、Mermaid 图表入口按钮（表格右侧、分割线左侧）
- 工具栏整体间距收紧：padding 12→8px，按钮 w-8→w-7，组间 gap 1px

**主题管理系统**

- 新增 themes/theme.json 统一管理主题元信息（名称、色板、描述），前端动态读取替代硬编码
- 设置面板主题列表从 theme.json 动态加载，支持内联色板预览、点击编辑主题名称
- Toolbar 主题菜单同步改用 theme.json 动态读取，去除硬编码 nameMap
- Rust 后端新增 read_theme_json / write_theme_json / list_themes / read_theme_css 命令

**主题扩充与优化**

- 从 7 套主题扩展到 14 套：新增液态玻璃、荔枝红、紫罗兰、赛博朋克、Facebook、黑客帝国、薄荷冰沙、落日熔金、复古打字机
- 删除风格重复或不佳的主题：claude、老报纸、小米、星辰紫
- 所有主题文件名去掉 test- 前缀，CSS 内部选择器同步更新
- 为所有主题补充暗色模式覆盖：h1/h2/h3/code/blockquote/strong/a/th/td 元素全部适配

**液态玻璃主题深度重写**

- 全面注入玻璃材质效果：backdrop-filter 毛玻璃模糊、顶部折射高光线（::before 伪元素）
- 行内代码改为玻璃胶囊：半透蓝底 + 蓝色细边 + 内发光阴影
- 代码块改为毛玻璃深板：极淡蓝灰底 + 顶部折射光线 + 外层柔和阴影
- 引用块改为折射玻璃卡片：半透明白底 + 毛玻璃 + 左侧蓝线 + 顶部折射光带
- 表格改为玻璃卡片：毛玻璃面板 + 表头蓝底分隔 + 交替行淡蓝 + 悬浮高亮
- 分隔线改为双线折射：主光线渐变 + ::after 偏移副光线
- 粗体/斜体调整为蓝色系 + 光晕效果，与玻璃风格统一

**纯暗色主题亮色模式重写**

- 黑客帝国：白底绿字终端风格（#f5faf5 + #008a2e），暗色恢复绿色发光
- 落日熔金：暖白底琥珀色（#fef8f0 + #b45309），暗色恢复金色光芒
- 复古打字机：老纸底深褐墨色（#f5f0e8 + #8b6914），暗色恢复暖金字
- 赛博朋克：冷白底霓虹青粉（#f0f4f8 + #0077b6），暗色恢复霓虹发光

**字体系统升级**

- 默认字体栈改为 MiSans 优先方案：MiSans → system-ui → PingFang SC → Segoe UI → Microsoft YaHei → Noto Sans SC
- 有 MiSans 的用户直接命中，没有的用户自动回退到各平台最佳系统字体
- 编辑器和预览模式默认字体同步更新
- 历史用户自动迁移：settingsStore 检测旧字体栈并自动替换为新方案

---

## v0.1.4

**实时编辑模式（WYSIWYG）**

- 新增「实时」视图模式，位于并排和预览之间
- 边写边渲染：标题、粗体、斜体、删除线、行内代码、链接、引用、代码块等格式实时可视化
- 光标进入格式行时自动回显 markdown 标记，方便编辑原始语法
- 表格渲染为真实 HTML `<table>`，点击单元格直接编辑内容，失焦自动写回 markdown 源码
- 图片渲染为真实 `<img>` 元素，光标进入时回退源码
- 基于 CodeMirror 6 ViewPlugin + StateField 架构，参考 SoloMD 实现移植适配
- Tab 栏新增「实时」按钮（Sparkles 图标）

**主题样式优化**

- 行内代码背景对比度提升：使用 `color-mix` 混合文字色增强可见度
- 行内代码文字统一为主题色（`var(--editor-accent)`），6 套主题全部对齐
- 行内代码胶囊圆角增大至 5px
- 新增 lychee 主题、violet 主题

**实时模式动画系统**

- 4种标记显现动画方案：聚焦（模糊对焦）、闪光（亮度脉冲）、辉光（模糊+闪光）、涟漪（多波峰衰减）
- 设置 → 实时模式独立菜单，支持方案卡片选择 + 实时预览演示
- 动画使用GPU加速的filter属性，性能开销可忽略
- 数据属性驱动，切换方案即时生效

**列表渲染**

- 实时模式下无序列表（`-`）自动渲染为圆点样式
- 实时模式下有序列表（`1.`）保留数字序号显示

**修复**

- 修复撤销/重做按钮不生效的问题
- 修复拼写检查开关无效的问题
- 修复实时模式Decoration排序导致白板崩溃的问题
- 修复表格单元格点击全选的问题
- 修复表格编辑写入错误位置的问题
- 修复输入焦点丢失的问题

**优化**

- 移除无效IME workaround（确认Chromium 149 bug无前端解法）
- 移除未使用依赖（marked、html-to-text）
- vite manualChunks拆分，降低主包体积

---

## v0.1.3

### Bug修复

1. **导出按钮主题色修复** — 导出按钮添加 accent 属性
2. **导出菜单不可见** — 下拉菜单改为 fixed 定位
3. **搜索与替换面板关闭按钮无效** — 移除下划线前缀
4. **导出改为系统保存对话框** — 新增 save_file_dialog
5. **新打开文件小圆点误触发动画** — 新增 syncingFromExternalRef 标记
6. **同步滚动精度优化** — 完全重写同步滚动机制
7. **并排模式下大纲点击不滚动** — navigateToLine 新增 split 模式分支

### 样式优化

1. **行内代码背景对比度提升** — color-mix 混合文字色增强对比
2. **行内代码文字统一为主题色** — var(--editor-accent) + 5px 圆角

---

## v0.1.2

**关于页面重设计** — 应用图标 + 产品名 + slogan + 链接列表 + 版权信息
**链接修复（Tauri 2 兼容）** — Rust 端 open crate 实现 open_url 命令
**快捷键设置页统一** — 底部固定栏 FooterBar
**文件关联图标修复** — 独立 md-icon.ico 文件
**版本号单点管理** — tauri.conf.json 作为唯一版本来源
**DevTools 开放** — F12 / Ctrl+Shift+I 打开开发者工具
**帮助文档** — 新增完整 help.md
