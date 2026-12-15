import { useState, useEffect, useRef, useCallback, useMemo, forwardRef, useImperativeHandle } from 'react'
import { EditorView, keymap, lineNumbers, drawSelection, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view'
import { EditorState, Compartment, Extension, Transaction, Prec } from '@codemirror/state'
import { markdown, markdownLanguage, insertNewlineContinueMarkup } from '@codemirror/lang-markdown'
import { defaultHighlightStyle, syntaxHighlighting, indentOnInput, bracketMatching, codeFolding, foldKeymap } from '@codemirror/language'
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo, isolateHistory } from '@codemirror/commands'
import { search, searchKeymap, highlightSelectionMatches, closeSearchPanel } from '@codemirror/search'
import { autocompletion, completionKeymap } from '@codemirror/autocomplete'
import { Search, X, Replace as ReplaceIcon, ChevronUp, ChevronDown } from 'lucide-react'
import { languages } from '@codemirror/language-data'
import { useSettingsStore } from '../stores/settingsStore'
import { useEditorStore, type ViewMode } from '../stores/editorStore'
import { findOutlineByLine, computeOutlineItems } from '../lib/headingId'
import { numberOrderedLines } from '../lib/listFormat'
import { findMarkerNbspOffsets } from '../lib/markdownMarkerNbsp'
import { isTaskLine, toggleTaskAtLine, taskEnterAction } from '../lib/taskList'
import { completeTaskContinuation } from '../lib/taskListEnter'
import { decideClipboardPaste, imageMarkdownRef, LOCAL_IMAGE_PREFIX, materializePastedImages, planPasteInsert } from '../lib/clipboardMarkdown'
import { collectClipboardImages, imageAltFromFile, readFileAsBase64 } from '../lib/clipboardImages'
import {
  importImageFile,
  isImageTooLargeError,
  PASTED_IMAGE_MAX_BYTES,
  savePastedImage,
} from '../lib/docAssets'
import { planHorizontalRule } from '../lib/horizontalRule'
import { liveEditExtension } from '../lib/cm-live-render'
import { liveThemeChanged, tryFormatInTable } from '../lib/cm-live-blocks'
import { inlinePairOf, planInlineToggle } from '../lib/inlineWrap'
import { supportsColorMix } from '../lib/cssFeatures'
import { blockSpecOf, planBlockToggle } from '../lib/blockFormat'
import { readClipboardText, writeClipboardText } from '../lib/clipboard'
import type { SelectionFormatAction, SelectionFormatId } from '../lib/selectionFormats'
import { detectSelectionFormats } from '../lib/selectionFormatState'
import { isRangeStillValid, type DiffLine } from '../lib/inlineAI'
import { findUniqueRange, pruneHistory, resolveDocKey, withHistory, type InlineAIHistoryRecord } from '../lib/inlineAIHistory'
import { inlineDiffField, setInlineDiff } from '../lib/cm-inline-diff'
import { splitPreviewChunks } from '../lib/previewChunks.ts'
import { pendingEditsExtension, trackPendingView } from '../agent/review/extension.ts'
import { pendingEffect } from '../agent/review/pending-edit.ts'
import { endInsertionPrefix } from '../agent/writeSink.ts'
import { placeDocumentFromView } from '../agent/tools/document.ts'
import '../agent/review/pending.css'
import { frontMatterField, frontMatterLines } from '../lib/cm-frontmatter'
import { headingFoldExtension } from '../lib/cm-heading-fold'
import { slashMenuExtension, slashMenuState, showSlashMenu, hideSlashMenu, slashMenuAction } from '../lib/cm-slash-menu'
import { COLUMN_REGION_SNIPPET, COLUMN_REGION_CURSOR } from '../lib/slides'
import { selectionToolbarExtension, type SelectionToolbarInfo } from '../lib/cm-selection-toolbar'
import { addTocFrameButton } from '../lib/tocFrame'
import { LINE_NUMBERS_ICON, withCodeLineNumbers } from '../lib/codeBlockLines'
import SlashMenu from './SlashMenu'
import SelectionToolbar from './SelectionToolbar'
import InlineAIPanel from './InlineAIPanel'
import RevisionRail from './RevisionRail'
import ContentWidthHandles from './ContentWidthHandles'
import { renderMarkdown } from '../lib/markdownRenderer'
import { extendMarkdownIt, getMarkdownPluginIds, postRender as pluginPostRender } from '../plugins/registry'
import { postRenderCore } from '../renderers/index'
import { invokeTauri } from '../lib/tauri'
import { resolveLocalImageSrc } from '../lib/localImages'
import { getCurrentLang, translate, useI18n } from '../i18n'

// const markdownHighlight = HighlightStyle.define([
//   // 标题
//   { tag: tags.heading1, fontSize: '1.8em', fontWeight: 'bold', color: 'var(--editor-accent)' },
//   { tag: tags.heading2, fontSize: '1.5em', fontWeight: 'bold', color: 'var(--editor-accent)' },
//   { tag: tags.heading3, fontSize: '1.3em', fontWeight: 'bold', color: 'var(--editor-accent)' },
//   { tag: tags.heading4, fontWeight: 'bold', color: 'var(--editor-accent)' },
//   { tag: tags.heading5, fontWeight: 'bold', color: 'var(--editor-accent)' },
//   { tag: tags.heading6, fontWeight: 'bold', color: 'var(--editor-accent)' },
//   // 行内格式
//   { tag: tags.emphasis, fontStyle: 'italic' },
//   { tag: tags.strong, fontWeight: 'bold' },
//   { tag: tags.strikethrough, textDecoration: 'line-through' },
//   { tag: tags.monospace, fontFamily: 'var(--font-mono)', fontSize: '0.9em', background: 'var(--editor-surface)', padding: '2px 4px', borderRadius: '3px' },
//   // 链接与引用
//   { tag: tags.link, color: 'var(--editor-accent)', textDecoration: 'underline' },
//   { tag: tags.url, color: 'var(--editor-accent)', textDecoration: 'underline' },
//   { tag: tags.quote, color: 'var(--editor-text)', fontStyle: 'italic' },
//   // 结构
//   { tag: tags.contentSeparator, color: 'var(--editor-border)', fontWeight: 'bold' },
//   { tag: tags.list, color: 'var(--editor-text)' },
//   // 代码与关键字
//   { tag: tags.keyword, color: 'var(--editor-accent)' },
//   { tag: tags.atom, color: 'var(--editor-accent)' },
//   { tag: tags.bool, color: 'var(--editor-accent)' },
//   { tag: tags.null, color: 'var(--editor-accent)' },
//   { tag: tags.string, color: 'var(--editor-accent)' },
//   { tag: tags.special(tags.string), color: 'var(--editor-accent)' },
//   { tag: tags.number, color: 'var(--editor-accent)' },
//   { tag: tags.regexp, color: 'var(--editor-accent)' },
//   { tag: tags.escape, color: 'var(--editor-accent)' },
//   { tag: tags.variableName, color: 'var(--editor-text)' },
//   { tag: tags.definition(tags.variableName), color: 'var(--editor-accent)' },
//   { tag: tags.function(tags.variableName), color: 'var(--editor-accent)' },
//   { tag: tags.special(tags.variableName), color: 'var(--editor-accent)' },
//   // 注释
//   { tag: tags.comment, color: 'var(--editor-border)', fontStyle: 'italic' },
//   { tag: tags.lineComment, color: 'var(--editor-border)', fontStyle: 'italic' },
//   { tag: tags.blockComment, color: 'var(--editor-border)', fontStyle: 'italic' },
//   // HTML / 标签
//   { tag: tags.tagName, color: 'var(--editor-accent)' },
//   { tag: tags.attributeName, color: 'var(--editor-accent)' },
//   { tag: tags.attributeValue, color: 'var(--editor-accent)' },
//   // 类型与属性
//   { tag: tags.typeName, color: 'var(--editor-accent)' },
//   { tag: tags.className, color: 'var(--editor-accent)' },
//   { tag: tags.propertyName, color: 'var(--editor-accent)' },
//   { tag: tags.labelName, color: 'var(--editor-accent)' },
//   { tag: tags.namespace, color: 'var(--editor-accent)' },
//   { tag: tags.macroName, color: 'var(--editor-accent)' },
//   // 其他
//   { tag: tags.meta, color: 'var(--editor-accent)' },
//   { tag: tags.processingInstruction, color: 'var(--editor-accent)' },
//   { tag: tags.operator, color: 'var(--editor-text)' },
//   { tag: tags.punctuation, color: 'var(--editor-text)' },
//   { tag: tags.separator, color: 'var(--editor-text)' },
//   { tag: tags.content, color: 'var(--editor-text)' },
//   { tag: tags.self, color: 'var(--editor-accent)' },
//   { tag: tags.special(tags.brace), color: 'var(--editor-text)' },
//   { tag: tags.invalid, color: '#ff0000' },
// ])

/** 脚注插入（学术引用流）：正文光标/选区末尾插 `[^n]`（选中文本保留），文末确保 `[^n]: ` 定义行，
 *  光标落到定义行尾 —— 点击后直接开始写文献条目。n 取现有 [^n] 最大编号 +1。
 *  间隔：文末已是定义行 → 单换行（脚注区成块，条目间不空行）；否则空一行与正文分隔。
 *  边界：光标落在文档末尾空白区时引用贴正文末尾、定义吸掉尾随空白紧跟正文（避免重叠变更）。 */
export function insertFootnoteAtView(view: EditorView): void {
  const doc = view.state.doc.toString()
  const nums = [...doc.matchAll(/\[\^(\d+)\]/g)].map((m) => parseInt(m[1], 10))
  const n = (nums.length ? Math.max(...nums) : 0) + 1
  const ref = `[^${n}]`
  const def = `[^${n}]: `
  const trimmedLen = doc.replace(/\s+$/, '').length
  const docEnd = view.state.doc.length
  const trimmedLines = doc.slice(0, trimmedLen).split('\n')
  const lastTrimmedLine = trimmedLines[trimmedLines.length - 1] || ''
  const gap = /^\[\^[^\]]+\]:/.test(lastTrimmedLine) ? '\n' : '\n\n'
  const at = Math.min(view.state.selection.main.to, trimmedLen)
  const atTail = at === trimmedLen
  // 两种文档尾形态：有尾随空白 → 定义替换尾随空白；无 → 定义紧跟正文（at 与定义同点时合并为单变更）
  const changes = docEnd > trimmedLen
    ? (atTail
        ? [{ from: trimmedLen, to: docEnd, insert: `${ref}${gap}${def}` }]
        : [{ from: at, insert: ref }, { from: trimmedLen, to: docEnd, insert: `${gap}${def}` }])
    : (atTail
        ? [{ from: at, insert: `${ref}${gap}${def}` }]
        : [{ from: at, insert: ref }, { from: docEnd, insert: `${gap}${def}` }])
  view.dispatch({
    changes,
    selection: { anchor: trimmedLen + ref.length + gap.length + def.length },
  })
  view.focus()
}

/**
 * 把「行首块标记 + NBSP」里的 NBSP 换成 ASCII 空格（等长替换，光标/选区不跳）。
 *
 * 为什么不在 updateListener 里直接 dispatch：CodeMirror 不允许在 update 进行中再 dispatch。
 * 延到下一个宏任务；若正在输入法组合（composing）则等下一次输入再修。
 */
function scheduleMarkerNbspFix(view: EditorView): void {
  if (!findMarkerNbspOffsets(view.state.doc.toString()).length) return
  setTimeout(() => {
    if (!view.dom.isConnected || view.composing) return
    const text = view.state.doc.toString()
    const offsets = findMarkerNbspOffsets(text)
    if (!offsets.length) return
    view.dispatch({
      changes: offsets.map(i => ({ from: i, to: i + 1, insert: ' ' })),
    })
  }, 0)
}

export interface EditorRef {
  insertMarkdown: (markdown: string, mode?: 'wrap' | 'prefix' | 'ordered' | 'link' | 'tag' | 'block') => void
  /** 整体替换正文（聚焦时也强制生效）：保存时图片路径被重写后需要立刻同步视图 */
  replaceContent: (markdown: string) => void
  /** 按行插入分割线（见 lib/horizontalRule.ts）：不制造多余空段、不把上一行变成标题 */
  insertHorizontalRule: () => void
  insertCodeBlock: () => void
  insertFootnote: () => void
  toggleSearch: () => void
  navigateToLine: (target: { id: string; line: number }) => void
  getScrollDoms: () => { editor: HTMLElement | null; preview: HTMLElement | null }
  undo: (steps?: number) => void
  redo: () => void
  /** 聚焦编辑器（退出禅模式后把焦点还给正文） */
  focus: () => void
  /** 在光标处打开文档内 AI 创作浮层（工具栏按钮 / 双击 Ctrl） */
  openAIWrite: () => void
  /** 当前文档的块与单位，给 AI 助手用（v0.5.0）。 */
  documentContext: () => import('../agent/tools/context.ts').DocContext | null
  /** 把待决定的提议画到文档里（v0.5.0）。 */
  showProposals: (edits: import('../agent/review/pending-edit.ts').PendingEdit[]) => void
  /** 开始一次直接写入文档：生成内容逐字插入光标处/文末（v0.5.0 阶段 A）。 */
  beginAgentWrite: (
    target: import('../agent/writeSink.ts').WriteTarget,
  ) => import('../agent/writeSink.ts').AgentWriteHandle | null
}

interface EditorProps {
  content: string
  onChange: (content: string) => void
  onSearchToggle?: () => void
  isSearchOpen?: boolean
  viewMode?: ViewMode
  onCursorChange?: (pos: { line: number; column: number }) => void
  onToast?: (message: string) => void
  /** App 主题 CSS 异步注入完成的版本号；用于重渲染 Mermaid 等取主题色的内容 */
  themeRevision?: number
  /** App 级浮层（设置 / 快捷键 / 演示 / 阅读 / 导出等）打开时，收起划词浮栏 */
  suppressSelectionToolbar?: boolean
}

interface PreviewPaneProps {
  content: string
  /** 当前是否真的在显示预览（preview / split）。不在时不渲染 markdown。 */
  active: boolean
  currentTheme: string
  onContentChange?: (content: string) => void
  enabledPlugins?: string[]
  pluginConfigs?: Record<string, Record<string, unknown>>
  onToast?: (message: string) => void
  themeRevision?: number
}

/**
 * 预览代码块「点击改语言」的写回：把 content 中第 sourceLine 行（1 基）开栏
 * info 串的首个 token（语言）替换为 newLang，其余 info 保留。
 * 用 expectedCode 校验目标 fence 的代码体与预览中一致，防止源码已改、
 * 预览未刷新（防抖窗口）时按旧行号误改到别的代码块。
 * 返回新内容；无法安全定位时返回 null。
 */
function setFenceLanguage(
  content: string,
  sourceLine: number,
  newLang: string,
  expectedCode?: string
): string | null {
  const lines = content.split('\n')
  const idx = sourceLine - 1
  const m = lines[idx]?.match(/^(\s{0,3})(`{3,}|~{3,})(.*)$/)
  if (!m) return null
  const fence = m[2]
  const char = fence[0]
  const minLen = fence.length

  if (expectedCode != null) {
    const closing = new RegExp(`^ {0,3}\\${char}{${minLen},}\\s*$`)
    const body: string[] = []
    for (let i = idx + 1; i < lines.length; i++) {
      if (closing.test(lines[i])) break
      body.push(lines[i])
    }
    if (body.join('\n').replace(/\n$/, '') !== expectedCode.replace(/\n$/, '')) return null
  }

  const rest = m[3].trim().split(/\s+/).filter(Boolean).slice(1).join(' ')
  const info = [newLang.trim(), rest].filter(Boolean).join(' ')
  lines[idx] = `${m[1]}${fence}${info ? ' ' + info : ''}`
  return lines.join('\n')
}

function PreviewPane({ content, active, currentTheme, onContentChange, enabledPlugins = [], pluginConfigs = {}, onToast, themeRevision = 0 }: PreviewPaneProps) {
  const { t } = useI18n()
  const isDark = useSettingsStore((s) => s.isDark)
  // 核心渲染器 + 插件就绪状态：变化时触发 markdown 重新渲染
  const pluginsReady = useEditorStore((s: any) => s._pluginsReady)

  // 当前文档所在目录：相对路径图片按它解析（云端文档解析到本地镜像里已下载的图片）。
  // 必须作为图片 effect 的依赖 —— 否则切换 tab 而未重渲染时，
  // 会拿上一个文档的目录去解析，图片指向错误位置。
  const docBaseDir = useEditorStore((s) => {
    const tab = s.tabs.find((t) => t.id === s.activeTabId)
    if (!tab?.filePath) return null
    const sep = Math.max(tab.filePath.lastIndexOf('\\'), tab.filePath.lastIndexOf('/'))
    return sep > 0 ? tab.filePath.substring(0, sep) : null
  })

  // 防抖渲染：150ms 内不重复触发 markdown-it
  const [debouncedContent, setDebouncedContent] = useState(content)
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current)
    debounceTimer.current = setTimeout(() => setDebouncedContent(content), 150)
    return () => { if (debounceTimer.current) clearTimeout(debounceTimer.current) }
  }, [content])
  // 首次立即渲染（不等防抖）
  const isFirstRender = useRef(true)
  if (isFirstRender.current) {
    isFirstRender.current = false
    if (debouncedContent !== content) setDebouncedContent(content)
  }
  // 所有插件只注入一次：旧实现每个插件 push 一个同样的“全部插件”扩展，
  // N 个插件会把扩展重复注入 N 次。
  const pluginExtenders = useMemo(() => {
    const ids = getMarkdownPluginIds(enabledPlugins)
    if (ids.length === 0) return []
    return [(md: any) => extendMarkdownIt(md, ids, pluginConfigs || {})]
  }, [enabledPlugins, pluginConfigs])
  // 长文档分块渲染：先同步画第一段，其余在空闲时逐段追加，避免一次性
  // markdown-it.render + 插入大 DOM 把主线程占满。
  const [renderedChunks, setRenderedChunks] = useState<string[]>([])
  const [renderVersion, setRenderVersion] = useState(0)
  const renderToken = useRef(0)
  /** 最近渲染过的正文 → HTML 段。切回同一个大文档时直接复用，不再重新解析。 */
  const previewCache = useRef(new Map<string, string[]>())

  // 插件变化会影响 HTML，旧缓存全部作废。
  useEffect(() => {
    previewCache.current.clear()
  }, [pluginExtenders])

  useEffect(() => {
    const token = ++renderToken.current
    if (!active || !pluginsReady) {
      setRenderedChunks([])
      return
    }

    const cached = previewCache.current.get(debouncedContent)
    if (cached) {
      setRenderedChunks(cached)
      setRenderVersion((value) => value + 1)
      return
    }

    const parts = splitPreviewChunks(debouncedContent)
    const all: string[] = []
    setRenderedChunks([])
    let index = 0

    const idle = (next: (deadline?: { timeRemaining(): number }) => void) => {
      const ric = (window as unknown as {
        requestIdleCallback?: (
          cb: (deadline: { timeRemaining(): number }) => void,
          options?: { timeout: number },
        ) => number
      }).requestIdleCallback
      if (ric) ric((deadline) => next(deadline), { timeout: 120 })
      else setTimeout(() => next({ timeRemaining: () => 8 }), 16)
    }

    const step = (deadline?: { timeRemaining(): number }) => {
      if (token !== renderToken.current) return
      const batch: string[] = []
      const started = performance.now()
      while (index < parts.length && batch.length < 2) {
        const part = parts[index++]
        batch.push(renderMarkdown(part.text, pluginExtenders, part.lineOffset))
        const left = deadline ? deadline.timeRemaining() : 8 - (performance.now() - started)
        if (left < 4) break
      }
      if (batch.length > 0) {
        all.push(...batch)
        setRenderedChunks(all.slice())
      }
      if (index < parts.length) {
        idle(step)
      } else {
        // 只留最近两份，避免缓存把内存越吃越多。
        previewCache.current.set(debouncedContent, all.slice())
        while (previewCache.current.size > 2) {
          const oldest = previewCache.current.keys().next().value
          if (oldest === undefined) break
          previewCache.current.delete(oldest)
        }
        setRenderVersion((value) => value + 1)
      }
    }
    step()
    return () => {
      renderToken.current++
    }
  }, [active, pluginsReady, debouncedContent, pluginExtenders])
  const containerRef = useRef<HTMLDivElement>(null)

  // 核心后处理始终执行（公式 / Mermaid）；主题或明暗变化时重渲染 Mermaid。
  useEffect(() => {
    const container = containerRef.current
    if (!container || !pluginsReady) return
    postRenderCore(container).catch(() => {})
    if (enabledPlugins.length > 0) {
      pluginPostRender(container, enabledPlugins, pluginConfigs || {}).catch(() => {})
    }
  }, [renderVersion, currentTheme, isDark, themeRevision, enabledPlugins, pluginConfigs, pluginsReady])

  // 监听任务列表 checkbox 点击，同步回源码
  useEffect(() => {
    const container = containerRef.current
    if (!container || !onContentChange) return

    const handleClick = (e: Event) => {
      const target = e.target as HTMLInputElement
      if (target.type !== 'checkbox' || !target.closest('.task-list-item')) return

      const li = target.closest('li')
      if (!li) return
      const isChecked = target.checked

      // 首选 data-source-line：渲染器已经把源码行号写在 <li> 上。
      // 不再用 textContent 全等匹配 —— 行内公式经 KaTeX 渲染后文本已经变了，
      // 行内标签/HTML、重复文案、嵌套任务都会匹配失败或串行。
      const hinted = Number(li.getAttribute('data-source-line'))
      let next = hinted > 0 ? toggleTaskAtLine(content, hinted, isChecked) : null
      if (next == null) {
        // 兜底：按任务项在预览中的顺序号，对应源码里的第 N 个任务行
        const items = Array.from(container.querySelectorAll('li.task-list-item'))
        const index = items.indexOf(li)
        if (index >= 0) {
          const taskLines = content.split('\n')
            .map((line, i) => (isTaskLine(line) ? i + 1 : 0))
            .filter((n) => n > 0)
          if (taskLines[index]) next = toggleTaskAtLine(content, taskLines[index], isChecked)
        }
      }
      if (next != null && next !== content) onContentChange(next)
    }

    container.addEventListener('click', handleClick)
    return () => container.removeEventListener('click', handleClick)
  }, [content, onContentChange])

  // 拦截预览中的超链接点击：强制用系统默认浏览器打开，
  // 避免点击后应用内导航变成"无头浏览器"、用户不知道怎么返回。
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const handleLinkClick = (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement).closest('a')
      if (!anchor) return
      const href = anchor.getAttribute('href')
      if (!href || href.startsWith('#')) return
      e.preventDefault()
      e.stopPropagation()
      // 解析相对路径为绝对路径
      let url = href
      if (!href.startsWith('http://') && !href.startsWith('https://') && !href.startsWith('file://') && !href.startsWith('mailto:')) {
        const currentFilePath = useEditorStore.getState().currentFilePath()
        if (currentFilePath) {
          // 获取当前文件所在目录
          const lastSep = Math.max(currentFilePath.lastIndexOf('\\'), currentFilePath.lastIndexOf('/'))
          if (lastSep > 0) {
            const dir = currentFilePath.substring(0, lastSep)
            // 处理 ./ 和 ../ 相对路径
            if (href.startsWith('./')) {
              url = dir + '\\' + href.substring(2).replace(/\//g, '\\')
            } else if (href.startsWith('../')) {
              // 逐级向上查找
              const parts = href.split('/')
              let resolvedDir = dir
              for (const part of parts) {
                if (part === '..') {
                  const parentSep = Math.max(resolvedDir.lastIndexOf('\\'), resolvedDir.lastIndexOf('/'))
                  if (parentSep > 0) resolvedDir = resolvedDir.substring(0, parentSep)
                } else if (part !== '.') {
                  resolvedDir = resolvedDir + '\\' + part
                }
              }
              url = resolvedDir
            } else {
              // 直接相对路径（如 docs/readme.md）
              url = dir + '\\' + href.replace(/\//g, '\\')
            }
          }
        }
      }
      invokeTauri('open_url', { url })
    }
    container.addEventListener('click', handleLinkClick)
    return () => container.removeEventListener('click', handleLinkClick)
  }, [])

  // 解析本地图片路径为 data URL（Tauri 环境下）；任何加载失败都回退成 alt 文本
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const tauri = (window as any).__TAURI_INTERNALS__
    const canInvoke = !!tauri && typeof tauri.invoke === 'function'

    // 段落里只有图片（没有文字）时按块级排版；css 的 :only-child 不数文本节点，
    // 所以这里显式打标，避免把「文字 + 行内图 + 文字」也当成独占一行。
    container.querySelectorAll('p').forEach((p) => {
      if (!p.querySelector('img')) return
      if ((p.textContent || '').trim()) p.classList.remove('img-para')
      else p.classList.add('img-para')
    })

    const imgs = container.querySelectorAll('img')
    imgs.forEach((img) => {
      const src = img.getAttribute('src') || ''

      const bindFallback = () => {
        if (img.dataset.brokenBound) return
        img.dataset.brokenBound = '1'
        img.addEventListener('error', () => replaceBrokenImage(img), { once: true })
        // 绑定之前就已经失败（缓存命中的破图）也补一次
        if (img.complete && img.naturalWidth === 0) replaceBrokenImage(img)
      }

      const isLocal = !!src && !src.startsWith('http') && !src.startsWith('data:') &&
        !src.startsWith('asset://') && !src.startsWith('blob:')

      if (!canInvoke || !isLocal) {
        bindFallback()
        return
      }

      resolveLocalImageSrc(src, docBaseDir).then((path) => {
        if (!path) { replaceBrokenImage(img); return }
        return tauri.invoke('read_image_base64', { path })
          .then((dataUrl: string) => {
            img.setAttribute('src', dataUrl)
            bindFallback()
          })
      }).catch(() => replaceBrokenImage(img))
    })
  }, [renderVersion, docBaseDir])

  // 代码块增强：右上角悬浮「换行 / 复制」，右下角可点击编辑的语言标签（Typora 风格）
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const codeBlocks = container.querySelectorAll('pre.hljs')
    codeBlocks.forEach((pre) => {
      // 避免重复处理
      if (pre.querySelector('.code-block-actions')) return

      const code = pre.querySelector('code')
      const lang = pre.getAttribute('data-lang') || ''
      // fence 令牌注入的源码行号（1 基），用于把语言修改写回源文档
      const sourceLine = Number(pre.getAttribute('data-source-line') || '0')
      const codeText = code?.textContent || ''
      // 先拆成逻辑行并写行号；行号显隐由根类控制，无需重新渲染
      if (code) code.innerHTML = withCodeLineNumbers(code.innerHTML)

      // 右上角操作区：悬浮显示，不占文档布局
      const actions = document.createElement('div')
      actions.className = 'code-block-actions'
      actions.innerHTML = `
        <button class="code-block-wrap-btn" title="${t('live.toggleWrap')}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M3 6h18M3 12h12M3 18h6"/>
          </svg>
        </button>
        <button class="code-block-lines-btn" title="${t('live.toggleLineNumbers')}">${LINE_NUMBERS_ICON}</button>
        <button class="code-block-copy-btn" title="${t('live.copyCode')}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
            <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>
          </svg>
        </button>
      `
      pre.appendChild(actions)

      // 复制按钮功能
      const copyBtn = actions.querySelector('.code-block-copy-btn')
      copyBtn?.addEventListener('click', async () => {
        try {
          await writeClipboardText(codeText)
          onToast?.(t('editor.copied'))
          copyBtn.innerHTML = `
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="20 6 9 17 4 12"/>
            </svg>
          `
          setTimeout(() => {
            copyBtn.innerHTML = `
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
                <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>
              </svg>
            `
          }, 1500)
        } catch (err) {
          console.error('复制失败:', err)
        }
      })

      // 换行控制按钮：持久化到全局设置，预览 / 实时 / 下次启动都沿用同一次选择
      const wrapBtn = actions.querySelector('.code-block-wrap-btn')
      wrapBtn?.addEventListener('click', () => {
        const next = !useSettingsStore.getState().codeBlockWrap
        useSettingsStore.getState().setField('codeBlockWrap', next)
      })

      // 行号控制按钮：同样持久化，显隐由根类控制（DOM 已预生成行号）
      const linesBtn = actions.querySelector('.code-block-lines-btn')
      linesBtn?.addEventListener('click', () => {
        const next = !useSettingsStore.getState().codeBlockLineNumbers
        useSettingsStore.getState().setField('codeBlockLineNumbers', next)
      })

      // 右下角语言标签：悬停显现，点击进入行内编辑
      const langLabel = document.createElement('div')
      langLabel.className = 'code-block-lang'
      const langText = lang && lang !== 'auto' ? lang : ''
      // 未标注语言的 fence 走 hljs 自动检测，标签显示 auto
      langLabel.textContent = langText || 'auto'
      if (!langText) langLabel.setAttribute('data-auto', '')
      pre.appendChild(langLabel)

      langLabel.addEventListener('click', () => {
        if (langLabel.querySelector('input')) return
        langLabel.classList.add('editing')
        const input = document.createElement('input')
        input.className = 'code-block-lang-input'
        input.value = langText
        input.setAttribute('spellcheck', 'false')
        langLabel.textContent = ''
        langLabel.appendChild(input)
        input.focus()
        input.select()

        let done = false
        // save=false 为 Esc 取消；提交走 onContentChange，渲染器随后重建整个 pre
        const finish = (save: boolean) => {
          if (done) return
          done = true
          langLabel.classList.remove('editing')
          langLabel.textContent = langText || 'auto'
          if (!langText) langLabel.setAttribute('data-auto', '')
          if (!save || !sourceLine) return
          const next = setFenceLanguage(content, sourceLine, input.value.trim(), codeText)
          if (next != null && next !== content) onContentChange?.(next)
        }
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') finish(true)
          else if (e.key === 'Escape') finish(false)
        })
        input.addEventListener('blur', () => finish(true))
      })
    })
  }, [renderVersion, content, onContentChange])

  // 目录块右上角：边框/背景显示开关（hover 显现，与实时模式共用同一偏好）
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    container.querySelectorAll<HTMLElement>('nav.markdown-toc').forEach((nav) => {
      addTocFrameButton(nav, t('live.toggleTocFrame'))
    })
  }, [renderVersion, t])

  // 标记全空表格：部分主题会把 max-content / auto 的空表格缩成几个字的宽度，
  // 实时模式却是满宽。标在 DOM 上比 CSS :has 更兼容旧 WebKit（同时会带进 HTML/PDF 导出）。
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    container.querySelectorAll<HTMLTableElement>('table').forEach((table) => {
      const hasContent = Array.from(table.querySelectorAll('th, td'))
        .some((cell) => (cell.innerHTML || '').trim() !== '')
      table.classList.toggle('markdown-empty-table', !hasContent)
    })
  }, [renderVersion])

  // ===== 脚注引用悬浮预览：hover 上标 → 浮窗显示文末定义（免跳转）；点击仍走锚点跳转 =====
  // 取材：直接克隆文末定义 <li>（预览 DOM 里必然存在），去掉返回链与 id 后注入浮窗。
  const [fnPreview, setFnPreview] = useState<null | { x: number; y: number; html: string; placeAbove: boolean }>(null)
  const fnHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const show = (a: HTMLAnchorElement) => {
      const hash = a.getAttribute('href') || ''
      if (!hash.startsWith('#fn')) return
      const li = container.querySelector<HTMLElement>(hash)
      if (!li) return
      const clone = li.cloneNode(true) as HTMLElement
      clone.querySelector('.footnote-backref')?.remove()  // 返回链在浮窗里无意义
      clone.removeAttribute('id')                          // 防锚点 id 重复
      const r = a.getBoundingClientRect()
      const placeAbove = r.bottom + 170 > window.innerHeight && r.top > 170
      const x = Math.max(8, Math.min(r.left, window.innerWidth - 396))
      setFnPreview({ x, y: placeAbove ? r.top - 6 : r.bottom + 6, html: clone.innerHTML, placeAbove })
    }
    const onOver = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest?.('.footnote-ref a') as HTMLAnchorElement | null
      if (!a) return  // 非脚注目标：不取消宽限定时器（否则移开后 mouseover 会把收起定时清掉，浮窗永不关）
      if (fnHideTimer.current) { clearTimeout(fnHideTimer.current); fnHideTimer.current = null }
      show(a)
    }
    const onOut = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest?.('.footnote-ref a')
      const to = e.relatedTarget as HTMLElement | null
      if (!a || (to && a.contains(to))) return
      // 移入浮窗由浮窗自身 onMouseEnter 取消宽限；移开即收
      fnHideTimer.current = setTimeout(() => setFnPreview(null), 120)
    }
    container.addEventListener('mouseover', onOver)
    container.addEventListener('mouseout', onOut)
    // 滚动 / 内容重渲染时浮窗位置即刻过期：直接收
    const onScroll = () => setFnPreview(null)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      container.removeEventListener('mouseover', onOver)
      container.removeEventListener('mouseout', onOut)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [])
  useEffect(() => { setFnPreview(null) }, [renderVersion])

  return (
    // 上下留白统一由外壳提供：卡片式主题（liquidglass / facebook）的圆角面板
    // 不会贴着窗口上下边缘，非卡片主题也多一点呼吸感。用 padding 而非 margin：
    // 子元素 .editor-content 是 height:100%，margin 会让它溢出并被滚动容器裁掉。
    <div className="min-h-full bg-[var(--editor-bg)] py-8" ref={containerRef}>
      <div
        className={`editor-content prose prose-lg max-w-none theme-${currentTheme}`}
        // maxWidth 用内联样式是**有意为之**：各主题文件里都有
        // `.editor-content.theme-x { max-width: 800px }`（特异性 0,2,0），
        // 会盖掉 globals.css 里同名的低特异性规则；内联样式优先级更高且无需 !important，
        // 所以用户拖拽出来的宽度才能压过主题自带的固定值。
        style={{ fontFamily: 'var(--font-preview)', fontSize: 'var(--preview-font-size, var(--font-size-base))', lineHeight: 'var(--preview-line-height, var(--line-height))', maxWidth: 'var(--content-max-width, 900px)' }}
      >
        {renderedChunks.map((html, index) => (
          <div
            key={index}
            className="preview-chunk"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ))}
      </div>
      {fnPreview && (
        <div
          className={`fn-preview-popover ${fnPreview.placeAbove ? 'place-above' : ''}`}
          style={{ left: fnPreview.x, top: fnPreview.y }}
          onMouseEnter={() => { if (fnHideTimer.current) { clearTimeout(fnHideTimer.current); fnHideTimer.current = null } }}
          onMouseLeave={() => setFnPreview(null)}
          dangerouslySetInnerHTML={{ __html: fnPreview.html }}
        />
      )}
    </div>
  )
}


function buildEditorTheme(fontFamily: string, fontSize: string, lineHeight: string, cursorStyle: 'text' | 'bold', liveContent: boolean): Extension {
  // 内容字体按模式分工（用户明确要求）：
  //   实时模式 →「预览字体」（--font-preview），源码模式 →「编辑器字体」（--font-editor）
  // 两者都由 App.tsx 从设置写入；这里保留设置值作为回退，避免变量缺失时字体塌掉。
  const contentFont = `var(--font-${liveContent ? 'preview' : 'editor'}, ${fontFamily})`
  return EditorView.theme({
    '&.cm-editor': {
      height: '100%',
    },
    '.cm-scroller': {
      overflow: 'auto',
    },
    '&': {
      fontSize: `var(--font-size-base, ${fontSize})`,
      fontFamily: contentFont,
      lineHeight: `var(--line-height, ${lineHeight})`,
    },
    '.cm-content': {
      padding: '40px 60px',
      // 正文列宽度由设置驱动（拖拽手柄改写 --content-max-width）。
      // 这里用变量而不是固定值，源码模式与实时模式才会一起跟随；
      // 默认 900px 与改动前一致。
      maxWidth: 'var(--content-max-width, 900px)',
      margin: '0 auto',
      caretColor: 'var(--editor-cursor)',
      color: 'var(--editor-text)',
      fontFamily: contentFont,
    },
    // 原生档：CodeMirror 默认细线光标（1.2px，跟随主题正文色，暗色主题也可见）；
    // 加粗档：块状主题色光标，宽度从 0.6ch 收窄到 0.45ch。
    '.cm-cursor': cursorStyle === 'bold'
      ? {
        borderLeft: 'none',
        width: '0.45ch',
        // 旧 WebKit（macOS 12 WKWebView 实测 WebKit 15.6）不支持 color-mix：
        // 带 var() 的 color-mix 会被判为「计算后无效」并重置属性，光标会直接消失，
        // 所以按能力二选一，退化成实心主题光标色。
        ...(supportsColorMix()
          ? { background: 'color-mix(in srgb, var(--editor-cursor) 45%, transparent)' }
          : { backgroundColor: 'var(--editor-cursor)' }),
        marginLeft: '0',
      }
      : {
        borderLeft: '1.2px solid var(--editor-text)',
        marginLeft: '-0.6px',
      },
    '.cm-line': {
      padding: '2px 0',
      lineHeight: 'var(--line-height, 1.8)',
    },
    // 行号 gutter 的高度由 CodeMirror 按行块同步，但文字默认从顶部起排；
    // `.cm-line` 有 2px 上内边距，行号不补同样的 padding 就会整体高 2px。
    '.cm-lineNumbers .cm-gutterElement': {
      paddingTop: '2px',
      // 行高必须按正文字号算（而不是行号自己的字号）：两者解析值必须相等，
      // 否则每行差几像素会随滚动累积错位。
      lineHeight: 'calc(var(--font-size-base, 20px) * var(--line-height, 1.8))',
      // 与侧栏大纲同字号（text-sm = 0.875rem，随界面缩放同步）；等宽改 UI 非衬线
      fontSize: '0.875rem',
      fontFamily: 'var(--font-ui)',
    },
    '&.cm-focused': {
      outline: 'none',
    },
    // 选区层只负责绘制，不能拦截鼠标：点击选区内应让正文收到 mousedown，
    // 从而由 CodeMirror 收拢选区并把光标放到点击处。
    '.cm-selectionLayer': {
      pointerEvents: 'none',
    },
    '.cm-selectionBackground': {
      backgroundColor: 'var(--code-selection-bg) !important',
      pointerEvents: 'none',
    },
    '.cm-activeLine': {
      backgroundColor: 'var(--code-active-line)',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--editor-bg)',
      color: 'var(--editor-border)',
      border: 'none',
      borderRight: '1px solid var(--editor-border)',
    },
    '.cm-activeLineGutter': {
      // 当前行的行号只用主题色强调，不加粗、不加背景。
      // 背景必须显式置透明：CodeMirror baseTheme 自带 light #e2f2ff / dark #222227。
      color: 'var(--editor-accent)',
      backgroundColor: 'transparent',
    },
    '.cm-foldPlaceholder': {
      backgroundColor: 'var(--editor-hover)',
      color: 'var(--editor-text)',
      border: '1px solid var(--editor-border)',
      borderRadius: '3px',
      padding: '0 4px',
    },
    '.cm-heading-fold-marker': {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '16px',
      height: '16px',
      cursor: 'pointer',
      color: 'var(--editor-border)',
      borderRadius: '3px',
      transition: 'color 0.15s, background-color 0.15s',
      flexShrink: '0',
      verticalAlign: 'middle',
      marginRight: '2px',
    },
    '.cm-heading-fold-marker:hover': {
      color: 'var(--editor-accent)',
      backgroundColor: 'var(--editor-hover)',
    },
    '.cm-searchMatch': {
      backgroundColor: 'var(--code-search-match)',
      outline: '1px solid var(--code-search-match-border)',
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'var(--code-search-active)',
    },
    '.cm-tooltip': {
      backgroundColor: 'var(--editor-surface)',
      border: '1px solid var(--editor-border)',
      color: 'var(--editor-text)',
    },
    '.cm-tooltip-autocomplete': {
      '& > ul > li': {
        padding: '4px 8px',
      },
      '& > ul > li[aria-selected]': {
        backgroundColor: 'var(--editor-hover)',
        color: 'var(--editor-text)',
      },
    },
  })
}

/**
 * 图片加载失败时用 alt 文本替换 <img>。
 * 预览里直接显示浏览器破图标会撑高行距、还会在表格里把列宽顶开；
 * 用 inline span（`.img-broken`）保持与原图片相同的位置感。
 */
function replaceBrokenImage(img: HTMLImageElement): void {
  if (!img.isConnected) return
  const alt = (img.getAttribute('alt') || '').trim()
  const span = document.createElement('span')
  span.className = 'img-broken'
  span.textContent = alt || `[${translate(getCurrentLang(), 'live.imageLoadFailed')}]`
  span.title = img.getAttribute('src') || ''
  img.replaceWith(span)
}

/**
 * 回车续写任务列表：CodeMirror 的 `markdownKeymap` 只会续写 `- `，
 * 不会补 `[ ] `，任务项回车后会退化成普通无序列表。
 * 这里先让 CM 完成续行（保留缩进、有序列表重编号与非紧凑列表空行），
 * 再在新行的列表标记后插入一个空的 checkbox。
 */
function taskListEnter(view: EditorView): boolean {
  const { state } = view
  // 只处理单光标、无选区的普通回车；多光标 / 选区交给默认逻辑
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false
  const line = state.doc.lineAt(state.selection.main.head)
  if (taskEnterAction(line.text, state.selection.main.head - line.from) !== 'continue') return false

  let tr: Transaction | undefined
  const handled = insertNewlineContinueMarkup({
    state,
    dispatch: (t) => { tr = t },
  })
  if (!handled || !tr) return false

  // 把 CM 的续行事务与 checkbox 插入合成**同一个**事务（基于当前 state）：
  // 分两次 dispatch 会让两次变更落在不同事务里，撤销也要按两次走。
  view.dispatch(completeTaskContinuation(state, tr))
  return true
}

const Editor = forwardRef<EditorRef, EditorProps>(({ content, onChange, onSearchToggle, isSearchOpen: externalSearchOpen, viewMode: externalViewMode, onCursorChange, onToast, themeRevision = 0, suppressSelectionToolbar = false }, ref) => {
  const { t } = useI18n()

  const editorRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  /** 是否跟随流式生成：在底部时为真，用户往上翻看上文时暂停，回到底部恢复。 */
  const followOutputRef = useRef(true)
  /** 最近一次程序触发的滚动时间：忽略自己滚到底产生的 scroll 事件，避免误判成用户上翻。 */
  const lastOutputScrollAtRef = useRef(0)
  /** 文档/提议变化时递增，右侧修订卡片据此重算位置。 */
  const [revisionTick, setRevisionTick] = useState(0)
  const revisionRaf = useRef(0)

  /** 提议字段的变化节流到一帧，再通知右侧卡片重算。 */
  const syncRevision = useCallback((_view: EditorView) => {
    if (revisionRaf.current) return
    revisionRaf.current = requestAnimationFrame(() => {
      revisionRaf.current = 0
      setRevisionTick((value) => value + 1)
    })
  }, [])
  const [internalSearchOpen, setInternalSearchOpen] = useState(false)
  const isSearchOpen = externalSearchOpen !== undefined ? externalSearchOpen : internalSearchOpen
  const [searchTerm, setSearchTerm] = useState('')
  const [replaceTerm, setReplaceTerm] = useState('')
  const [isReplaceOpen, setIsReplaceOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [searchMatches, setSearchMatches] = useState<number>(0)
  const [searchIndex, setSearchIndex] = useState<number>(-1)
  const { fontFamily, fontSize, lineHeight, currentTheme, isDark, showLineNumbers, wordWrap, spellCheck, liveAnimationMode, livePageFrame, cursorStyle, mouseSpotlight, enabledPlugins, pluginConfigs, inlineAIShortcut } = useSettingsStore()
  const viewMode = externalViewMode ?? 'preview'
  const [slashMenuVisible, setSlashMenuVisible] = useState(false)
  const [slashMenuCoords, setSlashMenuCoords] = useState({ left: 0, top: 0, bottom: 0 })
  const [slashMenuQuery, setSlashMenuQuery] = useState('')
  const [selToolbar, setSelToolbar] = useState<SelectionToolbarInfo & { visible: boolean; formats: SelectionFormatId[] }>({
    visible: false, x: 0, y: 0, text: '', from: 0, to: 0, source: 'editor', formats: [],
  })
  /** 浮栏最近一次显示的毫秒时间戳：用于忽略松手后紧跟着的收尾滚动 */
  const lastShowAtRef = useRef(0)
  /** 格式条动作的时间戳：这类选区/文档变化不应该把浮栏收起来 */
  const formatActionAtRef = useRef(0)
  /** 供只创建一次的 CM updateListener 读取浮栏可见性 */
  const selToolbarVisibleRef = useRef(false)
  useEffect(() => {
    selToolbarVisibleRef.current = selToolbar.visible
  }, [selToolbar.visible])
  /** 滚动 / 尺寸变化 / 点外 / 浮层打开时自动收起划词浮栏 */
  useEffect(() => {
    if (!selToolbar.visible) return
    const hide = () => setSelToolbar((prev) => (prev.visible ? { ...prev, visible: false } : prev))

    // 松手瞬间 CodeMirror 可能还在做收尾滚动，短暂忽略，避免刚出现就被收起
    const onScroll = () => {
      if (Date.now() - lastShowAtRef.current < 150) return
      hide()
    }
    const onResize = () => hide()
    // 浮栏自身的按钮、编辑器正文、预览正文都算「在选区内」
    const inSelectionSurface = (target: EventTarget | null) =>
      !!(target as Element | null)?.closest?.(
        '.cm-editor, .editor-content, .selection-toolbar, .selection-mode-hint, .selection-format-menu',
      )
    const onPointerDown = (e: PointerEvent) => {
      if (!inSelectionSurface(e.target)) hide()
    }
    const onFocusIn = (e: FocusEvent) => {
      if (!inSelectionSurface(e.target)) hide()
    }

    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
    }
  }, [selToolbar.visible])

  // 打开搜索面板 / 斜杠菜单 / App 级弹窗时收起浮栏（快捷键打开的弹窗不产生 pointerdown）
  useEffect(() => {
    if (!(suppressSelectionToolbar || isSearchOpen || slashMenuVisible)) return
    setSelToolbar((prev) => (prev.visible ? { ...prev, visible: false } : prev))
  }, [suppressSelectionToolbar, isSearchOpen, slashMenuVisible])

  /** 文档内 AI：当前要改写的选区快照（null = 浮层关闭）；create 模式没有选区 */
  const [inlineAI, setInlineAI] = useState<{
    text: string
    from: number
    to: number
    x: number
    y: number
    baseY: number
    boundLeft: number
    boundRight: number
    mode: 'rewrite' | 'create'
    /** 划词技能直通：技能名 / 提示词 / 自动执行 */
    skillName?: string
    skillPrompt?: string
    initialInstruction?: string
    autoRun?: boolean
  } | null>(null)

  // 文档键：AI 会话历史按它归档（remote > path > tab，与编辑器去重同一套约定）
  const docKey = useEditorStore((s) => resolveDocKey(s.tabs.find((t) => t.id === s.activeTabId)))

  // 启动后裁剪一次历史（TTL / 单文档与全局上限 / 孤儿 tab 键）
  const historyPrunedRef = useRef(false)
  useEffect(() => {
    if (historyPrunedRef.current) return
    historyPrunedRef.current = true
    const ids = new Set(useEditorStore.getState().tabs.map((t) => t.id))
    withHistory((s) => pruneHistory(s, { activeTabIds: ids }))
  }, [])
  const lineNumbersCompartment = useRef(new Compartment()).current
  const richCompartment = useRef(new Compartment()).current
  const lineWrappingCompartment = useRef(new Compartment()).current
  const themeCompartment = useRef(new Compartment()).current
  const spellCheckCompartment = useRef(new Compartment()).current
  const previewScrollRef = useRef<HTMLDivElement>(null)
  const viewReadyRef = useRef(false)
  // 同步滚动：driver lock + guard
  const syncGuardRef = useRef(false)
  // 大纲跳转后的 scroll spy 抑制窗口。
  // 跳转会把目标滚到视口中央，而 scroll spy 以视口 1/3 判定"当前标题" ——
  // 滚动事件会把高亮改回目标的上一条，表现为"第一次点击落在上一条，点两次才准"。
  const spySuppressUntilRef = useRef(0)
  const activeScrollPaneRef = useRef<'editor' | 'preview' | null>(null)
  const activeScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 同步滚动 cleanup holders
  const scrollCleanupRef = useRef<(() => void) | null>(null)
  const lastSyncedFromEditorRef = useRef('')
  const syncingFromExternalRef = useRef(false)
  // 缓存大纲 items，仅在 content 变化时重算
  const outlineCacheRef = useRef<{ content: string; items: ReturnType<typeof computeOutlineItems> }>({ content: '', items: [] })
  const getOutlineItems = (text: string) => {
    const cache = outlineCacheRef.current
    if (cache.content !== text) {
      cache.content = text
      cache.items = computeOutlineItems(text)
    }
    return cache.items
  }

  // ---- 同步滚动辅助 ----
  /** 获取预览面板中所有带 data-source-line 的元素，按行号排序 */
  const getPreviewLines = useCallback((container: HTMLElement) => {
    const nodes = container.querySelectorAll<HTMLElement>('[data-source-line]')
    const list: Array<{ line: number; el: HTMLElement }> = []
    for (const el of Array.from(nodes)) {
      const n = Number(el.getAttribute('data-source-line') || '0')
      if (n > 0) list.push({ line: n, el })
    }
    list.sort((a, b) => a.line - b.line)
    return list
  }, [])

  /** 二分查找：找到 list 中 line <= target 的最大项 */
  const findNearestLine = useCallback((list: Array<{ line: number; el?: HTMLElement }>, target: number) => {
    if (!list.length) return null
    let lo = 0, hi = list.length - 1, best = list[0]
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (list[mid].line <= target) { best = list[mid]; lo = mid + 1 }
      else hi = mid - 1
    }
    return best
  }, [])

  // ---- 统一同步滚动（借鉴 SoloMD driver-lock + data-source-line 方案） ----
  // 绑定/解绑 scroll 事件，仅在 split 模式下激活
  useEffect(() => {
    // 先清理旧的
    scrollCleanupRef.current?.()

    if (viewMode !== 'split') {
      scrollCleanupRef.current = null
      return
    }

    const view = viewRef.current
    const editor = view?.scrollDOM ?? null
    const preview = previewScrollRef.current
    if (!editor || !preview) { scrollCleanupRef.current = null; return }

    // ---- Driver lock：区分用户主动滚动 vs 程序同步 ----
    const intentEvents = ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const
    const markActive = (which: 'editor' | 'preview') => {
      activeScrollPaneRef.current = which
      // 用户主动滚动优先于大纲跳转的抑制窗口
      spySuppressUntilRef.current = 0
      if (activeScrollTimerRef.current) clearTimeout(activeScrollTimerRef.current)
      activeScrollTimerRef.current = setTimeout(() => { activeScrollPaneRef.current = null }, 250)
    }
    const onEditorIntent = () => markActive('editor')
    const onPreviewIntent = () => markActive('preview')
    for (const ev of intentEvents) {
      editor.addEventListener(ev, onEditorIntent, { passive: true })
      preview.addEventListener(ev, onPreviewIntent, { passive: true })
    }

    // ---- 编辑器 → 预览 ----
    const onEditorScroll = () => {
      if (syncGuardRef.current || activeScrollPaneRef.current === 'preview') return
      if (Date.now() < spySuppressUntilRef.current) return
      const v = viewRef.current
      if (!v) return
      // 获取编辑器视口顶部 1/3 处的行号
      const top = v.scrollDOM.scrollTop + v.scrollDOM.clientHeight / 3
      const block = v.lineBlockAtHeight(top)
      const currentLine = v.state.doc.lineAt(block.from).number
      // 更新大纲高亮
      const items = getOutlineItems(v.state.doc.toString())
      const item = findOutlineByLine(items, currentLine)
      useEditorStore.getState().setActiveHeadingId(item?.id ?? null)
      // 同步预览
      const previewLines = getPreviewLines(preview)
      const entry = findNearestLine(previewLines, currentLine)
      if (!entry) return
      const elRect = entry.el!.getBoundingClientRect()
      const wrapRect = preview.getBoundingClientRect()
      syncGuardRef.current = true
      preview.scrollTop += elRect.top - wrapRect.top - preview.clientHeight / 3
      requestAnimationFrame(() => { syncGuardRef.current = false })
    }

    // ---- 预览 → 编辑器 ----
    const onPreviewScroll = () => {
      if (syncGuardRef.current || activeScrollPaneRef.current === 'editor') return
      if (Date.now() < spySuppressUntilRef.current) return
      const v = viewRef.current
      if (!v) return
      const wrapTop = preview.getBoundingClientRect().top
      const threshold = wrapTop + preview.clientHeight / 3
      // 找到预览视口 1/3 处对应的 source line
      const previewLines = getPreviewLines(preview)
      let targetLine: number | null = null
      for (const { line, el } of previewLines) {
        if (el.getBoundingClientRect().bottom >= threshold) { targetLine = line; break }
      }
      if (targetLine == null) return
      // 更新大纲高亮
      const items = getOutlineItems(v.state.doc.toString())
      const item = findOutlineByLine(items, targetLine)
      useEditorStore.getState().setActiveHeadingId(item?.id ?? null)
      // 同步编辑器
      const safe = Math.max(1, Math.min(targetLine, v.state.doc.lines))
      const lineObj = v.state.doc.line(safe)
      syncGuardRef.current = true
      v.dispatch({
        effects: EditorView.scrollIntoView(lineObj.from, { y: 'start', yMargin: v.scrollDOM.clientHeight / 3 }),
      })
      requestAnimationFrame(() => { syncGuardRef.current = false })
    }

    editor.addEventListener('scroll', onEditorScroll, { passive: true })
    preview.addEventListener('scroll', onPreviewScroll, { passive: true })

    // cleanup
    scrollCleanupRef.current = () => {
      editor.removeEventListener('scroll', onEditorScroll)
      preview.removeEventListener('scroll', onPreviewScroll)
      for (const ev of intentEvents) {
        editor.removeEventListener(ev, onEditorIntent)
        preview.removeEventListener(ev, onPreviewIntent)
      }
      if (activeScrollTimerRef.current) clearTimeout(activeScrollTimerRef.current)
    }
  }, [viewMode, viewReadyRef.current, getPreviewLines, findNearestLine, getOutlineItems])

  // ---- 单面板模式下的 scroll spy（大纲高亮） ----
  useEffect(() => {
    if (viewMode === 'split') return
    // edit/live 模式：监听编辑器滚动
    if (viewMode === 'edit' || viewMode === 'live') {
      const view = viewRef.current
      if (!view) return
      const scroller = view.scrollDOM
      const onScroll = () => {
        if (syncGuardRef.current) return
        if (Date.now() < spySuppressUntilRef.current) return
        const top = scroller.scrollTop + scroller.clientHeight / 3
        const lineObj = view.lineBlockAtHeight(top)
        const line = view.state.doc.lineAt(lineObj.from).number
        const items = getOutlineItems(view.state.doc.toString())
        const item = findOutlineByLine(items, line)
        useEditorStore.getState().setActiveHeadingId(item?.id ?? null)
      }
      scroller.addEventListener('scroll', onScroll, { passive: true })
      return () => scroller.removeEventListener('scroll', onScroll)
    }
    // preview 模式：监听预览滚动
    if (viewMode === 'preview') {
      const container = previewScrollRef.current
      if (!container) return
      const onScroll = () => {
        if (syncGuardRef.current) return
        if (Date.now() < spySuppressUntilRef.current) return
        const wrapTop = container.getBoundingClientRect().top
        const threshold = wrapTop + container.clientHeight / 3
        const headings = container.querySelectorAll('h1, h2, h3, h4, h5, h6')
        let activeId: string | null = null
        for (const el of headings) {
          if (el.getBoundingClientRect().top <= threshold) { activeId = el.id } else break
        }
        useEditorStore.getState().setActiveHeadingId(activeId)
      }
      container.addEventListener('scroll', onScroll, { passive: true })
      return () => container.removeEventListener('scroll', onScroll)
    }
  }, [viewMode, getOutlineItems])

  // ---- Live 模式：reconfigure richCompartment ----
  useEffect(() => {
    const view = viewRef.current
    if (!view || !viewReadyRef.current) return
    view.dispatch({ effects: richCompartment.reconfigure(viewMode === 'live' ? liveEditExtension() : []) })
  }, [viewMode])

  // ---- 跨模式切换定位（借鉴 SoloMD：保存 top line，恢复到同一行） ----
  const prevViewModeRef = useRef(viewMode)
  useEffect(() => {
    const prev = prevViewModeRef.current
    prevViewModeRef.current = viewMode
    if (prev === viewMode) return

    const view = viewRef.current
    const pvDom = previewScrollRef.current
    if (!view) return

    // 1. 从旧模式快照当前 top line
    //
    // 同时记录「是否本来就在顶部」—— 这一条很关键：
    // 锚点补偿会把"顶部"换算成"某一行停在视口 1/3 处"，而两种模式的**顶部留白并不相同**
    // （预览有 .editor-content 的 margin/padding，源码/实时里元信息还占着几行），
    // 于是同一 source line 在两边的 y 不同 ⇒ 切模式后被被动下滚一段。
    // 表现就是：明明在顶部，切过去元信息显示不全、预览专门设计的顶部留白被吃掉。
    // 已经在顶部时**不做任何补偿**（新模式本身就从顶部开始）。
    let savedLine: number | null = null
    let atTop = false
    if (prev === 'preview') {
      // 从预览快照：找视口顶部 1/3 处的 source-line
      if (pvDom) {
        atTop = pvDom.scrollTop <= 1
        const wrapTop = pvDom.getBoundingClientRect().top
        const threshold = wrapTop + pvDom.clientHeight / 3
        const list = getPreviewLines(pvDom)
        for (const { line, el } of list) {
          if (el.getBoundingClientRect().bottom >= threshold) { savedLine = line; break }
        }
      }
    } else {
      // 从编辑器快照：视口顶部 1/3 处的行号
      atTop = view.scrollDOM.scrollTop <= 1
      const top = view.scrollDOM.scrollTop + view.scrollDOM.clientHeight / 3
      const block = view.lineBlockAtHeight(top)
      savedLine = view.state.doc.lineAt(block.from).number
    }
    if (savedLine == null) return

    // 2. 等 DOM 更新后恢复到目标行（本来在顶部则跳过，见上面 atTop 的说明）
    if (atTop) return

    setTimeout(() => {
      const v = viewRef.current
      const pv = previewScrollRef.current
      if (!v) return

      syncGuardRef.current = true

      // 恢复到编辑器
      if (viewMode === 'edit' || viewMode === 'live' || viewMode === 'split') {
        const safe = Math.max(1, Math.min(savedLine, v.state.doc.lines))
        const lineObj = v.state.doc.line(safe)
        v.dispatch({
          effects: EditorView.scrollIntoView(lineObj.from, { y: 'start', yMargin: v.scrollDOM.clientHeight / 3 }),
        })
      }
      // 恢复到预览
      if (viewMode === 'preview' || viewMode === 'split') {
        if (pv) {
          const list = getPreviewLines(pv)
          const entry = findNearestLine(list, savedLine)
          if (entry) {
            const elRect = entry.el!.getBoundingClientRect()
            const wrapRect = pv.getBoundingClientRect()
            pv.scrollTop += elRect.top - wrapRect.top - pv.clientHeight / 3
          }
        }
      }

      requestAnimationFrame(() => { syncGuardRef.current = false })
    }, 100)
  }, [viewMode, getPreviewLines, findNearestLine])

  /** 把 Markdown 应用到当前选区：主工具栏、快捷键、划词格式条共用同一份实现。 */
  const applyMarkdown = useCallback((markdown: string, mode?: 'wrap' | 'prefix' | 'ordered' | 'link' | 'tag' | 'block') => {
    const view = viewRef.current
    if (!view) return
    // 格式命令（浮栏按钮或快捷键）引起的选区/正文变化不应把划词浮栏收起来
    formatActionAtRef.current = Date.now()
    // 实时模式表格：单元格内有文本选区 / 选中了整行整列时，
    // 格式必须落在单元格源码里，而不是 CM 光标处（那会在表格外插入标记）。
    if (tryFormatInTable(markdown, mode)) return
    const { from, to } = view.state.selection.main
    const selectedText = view.state.sliceDoc(from, to)

    // 行内标记（加粗 / 斜体 / 删除线 / 高亮 / 行内代码 / 上下标）：
    // 统一走 toggle —— 已包裹就取消，避免连点叠加成 `****`。
    if (mode === 'wrap' || mode === 'tag') {
      const pair = inlinePairOf(markdown, mode)
      if (pair) {
        const edit = planInlineToggle(view.state.doc.toString(), from, to, pair.open, pair.close)
        view.dispatch({
          changes: { from: edit.from, to: edit.to, insert: edit.insert },
          selection: { anchor: edit.selFrom, head: edit.selTo },
        })
        view.focus()
        return
      }
    }

    // 块级格式（标题 / 列表 / 引用）：整行处理，再点一次取消。
    // 快捷键与工具栏共用；具体规则见 lib/blockFormat.ts。
    if (mode === 'prefix' || mode === 'ordered') {
      const spec = blockSpecOf(markdown, mode)
      if (spec) {
        const edit = planBlockToggle(view.state.doc.toString(), from, to, spec)
        if (view.state.sliceDoc(edit.from, edit.to) !== edit.insert) {
          view.dispatch({
            changes: { from: edit.from, to: edit.to, insert: edit.insert },
            selection: { anchor: edit.selFrom, head: edit.selTo },
          })
        }
        view.focus()
        return
      }
    }

    let insertText: string
    let newFrom: number
    let newTo: number

    if (mode === 'prefix') {
      if (selectedText) {
        const lines = selectedText.split('\n')
        const prefixed = lines.map(l => `${markdown}${l}`).join('\n')
        insertText = prefixed
        newFrom = from + markdown.length
        newTo = from + prefixed.length
      } else {
        insertText = markdown
        newFrom = from + markdown.length
        newTo = from + markdown.length
      }
    } else if (mode === 'ordered') {
      // 多行选区按行号递增（1. 2. 3.…），不再每行都写 `1. `。
      // 空行跳过编号；已有编号会被重新排，避免连点两次叠加。
      if (selectedText) {
        const numbered = numberOrderedLines(selectedText)
        insertText = numbered
        newFrom = from + (numbered.match(/^\s*\d+[.)]\s+/)?.[0].length ?? 0)
        newTo = from + numbered.length
      } else {
        insertText = '1. '
        newFrom = from + insertText.length
        newTo = from + insertText.length
      }
    } else if (mode === 'link') {
      if (selectedText) {
        insertText = markdown.replace('text', selectedText).replace('alt', selectedText)
        newFrom = insertText.indexOf('](') + from + 2
        newTo = newFrom + 3
      } else {
        insertText = markdown
        const bracketPos = markdown.indexOf('](')
        newFrom = from + (bracketPos >= 0 ? bracketPos + 2 : markdown.length)
        newTo = newFrom + 3
      }
    } else if (mode === 'block') {
      // 多行块片段：原样插入，光标落在片段里**第一个空行**上 —— 那是"该你填了"的位置。
      // 例：分栏区间 `\n***\n\n***\n\n***\n` → 光标落在第一个 `***` 之后的空行（左栏）；
      //     用户填完左栏，下面那个空档自然就是右栏，不必先理解语法。
      insertText = markdown
      const blank = /\n\s*\n/.exec(markdown)
      newFrom = from + (blank ? blank.index + 1 : markdown.length)
      newTo = newFrom
    } else {
      insertText = markdown
      newFrom = from + markdown.length
      newTo = from + markdown.length
    }

    view.dispatch({
      changes: { from, to, insert: insertText },
      selection: { anchor: newFrom, head: newTo },
    })
    view.focus()
  }, [])

  /** 代码块：有选区时包住选中内容，无选区时插入模板并把光标放进去 */
  const applyCodeBlock = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    formatActionAtRef.current = Date.now()
    const { from, to } = view.state.selection.main
    // 有选中内容：用代码块包裹，而不是替换掉；无选中：插入空代码块。
    // ⚠️ 包裹时插入串不带首尾换行（会把原文档的换行顶出来 ⇒ 多出空行）。
    if (to > from) {
      const txt = view.state.sliceDoc(from, to)
      const insert = `\`\`\`\n${txt}\n\`\`\``
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + 4, head: from + 4 + txt.length },
      })
    } else {
      const insertText = '\n```\n\n```\n'
      // 光标定位到两个 ``` 之间（第 3 个字符位置）
      const cursorOffset = 4
      view.dispatch({
        changes: { from, to, insert: insertText },
        selection: { anchor: from + cursorOffset, head: from + cursorOffset },
      })
    }
    view.focus()
  }, [])

  /** 划词格式条的链接：直接把选区包成 [文字](url)，并选中 url（不弹窗） */
  const applyInlineLink = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    formatActionAtRef.current = Date.now()
    const { from, to } = view.state.selection.main
    const text = view.state.sliceDoc(from, to)
    const insert = `[${text}](url)`
    const urlStart = from + insert.indexOf('](') + 2
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: urlStart, head: urlStart + 3 },
    })
    view.focus()
  }, [])

  /** 划词格式条动作 → 编辑器命令（与主格式工具栏共用 applyMarkdown） */
  const applySelectionFormat = useCallback((action: SelectionFormatAction) => {
    if (action.kind === 'link') {
      applyInlineLink()
      return
    }
    if (action.markdown === '\n```\n\n```\n') {
      applyCodeBlock()
      return
    }
    applyMarkdown(action.markdown, action.mode)
  }, [applyMarkdown, applyCodeBlock, applyInlineLink])

  /* ---------- 文档内 AI（划词改写） ---------- */

  /** 星芒点击：收起划词工具栏，打开改写浮层 */
  const handleAskAI = useCallback((selection: { text: string; from: number; to: number }) => {
    const view = viewRef.current
    if (!view) return
    setSelToolbar((prev) => ({ ...prev, visible: false }))
    // 坐标直接从 CodeMirror 取，保证与当前选区一致（不依赖工具栏上一次的落点）。
    const start = view.coordsAtPos(selection.from)
    const end = view.coordsAtPos(selection.to)
    const content = view.contentDOM.getBoundingClientRect()
    const anchorY = end?.bottom ?? start?.bottom ?? content.top + 40
    setInlineAI({
      ...selection,
      mode: 'rewrite',
      x: start?.left ?? content.left + 16,
      // 锚在选区末尾下方，避免默认盖住刚选中的第一行
      y: anchorY,
      baseY: anchorY,
      boundLeft: content.left,
      boundRight: content.right,
    })
  }, [])

  /** 划词技能（delivery = inline）：带上技能提示词直接打开改写浮层并自动执行 */
  const handleInlineSkill = useCallback((payload: { text: string; from: number; to: number; name: string; prompt: string }) => {
    const view = viewRef.current
    if (!view) return
    setSelToolbar((prev) => ({ ...prev, visible: false }))
    const start = view.coordsAtPos(payload.from)
    const end = view.coordsAtPos(payload.to)
    const content = view.contentDOM.getBoundingClientRect()
    const anchorY = end?.bottom ?? start?.bottom ?? content.top + 40
    setInlineAI({
      text: payload.text,
      from: payload.from,
      to: payload.to,
      mode: 'rewrite',
      x: start?.left ?? content.left + 16,
      y: anchorY,
      baseY: anchorY,
      boundLeft: content.left,
      boundRight: content.right,
      skillName: payload.name,
      skillPrompt: payload.prompt,
      initialInstruction: payload.prompt,
      autoRun: true,
    })
  }, [])

  /** 双击 Ctrl / 工具栏按钮：在光标处按指令创作（无选区模式） */
  const openInlineAICreate = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    const head = view.state.selection.main.head
    const coords = view.coordsAtPos(head)
    const content = view.contentDOM.getBoundingClientRect()
    const anchorY = coords?.bottom ?? content.top + 40
    setSelToolbar((prev) => ({ ...prev, visible: false }))
    setInlineAI({
      mode: 'create',
      text: '',
      from: head,
      to: head,
      x: coords?.left ?? content.left + 16,
      y: anchorY,
      baseY: anchorY,
      boundLeft: content.left,
      boundRight: content.right,
    })
  }, [])

  const clearInlineDiff = useCallback(() => {
    const view = viewRef.current
    if (view) view.dispatch({ effects: setInlineDiff.of(null) })
  }, [])

  const closeInlineAI = useCallback(() => {
    clearInlineDiff()
    setInlineAI(null)
    // 关掉浮层后把焦点还给正文，避免下一次快捷键落在已卸载的输入框上
    viewRef.current?.focus()
  }, [clearInlineDiff])

  // 文档内 AI 的快捷键：双击 Ctrl 打开 / 收起（设置里可关）。
  // 快捷键是 toggle：浮层没开就打开；已经打开就收起 —— 不要求用户先去按 Esc。
  // 浮层打开时焦点在浮层输入框里，所以「焦点在正文」的限制只对打开时生效。
  useEffect(() => {
    if (inlineAIShortcut === 'off') return
    const inlineAIOpen = inlineAI !== null
    let lastCtrl = 0
    const toggleInlineAI = () => {
      if (inlineAIOpen) closeInlineAI()
      else openInlineAICreate()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const view = viewRef.current
      if (!view) return
      // 打开时要求焦点在正文；收起时允许焦点在正文或浮层输入框里（浮层是 portal 到 body 的）
      const active = document.activeElement
      const focusInEditor = !!active && view.dom.contains(active)
      const focusInPanel = !!active && (active as Element).closest?.('.inline-ai-panel') != null
      if (!focusInEditor && !(inlineAIOpen && focusInPanel)) { lastCtrl = 0; return }

      // 双击 Ctrl：只认单独的 Ctrl 连按，任何其他按键都会打断（避免和 Ctrl+C 等组合冲突）
      if (e.key !== 'Control' || e.repeat) { lastCtrl = 0; return }
      const now = Date.now()
      if (now - lastCtrl <= 420) {
        lastCtrl = 0
        toggleInlineAI()
      } else {
        lastCtrl = now
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [inlineAIShortcut, inlineAI, openInlineAICreate, closeInlineAI])

  /** 对比原文：把 diff 交给编辑器在正文里就地展示；面板下移到 diff 卡片下方 */
  const handleInlineDiff = useCallback((lines: DiffLine[] | null) => {
    const view = viewRef.current
    if (!view) return
    if (!lines || !inlineAI) {
      view.dispatch({ effects: setInlineDiff.of(null) })
      if (inlineAI) setInlineAI((prev) => (prev ? { ...prev, y: prev.baseY } : prev))
      return
    }
    view.dispatch({ effects: setInlineDiff.of({ from: inlineAI.from, to: inlineAI.to, lines }) })
    requestAnimationFrame(() => {
      const rect = view.dom.querySelector('.cm-inline-diff')?.getBoundingClientRect()
      if (!rect) return
      setInlineAI((prev) => (prev ? { ...prev, y: rect.bottom + 8 } : prev))
    })
  }, [inlineAI])

  /**
   * 把 AI 结果写回正文。
   * - 替换：先校验选区内容没被改动；改动过则降级为「插入到选区末尾」，避免错位覆盖
   * - 插入：落到选区末尾，按块级补空行
   * 返回是否真的写入了文档。
   */
  const applyInlineAI = useCallback((kind: 'replace' | 'insert', text: string): boolean => {
    const view = viewRef.current
    const sel = inlineAI
    if (!view || !sel) return false
    const doc = view.state.doc.toString()
    const current = doc.slice(sel.from, sel.to)

    if (sel.mode === 'create') {
      // 光标处创作：直接插到快照里的光标位置
      const pos = Math.min(sel.to, doc.length)
      view.dispatch({
        changes: { from: pos, to: pos, insert: text },
        selection: { anchor: pos + text.length },
        scrollIntoView: true,
      })
      view.focus()
      clearInlineDiff()
      setInlineAI(null)
      const lang = getCurrentLang()
      onToast?.(`${translate(lang, 'aiInline.applied')} · ${translate(lang, 'aiInline.undoHint')}`)
      return true
    }

    if (kind === 'replace' && isRangeStillValid(sel.text, current)) {
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: text },
        selection: { anchor: sel.from + text.length },
        scrollIntoView: true,
      })
    } else {
      // 插入到「选区末尾所在行」的下一段，避免从句子中间把原文劈开
      const lineEnd = doc.indexOf('\n', sel.to)
      const pos = lineEnd === -1 ? doc.length : lineEnd
      const prefix = lineEnd === -1
        ? (doc.endsWith('\n') ? '\n' : '\n\n')
        : '\n\n'
      const insert = `${prefix}${text}`
      view.dispatch({
        changes: { from: pos, to: pos, insert },
        selection: { anchor: pos + insert.length },
        scrollIntoView: true,
      })
    }
    view.focus()
    clearInlineDiff()
    // 浮层正好压在写回位置上方，不关掉会挡住结果，也让人误以为撤销无效
    setInlineAI(null)
    const lang = getCurrentLang()
    onToast?.(`${translate(lang, 'aiInline.applied')} · ${translate(lang, 'aiInline.undoHint')}`)
    return true
  }, [clearInlineDiff, inlineAI, onToast])

  /**
   * 把会话历史里的结果写回正文。存储的 from/to 不可信（文档可能已被外部修改），
   * 一律按「选区原文在全文里唯一命中」判定：
   * - 唯一命中 → 替换该处（最符合直觉：原文还在，用新结果换掉）；
   * - 多处 / 未命中 / 创作记录 → 插到光标所在行的下一段，并提示降级。
   */
  const applyInlineAIHistory = useCallback((record: InlineAIHistoryRecord): boolean => {
    const view = viewRef.current
    if (!view || !record.result) return false
    const doc = view.state.doc.toString()
    const lang = getCurrentLang()
    const range = record.originalSelection ? findUniqueRange(doc, record.originalSelection) : null

    if (range) {
      view.dispatch({
        changes: { from: range.from, to: range.to, insert: record.result },
        selection: { anchor: range.from + record.result.length },
        scrollIntoView: true,
      })
      view.focus()
      onToast?.(`${translate(lang, 'aiInline.applied')} · ${translate(lang, 'aiInline.undoHint')}`)
      return true
    }

    // 降级：插到光标所在行的下一段（与「插入到下方」同一落点约定）
    const pos = Math.min(view.state.selection.main.head, doc.length)
    const lineEnd = doc.indexOf('\n', pos)
    const at = lineEnd === -1 ? doc.length : lineEnd
    const prefix = pos === 0
      ? ''
      : lineEnd === -1
        ? (doc.endsWith('\n') ? '\n' : '\n\n')
        : '\n\n'
    const insert = `${prefix}${record.result}`
    view.dispatch({
      changes: { from: at, to: at, insert },
      selection: { anchor: at + insert.length },
      scrollIntoView: true,
    })
    view.focus()
    onToast?.(
      record.originalSelection
        ? translate(lang, 'aiInline.historyApplyFallback')
        : `${translate(lang, 'aiInline.applied')} · ${translate(lang, 'aiInline.undoHint')}`,
    )
    return true
  }, [onToast])

  // 切到预览 / 分栏预览时，浮层失去锚点，直接关闭（生成中的请求由浮层卸载时取消）
  useEffect(() => {
    clearInlineDiff()
    setInlineAI(null)
  }, [externalViewMode, clearInlineDiff])


  useImperativeHandle(ref, () => ({
    documentContext: () => {
      // 预览模式不维护隐藏的 CodeMirror 文档（大文档切 tab 会非常慢），
      // 让 App 退回用 tab.content 建上下文。
      if (viewMode === 'preview') return null
      const view = viewRef.current
      if (!view) return null
      // 用与校验同一套切分：模型看到什么、我们校验什么必须是同一份文本。
      // 光标位置一起带上：长文档超预算时以它为中心取窗口。
      return placeDocumentFromView(view.state.doc.toString(), view.state.selection.main.head)
    },
    showProposals: (edits) => {
      const view = viewRef.current
      if (!view || edits.length === 0) return
      view.dispatch({ effects: pendingEffect.of({ type: 'add', edits }) })
    },
    beginAgentWrite: (target) => {
      const view = viewRef.current
      if (!view || viewMode === 'preview') return null
      const atEnd = target === 'end'
      let pos = atEnd ? view.state.doc.length : view.state.selection.main.head
      const prefix = atEnd ? endInsertionPrefix(view.state.doc.toString()) : ''
      let first = true
      let started = false
      let closed = false
      let insertedFrom: number | null = null
      return {
        append: (text) => {
          if (closed || text === '' || !viewRef.current) return
          const live = viewRef.current
          const length = live.state.doc.length
          if (pos > length) pos = length
          if (insertedFrom === null) insertedFrom = pos
          const firstChunk = first
          const chunk = first ? prefix + text : text
          first = false
          started = true
          // 跟随状态跨写入组保留：前一节跟到底部时，下一节开始也继续跟随；
          // 用户中途往上翻会关掉跟随，直到滚回底部才恢复。
          // 用事务的 scrollIntoView（跟随新选区），不要手算旧文档坐标。
          const follow = followOutputRef.current
          const scroll = follow || (firstChunk && live.state.doc.length === 0)
          if (scroll) lastOutputScrollAtRef.current = performance.now()
          live.dispatch({
            changes: { from: pos, insert: chunk },
            selection: { anchor: pos + chunk.length },
            scrollIntoView: scroll,
            annotations: firstChunk ? [isolateHistory.of('before')] : [],
          })
          pos += chunk.length
        },
        finish: () => {
          if (closed) return
          closed = true
          const live = viewRef.current
          if (!live || !started) return
          // 关闭撤销组：整次直接写入一次 Ctrl+Z 退回。
          live.dispatch({ annotations: isolateHistory.of('after') })
        },
        rollback: () => {
          if (closed || !started || insertedFrom === null || !viewRef.current) return
          const live = viewRef.current
          const length = live.state.doc.length
          const from = Math.min(insertedFrom, length)
          const to = Math.min(pos, length)
          live.dispatch({
            changes: { from, to, insert: '' },
            selection: { anchor: from },
            annotations: isolateHistory.of('after'),
          })
          pos = from
          started = false
          closed = true
          insertedFrom = null
        },
      }
    },
    replaceContent: (markdown: string) => {
      const view = viewRef.current
      if (!view) return
      // 整篇替换（切标签 / 打开文件）时浮层锚点失效，直接收掉
      clearInlineDiff()
      setInlineAI(null)
      const current = view.state.doc.toString()
      if (current === markdown) return
      const head = Math.min(view.state.selection.main.head, markdown.length)
      lastSyncedFromEditorRef.current = markdown
      syncingFromExternalRef.current = true
      view.dispatch({
        changes: { from: 0, to: current.length, insert: markdown },
        selection: { anchor: head },
        // 路径重写是保存流程的副作用，不应进入撤销历史（否则撤销后会退回绝对路径）
        annotations: Transaction.addToHistory.of(false),
      })
      syncingFromExternalRef.current = false
    },
    insertMarkdown: applyMarkdown,
    openAIWrite: openInlineAICreate,
    insertHorizontalRule: () => {
      const view = viewRef.current
      if (!view) return
      // 按行计算（而不是往光标处硬塞 '\n---\n'），避免多出空段 / 把上一行变成 setext 标题
      const edit = planHorizontalRule(view.state.doc.toString(), view.state.selection.main.head)
      view.dispatch({
        changes: { from: edit.from, to: edit.to, insert: edit.insert },
        selection: { anchor: edit.caret },
        scrollIntoView: true,
      })
      view.focus()
    },
    insertCodeBlock: applyCodeBlock,
    insertFootnote: () => {
      const view = viewRef.current
      if (!view) return
      insertFootnoteAtView(view)
    },
    toggleSearch: () => {
      setInternalSearchOpen(prev => !prev)
    },
    navigateToLine: ({ id, line }: { id: string; line: number }) => {
      // 抑制随后的 scroll spy：程序化跳转的滚动事件不应把高亮改回上一条标题。
      // 同时直接点亮被点击的标题 —— 跳转把目标放在视口中央，而 spy 以 1/3 处判定，
      // 若只靠 scroll 事件，高亮会停在目标的上一条（本次要修的就是这个）。
      spySuppressUntilRef.current = Date.now() + 700
      useEditorStore.getState().setActiveHeadingId(id)
      const view = viewRef.current
      if (viewMode === 'edit' || viewMode === 'live') {
        // 源代码模式：按行号跳转
        if (!view) return
        const doc = view.state.doc
        const lineNum = Math.max(1, Math.min(line, doc.lines))
        const lineObj = doc.line(lineNum)
        view.dispatch({
          selection: { anchor: lineObj.from },
          effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
        })
        view.focus()
      } else if (viewMode === 'preview') {
        // 纯预览模式：滚动预览面板
        const el = document.getElementById(id)
        const pvDom = previewScrollRef.current
        if (el && pvDom) {
          const pvRect = pvDom.getBoundingClientRect()
          const elRect = el.getBoundingClientRect()
          const offset = elRect.top - pvRect.top + pvDom.scrollTop - pvDom.clientHeight / 2 + elRect.height / 2
          pvDom.scrollTo({ top: Math.max(0, offset) })
        }
      } else if (viewMode === 'split') {
        // 并排模式：同时滚动编辑器和预览
        syncGuardRef.current = true
        // 编辑器跳转到对应行
        if (view) {
          const doc = view.state.doc
          const lineNum = Math.max(1, Math.min(line, doc.lines))
          const lineObj = doc.line(lineNum)
          view.dispatch({
            selection: { anchor: lineObj.from },
            effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
          })
        }
        // 预览跳转到对应标题
        const el = document.getElementById(id)
        const pvDom = previewScrollRef.current
        if (el && pvDom) {
          const pvRect = pvDom.getBoundingClientRect()
          const elRect = el.getBoundingClientRect()
          const offset = elRect.top - pvRect.top + pvDom.scrollTop - pvDom.clientHeight / 2 + elRect.height / 2
          pvDom.scrollTo({ top: Math.max(0, offset) })
        }
        requestAnimationFrame(() => { syncGuardRef.current = false })
      }
      // 更新大纲高亮
      useEditorStore.getState().setActiveHeadingId(id)
    },
    getScrollDoms: () => {
      const view = viewRef.current
      return {
        editor: view?.scrollDOM ?? null,
        preview: previewScrollRef.current ?? null,
      }
    },
    undo: (steps = 1) => {
      const view = viewRef.current
      if (!view) return
      for (let i = 0; i < Math.max(1, Math.min(steps, 100)); i++) {
        if (!undo({ state: view.state, dispatch: view.dispatch })) break
      }
      view.focus()
    },
    redo: () => {
      const view = viewRef.current
      if (view) {
        redo({ state: view.state, dispatch: view.dispatch })
        view.focus()
      }
    },
    focus: () => {
      viewRef.current?.focus()
    }
  }))

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === 'f') {
        e.preventDefault()
        setInternalSearchOpen(prev => !prev)
      }
      if (e.key === 'Escape') {
        setInternalSearchOpen(false)
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  useEffect(() => {
    if (isSearchOpen && searchInputRef.current) {
      searchInputRef.current.focus()
    }
  }, [isSearchOpen])

  useEffect(() => {
    if (!editorRef.current) return

    const state = EditorState.create({
      doc: content,
      extensions: [
        lineNumbersCompartment.of([]),
        richCompartment.of(viewMode === 'live' ? liveEditExtension() : []),
        history(),
        lineWrappingCompartment.of(wordWrap ? EditorView.lineWrapping : []),
        themeCompartment.of(buildEditorTheme(fontFamily, String(fontSize), String(lineHeight), cursorStyle, viewMode === 'live')),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        autocompletion(),
        spellCheckCompartment.of(EditorView.contentAttributes.of({ spellcheck: spellCheck ? 'true' : 'false' })),
        highlightActiveLine(),
      highlightActiveLineGutter(),
        highlightSelectionMatches(),
        codeFolding(),
        keymap.of(foldKeymap),
        headingFoldExtension,
        search(),
        slashMenuExtension(),
        selectionToolbarExtension(
          (info) => {
            lastShowAtRef.current = Date.now()
            const v = viewRef.current
            const formats = v && info.source === 'editor'
              ? detectSelectionFormats(v.state.doc.toString(), info.from, info.to)
              : []
            setSelToolbar({ ...info, visible: true, formats })
          },
          () => setSelToolbar((prev) => (prev.visible ? { ...prev, visible: false } : prev)),
          // 点格式条会改动正文与选区，但浮栏要留在原地（否则会闪一下再弹回来）
          () => Date.now() - formatActionAtRef.current < 500,
        ),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged && !update.selectionSet && update.transactions.length === 0) return
          // 浮栏可见时，正文/选区一变就重新推导「已应用格式」（点格式条、撤销、手改标记都覆盖）
          if (selToolbarVisibleRef.current) {
            const { from, to } = update.state.selection.main
            if (to > from) {
              const next = detectSelectionFormats(update.state.doc.toString(), from, to)
              setSelToolbar((prev) =>
                prev.formats.length === next.length && prev.formats.every((id, i) => id === next[i])
                  ? prev
                  : { ...prev, formats: next },
              )
            }
          }
          for (const tr of update.transactions) {
            for (const effect of tr.effects) {
              if (effect.is(showSlashMenu)) {
                setSlashMenuVisible(true)
                setSlashMenuCoords(effect.value.coords)
                setSlashMenuQuery('')
              }
              if (effect.is(hideSlashMenu) || effect.is(slashMenuAction)) {
                setSlashMenuVisible(false)
              }
            }
          }
        }),
        markdown({ base: markdownLanguage, codeLanguages: languages }),
        // 元信息块：解析器不认识 front matter（会被当成分隔线 + setext H2），
        // 这里用 StateField 判定区间、并给区间内每行套类；源码与实时模式共用。
        frontMatterField,
        frontMatterLines,
        inlineDiffField,
        // 模型提议的改动画在这里（v0.5.0）。
        pendingEditsExtension(),
        // 任务列表回车续写：必须压过 markdownKeymap 自带的 Enter（只补 `- `）
        Prec.highest(keymap.of([{ key: 'Enter', run: taskListEnter }])),
        keymap.of([
        ...defaultKeymap, ...historyKeymap, ...searchKeymap.filter(k => !(k.key === 'Mod-f' && 'run' in k)), ...completionKeymap, indentWithTab,
        
      ]),
        EditorView.updateListener.of((update) => {
          const pendingChanged = update.transactions.some((transaction) =>
            transaction.effects.some((effect) => effect.is(pendingEffect)),
          )
          if (update.docChanged || pendingChanged) syncRevision(update.view)
          if (update.docChanged) {
            // 外部同步（切换Tab/打开文件）触发的dispatch，跳过onChange避免误标为未保存
            if (syncingFromExternalRef.current) return
            const newContent = update.state.doc.toString()
            lastSyncedFromEditorRef.current = newContent
            onChange(newContent)
            // 输入法可能把「## 后的空格」写成 U+00A0（NBSP）：等这次 update 结束后修成 ASCII 空格，
            // 否则标题/列表在预览与实时模式下都不渲染（CommonMark 只认空格/制表符）
            scheduleMarkerNbspFix(update.view)
          }
          if (update.selectionSet && onCursorChange) {
            const pos = update.state.selection.main.head
            const line = update.state.doc.lineAt(pos)
            onCursorChange({ line: line.number, column: pos - line.from + 1 })
          }
        }),
      ],
    })

    const view = new EditorView({
      state,
      parent: editorRef.current,
    })

    viewRef.current = view
    trackPendingView(view)
    followOutputRef.current = true
    const onOutputScroll = () => {
      const el = view.scrollDOM
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 96
      if (nearBottom) {
        followOutputRef.current = true
        return
      }
      // 刚由写入触发的滚动可能因底部留白暂时离底部较远，不当作上翻。
      if (performance.now() - lastOutputScrollAtRef.current > 250) {
        followOutputRef.current = false
      }
    }
    const onOutputWheel = (event: WheelEvent) => {
      // 用户主动往上滚：立刻暂停跟随，直到滚回底部。
      if (event.deltaY < 0) followOutputRef.current = false
    }
    view.scrollDOM.addEventListener('scroll', onOutputScroll, { passive: true })
    view.scrollDOM.addEventListener('wheel', onOutputWheel, { passive: true })
    syncRevision(view)
    viewReadyRef.current = true
    lastSyncedFromEditorRef.current = content
    scheduleMarkerNbspFix(view)

    // DOM paste（**捕获阶段**）：富文本来源（网页 / Word / Google Docs…）统一在内存里转成 Markdown。
    // 必须是捕获阶段：CodeMirror 的 paste 观察器绑在 contentDOM 上，先执行会先把 text/plain
    // 原样插进去；在冒泡阶段再 preventDefault 已经晚了，结果就是「纯文本 + Markdown」两段粘连。
    // 原始图片（截图 / 资源管理器复制的图片文件）优先级最高：落盘成文件后插入相对路径。
    const insertAtCursor = (markdown: string) => {
      const { from, to } = view.state.selection.main
      const insertAt = Math.min(from, view.state.doc.length)
      const removeTo = Math.min(to, view.state.doc.length)
      const insert = planPasteInsert(view.state.doc.toString(), insertAt, removeTo, markdown)
      if (!insert) return
      // 光标落在插入内容的末尾，但不越过末尾自动补出的空行
      const trailingNewlines = insert.length - insert.replace(/\n+$/g, '').length
      const caret = insertAt + insert.length - trailingNewlines
      view.dispatch({
        changes: { from: insertAt, to: removeTo, insert },
        selection: { anchor: caret },
        userEvent: 'input.paste',
        scrollIntoView: true,
      })
      view.focus()
    }

    /** 剪贴板原始图片：本地文档进用户资源目录，云端文档进 <WebDAV 根>/assets/ */
    const pasteImageFiles = async (files: File[]) => {
      const tab = useEditorStore.getState().currentTab()
      const docPath = tab?.filePath ?? null
      // 本地文档统一写 ~/Documents/yizimarkdown/assets/（绝对路径，不侵入项目目录）；
      // 云端文档统一写 <WebDAV 根>/assets/（相对引用，所有云端文档共享一个目录）
      const settings = useSettingsStore.getState()
      const saveMode = tab?.remote ? 'cloud' : 'assets'
      const cloud = tab?.remote
        ? { baseUrl: settings.webdavBaseUrl, remotePath: tab.remote.path, remoteRoot: settings.webdavRootPath }
        : undefined
      const parts: string[] = []
      let failed = 0
      let tooLarge = false

      for (const file of files.slice(0, 20)) {
        if (file.size > PASTED_IMAGE_MAX_BYTES) {
          tooLarge = true
          continue
        }
        try {
          const base64 = await readFileAsBase64(file)
          const saved = await savePastedImage(docPath, base64, saveMode, cloud)
          parts.push(imageMarkdownRef(saved.markdownRef, imageAltFromFile(file)))
        } catch (err) {
          if (isImageTooLargeError(err)) tooLarge = true
          else failed++
          console.error('[paste-image] failed:', err)
        }
      }

      if (parts.length) insertAtCursor(parts.join('\n\n'))
      if (tooLarge) {
        onToast?.(translate(getCurrentLang(), 'editor.imageTooLarge', { mb: PASTED_IMAGE_MAX_BYTES / 1024 / 1024 }))
      } else if (failed) {
        onToast?.(translate(getCurrentLang(), 'editor.imagePasteFailed'))
      }
    }

    const onPaste = (e: ClipboardEvent) => {
      const cd = e.clipboardData
      if (!cd) return
      const target = e.target as Node | null
      if (target && !view.contentDOM.contains(target)) return

      // 原始图片优先：截图 / 复制的图片文件。此时 HTML/纯文本里通常只有临时 blob，
      // 先落盘才能保证文档里是可长期访问的本地文件。
      const imageFiles = collectClipboardImages(cd)
      if (imageFiles.length) {
        e.preventDefault()
        e.stopPropagation()
        void pasteImageFiles(imageFiles)
        return
      }

      let html = ''
      let plain = ''
      try {
        html = cd.getData('text/html') || ''
        plain = cd.getData('text/plain') || ''
      } catch {
        return
      }

      const decision = decideClipboardPaste(html, plain)
      if (!decision.intercept) return

      // 同步阻止默认粘贴：CM 的 paste 观察器不能再插入 text/plain。
      e.preventDefault()
      e.stopPropagation()

      const run = async (text: string) => {
        let md = text
        // 富文本里的图片也要落盘：
        //   · Word / WPS 的 file:// 临时图
        //   · 网页 / HTML 里的 data:image 内嵌图（避免文档里塞巨大 base64）
        if (md.includes(LOCAL_IMAGE_PREFIX) || /data:image\//i.test(md)) {
          const tab = useEditorStore.getState().currentTab()
          const docPath = tab?.filePath ?? null
          const settings = useSettingsStore.getState()
          const saveMode = tab?.remote ? 'cloud' : 'assets'
          const cloud = tab?.remote
            ? { baseUrl: settings.webdavBaseUrl, remotePath: tab.remote.path, remoteRoot: settings.webdavRootPath }
            : undefined
          md = await materializePastedImages(md, {
            importLocalFile: async (fileUrl) => (await importImageFile(docPath, fileUrl, saveMode, cloud)).markdownRef,
            saveDataImage: async (base64) => (await savePastedImage(docPath, base64, saveMode, cloud)).markdownRef,
          })
        }
        insertAtCursor(md)
      }

      void run(decision.text).catch(() => {
        /* 读取本地图片失败或视图已销毁：静默放弃这次转换，不弹错误 */
      })
    }
    view.dom.addEventListener('paste', onPaste, true)

    // StateField 自动关闭菜单 → 同步 React state
    const onSlashMenuClose = () => {
      setSlashMenuVisible(false)
    }
    // 监听 slash-menu-update 事件（坐标更新）
    const onSlashMenuUpdate = (e: Event) => {
      const detail = (e as CustomEvent).detail
      const smState = view.state.field(slashMenuState, false)
      if (smState && !smState.active) {
        setSlashMenuVisible(false)
        return
      }
      if (detail.coords) setSlashMenuCoords(detail.coords)
    }
    editorRef.current!.addEventListener('slash-menu-update', onSlashMenuUpdate)
    editorRef.current!.addEventListener('slash-menu-close', onSlashMenuClose)

    return () => {
      view.dom.removeEventListener('paste', onPaste, true)
      view.scrollDOM.removeEventListener('scroll', onOutputScroll)
      view.scrollDOM.removeEventListener('wheel', onOutputWheel)
      editorRef.current?.removeEventListener('slash-menu-update', onSlashMenuUpdate)
      editorRef.current?.removeEventListener('slash-menu-close', onSlashMenuClose)
      if (revisionRaf.current) cancelAnimationFrame(revisionRaf.current)
      view.destroy()
      viewReadyRef.current = false
      viewRef.current = null
    }
  }, [])

  // 主题设置变更时动态 reconfigure（不重建编辑器）
  // Live mode: click task checkbox to write back to source (same line-based logic as preview).
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const onTaskClick = (e: MouseEvent) => {
      const target = e.target as HTMLInputElement | null
      if (!target || target.type !== 'checkbox' || !target.classList.contains('cm-md-task-checkbox')) return
      e.preventDefault()
      e.stopPropagation()
      const pos = Number(target.dataset.taskPos)
      if (!Number.isFinite(pos)) return
      const line = view.state.doc.lineAt(pos)
      const next = toggleTaskAtLine(view.state.doc.toString(), line.number, target.checked)
      if (next == null) return
      const nextLine = next.split('\n')[line.number - 1]
      if (nextLine !== line.text) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: nextLine } })
      }
    }
    view.dom.addEventListener('click', onTaskClick)
    return () => view.dom.removeEventListener('click', onTaskClick)
  }, [])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: themeCompartment.reconfigure(buildEditorTheme(fontFamily, String(fontSize), String(lineHeight), cursorStyle, viewMode === 'live'))
    })
  }, [fontFamily, fontSize, lineHeight, cursorStyle, viewMode, themeCompartment])

  // 页面工作区开关 / 视图切换后强制重测一次，避免行位置沿用旧测量结果。
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const raf = requestAnimationFrame(() => view.requestMeasure())
    return () => cancelAnimationFrame(raf)
  }, [livePageFrame, viewMode])

  // 主题/明暗变化：Mermaid widget 的 SVG 颜色是渲染时写死的，必须强制重建。
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({ effects: liveThemeChanged.of(themeRevision) })
  }, [currentTheme, isDark, themeRevision])

  // spellCheck 设置变更时动态 reconfigure
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: spellCheckCompartment.reconfigure(EditorView.contentAttributes.of({ spellcheck: spellCheck ? 'true' : 'false' }))
    })
  }, [spellCheck, spellCheckCompartment])

  // ---- 点击涟漪：点击编辑区时在点击处扩散三圈细线（sonar 效果） ----
  useEffect(() => {
    if (!mouseSpotlight || viewMode === 'preview') return
    const container = editorRef.current
    if (!container) return

    const ripples: HTMLDivElement[] = []
    const onPointerDown = (e: PointerEvent) => {
      for (let i = 1; i <= 3; i++) {
        const ripple = document.createElement('div')
        ripple.className = `editor-click-ripple r${i}`
        ripple.style.left = `${e.clientX}px`
        ripple.style.top = `${e.clientY}px`
        document.body.appendChild(ripple)
        ripples.push(ripple)
        ripple.addEventListener('animationend', () => {
          ripple.remove()
          const idx = ripples.indexOf(ripple)
          if (idx >= 0) ripples.splice(idx, 1)
        })
      }
    }

    container.addEventListener('pointerdown', onPointerDown)
    return () => {
      container.removeEventListener('pointerdown', onPointerDown)
      for (const r of ripples) r.remove()
    }
  }, [mouseSpotlight, viewMode])

  // Toggle line numbers based on settings
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: lineNumbersCompartment.reconfigure(showLineNumbers ? [lineNumbers()] : [])
    })
  }, [showLineNumbers, lineNumbersCompartment])







  // 同步外部content到编辑器（切换Tab、打开文件时）
  // 通过记录"最近一次onChange同步的内容"来区分：用户编辑 vs 外部变更
  // 用户编辑：content由onChange同步，和view一致，无需回写
  // 外部变更：content来自store但不是当前view写入的，需要同步
  useEffect(() => {
    // 预览模式不需要把正文同步进隐藏的 CodeMirror：596k 的 dispatch 会明显卡顿。
    // 切回源码/实时时这个 effect 会因为 viewMode 变化再跑一次，届时再同步。
    if (viewMode === 'preview') return
    const view = viewRef.current
    if (!view || view.composing) return
    if (content === lastSyncedFromEditorRef.current) return
    // 编辑器有焦点时跳过dispatch，避免打断IME composition
    const cmContent = view.dom.querySelector('.cm-content')
    if (cmContent && document.activeElement === cmContent) {
      lastSyncedFromEditorRef.current = content
      return
    }
    lastSyncedFromEditorRef.current = content
    const currentContent = view.state.doc.toString()
    if (currentContent !== content) {
      syncingFromExternalRef.current = true
      view.dispatch({
        changes: { from: 0, to: currentContent.length, insert: content },
        // 换了一份文档（切 tab、开新文件）：提议属于上一份文档，
        // 留着会让它飘到新文档里显示「已失效」。同一次 transaction 清掉，
        // 不多出一步撤销。
        effects: pendingEffect.of({ type: 'clear' }),
      })
      syncingFromExternalRef.current = false
      scheduleMarkerNbspFix(view)
    }
  }, [content, viewMode])

  const findAllMatches = useCallback((text: string, term: string): number[] => {
    if (!term) return []
    const positions: number[] = []
    let pos = 0
    while (true) {
      const idx = text.indexOf(term, pos)
      if (idx === -1) break
      positions.push(idx)
      pos = idx + 1
    }
    return positions
  }, [])

  const handleSearch = useCallback(() => {
    const view = viewRef.current
    if (!view || !searchTerm) return

    const text = view.state.doc.toString()
    const matches = findAllMatches(text, searchTerm)
    setSearchMatches(matches.length)
    if (matches.length === 0) return

    // 默认选中下一个（当前index+1，循环）
    const nextIdx = (searchIndex + 1) % matches.length
    setSearchIndex(nextIdx)
    const pos = matches[nextIdx]
    closeSearchPanel(view)
    view.dispatch({
      selection: { anchor: pos, head: pos + searchTerm.length },
      effects: EditorView.scrollIntoView(pos),
    })
  }, [searchTerm, searchIndex, findAllMatches])

  const handleSearchPrev = useCallback(() => {
    const view = viewRef.current
    if (!view || !searchTerm) return
    closeSearchPanel(view)
    const text = view.state.doc.toString()
    const matches = findAllMatches(text, searchTerm)
    setSearchMatches(matches.length)
    if (matches.length === 0) return
    const prevIdx = searchIndex <= 0 ? matches.length - 1 : searchIndex - 1
    setSearchIndex(prevIdx)
    const pos = matches[prevIdx]
    view.dispatch({
      selection: { anchor: pos, head: pos + searchTerm.length },
      effects: EditorView.scrollIntoView(pos),
    })
  }, [searchTerm, searchIndex, findAllMatches])

  const handleSearchNext = useCallback(() => {
    handleSearch()
  }, [handleSearch])

  // 搜索词变化时重置匹配
  const prevSearchTermRef = useRef(searchTerm)
  if (searchTerm !== prevSearchTermRef.current) {
    prevSearchTermRef.current = searchTerm
    setSearchMatches(0)
    setSearchIndex(-1)
  }

  const handleReplace = useCallback(() => {
    const view = viewRef.current
    if (!view || !searchTerm || !replaceTerm) return

    const { from, to } = view.state.selection.main
    const selectedText = view.state.sliceDoc(from, to)
    
    if (selectedText === searchTerm) {
      view.dispatch({
        changes: { from, to, insert: replaceTerm },
        selection: { anchor: from, head: from + replaceTerm.length },
      })
    }
  }, [searchTerm, replaceTerm])

  const handleReplaceAll = useCallback(() => {
    const view = viewRef.current
    if (!view || !searchTerm || !replaceTerm) return

    const content = view.state.doc.toString()
    const newContent = content.split(searchTerm).join(replaceTerm)
    
    view.dispatch({
      changes: { from: 0, to: content.length, insert: newContent },
    })
  }, [searchTerm, replaceTerm])

  // ---- 斜杠菜单处理 ----
  const handleSlashMenuSelect = useCallback((id: string) => {
    const view = viewRef.current
    if (!view) return
    const state = view.state.field(slashMenuState)

    // 计算要删除的范围（触发字符 + 搜索词）
    const cursor = view.state.selection.main.head
    const deleteFrom = state.from
    const deleteTo = cursor > state.from ? cursor : state.from

    // 执行删除触发字符+搜索词
    view.dispatch({
      changes: { from: deleteFrom, to: deleteTo, insert: '' },
      effects: slashMenuAction.of({ id, from: deleteFrom, to: deleteTo }),
    })

    setSlashMenuVisible(false)

    // 执行格式操作
    const { from: newFrom, to: newTo } = view.state.selection.main
    const selectedText = view.state.sliceDoc(newFrom, newTo)

    switch (id) {
      case 'bold': {
        const txt = selectedText || ''
        const insert = `**${txt}**`
        view.dispatch({ changes: { from: newFrom, to: newTo, insert }, selection: { anchor: newFrom + 2, head: newFrom + 2 + txt.length } }); break
      }
      case 'italic': {
        const txt = selectedText || ''
        const insert = `*${txt}*`
        view.dispatch({ changes: { from: newFrom, to: newTo, insert }, selection: { anchor: newFrom + 1, head: newFrom + 1 + txt.length } }); break
      }
      case 'strikethrough': {
        const txt = selectedText || ''
        const insert = `~~${txt}~~`
        view.dispatch({ changes: { from: newFrom, to: newTo, insert }, selection: { anchor: newFrom + 2, head: newFrom + 2 + txt.length } }); break
      }
      case 'inlineCode': {
        const txt = selectedText || ''
        const insert = `\`${txt}\``
        view.dispatch({ changes: { from: newFrom, to: newTo, insert }, selection: { anchor: newFrom + 1, head: newFrom + 1 + txt.length } }); break
      }
      case 'blockquote': view.dispatch({ changes: { from: newFrom, to: newTo, insert: '> ' }, selection: { anchor: newFrom + 2, head: newFrom + 2 } }); break
      case 'orderedList': view.dispatch({ changes: { from: newFrom, to: newTo, insert: '1. ' }, selection: { anchor: newFrom + 3, head: newFrom + 3 } }); break
      case 'unorderedList': view.dispatch({ changes: { from: newFrom, to: newTo, insert: '- ' }, selection: { anchor: newFrom + 2, head: newFrom + 2 } }); break
      case 'taskList': view.dispatch({ changes: { from: newFrom, to: newTo, insert: '- [ ] ' }, selection: { anchor: newFrom + 6, head: newFrom + 6 } }); break
      case 'heading1': view.dispatch({ changes: { from: newFrom, to: newTo, insert: '# ' }, selection: { anchor: newFrom + 2, head: newFrom + 2 } }); break
      case 'heading2': view.dispatch({ changes: { from: newFrom, to: newTo, insert: '## ' }, selection: { anchor: newFrom + 3, head: newFrom + 3 } }); break
      case 'heading3': view.dispatch({ changes: { from: newFrom, to: newTo, insert: '### ' }, selection: { anchor: newFrom + 4, head: newFrom + 4 } }); break
      case 'table': {
        // 只给表格骨架，不预填「列1/列2/列3」等占位内容
        view.dispatch({ changes: { from: newFrom, to: newTo, insert: '|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n' }, selection: { anchor: newFrom + 2, head: newFrom + 2 } }); break
      }
      case 'link': view.dispatch({ changes: { from: newFrom, to: newTo, insert: '[]()' }, selection: { anchor: newFrom + 1, head: newFrom + 1 } }); break
      case 'image': view.dispatch({ changes: { from: newFrom, to: newTo, insert: '![]()' }, selection: { anchor: newFrom + 2, head: newFrom + 2 } }); break
      case 'codeBlock': {
        // 有选中内容：用代码块包裹（而不是替换掉）；无选中：插入空代码块。
        // ⚠️ 包裹时插入串不带首尾换行（会把原文档的换行顶出来 ⇒ 多出空行）。
        if (newTo > newFrom) {
          const txt = selectedText
          view.dispatch({ changes: { from: newFrom, to: newTo, insert: `\`\`\`\n${txt}\n\`\`\`` }, selection: { anchor: newFrom + 4, head: newFrom + 4 + txt.length } })
        } else {
          view.dispatch({ changes: { from: newFrom, to: newTo, insert: '\n```\n\n```\n' }, selection: { anchor: newFrom + 4, head: newFrom + 4 } })
        }
        break
      }
      case 'horizontalRule': {
        const edit = planHorizontalRule(view.state.doc.toString(), newFrom)
        view.dispatch({
          changes: { from: edit.from, to: edit.to, insert: edit.insert },
          selection: { anchor: edit.caret },
          scrollIntoView: true,
        })
        break
      }
      case 'columnBreak': {
        // 插入**分栏区间**（三条 *** = 2 栏的形状），光标落在第一个空档（左栏）。
        // 详见 lib/slides.ts 的 COLUMN_REGION_SNIPPET / COLUMN_REGION_CURSOR。
        const caret = newFrom + COLUMN_REGION_CURSOR
        view.dispatch({ changes: { from: newFrom, to: newTo, insert: COLUMN_REGION_SNIPPET }, selection: { anchor: caret, head: caret } })
        break
      }
      case 'footnote': insertFootnoteAtView(view); break
    }

    view.focus()
  }, [])

  const handleSlashMenuClose = useCallback(() => {
    const view = viewRef.current
    if (view) {
      view.dispatch({ effects: hideSlashMenu.of(undefined) })
    }
    setSlashMenuVisible(false)
  }, [])

  // 预览区划词监听：在 preview 或 split 模式下监听 selectionchange
  // 与源码/实时一致：选区变化时先收起，停手 150ms 后按包围盒中心定位一次
  useEffect(() => {
    if (viewMode !== 'preview' && viewMode !== 'split') return
    const container = previewScrollRef.current
    if (!container) return

    let settleTimer = 0
    let latest: { x: number; y: number; text: string } | null = null

    const hide = () => setSelToolbar((prev) => (prev.visible ? { ...prev, visible: false } : prev))

    const commit = () => {
      settleTimer = 0
      if (!latest) return
      lastShowAtRef.current = Date.now()
      setSelToolbar({ visible: true, x: latest.x, y: latest.y, text: latest.text, from: 0, to: 0, source: 'preview', formats: [] })
    }

    const onSelectionChange = () => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        latest = null
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = 0 }
        hide()
        return
      }
      const range = sel.getRangeAt(0)
      // 检查选区是否在预览容器内
      if (!container.contains(range.commonAncestorContainer)) return
      const text = sel.toString()
      if (text.trim().length < 2) {
        latest = null
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = 0 }
        hide()
        return
      }
      const rect = range.getBoundingClientRect()
      latest = { x: (rect.left + rect.right) / 2, y: rect.top, text }
      hide()
      if (settleTimer) clearTimeout(settleTimer)
      settleTimer = window.setTimeout(commit, 150)
    }

    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      if (settleTimer) clearTimeout(settleTimer)
    }
  }, [viewMode])

  /** 划词助手的「粘贴」：用剪贴板内容替换 CodeMirror 当前选区。 */
  const handleSelectionPaste = useCallback(async () => {
    const clipboard = await readClipboardText()
    const view = viewRef.current
    if (!view) return
    if (clipboard == null) {
      onToast?.(translate(getCurrentLang(), 'editor.selectionPasteFailed'))
      return
    }
    if (!clipboard) return
    const { from, to } = view.state.selection.main
    if (from === to) return
    view.dispatch({
      changes: { from, to, insert: clipboard },
      selection: { anchor: from + clipboard.length },
      scrollIntoView: true,
    })
    view.focus()
    setSelToolbar((prev) => ({ ...prev, visible: false }))
  }, [onToast])

  return (
    <div className="editor-container h-full flex flex-col">
      <div className="flex-1 overflow-hidden flex relative">
        {/* 编辑器面板：永远挂载，用flex比例控制显隐；右侧叠修订卡片 */}
        <div
          className="relative"
          style={{
            flex: viewMode === 'split' ? '1 1 0%' : (viewMode === 'edit' || viewMode === 'live') ? '1 1 100%' : '0 0 0%',
            minWidth: 0,
            minHeight: 0,
            height: '100%',
          }}
        >
          <div ref={editorRef} data-animation={liveAnimationMode} data-cursor={cursorStyle} data-workspace={livePageFrame && viewMode === 'live' ? 'true' : undefined} className="cm-editor-container" style={{ height: '100%', width: '100%', overflow: viewMode === 'preview' ? 'hidden' : 'visible', pointerEvents: viewMode === 'preview' ? 'none' : 'auto' }} />
          <RevisionRail
            view={viewRef.current}
            tick={revisionTick}
            t={t}
          />
        </div>
        {/* 分割线 */}
        {viewMode === 'split' && <div style={{ width: 1, flexShrink: 0, background: 'var(--editor-border)' }} />}
        {/* 斜杠菜单 */}
        {slashMenuVisible && (
          <SlashMenu
            visible={slashMenuVisible}
            coords={slashMenuCoords}
            query={slashMenuQuery}
            onSelect={handleSlashMenuSelect}
            onClose={handleSlashMenuClose}
          />
        )}

        {/* 划词助手浮动工具栏 */}
        <SelectionToolbar
          visible={selToolbar.visible}
          x={selToolbar.x}
          y={selToolbar.y}
          text={selToolbar.text}
          from={selToolbar.from}
          to={selToolbar.to}
          source={selToolbar.source}
          activeFormats={selToolbar.formats}
          onPasteSelected={selToolbar.source === 'editor' ? handleSelectionPaste : undefined}
          onFormat={selToolbar.source === 'editor' ? applySelectionFormat : undefined}
          onAskAI={selToolbar.source === 'editor' ? handleAskAI : undefined}
          onInlineSkill={selToolbar.source === 'editor' ? handleInlineSkill : undefined}
        />

        {/* 文档内 AI：对选中内容改写 / 插入 */}
        {inlineAI && (
          <InlineAIPanel
            anchor={{ x: inlineAI.x, y: inlineAI.y, boundLeft: inlineAI.boundLeft, boundRight: inlineAI.boundRight }}
            mode={inlineAI.mode}
            originalText={inlineAI.text}
            documentText={content}
            selectionOffset={inlineAI.from}
            skillName={inlineAI.skillName}
            skillPrompt={inlineAI.skillPrompt}
            initialInstruction={inlineAI.initialInstruction}
            autoRun={inlineAI.autoRun}
            onApply={applyInlineAI}
            docKey={docKey}
            onApplyHistory={applyInlineAIHistory}
            onDiff={handleInlineDiff}
            onClose={closeInlineAI}
          />
        )}

        {/* 预览面板：永远挂载 */}
        <div ref={previewScrollRef} style={{ flex: viewMode === 'split' ? '1 1 0%' : viewMode === 'preview' ? '1 1 100%' : '0 0 0%', minHeight: 0, overflow: 'auto', pointerEvents: (viewMode === 'edit' || viewMode === 'live') ? 'none' : 'auto' }}>
          <PreviewPane content={content} active={viewMode === 'preview' || viewMode === 'split'} currentTheme={currentTheme} onContentChange={onChange} enabledPlugins={enabledPlugins} pluginConfigs={pluginConfigs} onToast={onToast} themeRevision={themeRevision} />
        </div>

        {/* 正文列宽度拖拽手柄：默认隐藏，鼠标移到正文列边缘才渐显（见组件内注释）。
            并排（split）时两列各有各的居中列，一个手柄对不齐两处，故隐藏。 */}
        <ContentWidthHandles
          visible={viewMode !== 'split'}
          mode={viewMode}
          getContentEl={() => {
            // 源码/实时走 CodeMirror 的 .cm-content；预览走 PreviewPane 的 .editor-content。
            // 两者都常驻挂载（另一半只是 flex 0 隐藏），所以必须按当前模式挑，不能简单 querySelector。
            const host = viewMode === 'preview' ? previewScrollRef.current : editorRef.current
            return host?.querySelector<HTMLElement>(
              viewMode === 'preview' ? '.editor-content' : '.cm-content'
            ) ?? null
          }}
          getScrollEl={() => {
            // 手柄要避开的滚动条长在谁身上：源码/实时是 .cm-scroller（overflow:auto 的就是它）；
            // 预览面板自己就是滚动容器（previewScrollRef 的 div 是 overflow:auto）。
            if (viewMode === 'preview') return previewScrollRef.current
            return editorRef.current?.querySelector<HTMLElement>('.cm-scroller') ?? null
          }}
        />
      </div>

      {isSearchOpen && (
        <div className="flex items-center gap-2 px-4 py-2 bg-[var(--editor-surface)] border-t border-[var(--editor-border)]">
          <div className="flex items-center gap-2 flex-1">
            <Search size={14} className="text-[var(--sidebar-text)]" />
            <input
              ref={searchInputRef}
              type="text"
              placeholder={t('editor.searchPlaceholder')}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSearch()
                if (e.key === 'Escape') {
                  onSearchToggle?.()
                  setSearchTerm('')
                  setReplaceTerm('')
                }
              }}
              className="flex-1 px-2 py-1 bg-[var(--editor-bg)] border border-[var(--editor-border)] rounded text-sm text-[var(--editor-text)] outline-none focus:border-[var(--editor-accent)]"
            />
          </div>
          
          <button
            onClick={() => setIsReplaceOpen(!isReplaceOpen)}
            className={`p-1 rounded hover:bg-[var(--editor-hover)] ${isReplaceOpen ? 'bg-[var(--editor-hover)]' : ''}`}
            title={t('editor.replace')}
          >
            <ReplaceIcon size={14} />
          </button>
          
          <button onClick={handleSearchPrev} className="p-1 rounded hover:bg-[var(--editor-hover)]" title={t('editor.prev')}>
            <ChevronUp size={14} />
          </button>
          <button onClick={handleSearchNext} className="p-1 rounded hover:bg-[var(--editor-hover)]" title={t('editor.next')}>
            <ChevronDown size={14} />
          </button>
          <span className="text-xs text-[var(--sidebar-text)] tabular-nums min-w-[3em] text-center">
            {searchMatches > 0 ? `${searchIndex + 1}/${searchMatches}` : searchTerm ? '0/0' : ''}
          </span>
          
          <button
            onClick={() => {
              onSearchToggle?.()
              setSearchTerm('')
              setReplaceTerm('')
            }}
            className="p-1 rounded hover:bg-[var(--editor-hover)]"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {isSearchOpen && isReplaceOpen && (
        <div className="flex items-center gap-2 px-4 py-2 bg-[var(--editor-surface)] border-t border-[var(--editor-border)]">
          <div className="flex items-center gap-2 flex-1">
            <Search size={14} className="text-[var(--sidebar-text)] opacity-0" />
            <input
              type="text"
              placeholder={t('editor.replacePlaceholder')}
              value={replaceTerm}
              onChange={(e) => setReplaceTerm(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleReplace()
                if (e.key === 'Escape') {
                  setIsReplaceOpen(false)
                  setReplaceTerm('')
                }
              }}
              className="flex-1 px-2 py-1 bg-[var(--editor-bg)] border border-[var(--editor-border)] rounded text-sm text-[var(--editor-text)] outline-none focus:border-[var(--editor-accent)]"
            />
          </div>
          
          <button
            onClick={handleReplace}
            className="px-3 py-1 text-sm bg-[var(--editor-surface)] border border-[var(--editor-border)] rounded hover:bg-[var(--editor-hover)]"
          >
            {t('editor.replaceOne')}
          </button>
          
          <button
            onClick={handleReplaceAll}
            className="px-3 py-1 text-sm bg-[var(--editor-surface)] border border-[var(--editor-border)] rounded hover:bg-[var(--editor-hover)]"
          >
            {t('editor.replaceAll')}
          </button>
        </div>
      )}
    </div>
  )
})

export default Editor
