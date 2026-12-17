import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { SlideAnim } from '../lib/slideTiles'
import type { FrontMatterPropType } from '../lib/frontMatter'
import { DEFAULT_THEME } from '../lib/themeOrder.ts'
import {
  DEFAULT_SLIDE_TYPOGRAPHY, DEFAULT_SLIDE_FONT_WEIGHT, SLIDE_FONT_SCALE, SLIDE_FILL,
  clampNumber, isSlideFontId, type SlideFontId,
} from '../lib/slideTypography.ts'
import {
  DEFAULT_SLIDE_COL_ALIGN, DEFAULT_SLIDE_COL_STYLE,
  isSlideColAlign, isSlideColStyle, type SlideColAlign, type SlideColStyle,
} from '../lib/slideColumns.ts'
import { DEFAULT_READER_ANIM, isReaderAnim, type ReaderAnim } from '../lib/readerAnimation.ts'
import {
  DEFAULT_SELECTION_ACTIONS,
  normalizeSelectionActions,
  type SelectionActionConfig,
} from '../lib/selectionActions.ts'
import {
  DEFAULT_SELECTION_FORMATS,
  normalizeSelectionFormats,
  type SelectionFormatConfig,
} from '../lib/selectionFormats.ts'

/** 内容区宽度（正文列 max-width）的取值区间与默认值（px）。
 *  拖拽手柄（components/ContentWidthHandles.tsx）与存档迁移共用同一组边界，避免两处各写一套。 */
export const CONTENT_WIDTH_MIN = 400
export const CONTENT_WIDTH_MAX = 1600
export const CONTENT_WIDTH_DEFAULT = 900

/** 左侧文件/大纲侧栏宽度（px）的取值区间与默认值。
 *  最小宽度与默认值都取改动前固定的 260px —— 再窄会把顶部「文件/大纲/云端」标签挤变形。
 *  上限与 AI 面板同一策略：不超过 600px，且不超过窗口宽度的 40%（见下方 clampSidebarWidth）。 */
export const SIDEBAR_WIDTH_MIN = 260
export const SIDEBAR_WIDTH_MAX = 600
export const SIDEBAR_WIDTH_DEFAULT = 260

/** 按窗口宽度收窄侧栏宽度：拖动时与读取存档时共用，避免把手柄拖到屏幕外。 */
export function clampSidebarWidth(width: number, viewportWidth: number): number {
  const max = Math.min(SIDEBAR_WIDTH_MAX, viewportWidth * 0.4)
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH_DEFAULT
  return Math.max(SIDEBAR_WIDTH_MIN, Math.min(max, width))
}

/** 界面字号倍率（只影响 UI 文字与图标）。
 *  用户看到的 100% = 当前实际观感（绝对倍率 1.1）；设置范围 80% ~ 120%，默认 100%。 */
export const UI_TEXT_SCALE_BASE = 1.1
export const UI_TEXT_SCALE_MIN = 0.8
export const UI_TEXT_SCALE_MAX = 1.2
export const UI_TEXT_SCALE_DEFAULT = 1

/** 默认品牌名；用户自定义品牌留空时回退到此值。 */
export const DEFAULT_BRAND_NAME = 'YiziMarkdown'
/** 自定义品牌名最大长度（界面只显示文字，限制长度避免撑破工具栏）。 */
export const BRAND_NAME_MAX = 32

/** 规范化用户输入的品牌名：去换行 / 首尾空白，超长截断，空值回退默认名。 */
export function resolveBrandName(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : ''
  const value = text.replace(/[\r\n\t]+/g, ' ').trim()
  return Array.from(value).slice(0, BRAND_NAME_MAX).join('').trim() || DEFAULT_BRAND_NAME
}

export interface SettingsState {
  // 通用
  autoSave: boolean
  autoSaveInterval: number
  defaultTemplate: string
  language: string
  /** 软件界面字号倍率（1 = 100%）；只影响 UI 文字与图标，不缩放文档内容 */
  uiTextScale: number
  /** 自定义品牌名（左上角工具栏 + 底部状态栏）；空字符串 = 使用 YiziMarkdown，不写入用户文档目录 */
  brandName: string

  // 编辑器
  fontFamily: string
  previewFontFamily: string
  fontSize: number
  lineHeight: number
  showLineNumbers: boolean
  wordWrap: boolean
  /** 代码块自动换行：全局持久化，切换文档 / 刷新后保持上次选择（默认横向滚动） */
  codeBlockWrap: boolean
  /** 代码块行号开关：预览 / 实时共用，持久化；默认关闭 */
  codeBlockLineNumbers: boolean
  spellCheck: boolean
  /** [toc] 目录块的边框与背景开关：全局偏好，预览 / 实时 / 阅读共用；默认开启（样式由主题令牌提供） */
  tocFrame: boolean
  /** 内容区（正文列）最大宽度 px —— 源码 / 实时 / 预览**共用**这一个值。
   *  由正文列边缘的拖拽手柄改写；它只是 max-width 的**上限**，
   *  窗口更窄时正文仍按原有 flex 逻辑自适应收窄（实际宽度 = min(该值, 可用宽度)）。 */
  contentMaxWidth: number

  // 光标
  cursorStyle: 'text' | 'bold'
  mouseSpotlight: boolean

  // 预览模式排版
  previewFontSize: number
  previewLineHeight: number

  // 外观
  currentTheme: string
  isDark: boolean
  userThemeEnabled: boolean
  userThemeName: string
  /** 「自定义主题」的基底主题：保存自定义 CSS 时快照当时的当前主题（见 lib/themeLoader.ts）。
   *  有了它，「在织锦上只改一个强调色」得到的才是「织锦 + 新色」而不是「默认底 + 新色」。 */
  customCssBase: string

  // 实时模式动画
  liveAnimationMode: 'blur' | 'flash' | 'glow' | 'ripple'
  /** 实时模式页面工作区：正文居中成纸张页，四周显示工作区背景（仅实时模式生效） */
  livePageFrame: boolean

  // 插件
  enabledPlugins: string[]
  pluginConfigs: Record<string, Record<string, unknown>>

  // 左侧边栏（文件 / 大纲 / 云端）
  /** 侧栏宽度 px：拖动右边缘手柄改写，持久化；上限随窗口宽度收窄 */
  sidebarWidth: number

  // AI（v0.2.0 侧边聊天面板）
  aiProvider: string
  aiModel: string
  aiBaseUrl: string
  /** 自定义服务的 wire 协议：OpenAI 兼容 / Anthropic 兼容（仅 provider=custom 时生效） */
  aiApiFormat: 'openai' | 'anthropic'
  aiSystemPrompt: string
  /** 引用当前文档时截断的字符上限（0 = 不限） */
  aiDocLimit: number
  /** 每次发送时包含的最近对话轮次（0 = 无上下文） */
  aiContextTurns: number
  /** AI 的模式：edit = 能提议改动；ask = 只能读和回答。 */
  aiAgentMode: 'ask' | 'edit'
  /** 允许模型使用供应商的服务端联网搜索（按 provider 能力生效）。 */
  aiWebSearch: boolean
  /** 各供应商的配置缓存 { providerId: { model, baseUrl, apiFormat } } */
  aiProviderConfigs: Record<string, { model?: string; baseUrl?: string; apiFormat?: 'openai' | 'anthropic' }>
  /** AI 聊天面板宽度（px） */
  aiChatWidth: number

  // WebDAV 云端存储（v0.3.0）
  /** 服务器根地址，如 https://dav.jianguoyun.com/dav/（用户名/密码存 OS 凭据库，不在此处） */
  webdavBaseUrl: string
  /** 云端浏览器进入时的起始目录 */
  webdavRootPath: string
  /** 云端浏览器上次停留的目录，重新打开时恢复 */
  webdavLastPath: string
  /** 「保存到云端」对话框上次成功保存到的目录，重新打开时作为默认落点 */
  webdavSaveLastDir: string
  /** 云端缓存全量镜像（默认关闭）：同步时下载 root 下所有 Markdown 及其引用图片 */
  webdavMirrorAll: boolean
  /** 上次缓存同步时间（ISO 字符串，空 = 从未同步） */
  webdavLastSyncAt: string
  webdavLastSyncRemoved: number
  webdavLastSyncDownloaded: number
  webdavLastSyncUpdated: number
  webdavLastSyncFailed: number
  webdavLastSyncTotal: number

  // 演示模式（v0.3.1）
  /** 切换动画变体：在演示模式 HUD 里选择，立即持久化 */
  slideAnim: SlideAnim

  // 演示模式排版（v0.3.3）：HUD 的「字体 / 字重 / 字号 / 内容填充宽度 / 高度」旋钮。
  // 与 slideAnim 同一模式：在演示 HUD 里改、立即持久化、下次进入演示沿用。
  // 取值语义与默认值见 lib/slideTypography.ts；缺省值下的渲染与加入旋钮前完全一致。
  slideFontFamily: SlideFontId
  /** 字重（100–900，默认 400）：只影响正文，标题自带字重不受影响 */
  slideFontWeight: number
  /** 字号缩放（0.7–1.6，默认 1）：乘在 clamp(18px, 2.1vw, 30px) 上 */
  slideFontScale: number
  /** 内容区宽度占整屏百分比（50–95，默认 82）：**唯一**的宽度依据 */
  slideFillWidth: number
  /** 内容区高度占整屏百分比（50–95，默认 84）：**唯一**的高度依据 */
  slideFillHeight: number

  // 演示模式分栏（v0.3.4）：HUD「演示排版 → 分栏」的两个旋钮。
  // 与排版旋钮同一模式：在演示 HUD 里改、立即持久化、下次进入演示沿用。
  /** 栏内对齐（默认 left）：栏**内**内容的对齐；页标题不参与，页级 <!-- align --> 可单页覆盖 */
  slideColAlign: SlideColAlign
  /** 分栏样式（默认 card）：card = 每栏一张等高主题卡片，line = 栏间细线，none = 无参照 */
  slideColStyle: SlideColStyle

  // 阅读模式翻页动画（v0.4.3）
  /** 在阅读模式 HUD 里选择，立即持久化、下次进入阅读沿用。默认「水平滑动」。 */
  readerAnim: ReaderAnim

  // 元信息属性（v0.3.2）
  /** front matter 属性类型：按**属性名**全局存（与 Obsidian 的 types.json 语义一致）。
   *  刻意不按文件路径索引 —— 项目里没有任何按路径索引的持久化，
   *  且"未命名新文件"与"云端文档"都没有可靠的本地路径。 */
  frontMatterTypes: Record<string, FrontMatterPropType>

  // 工具栏（v0.3.4）
  /** 格式工具栏「用户主动收折」标记：持久化，收起后无视窗口宽窄（放大/最大化/全屏都不自动展开），
   *  直到用户主动展开时清除 —— 此后回到按窗口宽窄的自动策略（见 components/Toolbar.tsx） */
  formatManuallyCollapsed: boolean

  // 在线更新（v0.3.4）
  /** 启动后自动检查更新（默认开启）。关掉后仍可在「版本与更新」里手动检查一次 */
  autoCheckUpdate: boolean
  /** 用户点过「跳过此版本」的版本号（空串 = 没跳过）。只按版本号**相等**比对：
   *  跳过 0.3.5 不影响 0.3.6 的提示；清单版本相同也不会反复打扰 */
  skippedUpdateVersion: string

  // 文件关联（v0.4.7）
  /** 用户开过「Markdown 默认编辑器」：跨版本记住意图，升级后据此自动重放一次注册 */
  assocMarkdown: boolean
  /** 用户开过「EPUB 默认阅读器」：同上 */
  assocEpub: boolean
  /** 上次成功注册关联的应用版本。与当前版本不一致时，启动后重放一次
   *  （覆盖 AppImage 换文件名 / 便携版换目录 / 安装器重写注册表导致的失效） */
  assocAppliedVersion: string

  // PPTX 导出（v0.4.0）
  /** 「PPTX 导出说明」首次提示是否已读：只在第一次打开导出弹窗时展示 */
  pptxExportHintSeen: boolean
  /** 导出时写入演讲者备注（默认开） */
  pptxIncludeNotes: boolean
  /** 导出时写入页脚（章节名 + 页码，默认开） */
  pptxIncludeFooter: boolean
  /** 内容超页处理：warn = 照常导出并列出页码；shrink = 自动回缩字号重排 */
  pptxOverflowMode: 'warn' | 'shrink'
  /** PPTX 导出范围：all = 全部；current = 当前页；custom = 自定义起止页 */
  pptxRangeMode: 'all' | 'current' | 'custom'
  /** 自定义范围起始页（1-based） */
  pptxRangeStart: number
  /** 自定义范围结束页（1-based）；0 = 未设置，按总页数处理 */
  pptxRangeEnd: number

  // DOCX 导出（v0.4.4）：弹窗里的三个勾选项记住上次选择
  /** 导出主题色（标题 / 表头 / 代码高亮） */
  docxThemeColors: boolean
  /** 字号与行距跟随预览 */
  docxFollowPreview: boolean
  /** 字体跟随预览 */
  docxFollowPreviewFont: boolean

  // HTML 导出弹窗：标准 / 兼容，记住上次选择
  htmlExportMode: 'standard' | 'compat'

  // 插件导出弹窗（EPUB 等，v0.4.4）
  /** 按 `${pluginId}:${format}` 记住的偏好项（只存 checkbox / select，见 lib/exportOptions.ts） */
  pluginExportOptions: Record<string, Record<string, unknown>>

  // 划词助手（v0.4.4）
  /** 划词工具栏的功能顺序与自定义显示名；默认见 lib/selectionActions.ts */
  selectionActions: SelectionActionConfig[]
  /** 划词时显示工具条还是格式条（v0.4.5）；星芒进文档内 AI，右侧按钮切换两栏 */
  selectionBarMode: 'actions' | 'format'
  /** 划词格式条的顺序与显示开关；默认见 lib/selectionFormats.ts */
  selectionFormats: SelectionFormatConfig[]
  /** 首次划词时提示过「点 ✦ 让 AI 改写选区 · 点 ⇄ 切换格式条」 */
  selectionModeHintSeen: boolean

  // AI 面板运行时状态（不持久化）
  /** AI 面板是否打开 */
  aiPanelOpen: boolean
  /** 文档内 AI 创作浮层的快捷键：双击 Ctrl / 关闭 */
  inlineAIShortcut: 'doubleCtrl' | 'off'
  /** 来自划词助手的待执行动作 */
  aiPendingAction: { type: 'skill'; skillId: string; fromSelection?: boolean; selectedText?: string } | { type: 'chat'; text: string } | null

  // 方法
  setField: <K extends keyof SettingsState>(key: K, value: SettingsState[K]) => void
  updateSettings: (partial: Partial<SettingsState>) => void
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      // 通用
      autoSave: true,
      autoSaveInterval: 60000,
      defaultTemplate: '',
      language: 'zh',
      uiTextScale: UI_TEXT_SCALE_DEFAULT,
      brandName: '',

      // 编辑器
      fontFamily: "'MiSans', 'Mi Sans', system-ui, -apple-system, 'PingFang SC', 'Segoe UI', 'Microsoft YaHei', 'Noto Sans SC', sans-serif",
      previewFontFamily: "'MiSans', 'Mi Sans', system-ui, -apple-system, 'PingFang SC', 'Segoe UI', 'Microsoft YaHei', 'Noto Sans SC', sans-serif",
      fontSize: 20,
      lineHeight: 2.0,
      previewFontSize: 20,
      previewLineHeight: 2.0,
      showLineNumbers: true,
      wordWrap: true,
      codeBlockWrap: false,
      codeBlockLineNumbers: false,
      tocFrame: true,
      spellCheck: false,
      // 默认 900：与源码模式改动前一致。注意预览模式里部分主题原本自带 800/700px 的固定宽度，
      // 统一到这个值后会跟随 900 —— 这是「三处共用同一个宽度」的必然结果，属于有意的统一。
      contentMaxWidth: CONTENT_WIDTH_DEFAULT,

      // 光标
      cursorStyle: 'text',
      mouseSpotlight: true,

      // 外观
      currentTheme: DEFAULT_THEME,
      isDark: false,
      userThemeEnabled: false,
      userThemeName: '',
      customCssBase: DEFAULT_THEME,

      // 实时模式动画
      liveAnimationMode: 'blur',
      livePageFrame: false,

      // 插件：EPUB 导出作为首个内置插件，默认启用；公式/Mermaid 已是核心能力
      enabledPlugins: ['epub'],
      pluginConfigs: {},

      // 左侧边栏
      sidebarWidth: SIDEBAR_WIDTH_DEFAULT,

      // AI（v0.2.0 侧边聊天面板）
      aiProvider: 'deepseek',
      aiModel: '',
      aiBaseUrl: '',
      aiApiFormat: 'openai',
      aiSystemPrompt: '',
      aiDocLimit: 200000,
      aiContextTurns: 3,
      aiAgentMode: 'edit',
      aiWebSearch: true,
      aiProviderConfigs: {},
      aiChatWidth: 380,

      // WebDAV 云端存储（v0.3.0）
      webdavBaseUrl: '',
      webdavRootPath: '/yizimarkdown',
      // 空串表示"还没浏览过"：云端浏览器据此回落到起始目录，而不是服务器根
      webdavLastPath: '',
      // 空串表示"还没云端保存过"：保存对话框据此回落到浏览器目录
      webdavSaveLastDir: '',
      webdavMirrorAll: false,
      webdavLastSyncAt: '',
      webdavLastSyncRemoved: 0,
      webdavLastSyncDownloaded: 0,
      webdavLastSyncUpdated: 0,
      webdavLastSyncFailed: 0,
      webdavLastSyncTotal: 0,

      // 演示模式（v0.3.1）
      slideAnim: 'cube',

      // 演示模式排版（v0.3.3）
      slideFontFamily: DEFAULT_SLIDE_TYPOGRAPHY.fontFamily,
      slideFontWeight: DEFAULT_SLIDE_TYPOGRAPHY.fontWeight,
      slideFontScale: DEFAULT_SLIDE_TYPOGRAPHY.fontScale,
      slideFillWidth: DEFAULT_SLIDE_TYPOGRAPHY.fillWidth,
      slideFillHeight: DEFAULT_SLIDE_TYPOGRAPHY.fillHeight,

      // 演示模式分栏（v0.3.4）
      slideColAlign: DEFAULT_SLIDE_COL_ALIGN,
      slideColStyle: DEFAULT_SLIDE_COL_STYLE,

      // 阅读模式翻页动画（v0.4.3）：默认水平滑动
      readerAnim: DEFAULT_READER_ANIM,

      // 元信息属性（v0.3.2）：属性名 → 类型
      frontMatterTypes: {},

      // 工具栏（v0.3.4）：格式工具栏手动收折（false = 跟随窗口宽窄自动策略）
      formatManuallyCollapsed: false,

      // 在线更新（v0.3.4）：默认自动检查；没跳过任何版本
      autoCheckUpdate: true,
      skippedUpdateVersion: '',

      // 文件关联（v0.4.7）：默认不接管系统默认程序；没注册过任何版本
      assocMarkdown: false,
      assocEpub: false,
      assocAppliedVersion: '',

      // PPTX 导出（v0.4.0）：首次提示未读；默认写备注与页脚；超页默认「警告并列出页码」
      pptxExportHintSeen: false,
      pptxIncludeNotes: true,
      pptxIncludeFooter: true,
      pptxOverflowMode: 'warn',
      // PPTX 导出范围（v0.4.4）：默认全部页；自定义结束页 0 = 按总页数
      pptxRangeMode: 'all',
      pptxRangeStart: 1,
      pptxRangeEnd: 0,

      // DOCX 导出（v0.4.4）：三个勾选项默认开
      docxThemeColors: true,
      docxFollowPreview: true,
      docxFollowPreviewFont: true,
      // HTML 导出：默认标准导出
      htmlExportMode: 'standard',

      // 插件导出弹窗（v0.4.4）：默认没有任何记住项
      pluginExportOptions: {},

      // 划词助手（v0.4.4）：默认保持旧的 6 个按钮
      selectionActions: DEFAULT_SELECTION_ACTIONS.map((a) => ({ ...a })),
      // 划词助手（v0.4.5）：默认显示工具条；格式条默认 13 项 + 链接隐藏
      selectionBarMode: 'actions',
      selectionFormats: DEFAULT_SELECTION_FORMATS.map((f) => ({ ...f })),
      selectionModeHintSeen: false,

      // AI 面板运行时状态
      aiPanelOpen: false,
  inlineAIShortcut: 'doubleCtrl',
      aiPendingAction: null,

      // 方法
      setField: (key, value) => set({ [key]: value }),
      updateSettings: (partial) => set(partial),
    }),
    {
      name: 'yizimarkdown-settings',
      // v1: 自动保存间隔范围改为 5s~180s（旧数据越界需迁移）
      // v2/v3: 涟漪反馈默认开启
      // v4: WebDAV 起始目录默认值改为 /yizimarkdown
      // v5: 默认主题改为 liquidglass-prism，旧的 liquidglass 主题已删除
      // v6: 自定义 CSS 升级为「自定义主题」——新增基底主题 customCssBase
      // v7: 演示模式排版旋钮 —— 新增 slideFontFamily / slideFontWeight / slideFontScale / slidePadScale
      // v8: 「页边距缩放」改为「内容填充宽度/高度」——删去 slidePadScale，新增 slideFillWidth / slideFillHeight
      // v9: 新增 webdavSaveLastDir —— 云端保存对话框记住上次成功保存的目录
      // v10: 格式工具栏「手动收折」持久化 —— 新增 formatManuallyCollapsed
      // v11: 演示模式分栏 —— 新增 slideColAlign / slideColStyle
      // v12: 在线更新 —— 新增 autoCheckUpdate（默认开）/ skippedUpdateVersion（默认空）
      // v13: 内容区可拖拽调宽 —— 新增 contentMaxWidth（默认 900，与改动前一致）
      // v14: PPTX 导出 —— 新增首次提示标记 / 备注 / 页脚 / 超页策略
      // v15: 数学公式 / Mermaid 提升为核心渲染器 —— 从插件列表与插件配置移除
      // v16: 鼠标光标默认改为原生；旧存档的 bold 是旧默认，统一重置一次
      // v17: 通用设置新增界面字号 uiTextScale（默认 1.1）
      // v18: 界面字号从全局缩放改为字号/图标缩放，旧实验值 1.0 迁移到新默认 1.1
      // v19: 用户显示值改为相对新基准（100% = 绝对 1.1）；旧实验值统一回默认 100%
      // v20: 粘贴图片保存位置 —— 新增 imageSaveMode（local 文档默认文档旁 images/）
      // v21: 取消「粘贴图片保存位置」设置 —— 本地文档统一写用户目录 assets/，
      //      存档里的 imageSaveMode 直接删除（不再有两条路径分支）
      // v22: 左侧边栏可拖拽调宽 —— 新增 sidebarWidth（默认 260，与改动前一致）
      // v23: 导出弹窗记住勾选 —— 新增 docxThemeColors / docxFollowPreview /
      //      docxFollowPreviewFont / pluginExportOptions（默认空）
      // v24: 划词助手可配置 —— 新增 selectionActions（默认旧版 6 个按钮）
      // v25: PPTX 导出范围持久化 —— 新增 pptxRangeMode / pptxRangeStart / pptxRangeEnd
      // v26: 划词格式条 —— 新增 selectionBarMode（工具条/格式条）与 selectionFormats
      // v27: 文档内 AI 快捷键去掉 Ctrl+Enter（与「发送」的惯性语义冲突），历史值迁移为双击 Ctrl
      // v32: 文件关联跨版本记忆 —— 新增 assocMarkdown / assocEpub / assocAppliedVersion，
      //      升级后据此自动重放注册（AppImage 换文件名、便携版换目录都会让系统关联失效）
      // v33: 阅读模式隐藏「书卷翻页」动画（三端观感差）—— 旧存档里的 readerAnim=flip 回退到默认
      version: 33,
      migrate: (persisted: unknown) => {
        // 自动迁移旧字体栈到 MiSans 方案
        const oldFont = "'DengXian', 'Microsoft YaHei', 'Noto Sans SC', system-ui, sans-serif"
        const newFont = "'MiSans', 'Mi Sans', system-ui, -apple-system, 'PingFang SC', 'Segoe UI', 'Microsoft YaHei', 'Noto Sans SC', sans-serif"
        const state = persisted as Record<string, unknown>
        if (state) {
          // v16：光标默认改为原生；旧版本的 bold 是旧默认，统一迁移一次。
          state.cursorStyle = 'text'
          if (state.fontFamily === oldFont) state.fontFamily = newFont
          if (state.previewFontFamily === oldFont) state.previewFontFamily = newFont
          // 自动保存间隔迁移：旧范围 1s~10s，新范围 5s~180s，越界值重置为默认 60s
          const iv = state.autoSaveInterval
          if (typeof iv !== 'number' || iv < 5000 || iv > 180000) {
            state.autoSaveInterval = 60000
          }
          // v2/v3：涟漪反馈默认开启（新功能默认值统一为开启；v3 对存量已关闭的存档再强制一次）
          state.mouseSpotlight = true
          // v4：起始目录的旧默认值 '/' 迁移为 /yizimarkdown（坚果云预设目录）。
          // 只认旧默认值本身：用户手填过的路径（含其它值）一律不动。
          if (state.webdavRootPath === '/') state.webdavRootPath = '/yizimarkdown'
          // v5：旧的 liquidglass 主题文件已删除。选中它的存档必须改指后继 prism，
          // 否则 read_theme_css 会取不到文件、主题整块空白。
          // 只动这一种被删掉的值，用户明确选过的其它主题一概不动。
          if (state.currentTheme === 'liquidglass') state.currentTheme = DEFAULT_THEME
          // v6：新增基底主题字段。存量存档没有它 ⇒ 补默认值（旧行为的 user.css 是全局叠加，
          // 没有「基底」概念，取默认主题是最接近的语义）。
          if (typeof state.customCssBase !== 'string' || !state.customCssBase) {
            state.customCssBase = DEFAULT_THEME
          }
          // v7：演示模式排版旋钮。存量存档没有这四个键 ⇒ 补默认值。
          // 字体 id 只认枚举值（手改 localStorage 写入非法值会让 HUD 选择框空白）；
          // 数值统一收敛到合法区间，避免滑杆越界后 UI 与渲染不一致。
          if (!isSlideFontId(state.slideFontFamily)) state.slideFontFamily = DEFAULT_SLIDE_TYPOGRAPHY.fontFamily
          state.slideFontWeight = clampNumber(state.slideFontWeight, 100, 900, DEFAULT_SLIDE_FONT_WEIGHT)
          state.slideFontScale = clampNumber(state.slideFontScale, SLIDE_FONT_SCALE.min, SLIDE_FONT_SCALE.max, SLIDE_FONT_SCALE.default)
          // v8：「页边距缩放」被「内容填充宽度/高度」取代 —— slidePadScale 已无消费点，
          // 直接删掉（留着只会被 persist 反复写回存档）。新键收敛到 50~95。
          delete (state as Record<string, unknown>).slidePadScale
          state.slideFillWidth = clampNumber(state.slideFillWidth, SLIDE_FILL.min, SLIDE_FILL.max, SLIDE_FILL.defaultW)
          state.slideFillHeight = clampNumber(state.slideFillHeight, SLIDE_FILL.min, SLIDE_FILL.max, SLIDE_FILL.defaultH)
          // v9：新增云端保存记忆目录。存量存档没有它 ⇒ 补空串（空串 = 还没保存过，回落浏览器目录）
          if (typeof state.webdavSaveLastDir !== 'string') state.webdavSaveLastDir = ''
          // v10：格式工具栏手动收折标记。存量存档没有它 ⇒ 补 false（维持宽度自动策略）
          if (typeof state.formatManuallyCollapsed !== 'boolean') state.formatManuallyCollapsed = false
          // 代码块换行偏好。旧存档没有 → false（默认横向滚动）
          if (typeof state.codeBlockWrap !== 'boolean') state.codeBlockWrap = false
          // 代码块行号开关。旧存档没有 → false（默认不显示行号）
          if (typeof state.codeBlockLineNumbers !== 'boolean') state.codeBlockLineNumbers = false
          // 目录边框/背景开关。旧存档没有 → true（预设主题默认带框）
          if (typeof state.tocFrame !== 'boolean') state.tocFrame = true
          if (typeof state.brandName !== 'string') state.brandName = ''
          // v11：演示模式分栏。存量存档没有这两个键 ⇒ 补默认值。
          // 注意升级观感：样式默认是 **card**（有意的默认升级，不是零变化）——
          // 存量用户升级后分栏页会直接出现卡片，这是产品决策而非疏漏（见 slideColumns.ts 顶部）。
          // 枚举只认合法值：手改 localStorage 写入非法值会让 HUD 分段按钮全灭、CSS 也落不到规则上。
          if (!isSlideColAlign(state.slideColAlign)) state.slideColAlign = DEFAULT_SLIDE_COL_ALIGN
          if (!isSlideColStyle(state.slideColStyle)) state.slideColStyle = DEFAULT_SLIDE_COL_STYLE
          // v12：在线更新的两个开关。存量存档没有它们 ⇒ 补默认值。
          // 跳过版本只认字符串（手改 localStorage 写入数字会让比较永远不相等、等于没跳过）
          if (typeof state.autoCheckUpdate !== 'boolean') state.autoCheckUpdate = true
          if (typeof state.skippedUpdateVersion !== 'string') state.skippedUpdateVersion = ''
          // v13：内容区宽度。存量存档没有它 ⇒ 补默认 900（源码模式与改动前一致；
          // 预览模式下部分主题原本固定 800/700px，会统一到 900 —— 见默认值处说明）；
          // 手改 localStorage 写入越界值统一收敛，避免手柄算出屏幕外的位置。
          state.contentMaxWidth = clampNumber(
            state.contentMaxWidth, CONTENT_WIDTH_MIN, CONTENT_WIDTH_MAX, CONTENT_WIDTH_DEFAULT
          )
          // v19：旧实验值使用绝对倍率，统一重置为新基准下的 100%（之后再按用户设置保存）
          state.uiTextScale = UI_TEXT_SCALE_DEFAULT
          state.uiTextScale = clampNumber(state.uiTextScale, UI_TEXT_SCALE_MIN, UI_TEXT_SCALE_MAX, UI_TEXT_SCALE_DEFAULT)
          // v21：取消「粘贴图片保存位置」设置。本地文档统一写 ~/Documents/yizimarkdown/assets/，
          // 旧存档里的 imageSaveMode 已无消费点，直接删掉（留着只会被 persist 反复写回）。
          delete (state as Record<string, unknown>).imageSaveMode
          // v22：左侧边栏宽度。存量存档没有它 ⇒ 补默认 260（与改动前一致）；
          // 手改 localStorage 写入越界值统一收敛，避免手柄算出屏幕外的位置。
          state.sidebarWidth = clampNumber(
            state.sidebarWidth, SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_DEFAULT
          )
          // v23：导出弹窗记住勾选。存量存档缺键 ⇒ 补默认全开；插件导出记住项缺省为空对象。
          if (typeof state.docxThemeColors !== 'boolean') state.docxThemeColors = true
          if (typeof state.docxFollowPreview !== 'boolean') state.docxFollowPreview = true
          if (typeof state.docxFollowPreviewFont !== 'boolean') state.docxFollowPreviewFont = true
          if ((state.htmlExportMode as string) === 'wechat') state.htmlExportMode = 'compat'
          if (state.htmlExportMode !== 'compat') state.htmlExportMode = 'standard'
          if (
            !state.pluginExportOptions ||
            typeof state.pluginExportOptions !== 'object' ||
            Array.isArray(state.pluginExportOptions)
          ) {
            state.pluginExportOptions = {}
          }
          // v24：划词助手。存量存档没有该字段 ⇒ 默认旧版 6 个按钮；
          // 已有配置则清掉非法 / 重复项（空的 [] 是用户主动删空，必须保留）。
          state.selectionActions = normalizeSelectionActions(state.selectionActions)
          // v25：PPTX 导出范围。旧存档没有 → 全部页；自定义起止页做整数与边界收敛。
          if (state.pptxRangeMode !== 'all' && state.pptxRangeMode !== 'current' && state.pptxRangeMode !== 'custom') {
            state.pptxRangeMode = 'all'
          }
          state.pptxRangeStart = Math.trunc(clampNumber(state.pptxRangeStart, 1, 9999, 1))
          state.pptxRangeEnd = Math.trunc(clampNumber(state.pptxRangeEnd, 0, 9999, 0))
          // v26：划词格式条。模式只认枚举值；格式列表去重、补缺项、至少保留一个显示项。
          if (state.selectionBarMode !== 'actions' && state.selectionBarMode !== 'format') {
            state.selectionBarMode = 'actions'
          }
          state.selectionFormats = normalizeSelectionFormats(state.selectionFormats)
          if (typeof state.selectionModeHintSeen !== 'boolean') state.selectionModeHintSeen = false
          // v27：文档内 AI 快捷键去掉 Ctrl+Enter —— Ctrl+Enter 在各类 AI / 聊天应用里
          // 普遍是「发送」，用它打开浮层违背惯性。历史值统一迁移为双击 Ctrl（功能保留），
          // 非法值回落到默认；「关闭」保持不变。
          if (state.inlineAIShortcut !== 'off') state.inlineAIShortcut = 'doubleCtrl'
          // v28 曾把 brocade 回退到默认主题；v0.4.6「织锦黄」恢复为正式主题，旧存档直接保留。
          // v29：精简预设主题（facebook / tech / matrix / sunset 移出，移入 scripts/theme-samples/）。
          // 选中过被删主题的存档按「最接近的保留主题」回退，避免 read_theme_css 取不到文件而空白。
          const retiredThemes: Record<string, string> = {
            facebook: 'academic',
            tech: 'academic',
            matrix: 'cyberpunk',
            sunset: 'vibrant',
          }
          if (typeof state.currentTheme === 'string' && retiredThemes[state.currentTheme]) {
            state.currentTheme = retiredThemes[state.currentTheme]
          }
          if (typeof state.customCssBase === 'string' && retiredThemes[state.customCssBase]) {
            state.customCssBase = retiredThemes[state.customCssBase]
          }
          // v30：梅子（plum）更名为樱花粉（sakura），色相由洋红 H309 调整为粉 H322。
          if (state.currentTheme === 'plum') state.currentTheme = 'sakura'
          if (state.customCssBase === 'plum') state.customCssBase = 'sakura'
          // v31：苔原（tundra）与自然风辨识度不足，移出预设；存档回退自然风。
          if (state.currentTheme === 'tundra') state.currentTheme = 'nature'
          if (state.customCssBase === 'tundra') state.customCssBase = 'nature'
          // v32：文件关联的跨版本记忆。存量存档没有这三个键 ⇒ 补默认值
          // （默认不接管系统默认程序，也不会因为缺键而在启动时误注册）。
          if (typeof state.assocMarkdown !== 'boolean') state.assocMarkdown = false
          if (typeof state.assocEpub !== 'boolean') state.assocEpub = false
          if (typeof state.assocAppliedVersion !== 'string') state.assocAppliedVersion = ''
          // v33：阅读模式的「书卷翻页」3D 动画已下线（Windows / Linux / macOS 实测观感都差）。
          // 旧存档选过它、或被手工改写成未知值的，统一回退默认动画。
          if (!isReaderAnim(state.readerAnim)) state.readerAnim = DEFAULT_READER_ANIM
          // v14：PPTX 导出。存量存档没有这四个键 ⇒ 补默认值。
          // 超页策略只认枚举值（手改 localStorage 写入非法值会让分段按钮全灭）。
          if (typeof state.pptxExportHintSeen !== 'boolean') state.pptxExportHintSeen = false
          if (typeof state.pptxIncludeNotes !== 'boolean') state.pptxIncludeNotes = true
          if (typeof state.pptxIncludeFooter !== 'boolean') state.pptxIncludeFooter = true
          if (state.pptxOverflowMode !== 'warn' && state.pptxOverflowMode !== 'shrink') {
            state.pptxOverflowMode = 'warn'
          }
          // v15：数学公式 / Mermaid 不再是插件；清掉旧存档里的开关与配置。
          // 不影响未来真正的插件（如 epub）；只删除这两个已内置化的 id。
          const enabledPlugins = Array.isArray(state.enabledPlugins)
            ? (state.enabledPlugins as unknown[]).filter((id): id is string => typeof id === 'string' && id !== 'katex' && id !== 'mermaid')
            : []
          // EPUB 是首个真正的内置插件，默认随升级启用；用户仍可在插件页关闭。
          if (!enabledPlugins.includes('epub')) enabledPlugins.push('epub')
          state.enabledPlugins = enabledPlugins
          if (state.pluginConfigs && typeof state.pluginConfigs === 'object') {
            const configs = state.pluginConfigs as Record<string, unknown>
            delete configs.katex
            delete configs.mermaid
          }
        }
        return state
      },
    }
  )
)
