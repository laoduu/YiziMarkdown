import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense } from 'react'
import Toolbar from './components/Toolbar'
import Sidebar from './components/Sidebar'
import Editor, { EditorRef } from './components/Editor'
import StatusBar from './components/StatusBar'
import TabBar from './components/TabBar'
import HomePage from './components/HomePage'
import type { DocxExportOptions } from './components/DocxExportDialog'
import type { HtmlExportOptions } from './components/HtmlExportDialog'
import type { PluginExportSource } from './components/PluginExportDialog'
import ZenScrollIndicator from './components/ZenScrollIndicator'
import ZenIcon from './components/ZenIcon'
import { PanelLeftClose, PanelLeft, Loader2 } from 'lucide-react'
import { invokeTauri, invokeTauriOrThrow } from './lib/tauri'
import {
  zenAllowedForViewMode, zenEdgeRegionAt, pointInRect, shouldExitZenOnEscape,
  easeInOutCubic, ZEN_TIMING, zenEnterTotalMs, zenExitTotalMs,
  type ZenRegion, type ZenRect,
} from './lib/zenMode'
import { openRemote, save as saveToCloud, notifyRemoteDirChanged, hasCredentials, statRemote, readConditional, lookupCache } from './lib/webdav'
import { runCloudCacheSync } from './lib/webdavSync'
import { compareContent, byteLength, formatByteCount, parseServerTime, formatSavedAt, type RemoteVersionPrompt } from './lib/remoteVersion'
import { parentPath, joinPath, baseName, canonicalRemotePath } from './lib/remotePath'
import { saveActiveTab, markConflictResolved, dirOf } from './lib/saveRouter'
import { adoptStagedAssets, cleanupPastedAssets, saveFileWithAssets, stagePendingAssets, type StagedAssets } from './lib/docAssets'
import Dialog from './components/Dialog'
import { useSettingsStore, UI_TEXT_SCALE_BASE, UI_TEXT_SCALE_DEFAULT } from './stores/settingsStore'
import { placeDocumentFromView } from './agent/tools/document.ts'
import type { AgentWorkspace, OpenDocumentInfo, WriteDocumentResult, CreateDocumentResult, WritePosition } from './agent/tools/workspace.ts'
import { endInsertionPrefix } from './agent/writeSink.ts'
import { sessionDocKey } from './agent/sessions.ts'
import { useUpdateStore } from './stores/updateStore'
import { loadKeybindings, resolveAction, getKeybindingsMap, formatKey, SHORTCUT_ACTIONS } from './lib/keybindings'
import { useEditorStore, editorStorage, type FileTab } from './stores/editorStore'
import {
  onEditorStorageWarning, getLastEditorStorageWarning, resetEditorStorageWarning,
  WEBVIEW2_QUOTA_CHARS,
  type EditorStorageWarning, type EditorStorageUsage, type CleanupResult,
} from './lib/editorStorage'
import { loadPlugin, unloadPlugin, getEnabledExporters, getStartupPluginIds } from './plugins/registry'
import { ensureCoreRenderers } from './renderers/index'
import { useI18n, translate, getCurrentLang, type Language } from './i18n'
import { refreshThemeCursorVars } from './lib/themeCursor'
import { prepareThemeStyles, commitThemeStyles } from './lib/themeLoader'
import { enterFullscreen, prewarmFullscreenPlatform } from './lib/fullscreen'
import { installThemeColorMixFallback, refreshThemeColorMixFallback } from './lib/themeColorMix'
import { deriveDocumentTitle } from './lib/docTitle'
import {
  presentationProgressKey, loadPresentationProgress, savePresentationProgress,
  clearPresentationProgress, hasResumableProgress, clampPresentationProgress,
} from './lib/presentationProgress'
import { listPresentationScreens, isPresentationWindowOpen, openPresentationWindow } from './lib/presentationWindow'
import { pickDefaultScreenId, type PresentationScreen } from './lib/presentationScreen'
import { parseDeck } from './lib/slideDeck'
import { splitFrontMatter } from './lib/frontMatter'
import { deriveExportBaseName } from './lib/exportName'

import { ContextMenuHost } from './components/ContextMenu'
import UpdateNotice from './components/UpdateNotice'
import { windowOps } from './lib/windowOps'
import { useWindowStateStore } from './stores/windowStateStore'
import { buildDocxPalette } from './lib/docxPalette'
import { collectCodeHighlights } from './lib/docxCodeHighlight'
import { prepareMarkdownForDocx, DOCX_TOC_MARKER } from './lib/docxPrepare'
import { buildDocxLayout } from './lib/docxLayout'
import { renderMermaidSvgForExport, renderMermaidSvgForHtml } from './renderers/mermaid'
import { readThemePalette, type ThemePalette } from './lib/themePalette'

import { parseEpub, EpubOpenError, type EpubBookSource } from './lib/epubReader'
import { isEpubPath } from './lib/epubPath'
// 导出 PDF 用的内联样式（globals.css 已包含 Tailwind prose / 编辑器排版；KaTeX 样式保证公式还原）
import globalsCss from './styles/globals.css?inline'
import exportTocCss from './styles/export-toc.css?inline'
import exportReaderCss from './styles/export-reader.css?inline'
import katexCss from 'katex/dist/katex.min.css?inline'

type OpenDialogResult = {
  name: string
  content: string
  filePath?: string
  /** 浏览器开发模式无法拿到真实路径，直接把 EPUB 字节带回来 */
  epubBytes?: Uint8Array
}

/**
 * 本地副本的最后保存时间（Unix 毫秒）。
 *
 * 云端文档的 `filePath` 指向缓存镜像：镜像在「保存到云端 / 下载打开」时写入，
 * 因此文件修改时间就是这份内容最后一次落到本机的时间。
 * 读不到（文件被清掉、浏览器环境）时返回 null，界面显示占位符。
 */
const readLocalSavedAt = async (filePath: string | null | undefined): Promise<number | null> => {
  if (!filePath) return null
  try {
    const meta = await invokeTauri<{ size: number; modified: number }>('get_file_meta', { path: filePath })
    const ms = Number(meta?.modified)
    return Number.isFinite(ms) && ms > 0 ? ms : null
  } catch {
    return null
  }
}

// 打开文件对话框 - Tauri 环境用 Rust 命令，浏览器降级用 HTML input
const openFileDialog = async (): Promise<OpenDialogResult | null> => {
  const tauri = (window as any).__TAURI_INTERNALS__
  if (tauri && typeof tauri.invoke === 'function') {
    try {
      const result = await tauri.invoke('pick_and_read_file')
      if (result && result.path) {
        const filePath = result.path
        const name = filePath.split('\\').pop() || filePath
        if (isEpubPath(filePath)) return { name, content: '', filePath }
        return { name, content: result.content || '', filePath }
      }
    } catch (e) {
      console.warn('Tauri file dialog failed, falling back:', e)
    }
  }

  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.md,.markdown,.mdown,.mkd,.mkdn,.mdwn,.txt,.epub'
    input.style.display = 'none'

    input.onchange = (e) => {
      const target = e.target as HTMLInputElement
      if (target.files && target.files.length > 0) {
        const file = target.files[0]
        const reader = new FileReader()
        reader.onload = (event) => {
          if (isEpubPath(file.name)) {
            const buffer = event.target?.result as ArrayBuffer | null
            resolve({
              name: file.name,
              content: '',
              epubBytes: buffer ? new Uint8Array(buffer) : undefined,
            })
            return
          }
          const content = event.target?.result as string
          resolve({ name: file.name, content: content || '' })
        }
        reader.onerror = () => resolve(null)
        if (isEpubPath(file.name)) reader.readAsArrayBuffer(file)
        else reader.readAsText(file)
      } else {
        resolve(null)
      }
      document.body.removeChild(input)
    }

    input.oncancel = () => {
      resolve(null)
      document.body.removeChild(input)
    }

    document.body.appendChild(input)
    input.click()
  })
}

/** Rust 侧 read_binary_file 返回 base64；这里解成 JSZip 需要的字节 */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s+/g, ''))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/** 从磁盘恢复正文的超时上限：网络盘 / 已拔出的移动盘可能长时间不返回，不能让它一直卡住界面 */
const RESTORE_TIMEOUT_MS = 10000
const withTimeout = <T,>(p: Promise<T | null>, ms: number): Promise<T | null> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      () => { clearTimeout(timer); resolve(null) }
    )
  })

/** 启动后多久去问一次更新：错开启动流程（恢复标签页、加载主题、插件），别抢 WebView 的启动时间 */
const STARTUP_UPDATE_DELAY_MS = 3000

/** EPUB 阅读会话：不进编辑器标签页，退出即释放图片 blob URL */
interface EpubSession {
  filePath: string | null
  title: string
  book: EpubBookSource
  /** 阅读前是普通窗口；退出时还原为普通窗口 */
  restoreUnmaximize: boolean
}


/** 禅模式收折清单：每块朝最近的屏幕边收起（clip + 轻微位移；两者都不参与布局） */
const ZEN_FOLD_ITEMS: Array<{
  region: ZenRegion
  selectors: string[]
  kind: 'left' | 'right' | 'up' | 'down'
  enterDelay: number
  exitDelay: number
}> = [
  { region: 'left',   selectors: ['.sidebar'],       kind: 'left',  enterDelay: ZEN_TIMING.enterPanelDelay,   exitDelay: ZEN_TIMING.exitPanelDelay },
  { region: 'right',  selectors: ['.ai-chat-panel'], kind: 'right', enterDelay: ZEN_TIMING.enterPanelDelay,   exitDelay: ZEN_TIMING.exitPanelDelay },
  { region: 'top',    selectors: ['.toolbar'],       kind: 'up',    enterDelay: ZEN_TIMING.enterToolbarDelay, exitDelay: ZEN_TIMING.exitToolbarDelay },
  { region: 'top',    selectors: ['.tab-bar'],       kind: 'up',    enterDelay: ZEN_TIMING.enterTabbarDelay,  exitDelay: ZEN_TIMING.exitTabbarDelay },
  { region: 'bottom', selectors: ['.statusbar'],     kind: 'down',  enterDelay: ZEN_TIMING.enterStatusDelay,  exitDelay: ZEN_TIMING.exitStatusDelay },
]

/** 收折的视觉位移：竖向块滑向屏幕外 10px，横向块 18px（transform 不影响布局） */
const foldShiftOf = (kind: 'left' | 'right' | 'up' | 'down', p: number): string =>
  kind === 'left' ? `translateX(${-ZEN_TIMING.foldShift * p}px)`
  : kind === 'right' ? `translateX(${ZEN_TIMING.foldShift * p}px)`
  : kind === 'up' ? `translateY(${-10 * p}px)`
  : `translateY(${10 * p}px)`

const foldClipOf = (kind: 'left' | 'right' | 'up' | 'down', p: number): string =>
  kind === 'left' ? `inset(0 ${p * 100}% 0 0)`
  : kind === 'right' ? `inset(0 0 0 ${p * 100}%)`
  : kind === 'up' ? `inset(0 0 ${p * 100}% 0)`
  : `inset(${p * 100}% 0 0 0)`

/**
 * rAF 逐帧驱动某元素收折：p=0 完全展开，p=1 完全收起。
 * 不用 CSS transition：WebKitGTK 对 clip-path transition 有**合成错位** bug
 * （实测图层被画到屏幕底部）；逐帧写内联样式走普通重绘，且时序完全可控。
 * 返回取消函数；中途取消时进度保留，下一次从当前视觉位置继续。
 */
function animateFoldTo(
  el: HTMLElement,
  kind: 'left' | 'right' | 'up' | 'down',
  target: number,
  duration: number,
  delay: number,
  progress: Map<HTMLElement, number>,
  onDone?: () => void,
): () => void {
  const apply = (p: number) => {
    // p=0 时写 none 而不是 0 值：`transform: translateY(0)` 仍然会创建包含块，
    // 让工具栏/侧栏里那些 fixed 定位的菜单算错坐标（唤回后点菜单会飘）。
    if (p <= 0.001) {
      el.style.clipPath = 'none'
      el.style.transform = 'none'
    } else {
      el.style.clipPath = foldClipOf(kind, p)
      el.style.transform = foldShiftOf(kind, p)
    }
    progress.set(el, p)
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  let raf = 0
  let cancelled = false
  const start = () => {
    if (cancelled) return
    const from = progress.get(el) ?? 0
    if (duration <= 0 || Math.abs(target - from) < 0.002) {
      apply(target)
      onDone?.()
      return
    }
    const started = performance.now()
    const tick = (now: number) => {
      if (cancelled) return
      const t = Math.min(1, Math.max(0, (now - started) / duration))
      apply(from + (target - from) * easeInOutCubic(t))
      if (t < 1) raf = requestAnimationFrame(tick)
      else onDone?.()
    }
    raf = requestAnimationFrame(tick)
  }
  if (delay > 0) timer = setTimeout(start, delay)
  else start()
  return () => {
    cancelled = true
    if (timer) clearTimeout(timer)
    cancelAnimationFrame(raf)
  }
}

// 首屏用不到的弹窗 / 全屏视图按需加载：主包只保留编辑器外壳，
// 设置、演示、阅读器、导出弹窗和 AI 面板在打开时才加载对应 chunk。
const SettingsModal = lazy(() => import('./components/SettingsModal'))
const Slideshow = lazy(() => import('./components/Slideshow'))
const Reader = lazy(() => import('./components/Reader'))
const PptxExportDialog = lazy(() => import('./components/PptxExportDialog'))
const DocxExportDialog = lazy(() => import('./components/DocxExportDialog'))
const HtmlExportDialog = lazy(() => import('./components/HtmlExportDialog'))
const ExportResultDialog = lazy(() => import('./components/ExportResultDialog'))
const PluginExportDialog = lazy(() => import('./components/PluginExportDialog'))
const AIChatPanel = lazy(() => import('./components/AIChatPanel'))
const CloudSaveDialog = lazy(() => import('./components/CloudSaveDialog'))

/** 全屏视图懒加载时的底色，避免先闪一下主界面。 */
const fullScreenFallback = (
  <div className="fixed inset-0 z-[9998] bg-[var(--editor-bg)]" aria-hidden="true" />
)

function App() {
  const { t } = useI18n()
  const { currentTheme, isDark, fontFamily, previewFontFamily, fontSize, lineHeight, previewFontSize, previewLineHeight, contentMaxWidth, uiTextScale, codeBlockWrap, codeBlockLineNumbers, tocFrame, enabledPlugins, pluginConfigs, setField, aiPanelOpen, updateSettings, userThemeEnabled, userThemeName, customCssBase, slideColStyle, slideColAlign, cursorStyle } = useSettingsStore()
  const {
    activeTabId, currentTab,
    openFile, openRemoteFile, openNewFile, closeTab, switchTab,
    updateContent, markTabSaved, updateTabName, updateTabFilePath,
  } = useEditorStore()
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [cursorPosition, setCursorPosition] = useState({ line: 1, column: 1 })
  const [isSearchOpen, setIsSearchOpen] = useState(false)
  const [isSettingsOpen, setIsSettingsOpen] = useState(false)
  const [settingsDefaultTab, setSettingsDefaultTab] = useState<string | undefined>(undefined)
  const [toast, setToast] = useState<{ message: string; visible: boolean }>({ message: '', visible: false })
  /** 本地缓存持久化降级 / 写入失败的说明（常驻状态栏，不随时间消失） */
  const [storageWarning, setStorageWarning] = useState<string | null>(null)
  const [showShortcutsPanel, setShowShortcutsPanel] = useState(false)
  const [isSlideshow, setIsSlideshow] = useState(false)
  const [isReader, setIsReader] = useState(false)
  /** 禅模式：所有界面构件原地淡出，只留正文（F9 开关；会话级，不持久化） */
  const [zenMode, setZenMode] = useState(false)
  /** 指针静止后隐藏（禅模式下才为 true），任何输入都会立刻恢复 */
  const [zenIdle, setZenIdle] = useState(false)
  /** 边缘唤回：鼠标贴住哪条边，哪个区域就原地淡回来（'top' | 'left' | 'right' | 'bottom'） */
  const [zenAwake, setZenAwake] = useState<ZenRegion | null>(null)
  /** 禅模式锚点按钮的位置（进入时按工具栏里 #zen-anchor 实测，窗口 resize 时重新量） */
  const [zenAnchor, setZenAnchor] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  /** 进出场的淡光晕：每次切换换一个 key，重播一次动画 */
  const [zenHaloKey, setZenHaloKey] = useState(0)
  /** 鼠标动 → 滚动条显形；静止 1.4s 再隐去 */
  const [zenScrollVisible, setZenScrollVisible] = useState(false)
  /**
   * 进出场动画进行中（进入 ~1.14s / 退出 ~1.16s）。自绘滚动条在这段时间完全不出现。
   *
   * 为什么不再"临时隐藏原生滚动条"：WebKitGTK 把滚动条拇指改成透明后，撤销样式也不会
   * 恢复绘制（实测 resize 都没用）。所以原生**纵向**滚动条改为永久由自绘细条接管
   * （见 globals.css 的 :vertical 规则）。
   */
  const [zenTransitioning, setZenTransitioning] = useState(false)
  const zenModeRef = useRef(false)
  /** 首次挂载不进入"过渡抑制"（否则启动后的 1.2s 里滚动条不可用） */
  const zenFirstRunRef = useRef(true)
  const appShellRef = useRef<HTMLDivElement>(null)
  /** 当前唤回区（ref 供 pointermove 闭包读取，避免每帧 setState 依赖） */
  const zenAwakeRef = useRef<ZenRegion | null>(null)
  const zenSleepRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 首次进入的退出提示只给一次（本次运行内） */
  const zenHintShownRef = useRef(false)
  /** EPUB 阅读会话（独立于标签页；打开 EPUB 时直接全屏阅读） */
  const [epubSession, setEpubSession] = useState<EpubSession | null>(null)
  const epubSessionRef = useRef<EpubSession | null>(null)
  /** 主题 CSS 异步注入完成版本：预览/实时要等它之后再渲染 Mermaid */
  const [themeCssRevision, setThemeCssRevision] = useState(0)
  /** PPTX 导出弹窗：工具栏与演示 HUD 共用。
   *  theme/dark 由**入口**决定 —— HUD 里可能临时切过主题，导出必须与眼前看到的一致。 */
  const [pptxDialog, setPptxDialog] = useState<{
    theme: string
    dark: boolean
    /** HUD 入口才有：0-based 当前页，用于「只导当前页」 */
    currentSlide?: number
  } | null>(null)
  /** 插件导出面板（EPUB 等）：由已启用插件的能力菜单触发 */
  const [pluginExportDialog, setPluginExportDialog] = useState<{ pluginId: string; format: string } | null>(null)
  /** DOCX 导出弹窗：先选「主题色 / 跟随预览」，确认后再走保存对话框 */
  const [docxDialogOpen, setDocxDialogOpen] = useState(false)
  /** HTML 导出弹窗：先选「标准 / 兼容」，确认后再走保存对话框 */
  const [htmlDialogOpen, setHtmlDialogOpen] = useState(false)
  const [exportResultPath, setExportResultPath] = useState<string | null>(null)
  /** 从工具栏「先看演示效果 / 告警跳页」启动演示时的首屏页码（0-based） */
  const [slideshowStart, setSlideshowStart] = useState<number | undefined>(undefined)
  /** 续播时该页已展开的片段数（与 slideshowStart 配套） */
  const [slideshowFragStart, setSlideshowFragStart] = useState(0)
  /** 进入演示时发现可续播进度：先问「继续 / 从头」，避免讲一半的课被迫重讲 */
  const [resumePresentation, setResumePresentation] = useState<{
    key: string
    index: number
    fragment: number
    total: number
    /** 续播目标屏幕；null = 主窗口内演示 */
    screen: PresentationScreen | null
  } | null>(null)
  /** 多屏演示：选择在哪块屏幕播放（值为 null 时弹窗关闭） */
  const [screenPicker, setScreenPicker] = useState<{
    screens: PresentationScreen[]
    selectedId: string | null
  } | null>(null)
  /** 演示已打开时外部请求翻页：token 递增，保证同一页连续点两次也各跳一次 */
  const [slideJump, setSlideJump] = useState<{ index: number; token: number } | undefined>(undefined)
  const slideJumpTokenRef = useRef(0)
  const [currentFolder, setCurrentFolder] = useState<string | null>(null)
  /** 远程冲突待用户决策 */
  const [conflict, setConflict] = useState<{ tabId: string; name: string; remotePath: string } | null>(null)
  /** 打开已缓存云端文档时发现云端有新版本：由用户决定用哪一份，绝不静默覆盖 */
  const [remoteVersion, setRemoteVersion] = useState<RemoteVersionPrompt | null>(null)
  const remoteVersionOpenRef = useRef(false)
  /** 每个 tab 上次版本校验时间（毫秒），避免切换标签时频繁请求 */
  const remoteCheckAtRef = useRef<Map<string, number>>(new Map())
  const remoteCheckBusyRef = useRef<Set<string>>(new Set())
  /** 用户选择「取消」的版本标识：同一版本在当前会话内不再重复弹窗 */
  const remoteDismissedRef = useRef<Set<string>>(new Set())
  /** 另存到云端的路径输入 */
  const [cloudSave, setCloudSave] = useState<{ tabId: string; path: string } | null>(null)
  const [cloudSaveBusy, setCloudSaveBusy] = useState(false)
  const [cloudSaveError, setCloudSaveError] = useState<string | null>(null)
  /** AI 面板首次打开后再保持挂载：关闭时只隐藏，避免丢失当前对话。 */
  const [aiPanelMounted, setAiPanelMounted] = useState(aiPanelOpen)
  /** 设置面板同理：首次打开后保持挂载，关掉再开时保留自定义 CSS 等未提交草稿。 */
  const [settingsMounted, setSettingsMounted] = useState(isSettingsOpen)
  const editorRef = useRef<EditorRef>(null)

  useEffect(() => {
    if (aiPanelOpen) setAiPanelMounted(true)
  }, [aiPanelOpen])

  useEffect(() => {
    if (isSettingsOpen) setSettingsMounted(true)
  }, [isSettingsOpen])

  // 首屏渲染完成后再空闲预取设置与 AI 面板，第一次打开时不用等 chunk。
  useEffect(() => {
    let cancelled = false
    const preload = () => {
      if (cancelled) return
      void import('./components/SettingsModal')
      void import('./components/AIChatPanel')
    }
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    if (typeof w.requestIdleCallback === 'function') {
      const id = w.requestIdleCallback(preload, { timeout: 3000 })
      return () => { cancelled = true; w.cancelIdleCallback?.(id) }
    }
    const timer = setTimeout(preload, 2500)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [])
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 启动后只对当前 WebDAV 地址/根目录跑一次缓存同步（手动同步不受此限制）
  const cloudSyncOnceRef = useRef<string | null>(null)
  useEffect(() => {
    const { webdavBaseUrl, webdavRootPath } = useSettingsStore.getState()
    if (!webdavBaseUrl) return
    const key = `${webdavBaseUrl}|${webdavRootPath}`
    if (cloudSyncOnceRef.current === key) return
    cloudSyncOnceRef.current = key
    const timer = setTimeout(() => {
      hasCredentials()
        .then((ok) => {
          if (ok) return runCloudCacheSync(webdavBaseUrl, webdavRootPath)
        })
        .catch((e) => console.error('[webdav] startup cache sync failed:', e))
    }, 4000)
    return () => clearTimeout(timer)
  }, [])
  const startupDone = useRef(false)
  const prevPluginsRef = useRef<string[]>([])
  const pluginsReadyRef = useRef(false)

  // ===== 在线更新 =====
  // 状态栏那一行提示的数据源；`updateBusy` 同时用于停掉自动保存（见自动保存的 effect，
  // 它必须在这里声明：自动保存的依赖数组里要用到）
  // 只在 `available` 时给版本号 ⇒ 用户「跳过此版本」后状态栏不再提示（那正是跳过的意思），
  // 开始下载/安装后也收回提示，交给「版本与更新」里的卡片
  const updateAvailableVersion = useUpdateStore((s) =>
    s.status === 'available' ? (s.update?.version ?? null) : null
  )
  const updateStatus = useUpdateStore((s) => s.status)
  const updateBusy = updateStatus === 'downloading' || updateStatus === 'installed'

  // 动态加载主题 CSS（含「自定义主题」= 基底主题 + user.css）。
  // 注入逻辑统一在 lib/themeLoader.ts —— 保存自定义 CSS 的路径复用同一函数；
  // 历史上两条路径各写一份，保存那条漏了提权 ⇒ 改了 CSS 保存后毫无反应、必须重启。
  //
  // 顺序很重要：先**异步读好**新主题 CSS（此时旧主题仍完整生效），再在同一个同步块里
  // 写 <style> + 换 <html> 的 theme-* 类。之前 class 与样式各自独立更新，读盘期间
  // 新 class 匹配不到任何主题 ⇒ 先回落到 globals 默认配色，再过渡到新主题，
  // 视觉上就是「中间闪了一下别的主题」。
  useEffect(() => {
    let cancelled = false
    prepareThemeStyles(currentTheme, customCssBase)
      .then((prepared) => {
        if (cancelled) return
        commitThemeStyles(prepared)
        setThemeCssRevision((v) => v + 1)
      })
      .catch(() => {
        if (!cancelled) setThemeCssRevision((v) => v + 1)
      })
    return () => { cancelled = true }
  }, [currentTheme, customCssBase])

  // themeLoader 在主题/用户 CSS 落位后会派发事件：预览/实时等按 computed 取色的模块据此重渲染。
  useEffect(() => {
    const onThemeReady = () => setThemeCssRevision((v) => v + 1)
    window.addEventListener('yizi-theme-css-ready', onThemeReady)
    return () => window.removeEventListener('yizi-theme-css-ready', onThemeReady)
  }, [])

  // 应用字体/排版设置到 CSS 变量
  useEffect(() => {
    // 字体分三个独立角色，别互相越权（详见 globals.css 的说明）：
    //   --font-editor  ←「编辑器字体」：只作用于源码模式的可编辑内容
    //   --font-preview ←「预览字体」：只作用于预览 / 实时 / 演示模式的内容
    //   --font-ui      软件界面字体，**不由这里写入** —— 内容字体设置不该改到界面文案
    // 另外**不要**写 --font-mono：它的语义是"等宽编程字体"（globals.css 注释与各主题
    // 都按此声明），写进比例字体（默认 MiSans）会让代码块与等宽输入框全部错位。
    if (fontFamily) document.documentElement.style.setProperty('--font-editor', fontFamily)
    if (previewFontFamily) document.documentElement.style.setProperty('--font-preview', previewFontFamily)
    if (fontSize) document.documentElement.style.setProperty('--font-size-base', `${fontSize}px`)
    if (lineHeight) document.documentElement.style.setProperty('--line-height', String(lineHeight))
    if (previewFontSize) document.documentElement.style.setProperty('--preview-font-size', `${previewFontSize}px`)
    if (previewLineHeight) document.documentElement.style.setProperty('--preview-line-height', String(previewLineHeight))
    // 正文列最大宽度：源码(.cm-content) / 实时 / 预览(.editor-content) 共用这一个变量。
    // 只写"上限"，窗口更窄时各面板仍按 flex 自适应收窄，所以这里不需要关心窗口尺寸。
    if (contentMaxWidth) document.documentElement.style.setProperty('--content-max-width', `${contentMaxWidth}px`)
  }, [fontFamily, previewFontFamily, fontSize, lineHeight, previewFontSize, previewLineHeight, contentMaxWidth])

  // 界面字号：只影响 UI 的 rem 字号/图标，不改变面板尺寸和文档内容。
  // 字号变化后触发 resize，让 CodeMirror / 阅读布局重新测量。
  useEffect(() => {
    document.documentElement.style.setProperty(
      '--ui-text-scale',
      String((uiTextScale || UI_TEXT_SCALE_DEFAULT) * UI_TEXT_SCALE_BASE),
    )
    const id = requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
    return () => cancelAnimationFrame(id)
  }, [uiTextScale])

  // 代码块自动换行：全局 class 让预览 / 实时 / 阅读模式共用同一持久化偏好
  useEffect(() => {
    document.documentElement.classList.toggle('code-block-wrap', codeBlockWrap)
  }, [codeBlockWrap])

  // 代码块行号：与换行一样用全局 class，预览 / 实时 / 导出共用同一偏好
  useEffect(() => {
    document.documentElement.classList.toggle('code-block-line-numbers', codeBlockLineNumbers)
  }, [codeBlockLineNumbers])

  // 目录边框/背景开关：同一份持久化偏好驱动预览与实时模式的右上角按钮。
  // 只在关闭时加 toc-frame-off —— 导出 / 阅读模式没有 App 外壳，默认按主题令牌显示。
  useEffect(() => {
    document.documentElement.classList.toggle('toc-frame-off', !tocFrame)
  }, [tocFrame])

  // 文件关联自愈：用户开过「默认编辑器 / 默认阅读器」时，每次升级到新版本重放一次注册。
  //
  // 为什么需要：系统里的关联并不总是跨版本稳定 —— AppImage 换文件名后 desktop 条目 ID 变、
  // 便携版换目录后注册表里的 exe 路径失效、安装器也可能重写关联。判断依据是版本号
  // （assocAppliedVersion），只在「换过版本」时动作一次，不会每次都抢系统默认。
  useEffect(() => {
    const { assocMarkdown, assocEpub, assocAppliedVersion, updateSettings } = useSettingsStore.getState()
    if (!assocMarkdown && !assocEpub) return
    let alive = true
    ;(async () => {
      const version = await invokeTauri<string>('get_app_version')
      if (!alive || !version || version === assocAppliedVersion) return
      try {
        if (assocMarkdown) await invokeTauriOrThrow<boolean>('associate_md_files')
        if (assocEpub) await invokeTauriOrThrow<boolean>('associate_epub_files')
        updateSettings({ assocAppliedVersion: version })
      } catch (e) {
        // 失败（例如 Linux 上还没安装 desktop 条目）留到下次启动再试，不打扰用户
        console.warn('[file-assoc] re-apply failed:', e)
      }
    })()
    return () => { alive = false }
  }, [])

  // 自动保存（仅已保存过的文件）
  const activeTab = useEditorStore(s => s.tabs.find(t => t.id === s.activeTabId) ?? null)
  /**
   * 正文还没从磁盘恢复回来的活动标签页（只有「本地缓存配额降级」后才会出现）。
   * 此刻内存里的内容是占位空串，所以恢复完成前**不能挂编辑器、也不能保存**。
   */
  const activePending = useEditorStore(s => s.pendingContentLoads.find(p => p.id === s.activeTabId) ?? null)
  useEffect(() => {
    if (!activeTab || !activeTab.filePath || activeTab.isSaved) return
    // 正文待恢复时禁止自动保存：内容还是占位空串，写下去就是把文件清空
    if (activePending) return
    // 下载 / 安装更新期间不自动保存：安装器要替换磁盘上的程序文件，别和它抢时间。
    // 正文是**每次按键**就落 localStorage 的（见 lib/editorStorage.ts），停掉自动保存不会丢内容；
    // 手动 Ctrl+S 照常（那是明确意图，不该被拦住）。依赖里带上它 ⇒ 状态一变就清掉待执行的定时器，
    // 也就是「安装前清掉 autoSaveTimerRef」这条要求。
    if (updateBusy) return
    
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
    
    const { autoSave, autoSaveInterval } = useSettingsStore.getState()
    if (!autoSave) return
    
    autoSaveTimerRef.current = setTimeout(async () => {
      const tab = useEditorStore.getState().currentTab()
      if (!tab?.filePath) return
      // 注意：不能用组件作用域的 t()（每次渲染都会重建，加进依赖会让防抖永不触发），
      // 这里用模块级 translate + 当前语言，闭包稳定。
      const tr = (key: string, params?: Record<string, string | number>) =>
        translate(getCurrentLang(), key, params)
      const result = await saveActiveTab(tab, { auto: true })
      if (result.ok) {
        if (result.content) editorRef.current?.replaceContent(result.content)
        if (result.imagesFailed > 0) showToast(tr('cloud.imagesFailed', { count: result.imagesFailed }))
      } else if (result.conflict) {
        // 自动保存遇冲突不弹窗打断输入，提示用户手动保存以决策
        showToast(tr('cloud.conflictAutoHint'))
      } else if (result.error && result.error !== 'in-flight' && result.error !== 'no-path') {
        showToast(tr('cloud.saveFailed', { msg: result.error }))
      }
    }, autoSaveInterval)
    
    return () => {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
    }
  }, [activeTab?.content, activeTab?.filePath, activeTab?.isSaved, activePending?.id, updateBusy])

  const shortcutsReadyRef = useRef(false)

  // 启动时加载快捷键配置
  useEffect(() => {
    loadKeybindings().then(() => shortcutsReadyRef.current = true)
  }, [])

  // 屏蔽 webview 原生右键菜单（v0.3.4 右键菜单体系）：
  // capture 阶段统一 preventDefault，各功能区再用自定义菜单（ContextMenuHost）接管；
  // 编辑器内容与所有输入框豁免 —— 原生菜单里的复制/粘贴在 WebView2 里无法用 JS 可靠复刻。
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) return
      e.preventDefault()
    }
    document.addEventListener('contextmenu', onContextMenu, true)
    return () => document.removeEventListener('contextmenu', onContextMenu, true)
  }, [])

  // 全局快捷键（通过 keybindings 模块统一管理）
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!shortcutsReadyRef.current) return
      const actionId = resolveAction(e)
      if (!actionId) return

      // 编辑器级 action（undo/redo/search）交给 CodeMirror keymap 处理
      if (['undo', 'redo'].includes(actionId)) return

      e.preventDefault()

      switch (actionId) {
        case 'search': handleSearchToggle(); break
        case 'newFile': handleNewFile(); break
        case 'openFile': handleOpenFile(); break
        case 'save': handleSaveFile(); break
        case 'saveAs': handleSaveAs(); break
        case 'closeTab':
          if (activeTabId) {
            const tab = useEditorStore.getState().currentTab()
            if (tab && !tab.isSaved) {
              window.dispatchEvent(new CustomEvent('tab-close-request', { detail: activeTabId }))
            } else {
              closeTab(activeTabId)
            }
          }
          break
        case 'toggleSidebar': setSidebarVisible(v => !v); break
        case 'toggleTheme': setField('isDark', !useSettingsStore.getState().isDark); break
        case 'showShortcuts': setShowShortcutsPanel(v => !v); break
        case 'slashMenu': {
          const ev = new CustomEvent('slash-menu-keyboard-trigger')
          window.dispatchEvent(ev)
          break
        }
        case 'toggleFullscreen': { void windowOps.toggleFullscreen(); break }
        case 'toggleDevtools': {
          const tauri = (window as any).__TAURI_INTERNALS__
          if (tauri && tauri.invoke) {
            tauri.invoke('plugin:window|toggle_devtools', { label: 'main' }).catch(() => {})
          }
          break
        }
        case 'presentSlides': startSlideshow(); break
        case 'readingMode': startReader(); break
        case 'zenMode': toggleZenMode(); break
        // 格式化 action：通过 insertMarkdown 注入
        case 'bold': editorRef.current?.insertMarkdown('**', 'wrap'); break
        case 'italic': editorRef.current?.insertMarkdown('*', 'wrap'); break
        case 'strikethrough': editorRef.current?.insertMarkdown('~~', 'wrap'); break
        case 'inlineCode': editorRef.current?.insertMarkdown('`', 'wrap'); break
        case 'heading1': editorRef.current?.insertMarkdown('# ', 'prefix'); break
        case 'heading2': editorRef.current?.insertMarkdown('## ', 'prefix'); break
        case 'heading3': editorRef.current?.insertMarkdown('### ', 'prefix'); break
        case 'unorderedList': editorRef.current?.insertMarkdown('- ', 'prefix'); break
        case 'orderedList': editorRef.current?.insertMarkdown('1. ', 'ordered'); break
        case 'blockquote': editorRef.current?.insertMarkdown('> ', 'prefix'); break
        case 'link': editorRef.current?.insertMarkdown('[', 'link'); break
        case 'image': editorRef.current?.insertMarkdown('![', 'link'); break
        case 'codeBlock': editorRef.current?.insertCodeBlock(); break
        // 只给表格骨架，不预填「列1/列2/列3」等占位内容
        case 'table': editorRef.current?.insertMarkdown('|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n'); break
        case 'horizontalRule': editorRef.current?.insertHorizontalRule(); break
        // 视图循环切换：源代码 → 并排 → 实时 → 预览 → 源代码
        case 'viewCycle': {
          const order = ['edit', 'split', 'live', 'preview'] as const
          const tab = useEditorStore.getState().currentTab()
          const cur = tab?.viewMode || 'edit'
          const idx = order.indexOf(cur)
          useEditorStore.getState().updateViewMode(order[(idx + 1) % order.length])
          break
        }
        // 导出
        case 'exportHtml': handleExport('html'); break
        case 'exportMd': handleExport('md'); break
        case 'exportTxt': handleExport('txt'); break
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, []) // eslint-disable-line

  // ===== 启动时加载已启用插件 =====
  useEffect(() => {
    const { enabledPlugins } = useSettingsStore.getState()
    prevPluginsRef.current = [...enabledPlugins]

    // 启动时等待核心公式渲染器 + startup 插件完成；Mermaid / onCommand 插件保持按需加载。
    Promise.all([ensureCoreRenderers(), ...getStartupPluginIds(enabledPlugins).map(id => loadPlugin(id))]).then(() => {
      pluginsReadyRef.current = true
      useEditorStore.setState({ _pluginsReady: true })
    })

    // 监听enabledPlugins变化，动态加载/卸载
    const unsub = useSettingsStore.subscribe((state) => {
      const cur = state.enabledPlugins
      const prev = prevPluginsRef.current
      const newIds = cur.filter(id => !prev.includes(id))
      if (newIds.length > 0) {
        Promise.all(getStartupPluginIds(newIds).map(id => loadPlugin(id))).then(() => {
          useEditorStore.setState({ _pluginsReady: false })
          requestAnimationFrame(() => useEditorStore.setState({ _pluginsReady: true }))
        })
      }
      for (const id of prev) {
        if (!cur.includes(id)) unloadPlugin(id).catch(() => {})
      }
      prevPluginsRef.current = [...cur]
    })

    return () => unsub()
  }, [])

  // ===== 启动逻辑 =====
  useEffect(() => {
    if (startupDone.current) return
    startupDone.current = true

    const loadStartup = async () => {
      // 等待插件加载完成，确保渲染时插件已就绪
      // 最多等3秒，避免阻塞启动
      const waitPlugins = () => new Promise<void>(resolve => {
        if (pluginsReadyRef.current) { resolve(); return }
        const unsub = useEditorStore.subscribe((s: any) => {
          if (s._pluginsReady) { unsub(); resolve() }
        })
        setTimeout(() => { unsub(); resolve() }, 3000)
      })
      await waitPlugins()

      const cliFile = await invokeTauri<string | null>('get_cli_open_file')

      if (cliFile) {
        // 场景3：双击 .md 文件打开 → 直接打开文件Tab，预览模式
        if (isEpubPath(cliFile)) {
          await openEpubPath(cliFile)
          return
        }
        const result = await invokeTauri<{ content: string; path: string }>('read_file', { path: cliFile })
        if (result && result.content) {
          const tabId = openFile(cliFile, result.content)
          // 切换为预览模式
          useEditorStore.getState().setViewMode(tabId, 'preview')
          const lastSep = Math.max(cliFile.lastIndexOf('\\'), cliFile.lastIndexOf('/'))
          if (lastSep > 0) setCurrentFolder(cliFile.substring(0, lastSep))
        }
        return
      }

      // 检查是否有persist恢复的数据
      const store = useEditorStore.getState()

      // 欢迎文档是安装包里的示例页，不是用户文件：升级后必须用新版本内容覆盖
      // persist 里的旧副本，否则老用户会一直看到旧版欢迎页（tab 名与磁盘文件同名，
      // 但没有 filePath，因此不会误伤用户自己打开的 welcome.md）。
      const welcomeTab = store.tabs.find(t => t.filePath === null && t.name === 'welcome.md')
      if (welcomeTab) {
        const w = await invokeTauri<string>('read_welcome').catch(() => null)
        if (w && w !== welcomeTab.content) {
          useEditorStore.getState().setTabContent(welcomeTab.id, w)
        }
      }

      // 初次打开：没有任何persist数据
      if (store.tabs.length === 0 && !store.activeTabId && store.recentFiles.length === 0) {
        // 场景1：初次打开 → 加载 welcome.md，预览模式
        const w = await invokeTauri<string>('read_welcome')
        if (w) {
          const tabId = openNewFile(w)
          updateTabName(tabId, 'welcome.md')
          useEditorStore.getState().setViewMode(tabId, 'preview')
        }
        return
      }

      // 场景2：非初次打开 → persist恢复的tabs/activeTabId已经在store里了
      // 如果有活跃tab就保持，否则显示首页
      if (!store.activeTabId || !store.tabs.find(t => t.id === store.activeTabId)) {
        switchTab(null) // 显示首页
      }
    }
    loadStartup()
  }, []) // eslint-disable-line

  // ===== 单实例：注册全局函数供 Rust eval 调用 =====
  useEffect(() => {
    ;(window as any).__singleInstanceOpenFile = async (filePath: string) => {
      if (!filePath) return

      // EPUB 不进标签页，直接开阅读会话
      if (isEpubPath(filePath)) {
        await openEpubPath(filePath)
        return
      }

      // 路径归一化：统一反斜杠为正斜杠，再做比较
      const normalized = filePath.replace(/\\/g, '/').toLowerCase()

      // 先检查是否已在标签中打开
      const store = useEditorStore.getState()
      const existing = store.tabs.find(
        (t: any) => t.filePath && t.filePath.replace(/\\/g, '/').toLowerCase() === normalized
      )

      if (existing) {
        // 已打开：直接切换到该标签并高亮提醒
        useEditorStore.setState({ activeTabId: existing.id })
        useEditorStore.getState().addRecentFile(filePath)
        return
      }

      // 未打开：读取文件后新建标签
      try {
        const result = await invokeTauri<{ content: string; path: string }>('read_file', { path: filePath })
        if (result && result.content) {
          openFile(filePath, result.content)
        }
      } catch (err) {
        console.error('Failed to open file from second instance:', err)
      }

    }

    return () => {
      delete (window as any).__singleInstanceOpenFile
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // 切换activeTab时更新currentFolder
  // 云端文档的 filePath 是本地缓存镜像，不能让它把本地文件树带进缓存目录
  useEffect(() => {
    const tab = currentTab()
    if (tab?.filePath && !tab.remote) {
      const lastSep = Math.max(tab.filePath.lastIndexOf('\\'), tab.filePath.lastIndexOf('/'))
      if (lastSep > 0) setCurrentFolder(tab.filePath.substring(0, lastSep))
    }
  }, [activeTabId])

  // 明暗模式 class：与主题切换解耦（主题 class 由 themeLoader 在样式就绪后同步切换）
  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark)
  }, [isDark])

  // 平台检测预热：演示 / 阅读进入全屏时要用，提前把 IPC 结果拿到手，别卡在点击那一下
  useEffect(() => { prewarmFullscreenPlatform() }, [])

  // 旧引擎（macOS 12 WKWebView）没有 color-mix()：主题 token 需要在每次
  // 主题 / 明暗 / 自定义 CSS 变化后重算（主题注入时由 themeLoader 触发，
  // 这里兜住「只有 .dark 变化」的场景）。
  useEffect(() => {
    installThemeColorMixFallback()
    refreshThemeColorMixFallback()
  }, [isDark])

  // 光标样式：默认原生；选择「加粗」时才启用主题自绘箭头/I-beam。
  // 放在 body 上，让全站（编辑器、阅读、演示）都能按同一档切换。
  useEffect(() => {
    document.body.dataset.cursorStyle = cursorStyle
  }, [cursorStyle])

  // 主题色光标：主题 CSS 为异步注入，注入完成（或主题/明暗变化）后重算 arrow/bold 两档；
  // 顺带把窗口 1px 系统边框（Windows 11 DWMWA_BORDER_COLOR）同步为主题背景色
  useEffect(() => {
    let raf = 0
    const refresh = () => {
      raf = 0
      refreshThemeCursorVars()
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--editor-bg').trim()
      if (bg) invokeTauri('set_window_border_color', { color: bg })
    }
    const schedule = () => { if (!raf) raf = requestAnimationFrame(refresh) }
    schedule()
    const observer = new MutationObserver(schedule)
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    return () => { cancelAnimationFrame(raf); observer.disconnect() }
  }, [currentTheme, isDark, userThemeEnabled, userThemeName])

  // 同步 <html lang>（i18n）
  const uiLang = useSettingsStore((s) => s.language)
  useEffect(() => {
    document.documentElement.lang = uiLang || 'zh'
  }, [uiLang])

  // 实时模式的目录按钮由 CM widget 在创建时写入 title，切换语言不会重建 widget，
  // 这里统一刷新所有已存在的目录开关文案，避免中文界面显示英文 tooltip。
  useEffect(() => {
    const title = translate((uiLang || 'zh') as Language, 'live.toggleTocFrame')
    document.querySelectorAll<HTMLButtonElement>('.toc-frame-btn').forEach((btn) => {
      btn.title = title
    })
  }, [uiLang])

  const handleNewFile = useCallback(async () => {
    const { defaultTemplate } = useSettingsStore.getState()
    if (defaultTemplate) {
      // 有默认模板：读取模板内容作为新文档结构
      const content = await invokeTauri<string>('read_template', { name: defaultTemplate })
      openNewFile(content || '')
    } else {
      openNewFile('')
    }
  }, [openNewFile])

  // 从指定模板新建文档
  const handleNewFromTemplate = useCallback(async (templateName: string) => {
    const content = await invokeTauri<string>('read_template', { name: templateName })
    openNewFile(content || '')
  }, [openNewFile])



  const showToast = useCallback((message: string, duration = 2000) => {
    setToast({ message, visible: true })
    setTimeout(() => setToast({ message: '', visible: false }), duration)
  }, [])

  /**
   * 轻量校验云端版本：
   * - 先 PROPFIND 取 ETag/大小，完全一致直接返回（不发 GET）；
   * - 有变化时带 If-None-Match 条件 GET，304 视为未变化；
   * - 正文确有差异才弹窗，由用户选「用云端 / 保留本地 / 另存副本」。
   */
  const checkRemoteVersion = useCallback(async (tab: FileTab, opts?: { force?: boolean }) => {
    const baseUrl = useSettingsStore.getState().webdavBaseUrl
    if (!baseUrl) return
    if (remoteVersionOpenRef.current) return
    const now = Date.now()
    const last = remoteCheckAtRef.current.get(tab.id) ?? 0
    if (!opts?.force && now - last < 20000) return
    remoteCheckAtRef.current.set(tab.id, now)
    if (remoteCheckBusyRef.current.has(tab.id)) return
    remoteCheckBusyRef.current.add(tab.id)
    try {
      let remote = tab.remote
      // 旧版本持久化的标签可能只有缓存路径：用清单反查远程身份
      if (!remote && tab.filePath && /[\\/]webdav[\\/]/i.test(tab.filePath)) {
        const ref = await lookupCache(baseUrl, tab.filePath)
        if (ref?.remotePath) {
          remote = { path: ref.remotePath, etag: ref.etag }
          useEditorStore.getState().setTabRemote(tab.id, remote)
        }
      }
      if (!remote?.path) return

      const stat = await statRemote(baseUrl, remote.path)
      if (!stat) {
        const key = `${tab.id}|${remote.path}|missing`
        if (remoteDismissedRef.current.has(key)) return
        remoteVersionOpenRef.current = true
        setRemoteVersion({
          tabId: tab.id,
          remotePath: remote.path,
          name: tab.name || baseName(remote.path),
          localContent: tab.content,
          remoteContent: null,
          remoteEtag: null,
          remoteSize: 0,
          localDirty: !tab.isSaved,
          missing: true,
          comparison: null,
        })
        return
      }

      const localBytes = byteLength(tab.content)
      if (remote.etag && stat.etag === remote.etag && stat.size === localBytes) return

      const read = await readConditional(baseUrl, remote.path, remote.etag ?? null)
      if (read.notModified) return
      const remoteContent = read.content ?? ''
      const cmp = await compareContent(tab.content, remoteContent, {
        localSavedAt: await readLocalSavedAt(tab.filePath),
        remoteSavedAt: parseServerTime(stat.modified),
      })

      // 逐行内容一致（含仅行尾差异）：静默刷新 ETag，避免以后保存误判冲突
      if (cmp.identical) {
        const latest = read.etag ?? stat.etag
        if (latest && latest !== remote.etag) {
          useEditorStore.getState().setTabRemote(tab.id, { path: remote.path, etag: latest })
        }
        return
      }

      const latestEtag = read.etag ?? stat.etag
      const remoteSize = read.size > 0 ? read.size : stat.size
      const key = `${tab.id}|${remote.path}|${latestEtag ?? remoteSize}`
      if (remoteDismissedRef.current.has(key)) return
      remoteVersionOpenRef.current = true
      setRemoteVersion({
        tabId: tab.id,
        remotePath: remote.path,
        name: tab.name || baseName(remote.path),
        localContent: tab.content,
        remoteContent,
        remoteEtag: latestEtag,
        remoteSize,
        localDirty: !tab.isSaved,
        missing: false,
        comparison: cmp,
      })
    } catch (e) {
      // 离线 / 401 等不应打断阅读：下次激活标签时再试
      console.error('[webdav] version check failed:', e)
    } finally {
      remoteCheckBusyRef.current.delete(tab.id)
    }
  }, [])

  // 启动恢复与标签切换：稍等片刻再校验，避免与打开流程 / 自动保存抢网络
  useEffect(() => {
    if (!activeTabId) return
    const timer = setTimeout(() => {
      const store = useEditorStore.getState()
      const tab = store.tabs.find(t => t.id === activeTabId)
      if (tab) checkRemoteVersion(tab)
    }, 1200)
    return () => clearTimeout(timer)
  }, [activeTabId, checkRemoteVersion])

  // 开发期调试入口：绕过 20 秒节流，立即校验当前标签页的云端版本。
  // 用法：DevTools 控制台执行 `__yiziCheckRemoteVersion()`（仅 dev 构建注册，生产会被摇掉）。
  useEffect(() => {
    if (!import.meta.env.DEV) return
    const w = window as unknown as Record<string, unknown>
    w.__yiziCheckRemoteVersion = () => {
      const store = useEditorStore.getState()
      const tab = store.tabs.find(t => t.id === store.activeTabId)
      if (!tab) return false
      void checkRemoteVersion(tab, { force: true })
      return true
    }
    return () => { delete w.__yiziCheckRemoteVersion }
  }, [checkRemoteVersion])

  /**
   * 禅模式开关（F9 / 工具栏 / 右键）。
   *
   * 消隐式而不是塌陷式：只切一个布尔，所有界面构件**原地**淡出（CSS 只动 opacity），
   * 不改任何 width/height/grid/transform —— 正文列的矩形全程逐像素不变。
   * 只服务编辑态（源码 / 实时），分栏、预览、阅读、演示都不进禅境。
   */
  const toggleZenMode = useCallback((force?: boolean) => {
    const prev = zenModeRef.current
    const next = force ?? !prev
    if (next === prev) return
    if (next) {
      const tab = useEditorStore.getState().currentTab()
      if (!tab) {
        showToast(t('zen.unavailable'))
        return
      }
      if (!zenAllowedForViewMode(tab.viewMode || 'edit')) {
        showToast(t('zen.editorOnly'))
        return
      }
    }
    zenModeRef.current = next
    setZenMode(next)
    // 每次进出都重播一次极淡光晕：换 key 让元素重挂载，animation 重新从头播
    setZenHaloKey(k => k + 1)
    if (next) {
      if (!zenHintShownRef.current) {
        zenHintShownRef.current = true
        // 等界面淡完再提示出口，别和动画抢注意力
        window.setTimeout(
          () => showToast(t('zen.exitHint'), 3200),
          ZEN_TIMING.enterStatusDelay + ZEN_TIMING.fold + 200,
        )
      }
    } else {
      zenAwakeRef.current = null
      setZenAwake(null)
      window.setTimeout(() => editorRef.current?.focus(), 30)
    }
  }, [showToast, t])

  /**
   * 边缘唤回：指针贴住屏幕某条边 → 对应区域原地淡回；在唤回区里移动时保持；
   * 离开 1.2s 后收回。区域尺寸完全不变，所以正文不会因此平移。
   */
  useEffect(() => {
    if (!zenMode) {
      zenAwakeRef.current = null
      setZenAwake(null)
      return
    }
    const rectOf = (sel: string): DOMRect | null => {
      const el = appShellRef.current?.querySelector<HTMLElement>(sel)
      return el ? el.getBoundingClientRect() : null
    }
    /** 某唤回区的矩形；区域不可见（侧栏折叠 / AI 未打开）时返回 null，不唤醒 */
    const regionRect = (region: ZenRegion): ZenRect | null => {
      if (region === 'top') {
        const bar = rectOf('.toolbar')
        if (!bar) return null
        const tab = rectOf('.tab-bar')
        return { top: bar.top, left: 0, right: window.innerWidth, bottom: (tab ?? bar).bottom }
      }
      if (region === 'left') {
        const r = rectOf('.sidebar')
        return r && r.width > 1
          ? { top: r.top, left: r.left, right: r.right, bottom: r.bottom }
          : null
      }
      if (region === 'right') {
        const r = rectOf('.ai-chat-panel')
        return r && r.width > 1
          ? { top: r.top, left: r.left, right: r.right, bottom: r.bottom }
          : null
      }
      const r = rectOf('.statusbar')
      return r ? { top: r.top, left: r.left, right: r.right, bottom: r.bottom } : null
    }
    const clearSleep = () => {
      if (zenSleepRef.current) {
        clearTimeout(zenSleepRef.current)
        zenSleepRef.current = null
      }
    }
    const scheduleSleep = () => {
      if (!zenAwakeRef.current || zenSleepRef.current) return
      zenSleepRef.current = setTimeout(() => {
        zenSleepRef.current = null
        zenAwakeRef.current = null
        setZenAwake(null)
      }, ZEN_TIMING.awakeLinger)
    }
    const onMove = (e: PointerEvent) => {
      let next = zenEdgeRegionAt(
        e.clientX, e.clientY, window.innerWidth, window.innerHeight, ZEN_TIMING.edge,
      )
      // 已在唤回区里（不贴边）也保持，避免鼠标一离开热区界面就闪回去
      if (!next && zenAwakeRef.current) {
        const r = regionRect(zenAwakeRef.current)
        if (r && pointInRect(e.clientX, e.clientY, r)) next = zenAwakeRef.current
      }
      // 命中边缘但目标区域根本不可见 → 不唤醒（例如侧栏已折叠时贴左边）
      if (next && !regionRect(next)) next = null
      if (next) {
        clearSleep()
        if (zenAwakeRef.current !== next) {
          zenAwakeRef.current = next
          setZenAwake(next)
        }
      } else {
        scheduleSleep()
      }
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    return () => {
      clearSleep()
      window.removeEventListener('pointermove', onMove)
    }
  }, [zenMode])

  // 进出场动画期间隐藏自绘滚动条；动画结束立即交还"随滚动/鼠标自然触发"
  useEffect(() => {
    if (zenFirstRunRef.current) {
      zenFirstRunRef.current = false
      return
    }
    setZenTransitioning(true)
    const total = zenMode ? zenEnterTotalMs : zenExitTotalMs
    const timer = setTimeout(() => setZenTransitioning(false), total + 40)
    return () => clearTimeout(timer)
  }, [zenMode])

  // 指针静止 2s 后隐藏（禅模式专属；唤回区展示中不隐藏，否则看不见可点的按钮）
  useEffect(() => {
    if (!zenMode || zenAwake !== null) {
      setZenIdle(false)
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const reset = () => {
      setZenIdle(false)
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => setZenIdle(true), ZEN_TIMING.idleCursor)
    }
    reset()
    const events: Array<keyof WindowEventMap> = ['pointermove', 'pointerdown', 'wheel', 'keydown']
    events.forEach(ev => window.addEventListener(ev, reset, { passive: true }))
    return () => {
      if (timer) clearTimeout(timer)
      events.forEach(ev => window.removeEventListener(ev, reset))
    }
  }, [zenMode, zenAwake])

  // 收折编排：进入禅 = 逐块朝屏幕边收起（面板→工具栏→Tab→状态栏）；
  // 退出禅 = 严格反向；禅中 = 只跟随「边缘唤回」（目标区展开、其余收起）。
  const zenFoldProgressRef = useRef(new Map<HTMLElement, number>())
  const zenFoldCancelRef = useRef(new Map<HTMLElement, () => void>())
  /** 退出动画结束后统一清掉内联 clip/transform（残留 transform 会破坏 fixed 菜单定位） */
  const zenClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const zenPrevRef = useRef(false)

  useEffect(() => {
    const host = appShellRef.current
    if (!host) return
    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    const cancelAll = () => {
      zenFoldCancelRef.current.forEach(cancel => cancel())
      zenFoldCancelRef.current.clear()
    }
    const clearInline = () => {
      ZEN_FOLD_ITEMS.forEach(({ selectors }) => {
        selectors.forEach(sel => {
          host.querySelectorAll<HTMLElement>(sel).forEach(el => {
            el.style.clipPath = ''
            el.style.transform = ''
            zenFoldProgressRef.current.set(el, 0)
          })
        })
      })
    }
    /** 驱动一个条目到目标状态；返回是否真的有元素参与（供完成计数） */
    const drive = (
      item: (typeof ZEN_FOLD_ITEMS)[number],
      target: number,
      duration: number,
      delay: number,
      onDone?: () => void,
    ): boolean => {
      let touched = false
      item.selectors.forEach(sel => {
        host.querySelectorAll<HTMLElement>(sel).forEach(el => {
          touched = true
          zenFoldCancelRef.current.get(el)?.()
          const cancel = animateFoldTo(
            el, item.kind, target,
            reduced ? 0 : duration,
            reduced ? 0 : delay,
            zenFoldProgressRef.current,
            onDone,
          )
          zenFoldCancelRef.current.set(el, cancel)
        })
      })
      return touched
    }

    // 每次重新编排前先取消上一次的"清样式"定时器，避免它掐断正在播的动画
    if (zenClearTimerRef.current) {
      clearTimeout(zenClearTimerRef.current)
      zenClearTimerRef.current = null
    }

    const entering = zenMode && !zenPrevRef.current
    const exiting = !zenMode && zenPrevRef.current
    zenPrevRef.current = zenMode

    if (!zenMode) {
      if (exiting) {
        // 反向错峰回归：状态栏 0 → Tab 260 → 工具栏 520 → 面板 780
        ZEN_FOLD_ITEMS.forEach(item =>
          drive(item, 0, ZEN_TIMING.fold, item.exitDelay),
        )
        // 全部到位后统一清内联样式：残留的 transform 会创建包含块，破坏 fixed 菜单定位
        const last = ZEN_FOLD_ITEMS.reduce((m, it) => Math.max(m, it.exitDelay), 0)
        zenClearTimerRef.current = setTimeout(() => {
          zenClearTimerRef.current = null
          clearInline()
        }, last + ZEN_TIMING.fold + 80)
      } else {
        // 初始挂载：确保没有遗留内联样式
        cancelAll()
        clearInline()
      }
      return () => { /* 由下次进入/退出显式接管 */ }
    }

    if (entering) {
      // 一块一块收起：面板 0 → 工具栏 260 → Tab 520 → 状态栏 760
      ZEN_FOLD_ITEMS.forEach(item => drive(item, 1, ZEN_TIMING.fold, item.enterDelay))
      return
    }

    // 禅中：跟随边缘唤回（目标区展开 160ms，其余收起 240ms）
    ZEN_FOLD_ITEMS.forEach(item => {
      const open = item.region === zenAwake
      drive(item, open ? 0 : 1, open ? ZEN_TIMING.awakeIn : ZEN_TIMING.awakeOut, 0)
    })
  }, [zenMode, zenAwake])

  /** 禅模式顶部拖拽带：位移超过阈值才 startDragging（保留双击最大化，见 Toolbar 同款逻辑） */
  const handleZenDragStrip = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return
    if (useWindowStateStore.getState().fullscreen) return
    // 最大化时禁止拖动：WebKitGTK 的 startDragging 会把**最大化窗口整体搬走**且尺寸不变
    // （实测：窗口被拖到屏幕底部，工具栏悬在屏幕边缘）。要移动窗口先双击还原。
    if (useWindowStateStore.getState().maximized) return
    const startX = e.clientX
    const startY = e.clientY
    let dragging = false
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    const onMove = (ev: MouseEvent) => {
      if (dragging) return
      if (
        Math.abs(ev.clientX - startX) < ZEN_TIMING.dragThreshold &&
        Math.abs(ev.clientY - startY) < ZEN_TIMING.dragThreshold
      ) return
      dragging = true
      cleanup()
      void windowOps.startDragging()
    }
    const onUp = () => cleanup()
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  const handleZenDragStripDoubleClick = useCallback(() => {
    if (useWindowStateStore.getState().fullscreen) return
    void windowOps.toggleMaximize()
  }, [])

  /** 打开 EPUB 字节：解析后直接进入全屏阅读模式，不创建编辑器标签页。 */
  const openEpubData = useCallback(async (
    bytes: Uint8Array,
    filePath: string | null,
    fallbackTitle?: string,
  ) => {
    showToast(t('reader.epubOpening'))
    try {
      const book = await parseEpub(bytes, { fallbackTitle })
      if (/class="[^"]*katex/i.test(book.html)) {
        await import('katex/dist/katex.min.css').catch(() => { /* ignore */ })
      }

      // EPUB 阅读不走 HTML5 全屏（文件对话框后已丢失手势，容易变成“普通窗口 + 全屏阅读层”）。
      // 在挂载 Reader 之前先把窗口最大化，阅读层第一帧就按最大化尺寸排版，避免
      // “窗口已经最大化、内容还是旧尺寸”的过渡态。
      const wasMaximized = await windowOps.isMaximized()
      const wasFullscreen = await windowOps.isFullscreen()
      let restoreUnmaximize = false
      if (!wasMaximized && !wasFullscreen) {
        await windowOps.maximize()
        await useWindowStateStore.getState().refresh()
        restoreUnmaximize = await windowOps.isMaximized()
      }

      const session: EpubSession = {
        filePath,
        title: book.title || fallbackTitle || 'Untitled',
        book,
        restoreUnmaximize,
      }
      epubSessionRef.current?.book.dispose()
      epubSessionRef.current = session
      setEpubSession(session)
      setIsReader(true)
      if (filePath) useEditorStore.getState().addRecentFile(filePath)
    } catch (e) {
      console.warn('[epub] open failed:', e)
      if (e instanceof EpubOpenError) {
        if (e.code === 'drm') showToast(t('reader.epubErrorDrm'))
        else if (e.code === 'fixed-layout') showToast(t('reader.epubErrorFixedLayout'))
        else if (e.code === 'empty') showToast(t('reader.epubErrorEmpty'))
        else showToast(t('reader.epubErrorInvalid'))
      } else {
        showToast(t('reader.epubErrorInvalid'))
      }
    }
  }, [showToast, t])

  /** 从本地路径读取 EPUB 并进入阅读模式（对话框 / 最近文件 / 命令行 / 单实例共用）。 */
  const openEpubPath = useCallback(async (filePath: string) => {
    const name = filePath.split(/[\\/]/).pop() || filePath
    try {
      const base64 = await invokeTauriOrThrow<string>('read_binary_file', { path: filePath })
      await openEpubData(base64ToBytes(base64), filePath, name.replace(/\.epub$/i, ''))
    } catch (e) {
      console.warn('[epub] read failed:', e)
      showToast(t('reader.epubErrorInvalid'))
    }
  }, [openEpubData, showToast, t])

  /** 退出阅读模式：EPUB 会话退出时释放资源，Markdown 阅读不受影响。 */
  const handleReaderExit = useCallback(() => {
    setIsReader(false)
    const session = epubSessionRef.current
    if (session) {
      session.book.dispose()
      epubSessionRef.current = null
      setEpubSession(null)
      if (session.restoreUnmaximize) {
        // 等 Reader 卸载、并让 exitFullscreen 的“全屏→非全屏”快照还原先完成，
        // 再还原窗口大小，避免两者同时操作窗口导致又弹回最大化。
        window.setTimeout(() => {
          void windowOps.unmaximize().then(() => useWindowStateStore.getState().refresh())
        }, 360)
      }
    }
  }, [])

  useEffect(() => () => { epubSessionRef.current?.book.dispose() }, [])

  const handleOpenFile = useCallback(async () => {
    const result = await openFileDialog()
    if (!result) return
    if (result.epubBytes) {
      await openEpubData(result.epubBytes, result.filePath ?? null, result.name.replace(/\.epub$/i, ''))
      return
    }
    const fullPath = result.filePath || result.name
    if (isEpubPath(fullPath)) {
      await openEpubPath(fullPath)
      return
    }
    openFile(fullPath, result.content)
  }, [openFile, openEpubData, openEpubPath])

  // ===== 本地缓存降级 / 写入失败：必须让用户看见 =====
  // 配额满时 localStorage 会静默拒写（zustand 默认实现不捕获），用户继续打字、重启后才发现
  // 内容没了 —— 这正是本次要修的问题之一。降级只报一次（见 lib/editorStorage.ts），
  // 但状态栏上的提示常驻，不随时间消失。
  useEffect(() => {
    const show = (w: EditorStorageWarning) => {
      const msg = translate(
        getCurrentLang(),
        w.level === 'lost' ? 'app.storageLostUnsaved' : 'app.storageDegraded'
      )
      setStorageWarning(msg)
      showToast(msg)
    }
    // 订阅之前可能就已经降级了：启动期的第一次写入（旧数据迁移）就可能失败，
    // 那时界面还没挂载，事件没人接。补报一次。
    const already = getLastEditorStorageWarning()
    if (already) show(already)
    return onEditorStorageWarning(show)
  }, [showToast])

  // ===== 清理本地缓存：给「配额满」一个出口 =====
  // 只报警不给出路等于只做了一半：普通用户没有开发者工具，撞上配额满只能干看着。
  // reason 在打开时捕获（清理成功后状态栏提示会被撤掉，弹窗里仍要能说明来由）。
  const [storageCleanup, setStorageCleanup] = useState<{
    usage: EditorStorageUsage | null
    reason: string
    /** 本次弹窗里上一次清理的结果；null = 还没清理过 */
    result: CleanupResult | null
    /** 「清空全部缓存」的二次确认已按下 */
    confirmingAll: boolean
  } | null>(null)

  // 会盖住正文的浮层：禅模式 Esc 需要让位，划词浮栏也要跟着收起。
  const overlayOpen =
    isSettingsOpen || showShortcutsPanel || isSearchOpen || docxDialogOpen || htmlDialogOpen ||
    pptxDialog !== null || pluginExportDialog !== null || exportResultPath !== null ||
    isReader || isSlideshow || epubSession !== null ||
    conflict !== null || remoteVersion !== null || cloudSave !== null ||
    storageCleanup !== null

  // Esc 退出禅模式 —— 但让位给输入法组合与任何已打开的浮层（见 shouldExitZenOnEscape）。
  // capture 阶段只做"判定"，不抢其它组件的 Esc；浮层打开时直接放行。
  useEffect(() => {
    if (!zenMode) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (!shouldExitZenOnEscape({ imeComposing: e.isComposing, overlayOpen })) return
      e.preventDefault()
      toggleZenMode(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [zenMode, toggleZenMode, overlayOpen])

  const openStorageCleanup = useCallback(() => {
    setStorageCleanup({
      usage: editorStorage.usage(),
      reason: storageWarning ?? '',
      result: null,
      confirmingAll: false,
    })
  }, [storageWarning])

  const runStorageCleanup = useCallback((mode: 'safe' | 'all') => {
    const result = mode === 'safe' ? editorStorage.dropRecoverableContent() : editorStorage.clearAll()
    if (!result) return
    // 真的腾出空间 ⇒ 撤掉状态栏那条常驻警示，并复位「每级只报一次」：
    // 不复位的话，用户清理完再撞上配额满，反而永远收不到提示了。
    // 一个键都没删掉时（占用来自本应用之外的数据）保留警示 —— 问题还在，提示不该消失。
    if (mode === 'all' || result.removed > 0) {
      resetEditorStorageWarning()
      setStorageWarning(null)
    }
    setStorageCleanup((s) => (s ? { ...s, usage: editorStorage.usage(), result, confirmingAll: false } : s))
  }, [])

  // ===== 在线更新：启动后静默检查一次 =====
  // 只在**真有新版本且没被跳过**时留下痕迹（状态栏版本号右侧那一行）；
  // 「已是最新」与失败都不出声 —— 到「关于 → 在线更新」里才看得到原因（见 stores/updateStore.ts）。
  useEffect(() => {
    const timer = setTimeout(() => { void useUpdateStore.getState().checkOnStartup() }, STARTUP_UPDATE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])

  // ===== 正文未缓存的标签页：从磁盘恢复 =====
  // 只有「配额降级放弃了可省缓存」后才会出现这种情况。恢复到就绪之前编辑器不挂载，
  // 也禁止保存：此刻内存里是占位空串，一旦写盘就会把用户的文件截断。
  useEffect(() => {
    if (!activePending) return
    let cancelled = false
    const read = activePending.filePath
      ? withTimeout(invokeTauri<{ content: string }>('read_file', { path: activePending.filePath }), RESTORE_TIMEOUT_MS)
      : Promise.resolve(null)

    read.then((result) => {
      // 恢复期间用户可能已经自己动了（在别处关掉该标签页 / 直接开始输入）
      if (cancelled) return
      const store = useEditorStore.getState()
      const tr = (key: string, params?: Record<string, string | number>) =>
        translate(getCurrentLang(), key, params)
      if (result && typeof result.content === 'string') {
        store.setTabContent(activePending.id, result.content)
        if (!activePending.recoverable) {
          // 磁盘上只有最后一次保存的版本：据实标记为已保存（内容与磁盘一致），
          // 并把「未保存的修改没能恢复」明确告诉用户，不让界面看起来什么都没发生
          store.markTabSaved(activePending.id)
          showToast(tr('app.restoreFellBack', { name: activePending.name }))
        }
      } else {
        store.forceCloseTab(activePending.id)
        showToast(tr('app.restoreUnreadable', { name: activePending.name }))
      }
    })
    return () => { cancelled = true }
  }, [activePending?.id, showToast]) // eslint-disable-line react-hooks/exhaustive-deps

  // 保存：有路径直接保存，无路径触发另存为
  const handleSaveFile = useCallback(async () => {
    const tab = currentTab()
    if (!tab) return

    // 正文待从磁盘恢复时禁止保存：此刻内容是占位空串，写盘会把用户的文件清空
    if (useEditorStore.getState().pendingContentLoads.some(p => p.id === tab.id)) {
      showToast(translate(getCurrentLang(), 'app.restoring'))
      return
    }

    if (!tab.filePath) {
      // 无文件名 → 触发另存为
      await handleSaveAs()
      return
    }

    const result = await saveActiveTab(tab)
    if (result.ok) {
      if (result.content) editorRef.current?.replaceContent(result.content)
      showToast(tab.remote ? t('cloud.savedToCloud', { name: tab.name }) : t('app.saved'))
      if (result.imagesFailed > 0) {
        showToast(t('cloud.imagesFailed', { count: result.imagesFailed }))
      }
    } else if (result.conflict && tab.remote) {
      // 交由用户决策，绝不静默覆盖服务器上的版本
      setConflict({ tabId: tab.id, name: tab.name, remotePath: tab.remote.path })
    } else if (result.error) {
      showToast(t('cloud.saveFailed', { msg: result.error }))
    }
  }, [currentTab, showToast, t])

  const handleSaveAs = useCallback(async () => {
    const tab = currentTab()
    if (!tab) return

    const tauri = (window as any).__TAURI_INTERNALS__
    if (!tauri || typeof tauri.invoke !== 'function') return
    try {
      // 默认名从文档推导：元信息 title → 第一个标题行 → untitled.md
      const defaultName = (deriveDocumentTitle(tab.content) || 'untitled') + '.md'
      const filePath = await tauri.invoke('save_file_dialog', { fileName: defaultName }) as string | null
      if (!filePath) return  // 用户取消
      // 图片资产：pending 暂存图迁移到目标 assets/，相对引用的图片一并复制；
      // 命令会把重写后的正文写盘，并返回它（调用方必须同步编辑器与 store）。
      const savedContent = await saveFileWithAssets(tab.filePath, filePath, tab.content, tab.id)
      if (savedContent !== tab.content) {
        useEditorStore.getState().setTabContent(tab.id, savedContent)
        editorRef.current?.replaceContent(savedContent)
      }
      cleanupPastedAssets(tab.id)
      const name = filePath.split('\\').pop() || filePath
      updateTabName(tab.id, name)
      updateTabFilePath(tab.id, filePath)
      // 另存为本地文件 = 存一份本地副本：解除远程关联，
      // 否则后续 Ctrl+S 会继续去改云端那份，与用户意图不符
      if (tab.remote) {
        markConflictResolved(tab.remote.path)
        useEditorStore.getState().setTabRemote(tab.id, undefined)
      }
      markTabSaved(tab.id)
      showToast(t('app.savedAs', { name }))
    } catch (e) {
      console.error('[save-as] failed:', e)
      showToast(t('cloud.saveFailed', { msg: e instanceof Error ? e.message : String(e) }))
    }
  }, [currentTab, updateTabName, updateTabFilePath, markTabSaved, showToast, t])

  // 从首页打开最近文件
  const handleOpenRecent = useCallback(async (filePath: string) => {
    if (isEpubPath(filePath)) {
      await openEpubPath(filePath)
      return
    }
    const result = await invokeTauri<{ content: string; path: string }>('read_file', { path: filePath })
    if (result && result.content) {
      openFile(filePath, result.content)
    }
  }, [openFile, openEpubPath])

  /**
   * 打开云端文档：正文与相对引用的图片都镜像到本地缓存，再按普通 tab 打开。
   * @param opts.reload 冲突弹窗的「放弃本地修改并重新加载」—— 无条件用服务器内容覆盖
   */
  const handleOpenRemote = useCallback(async (remotePath: string, opts?: { reload?: boolean }) => {
    const { webdavBaseUrl } = useSettingsStore.getState()
    if (!webdavBaseUrl) return
    const name = remotePath.split('/').pop() || remotePath
    showToast(t('cloud.opening', { name }))

    // 已打开且本地有未保存修改：先比较正文。
    // 不同则交给版本决策弹窗 —— 不静默覆盖编辑，也不静默忽略云端新版本。
    const store = useEditorStore.getState()
    const target = canonicalRemotePath(remotePath) ?? remotePath
    const existing = opts?.reload
      ? undefined
      : store.tabs.find(t =>
          t.remote && (canonicalRemotePath(t.remote.path) ?? t.remote.path) === target
        )
    // 打开会重写缓存镜像，本地保存时间必须在下载之前取
    const localSavedAt = existing && !existing.isSaved
      ? await readLocalSavedAt(existing.filePath)
      : null

    try {
      const result = await openRemote(webdavBaseUrl, remotePath)

      if (existing && !existing.isSaved) {
        const stat = await statRemote(webdavBaseUrl, remotePath).catch(() => null)
        const cmp = await compareContent(existing.content, result.content, {
          localSavedAt,
          remoteSavedAt: parseServerTime(stat?.modified),
        })
        if (!cmp.identical) {
          remoteCheckAtRef.current.set(existing.id, Date.now())
          remoteVersionOpenRef.current = true
          setRemoteVersion({
            tabId: existing.id,
            remotePath,
            name: existing.name,
            localContent: existing.content,
            remoteContent: result.content,
            remoteEtag: result.etag,
            remoteSize: byteLength(result.content),
            localDirty: true,
            missing: false,
            comparison: cmp,
          })
          return
        }
      }

      const tabId = openRemoteFile(
        result.cachePath,
        result.content,
        { path: remotePath, etag: result.etag },
        { forceReload: opts?.reload }
      )
      // 刚拿到服务器最新内容，短时间内不必再校验
      remoteCheckAtRef.current.set(tabId, Date.now())
      if (result.imagesFailed > 0) {
        showToast(t('cloud.imagesFailed', { count: result.imagesFailed }))
      }
    } catch (e) {
      console.error('[webdav] open failed:', e)
      showToast(t('cloud.openFailed', { name }))
    }
  }, [openRemoteFile, showToast, t])

  const closeRemoteVersion = useCallback(() => {
    remoteVersionOpenRef.current = false
    setRemoteVersion(null)
  }, [])

  /** 版本决策：用云端正文覆盖本地（下载镜像 + 图片） */
  const handleRemoteVersionUseCloud = useCallback(async () => {
    const prompt = remoteVersion
    if (!prompt || prompt.missing) return
    closeRemoteVersion()
    const baseUrl = useSettingsStore.getState().webdavBaseUrl
    const store = useEditorStore.getState()
    const tab = store.tabs.find(t => t.id === prompt.tabId)
    if (!tab) return
    try {
      const opened = await openRemote(baseUrl, prompt.remotePath)
      const isActive = useEditorStore.getState().activeTabId === prompt.tabId
      store.updateTabFilePath(prompt.tabId, opened.cachePath)
      store.setTabRemote(prompt.tabId, { path: prompt.remotePath, etag: opened.etag })
      store.setTabContent(prompt.tabId, opened.content)
      store.markTabSaved(prompt.tabId)
      if (isActive) editorRef.current?.replaceContent(opened.content)
      if (opened.imagesFailed > 0) {
        showToast(t('cloud.imagesFailed', { count: opened.imagesFailed }))
      }
      showToast(t('cloud.versionApplied', { name: prompt.name }))
    } catch (e) {
      console.error('[webdav] apply cloud version failed:', e)
      showToast(t('cloud.openFailed', { name: prompt.name }))
    }
  }, [remoteVersion, closeRemoteVersion, showToast, t])

  /**
   * 版本决策：保留本地。
   * 不动 ETag —— 下次保存仍会触发冲突弹窗，由用户显式选择覆盖，避免静默改写云端。
   */
  const handleRemoteVersionKeepLocal = useCallback(() => {
    const prompt = remoteVersion
    if (!prompt) return
    remoteDismissedRef.current.add(`${prompt.tabId}|${prompt.remotePath}|${prompt.remoteEtag ?? prompt.remoteSize}`)
    useEditorStore.getState().markTabUnsaved(prompt.tabId)
    closeRemoteVersion()
  }, [remoteVersion, closeRemoteVersion])

  /** 版本决策：另存为云端副本（本地正文保留，云端原文件不动） */
  const handleRemoteVersionSaveCopy = useCallback(() => {
    const prompt = remoteVersion
    if (!prompt) return
    remoteDismissedRef.current.add(`${prompt.tabId}|${prompt.remotePath}|${prompt.remoteEtag ?? prompt.remoteSize}`)
    closeRemoteVersion()
    const file = baseName(prompt.remotePath)
    const dot = file.lastIndexOf('.')
    const stem = dot > 0 ? file.slice(0, dot) : file
    const ext = dot > 0 ? file.slice(dot) : '.md'
    setCloudSave({
      tabId: prompt.tabId,
      path: joinPath(parentPath(prompt.remotePath), `${stem} (${t('cloud.copySuffix')})${ext}`),
    })
  }, [remoteVersion, closeRemoteVersion, t])

  /** 版本决策：取消（本次不提醒，同一版本不再重复弹） */
  const handleRemoteVersionDismiss = useCallback(() => {
    const prompt = remoteVersion
    if (prompt) {
      remoteDismissedRef.current.add(`${prompt.tabId}|${prompt.remotePath}|${prompt.remoteEtag ?? prompt.remoteSize}`)
    }
    closeRemoteVersion()
  }, [remoteVersion, closeRemoteVersion])

  /** 云端文件已被删除：把本地缓存重新上传回原路径 */
  const handleRemoteVersionReupload = useCallback(async () => {
    const prompt = remoteVersion
    if (!prompt) return
    closeRemoteVersion()
    const store = useEditorStore.getState()
    const tab = store.tabs.find(t => t.id === prompt.tabId)
    if (!tab) return
    store.setTabRemote(prompt.tabId, { path: prompt.remotePath, etag: null })
    // etag=null + create=false → 无条件 PUT，可在缺失路径上重新创建
    const result = await saveActiveTab({ ...tab, remote: { path: prompt.remotePath, etag: null } })
    if (result.ok) {
      if (result.content) editorRef.current?.replaceContent(result.content)
      showToast(t('cloud.savedToCloud', { name: prompt.name }))
    } else if (result.error) {
      showToast(t('cloud.saveFailed', { msg: result.error }))
    }
  }, [remoteVersion, closeRemoteVersion, showToast, t])

  /** 冲突处理：用本地版本覆盖服务器 */
  const handleConflictOverwrite = useCallback(async () => {
    if (!conflict) return
    const tab = useEditorStore.getState().tabs.find(t => t.id === conflict.tabId)
    setConflict(null)
    if (!tab) return
    markConflictResolved(conflict.remotePath)
    // 清掉 ETag 再存：不带 If-Match 即无条件覆盖
    useEditorStore.getState().setTabRemote(tab.id, { path: conflict.remotePath, etag: null })
    const result = await saveActiveTab({ ...tab, remote: { path: conflict.remotePath, etag: null } })
    if (result.ok) {
      showToast(t('cloud.savedToCloud', { name: tab.name }))
    } else if (result.error) {
      showToast(t('cloud.saveFailed', { msg: result.error }))
    }
  }, [conflict, showToast, t])

  /** 冲突处理：放弃本地修改，重新从服务器加载 */
  const handleConflictReload = useCallback(async () => {
    if (!conflict) return
    const remotePath = conflict.remotePath
    setConflict(null)
    markConflictResolved(remotePath)
    // reload: 用户已明确选择放弃本地修改，强制用服务器内容覆盖
    await handleOpenRemote(remotePath, { reload: true })
  }, [conflict, handleOpenRemote])

  /** 保存到云端：把当前文档（含相对引用的图片）上传到云端 */
  const handleSaveToCloud = useCallback(() => {
    const tab = currentTab()
    if (!tab) return
    const { webdavBaseUrl, webdavLastPath, webdavSaveLastDir } = useSettingsStore.getState()
    if (!webdavBaseUrl) {
      setSettingsDefaultTab('cloud')
      setIsSettingsOpen(true)
      return
    }
    // 已经是云端文档 → 默认路径就填它当前的远程路径（再按一次回车 = 保存回原处）
    // 否则起始目录优先级：上次云端保存的目录 → 云端浏览器停留目录 → 根
    // 注意必须用 joinPath：webdavLastPath 来自目录条目、带结尾斜杠（/Notes/），
    // 朴素拼接会得到 /Notes//doc.md，导致 tab 记的远程路径与云端列表不一致
    const existing = tab.remote?.path ? canonicalRemotePath(tab.remote.path) : null
    const name = tab.filePath
      ? (tab.filePath.split(/[\\/]/).pop() || 'untitled.md')
      : ((deriveDocumentTitle(tab.content) || 'untitled') + '.md')
    const startDir = webdavSaveLastDir || webdavLastPath || '/'
    setCloudSaveError(null)
    setCloudSave({
      tabId: tab.id,
      path: existing ?? joinPath(startDir, name),
    })
  }, [currentTab])

  /** overridePath：CloudSaveDialog 确认时回传的组合路径（绕开 state 异步更新的时差） */
  const runCloudSave = useCallback(async (overridePath?: string) => {
    if (!cloudSave) return
    const store = useEditorStore.getState()
    const tab = store.tabs.find(t => t.id === cloudSave.tabId)
    if (!tab) { setCloudSave(null); return }
    const baseUrl = useSettingsStore.getState().webdavBaseUrl
    // 规范化用户手输的路径：折叠重复斜杠、消解 ./..，
    // 否则 tab 上记的远程身份会与云端列表返回的路径不一致，再次打开就会多开一个 tab
    const remotePath = canonicalRemotePath(overridePath ?? cloudSave.path)
    if (!remotePath || remotePath === '/') {
      setCloudSaveError(t('cloud.invalidPath'))
      return
    }

    // 目标就是本 tab 已在的远程文件 → 这是「保存」而不是「另存」：
    // 用已有 ETag 走更新（If-Match，带冲突检测），而不是新建（If-None-Match）。
    // 否则支持 If-None-Match 的服务器会把"保存到原处"误报成"文件已存在"。
    const sameTarget = tab.remote
      ? (canonicalRemotePath(tab.remote.path) ?? tab.remote.path) === remotePath
      : false

    setCloudSaveBusy(true)
    setCloudSaveError(null)
    try {
      // 本地文档的粘贴图在 ~/Documents/yizimarkdown/assets/（正文为绝对路径）：
      // 保存到云端前先复制到 staging，并把引用重写成 assets/ 相对路径，
      // webdav_save 才能按相对引用上传到远端。已是云端文档时没有本地绝对引用，
      // 这里返回 changed=false，继续用原正文 / 原本地目录。
      let putContent = tab.content
      let localDir = tab.filePath ? dirOf(tab.filePath) : null
      let staged: StagedAssets | null = null
      try {
        const root = useSettingsStore.getState().webdavRootPath
        staged = await stagePendingAssets(tab.id, tab.content, remotePath, root, tab.filePath ? dirOf(tab.filePath) : null)
        if (staged.changed) {
          putContent = staged.content
          if (staged.localDir) localDir = staged.localDir
        }
      } catch (e) {
        // 暂存失败只影响图片，不应阻断正文保存；图片会在下次保存重试
        console.error('[cloud-save] stage assets failed:', e)
      }

      const result = await saveToCloud(
        baseUrl,
        remotePath,
        putContent,
        sameTarget ? (tab.remote?.etag ?? null) : null,
        !sameTarget,
        localDir
      )
      if (result.conflict) {
        if (sameTarget) {
          // 远程被改过：走统一的冲突决策弹窗，而不是当成路径错误
          setCloudSave(null)
          setConflict({ tabId: tab.id, name: tab.name, remotePath })
        } else {
          setCloudSaveError(t('cloud.alreadyExists', { name: remotePath }))
        }
        setCloudSaveBusy(false)
        return
      }

      // 下载镜像以取得 cachePath 与最新 ETag（相对引用的图片也一并镜像到本地缓存）
      const opened = await openRemote(baseUrl, remotePath)

      // 本地文档的暂存图补进本地缓存：个别图片上传失败时，下一次保存还能按相对引用重试，
      // 预览也不会裂图（staging 随后会被清理）。
      if (staged?.changed) {
        try {
          const root = useSettingsStore.getState().webdavRootPath
          await adoptStagedAssets(tab.id, opened.cachePath, baseUrl, root)
        } catch (e) {
          console.error('[cloud-save] adopt staged assets failed:', e)
        }
      }

      // **就地**把当前 tab 转成云端文档 —— 不新建、更不关闭：
      // 「保存」不等于「关闭」，用户的 tab 必须留着（也顺带保住滚动位置与撤销历史）
      store.updateTabName(tab.id, baseName(remotePath))
      store.updateTabFilePath(tab.id, opened.cachePath)
      store.setTabRemote(tab.id, { path: remotePath, etag: opened.etag })
      store.markTabSaved(tab.id)

      // 正文里的图片引用被重写过（绝对路径 → assets/xxx.png）：同步 store 与编辑器，
      // 否则下一次自动保存会把旧内容（绝对路径）又写回镜像 / 云端。
      if (staged?.changed) {
        store.setTabContent(tab.id, putContent)
        editorRef.current?.replaceContent(putContent)
        store.markTabSaved(tab.id)
      }
      cleanupPastedAssets(tab.id)

      // 记住本次落点目录：下次「保存到云端」从这里开始，不用从头再点一遍
      useSettingsStore.getState().setField('webdavSaveLastDir', parentPath(remotePath))

      // 通知云端浏览器：该目录多了一个文件，若正在浏览就自动刷新
      notifyRemoteDirChanged(parentPath(remotePath))
      showToast(
        sameTarget
          ? t('cloud.savedToCloud', { name: baseName(remotePath) })
          : t('cloud.uploaded', { name: baseName(remotePath) })
      )
      if (result.imagesFailed) {
        showToast(t('cloud.imagesFailed', { count: result.imagesFailed }))
      }
      setCloudSave(null)
    } catch (e) {
      setCloudSaveError(e instanceof Error ? e.message : String(e))
    }
    setCloudSaveBusy(false)
  }, [cloudSave, showToast, t])

  const handleFileSelect = useCallback(async (path: string) => {
    if (isEpubPath(path)) {
      await openEpubPath(path)
      return
    }
    const result = await invokeTauri<{ content: string; path: string }>('read_file', { path })
    if (result && result.content) {
      openFile(path, result.content)
    }
  }, [openFile, openEpubPath])

  const handleInsertMarkdown = useCallback((markdown: string, mode?: 'wrap' | 'prefix' | 'ordered' | 'link' | 'tag' | 'block') => {
    // 代码块特殊处理：光标定位到两个 ``` 之间
    if (markdown === '\n```\n\n```\n') {
      editorRef.current?.insertCodeBlock()
    } else if (markdown === '\n---\n') {
      // 分割线特殊处理：按行插入，不能直接塞 '\n---\n'（会多空段 / 把上一行变成标题）
      editorRef.current?.insertHorizontalRule()
    } else {
      editorRef.current?.insertMarkdown(markdown, mode)
    }
  }, [])

  const handleSearchToggle = useCallback(() => {
    setIsSearchOpen(prev => !prev)
  }, [])

  const handleSettings = useCallback(() => {
    setIsSettingsOpen(prev => !prev)
  }, [])

  /** 启动独立演示窗口。失败只提示，主窗口照常可用 */
  const openPresentationOn = useCallback(async (
    tab: FileTab,
    screen: PresentationScreen,
    progressKey: string | null,
    index: number,
    fragment: number,
  ) => {
    // 主题取**点击瞬间**的设置（键盘入口的闭包可能是首帧的旧值）
    const { currentTheme: theme, isDark: dark } = useSettingsStore.getState()
    try {
      await openPresentationWindow({
        content: tab.content,
        title: tab.name,
        initialSlide: index,
        initialFragment: fragment,
        theme,
        dark,
        baseDir: tab.filePath ? dirOf(tab.filePath) : null,
        progressKey,
      }, screen)
      showToast(translate(getCurrentLang(), 'slideshow.screenOpened'))
    } catch (e) {
      console.error('[presentation] failed to open presentation window:', e)
      showToast(translate(getCurrentLang(), 'slideshow.screenFailed'))
    }
  }, [showToast])

  /** 在独立窗口/当前窗口进入演示（屏幕已选好；null = 当前窗口内全屏覆盖） */
  const beginPresentation = useCallback((screen: PresentationScreen | null) => {
    const tab = useEditorStore.getState().currentTab()
    if (!tab) return
    // 上次讲了一半（主动 Esc / 全屏被打断 / 切到别的窗口后关掉）：先问一句要不要接着讲。
    // 直接从头开始会毁掉刚建立的课堂节奏，也不能默认续播——老师可能就是想重讲。
    const key = presentationProgressKey(tab)
    const saved = loadPresentationProgress(key)
    if (key && saved) {
      // 文档可能被改过（增删页）：按当前页数夹取，别提示一个已经不存在 / 越界的页码
      const total = parseDeck(tab.content, tab.name).slides.length
      const progress = clampPresentationProgress(saved, total)
      if (hasResumableProgress(progress)) {
        setSlideJump(undefined)
        setResumePresentation({
          key,
          index: progress.index,
          fragment: progress.fragment,
          total: progress.total,
          screen,
        })
        return
      }
    }
    if (screen) {
      void openPresentationOn(tab, screen, key, 0, 0)
      return
    }
    // 没有可续播的进度：从工具栏「演示」进入，永远从第一页开始（清掉上次跳页残留）
    setSlideshowStart(undefined)
    setSlideshowFragStart(0)
    setSlideJump(undefined)
    // 先发起全屏再挂覆盖层：窗口放大与演示层渲染并行，避免「先显示演示、停顿、再放大」。
    // 重复调用是幂等的（快照幂等；macOS 简易全屏 / HTML5 全屏都已处于目标态时直接返回）。
    void enterFullscreen()
    setIsSlideshow(true)
  }, [openPresentationOn])

  // 进入演示模式：多屏时先选屏幕，单屏直接在当前窗口全屏
  const startSlideshow = useCallback(async () => {
    if (!useEditorStore.getState().currentTab()) return
    // 已经有独立演示窗口：不重复创建，也不抢焦点（用户可能正在主窗口工作）
    if (await isPresentationWindowOpen()) {
      showToast(translate(getCurrentLang(), 'slideshow.screenAlreadyOpen'))
      return
    }
    const screens = await listPresentationScreens()
    if (screens.length > 1) {
      setScreenPicker({ screens, selectedId: pickDefaultScreenId(screens) })
      return
    }
    beginPresentation(null)
  }, [beginPresentation, showToast])

  /** 屏幕选择确认：当前屏 → 应用内全屏；其他屏 → 独立演示窗口 */
  const confirmScreenChoice = useCallback(() => {
    const picker = screenPicker
    if (!picker) return
    const chosen = picker.screens.find((s) => s.id === picker.selectedId) ?? null
    setScreenPicker(null)
    beginPresentation(chosen && !chosen.isCurrent ? chosen : null)
  }, [screenPicker, beginPresentation])

  /** 用户选好「继续上次 / 从头开始」后真正进入演示 */
  const resumePresentationInto = useCallback((fromStart: boolean) => {
    const pending = resumePresentation
    if (!pending) return
    if (fromStart) clearPresentationProgress(pending.key)
    const index = fromStart ? 0 : pending.index
    const fragment = fromStart ? 0 : pending.fragment
    setResumePresentation(null)
    if (pending.screen) {
      const tab = useEditorStore.getState().currentTab()
      if (tab) void openPresentationOn(tab, pending.screen, pending.key, index, fragment)
      return
    }
    setSlideshowStart(index)
    setSlideshowFragStart(fragment)
    setSlideJump(undefined)
    void enterFullscreen()
    setIsSlideshow(true)
  }, [resumePresentation, openPresentationOn])

  /** 演示进度上报：每次翻页 / 展开片段记一条，退出或被中断后下次可续播 */
  const handleSlideshowProgress = useCallback((progress: { index: number; fragment: number; total: number }) => {
    if (progress.total <= 0) return
    const tab = useEditorStore.getState().currentTab()
    const key = presentationProgressKey(tab)
    if (!key) return
    savePresentationProgress(key, { ...progress, updatedAt: Date.now() })
  }, [])

  // 进入阅读模式（全屏、双页对开、真实分页）
  const startReader = useCallback(() => {
    const tab = useEditorStore.getState().currentTab()
    if (!tab) return
    setIsReader(true)
  }, [])

  /** 从指定页启动演示（PPTX 弹窗的「先看演示效果」/ 告警页码跳转） */
  const presentFromSlide = useCallback((index: number) => {
    setSlideshowStart(Math.max(0, index))
    setSlideshowFragStart(0)
    setSlideJump(undefined)
    void enterFullscreen()
    setIsSlideshow(true)
  }, [])

  /** 演示已打开时翻到指定页（导出告警里点页码） */
  const jumpToSlide = useCallback((index: number) => {
    slideJumpTokenRef.current += 1
    setSlideJump({ index, token: slideJumpTokenRef.current })
  }, [])

  /** 演示 HUD 的「导出 PPTX」：使用演示内**实际生效**的主题/明暗，而不是应用设置 */
  const openPptxFromSlideshow = useCallback((slideIndex: number, theme: string, dark: boolean) => {
    setPptxDialog({ theme, dark, currentSlide: slideIndex })
  }, [])

  // 将 AI 回复插入到编辑器光标处
  const handleAIInsert = useCallback((text: string) => {
    editorRef.current?.insertMarkdown(text)
  }, [])

  // 将 AI 回复作为新文档打开
  const handleAINewDoc = useCallback((text: string) => {
    openNewFile(text)
  }, [openNewFile])

  /** AI 工具的工作区能力：查看已打开文档、读写指定文档、新建后台文档标签。 */
  const agentWorkspace = useMemo<AgentWorkspace>(() => {
    const findTab = (query: string | null) => {
      const { tabs, activeTabId } = useEditorStore.getState()
      if (!query || query.trim() === '') return tabs.find((t) => t.id === activeTabId) ?? null
      const q = query.trim()
      const lower = q.toLowerCase()
      return (
        tabs.find((t) => t.id === q) ??
        tabs.find((t) => t.name === q) ??
        tabs.find((t) => t.filePath === q) ??
        tabs.find((t) => t.remote?.path === q) ??
        tabs.find((t) =>
          t.name.toLowerCase() === lower ||
          (t.filePath || '').toLowerCase().endsWith(lower) ||
          (t.remote?.path || '').toLowerCase().endsWith(lower),
        ) ??
        null
      )
    }

    return {
      listDocuments: (): OpenDocumentInfo[] => {
        const { tabs, activeTabId } = useEditorStore.getState()
        return tabs.map((t) => {
          const headings = [...t.content.matchAll(/^#{1,3}\s+(.+)$/gm)]
            .slice(0, 6)
            .map((m) => m[1].trim())
          return {
            id: t.id,
            name: t.name,
            filePath: t.filePath,
            remotePath: t.remote?.path ?? null,
            active: t.id === activeTabId,
            saved: t.isSaved,
            chars: t.content.length,
            headings,
          }
        })
      },
      readDocument: (query: string) => {
        const tab = findTab(query)
        if (!tab) return null
        const { activeTabId } = useEditorStore.getState()
        if (tab.id === activeTabId) {
          const fromEditor = editorRef.current?.documentContext()
          if (fromEditor) return fromEditor
        }
        return placeDocumentFromView(tab.content)
      },
      writeDocument: (query: string | null, text: string, position: WritePosition): WriteDocumentResult => {
        const tab = findTab(query)
        if (!tab) {
          return {
            ok: false,
            message: `No open document matches "${query ?? ''}". Call list_documents to see the open document ids and names.`,
          }
        }
        const store = useEditorStore.getState()
        const active = store.activeTabId === tab.id
        if (active) {
          const handle = editorRef.current?.beginAgentWrite(position)
          if (handle) {
            handle.append(text)
            handle.finish()
            return {
              ok: true,
              message: `Wrote ${text.length} characters into "${tab.name}" at the ${position === 'end' ? 'end' : 'cursor'}.`,
            }
          }
        }
        const current = useEditorStore.getState().tabs.find((t) => t.id === tab.id)
        if (!current) return { ok: false, message: 'The target document is no longer open.' }
        const prefix = position === 'end' ? endInsertionPrefix(current.content) : ''
        store.setTabContent(tab.id, current.content + prefix + text)
        store.markTabUnsaved(tab.id)
        return {
          ok: true,
          message: `Wrote ${text.length} characters into "${current.name}" at the ${position === 'end' ? 'end' : 'cursor'} (document tab is not active; it will be there when opened).`,
        }
      },
      createDocument: ({ title, content }): CreateDocumentResult => {
        const name = (title || '').trim() || 'AI 生成文档'
        const body = content ?? ''
        const id = useEditorStore.getState().createTab(name, body)
        return {
          ok: true,
          id,
          name,
          message: `Created new document "${name}" (id=${id})${body ? ` with ${body.length} characters` : ''}. Use write_document with document="${id}" to add more; it is available in a new tab.`,
        }
      },
    }
  }, [])

  // 组装独立文档 HTML：内联全部样式（主题/用户/KaTeX/基础排版），与预览还原度一致。
  // 拼装与打印规则都在 lib/exportHtml.ts，这里只负责把「预览现场」读出来：
  //   · 正文 innerHTML（图片在预览里已转 data URL）
  //   · 正文元素的**内联样式**（预览字体 / 字号 / 行高 / 正文列宽 —— innerHTML 带不走）
  //   · `<html>` 的内联样式（设置面板写入的 CSS 变量，漏搬就会退回主题默认字体字号）
  const buildExportHtml = useCallback(async (opts?: { print?: boolean; compat?: boolean }): Promise<string> => {
    const compat = !!opts?.compat
    const themeCss = document.getElementById('yizimarkdown-theme-css')?.textContent || ''
    const userCss = document.getElementById('yizimarkdown-user-css')?.textContent || ''
    const contentEl = document.querySelector<HTMLElement>('.editor-content')
    const tab = useEditorStore.getState().currentTab()
    const docTitle = tab ? (deriveDocumentTitle(tab.content) || tab.name.replace(/\.\w+$/, '')) : ''
    const docBaseDir = tab?.filePath ? dirOf(tab.filePath) : null
    // 导出模块按需加载：正文渲染 / 样式组装只在点导出时用到，避免拖大首屏主包。
    const [
      { renderExportBody, COMPAT_BASE_FONT_SIZE },
      { buildExportHtml: buildExportDocumentHtml },
      { default: exportBaseCss },
    ] = await Promise.all([
      import('./lib/exportBody'),
      import('./lib/exportHtml'),
      import('./styles/export-base.css?inline'),
    ])

    // Mermaid 的 SVG 颜色是渲染时烘进去的：导出 HTML 的明暗按钮不能只切 CSS，
    // 否则暗色下会保留亮色图的浅底/浅字。这里同时渲染亮色 + 暗色两版，
    // 由导出页 CSS 根据 .dark 切换；PDF 固定用亮色版，避免白纸上的深色图。
    const prepareMermaidForExport = async (html: string, print: boolean): Promise<string> => {
      if (!html.includes('mermaid')) return html
      const host = document.createElement('div')
      host.innerHTML = html
      const blocks = Array.from(host.querySelectorAll<HTMLElement>('.mermaid'))
      if (!blocks.length) return html

      const paletteEl = contentEl || document.body
      const root = document.documentElement
      const body = document.body
      const rootDark = root.classList.contains('dark')
      const bodyDark = body.classList.contains('dark')
      const readPalette = () => readThemePalette(paletteEl)

      root.classList.remove('dark')
      body.classList.remove('dark')
      const lightPalette = readPalette()
      root.classList.add('dark')
      body.classList.add('dark')
      const darkPalette = readPalette()
      root.classList.toggle('dark', rootDark)
      body.classList.toggle('dark', bodyDark)

      for (const el of blocks) {
        const code = el.getAttribute('data-source') || ''
        if (!code.trim()) continue
        if (print) {
          const svg = await renderMermaidSvgForHtml(code, lightPalette)
          if (svg) el.innerHTML = svg
          continue
        }
        const [lightSvg, darkSvg] = await Promise.all([
          renderMermaidSvgForHtml(code, lightPalette),
          renderMermaidSvgForHtml(code, darkPalette),
        ])
        if (lightSvg && darkSvg) {
          el.innerHTML = `<div class="mermaid-pair"><div class="mermaid-light">${lightSvg}</div><div class="mermaid-dark">${darkSvg}</div></div>`
        }
      }
      return host.innerHTML
    }

    // 始终从 Markdown 源码渲染一份导出正文：预览节点在源码 / 实时模式下是空的，
    // 直接读它的 innerHTML 会导出空白文档（预览还有防抖，刚输入完也可能读到旧内容）。
    // renderExportBody 与预览同源（插件 / 公式 / Mermaid / 代码行号 / 本地图片），
    // 并顺带从渲染后的标题元素取大纲，锚点 id 必然一致。
    const rendered = await renderExportBody({
      content: tab?.content ?? '',
      theme: currentTheme,
      enabledPlugins,
      pluginConfigs,
      docBaseDir,
      compat,
    })
    const description = rendered.text.replace(/\s+/g, ' ').trim().slice(0, 140)
    // KaTeX 样式含 20 个内联 woff2 字体（约 370 KB）；没有公式的文档不注入。
    const hasMath = /\bclass="[^"]*\bkatex\b/.test(rendered.html)

    if (compat) {
      const p = rendered.palette
      const compatBodyStyle = [
        `font-family:${p?.fontFamily || previewFontFamily}`,
        `font-size:${COMPAT_BASE_FONT_SIZE}px`,
        `line-height:${previewLineHeight}`,
        `max-width:${contentMaxWidth}px`,
        'margin:0 auto',
        'padding:24px 16px',
        'box-sizing:border-box',
        `background-color:${p?.bg || '#ffffff'}`,
        `color:${p?.text || '#222222'}`,
      ].join(';') + ';'
      return buildExportDocumentHtml({
        css: {
          base: '', math: hasMath ? katexCss : '', theme: '', user: '',
          outline: '', reader: '',
        },
        bodyHtml: rendered.html,
        bodyClass: `editor-content theme-${currentTheme}`,
        bodyStyle: compatBodyStyle,
        rootStyle: '',
        title: docTitle || 'YiziMarkdown',
        description,
        lang: document.documentElement.lang || getCurrentLang() || 'zh-CN',
        theme: currentTheme,
        isDark: false,
        outline: { title: t('sidebar.outline'), items: rendered.outline },
        print: false,
        tocFrame: false,
        codeBlockLineNumbers,
        compat: true,
        compatPalette: p,
      })
    }

    const bodyHtml = await prepareMermaidForExport(rendered.html, !!opts?.print)
    return buildExportDocumentHtml({
      css: {
        base: exportBaseCss,
        math: hasMath ? katexCss : '',
        theme: themeCss,
        user: userCss,
        outline: exportTocCss,
        reader: exportReaderCss,
      },
      bodyHtml,
      bodyClass: contentEl?.className || `editor-content prose prose-lg max-w-none theme-${currentTheme}`,
      bodyStyle: contentEl?.getAttribute('style') || '',
      rootStyle: document.documentElement.getAttribute('style') || '',
      title: docTitle || 'YiziMarkdown',
      description,
      lang: document.documentElement.lang || getCurrentLang() || 'zh-CN',
      theme: currentTheme,
      isDark,
      // PDF/打印**不带**侧栏：侧边栏是屏幕导航元素，不该出现在纸面上。
      outline: opts?.print ? undefined : { title: t('sidebar.outline'), items: rendered.outline },
      print: !!opts?.print,
      tocFrame,
      codeBlockLineNumbers,
    })
  }, [currentTheme, isDark, t, tocFrame, codeBlockLineNumbers, enabledPlugins, pluginConfigs, previewFontFamily, previewFontSize, previewLineHeight, contentMaxWidth])

  /** 构建插件导出上下文：预览现场 + 主题 CSS + 文档元信息。 */
  const buildPluginExportSource = useCallback((tab: ReturnType<typeof currentTab>): PluginExportSource | null => {
    if (!tab) return null
    const contentEl = document.querySelector<HTMLElement>('.editor-content')
    const themeCss = document.getElementById('yizimarkdown-theme-css')?.textContent || ''
    const userCss = document.getElementById('yizimarkdown-user-css')?.textContent || ''
    const fm = splitFrontMatter(tab.content).meta
    const sep = tab.filePath ? Math.max(tab.filePath.lastIndexOf('\\'), tab.filePath.lastIndexOf('/')) : -1
    return {
      content: tab.content,
      title: deriveDocumentTitle(tab.content) || tab.name || 'Untitled',
      author: fm.author,
      date: fm.date,
      filePath: tab.filePath,
      docBaseDir: tab.filePath && sep >= 0 ? tab.filePath.substring(0, sep) : null,
      bodyHtml: contentEl?.innerHTML || '',
      bodyClass: contentEl?.className || `editor-content prose prose-lg max-w-none theme-${currentTheme}`,
      bodyStyle: contentEl?.getAttribute('style') || '',
      rootStyle: document.documentElement.getAttribute('style') || '',
      css: { base: globalsCss, math: katexCss, theme: themeCss, user: userCss, outline: exportTocCss },
      theme: currentTheme,
      isDark,
      locale: getCurrentLang(),
    }
  }, [currentTheme, isDark])

  const handleExport = useCallback(async (format: string, docxOptions?: DocxExportOptions, htmlOptions?: HtmlExportOptions) => {
    const tab = currentTab()
    if (!tab) return
    // 新一次导出开始时先收起上一次的完成弹窗
    setExportResultPath(null)

    // PPTX 不是「立即写盘」：先开弹窗（范围/备注/页脚/超页策略），由弹窗自己选路径再生成。
    // 这里只把「入口主题/明暗」传进去（工具栏入口 = 应用当前设置）。
    if (format === 'pptx') {
      setPptxDialog({ theme: currentTheme, dark: isDark })
      return
    }
    // 插件导出（EPUB 等）先开控制面板，不直接写盘
    const pluginMatch = getEnabledExporters(enabledPlugins).find((e) => e.format === format)
    if (pluginMatch) {
      setPluginExportDialog({ pluginId: pluginMatch.pluginId, format })
      return
    }

    // 有路径沿用文件名；无路径从文档推导（元信息 title → 第一个标题行），推不出用 document
    // 口径见 lib/exportName.ts —— PPTX 弹窗与这里共用同一个函数
    const baseName = deriveExportBaseName({ content: tab.content, filePath: tab.filePath })
    let ext = 'txt'

    switch (format) {
      case 'html': ext = 'html'; break
      case 'md': ext = 'md'; break
      case 'txt': ext = 'txt'; break
      case 'docx': ext = 'docx'; break
      case 'pdf': ext = 'pdf'; break
      case 'epub': ext = 'epub'; break
    }

    // 弹出保存文件对话框
    const savedPath = await invokeTauri<string | null>('save_file_dialog', {
      fileName: baseName + '.' + ext,
      extensions: [ext],
    })

    if (!savedPath) return  // 用户取消

    // 导出的文档里是否含目录域：含则成功后补一句「按 F9 更新页码」提示
    let tocIncluded = false

    try {
      if (format === 'docx') {
        // 相对图片以 md 所在目录为基准解析
        const lastSep = tab.filePath ? Math.max(tab.filePath.lastIndexOf('\\'), tab.filePath.lastIndexOf('/')) : -1
        const baseDir = tab.filePath && lastSep >= 0 ? tab.filePath.substring(0, lastSep) : null
        const cs = getComputedStyle(document.documentElement)
        /**
         * 把主题变量解析成具体颜色。
         * 变量值可能是 `var(...)` 链（如 `--font-editor: var(--font-sans)`），
         * 交给浏览器解析后取 computed 值；值非法时浏览器会丢弃，此时用兜底色。
         */
        const probe = document.createElement('span')
        probe.style.display = 'none'
        document.body.appendChild(probe)
        const colorVar = (name: string, fallback: string) => {
          const raw = cs.getPropertyValue(name).trim()
          if (!raw) return fallback
          probe.style.color = ''
          probe.style.color = raw
          if (!probe.style.color) return fallback
          return getComputedStyle(probe).color || fallback
        }
        const accentRaw = colorVar('--editor-cursor', isDark ? '#8ab4f8' : '#0066cc')
        const textRaw = colorVar('--editor-text', '#333333')
        const mono = (cs.getPropertyValue('--font-mono') || '').trim() || 'Consolas'
        // 表格样式对齐预览：表头底色 --editor-surface、网格线 --editor-border
        const surfaceRaw = colorVar('--editor-surface', '#f5f5f5')
        const borderRaw = colorVar('--editor-border', '#dddddd')
        probe.remove()
        // docx 页面恒为白底：暗色主题的亮色正文/近黑底色不可照搬（见 lib/docxPalette.ts），
        // 顺带把 rgb()/#rgb 归一成 #rrggbb（Rust 侧只解析十六进制）
        let palette = buildDocxPalette({
          isDark,
          accent: accentRaw,
          text: textRaw,
          surface: surfaceRaw,
          border: borderRaw,
        })
        // 导出弹窗关闭「主题色」：标题、表头、代码高亮统一走黑白灰，不跟随当前主题
        if (docxOptions?.themeColors === false) {
          palette = { text: '#000000', accent: '#000000', surface: '#f5f5f5', border: '#dddddd' }
        }
        // Word 版式的单一事实源：标题比例、段距、引用/代码/表格间距、目录层级
        // 都在这里定死，Rust 只负责序列化，不再自己猜一套值。
        const docxLayout = buildDocxLayout(previewFontFamily, mono, {
          // 弹窗「字体跟随预览」：关闭时由 layout 换成 Word 经典默认字体（含标题字体）
          followPreviewFont: docxOptions?.followPreviewFont !== false,
        })
        // 弹窗「跟随预览」：字号与行距都取预览设置；关闭才用规范版式（A4 / 11pt / 1.5）
        if (docxOptions?.followPreview !== false) {
          docxLayout.body.followPreviewSize = true
          docxLayout.body.lineHeight = previewLineHeight
        }
        // DOCX 只能读 Markdown：先把预览里已经「不是 Markdown」的内容落回可解析形式
        //   · [toc] → DOCX_TOC_MARKER（Rust 侧输出真正的 TOC 域）
        //   · ```mermaid → SVG data URL（白底 palette，Rust 转 PNG/SVG 嵌入）
        const docxMermaidPalette: ThemePalette = {
          bg: '#ffffff',
          text: palette.text,
          accent: palette.accent,
          surface: palette.surface,
          border: palette.border,
          secondaryText: palette.text,
          fontFamily: previewFontFamily,
          fontMono: mono,
          isDark: false,
        }
        const docxMd = await prepareMarkdownForDocx(
          tab.content,
          (code) => renderMermaidSvgForExport(code, docxMermaidPalette, false),
          docxLayout.toc.maxLevel,
        )
        tocIncluded = docxMd.includes(DOCX_TOC_MARKER)
        // 用 invokeTauriOrThrow：导出失败必须抛错显示，不能吞错假装成功
        await invokeTauriOrThrow('export_docx', {
          path: savedPath,
          md: docxMd,
          baseDir,
          theme: {
            accent: palette.accent,
            text: palette.text,
            font: previewFontFamily,
            monoFont: mono,
            surface: palette.surface,
            border: palette.border,
            // 预览字号/行高：docx 必须与用户设定的预览排版一致
            // （此前固定 11pt / 1.5 倍行距，与预览的 20px / 2.0 完全不符）
            fontSizePx: previewFontSize,
            lineHeight: previewLineHeight,
            // 代码块语法高亮：直接读预览 DOM（分词与颜色都与预览一致，见该函数注释）。
            // 暗色主题的 token 是给深色页面配的亮色，导出到白底文档要压暗（同 palette 的处理）
            codeHighlights: docxOptions?.themeColors === false
              ? { styles: {}, blocks: {} }
              : collectCodeHighlights(document.querySelector('.editor-content'), {
                isDark,
                baseColor: palette.text,
              }),
            // 目录标题同理跟随界面语言：Word 里 TOC 域上方那行字由 Rust 侧写出，
            // 它看不到前端 i18n，只能由这里把词条传过去（`reader.toc`，与预览那块同一个键）
            tocTitle: translate(getCurrentLang(), 'reader.toc'),
            // 目录边框/背景：跟随右上角开关；关闭「导出主题色」时一律无框无背景
            tocFrame: docxOptions?.themeColors !== false && tocFrame,
            layout: docxLayout,
          },
        })
      } else if (format === 'pdf') {
        // 纸面不带 dark、固定白底；正文与 Mermaid 亮色版由 buildExportHtml 从源码渲染，
        // 不再依赖预览 DOM（源码 / 实时模式下预览节点是空的）。
        await invokeTauriOrThrow('export_pdf', {
          path: savedPath,
          html: await buildExportHtml({ print: true }),
        })
      } else {
        let output = ''
        if (format === 'html') {
          // 完整独立 HTML：内联主题/用户/KaTeX 样式，与预览显示一致
          output = await buildExportHtml({ compat: htmlOptions?.mode === 'compat' })
        } else if (format === 'md') {
          output = tab.content
        } else {
          output = tab.content
            .replace(/^#{1,6}\s/gm, '')
            .replace(/\*\*\*(.+?)\*\*\*/g, '$1')
            .replace(/\*\*(.+?)\*\*/g, '$1')
            .replace(/\*(.+?)\*/g, '$1')
            .replace(/~~(.+?)~~/g, '$1')
            .replace(/`([^`]+)`/g, '$1')
            .replace(/```[\s\S]*?```/g, '')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/!\[([^\]]*)\]\([^)]+\)/g, '')
            .replace(/^[-*+]\s/gm, '')
            .replace(/^\d+\.\s/gm, '')
            .replace(/^>\s/gm, '')
            .replace(/\|/g, '')
            .replace(/---/g, '')
        }
        await invokeTauri('save_file', { path: savedPath, content: output })
      }
      const exported = t('app.exported', { name: savedPath.split('\\').pop() || 'file' })
      // 目录页码是前端按页高估算的，可能不准；Word 里更新域即可校正，提示停留久一点
      showToast(
        tocIncluded ? `${exported} · ${t('docx.tocHint')}` : exported,
        tocIncluded ? 6000 : 2000,
      )
      // 保存对话框型导出（docx / pdf / html / md / txt）：成功后提供打开文件/目录
      setExportResultPath(savedPath)
    } catch (e) {
      console.error('[export] failed:', e)
      showToast(t('app.exportFailed'))
    }
  }, [currentTab, showToast, buildExportHtml, previewFontFamily, isDark, previewFontSize, previewLineHeight, enabledPlugins, pluginConfigs, currentTheme, tocFrame])

  const handleFolderChange = useCallback((folderPath: string) => {
    setCurrentFolder(folderPath)
  }, [])

  const handleNavigateToLine = useCallback((target: { id: string; line: number }) => {
    editorRef.current?.navigateToLine(target)
  }, [])

  // 计算当前活跃tab的信息用于StatusBar
  const tab = currentTab()
  const content = tab?.content || ''
  const filePath = tab?.filePath || null
  const isSaved = tab?.isSaved ?? true
  const viewMode = tab?.viewMode || 'edit'

  // 状态 ref 同步（toggle 里用 ref 判定，避免同一次事件里连按两次读到旧值）
  zenModeRef.current = zenMode

  // 禅境只在源码 / 实时成立：切到分栏、预览，或进入阅读 / 演示 → 自动退出（不做动画，让位给新模态）
  useEffect(() => {
    if (!zenMode) return
    if (!zenAllowedForViewMode(viewMode)) setZenMode(false)
  }, [zenMode, viewMode])

  useEffect(() => {
    if (zenMode && (isReader || isSlideshow)) setZenMode(false)
  }, [zenMode, isReader, isSlideshow])

  // 禅模式锚点：工具栏会整体收折，但开关按钮必须**原地不动**（定海神针）。
  // 进入时立刻浮出同坐标的按钮（和工具栏里的原按钮完全重合，视觉上等于没动）；
  // 退出时等所有块展开完才卸载 —— 原按钮从收折中展开的过程中，浮层一直盖在它上面。
  const zenAnchorClearRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (zenAnchorClearRef.current) {
      clearTimeout(zenAnchorClearRef.current)
      zenAnchorClearRef.current = null
    }
    const measure = () => {
      const el = document.getElementById('zen-anchor')
      if (!el) return
      const r = el.getBoundingClientRect()
      setZenAnchor({ left: r.left, top: r.top, width: r.width, height: r.height })
    }
    if (zenMode) {
      measure()
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    // 退出：位置保持不变，等退出动画播完再卸下浮层（与展开出来的原按钮无缝交接）
    zenAnchorClearRef.current = setTimeout(() => {
      zenAnchorClearRef.current = null
      setZenAnchor(null)
    }, zenExitTotalMs + 80)
    return () => {
      if (zenAnchorClearRef.current) {
        clearTimeout(zenAnchorClearRef.current)
        zenAnchorClearRef.current = null
      }
    }
  }, [zenMode])

  // 禅模式里滚动条默认隐形（只把拇指画成透明，**不改宽度**，否则内容会位移）；
  // 鼠标一动就显形，静止 1.4s 再隐去。
  useEffect(() => {
    if (!zenMode) {
      setZenScrollVisible(false)
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const showScrollbar = () => {
      setZenScrollVisible(v => (v ? v : true))
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => setZenScrollVisible(false), ZEN_TIMING.scrollLinger)
    }
    window.addEventListener('pointermove', showScrollbar, { passive: true })
    window.addEventListener('wheel', showScrollbar, { passive: true })
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('pointermove', showScrollbar)
      window.removeEventListener('wheel', showScrollbar)
    }
  }, [zenMode])

  // 导出时解析相对图片的基准目录（与 DOCX 导出同一规则：Markdown 文件所在目录）
  const docBaseDir = (() => {
    if (!tab?.filePath) return null
    const sep = Math.max(tab.filePath.lastIndexOf('\\'), tab.filePath.lastIndexOf('/'))
    return sep > 0 ? tab.filePath.substring(0, sep) : null
  })()

  const wordCount = content.length
  const readingTime = Math.max(1, Math.ceil(wordCount / 300))
  // 启用插件声明的导出能力（如 EPUB）；未启用时菜单里不出现
  const pluginExports = getEnabledExporters(enabledPlugins)

  // Esc 关闭快捷键大全面板
  useEffect(() => {
    if (!showShortcutsPanel) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowShortcutsPanel(false)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [showShortcutsPanel])

  return (
    <div
      ref={appShellRef}
      className={`app-container theme-transition${zenMode ? ' zen-mode' : ''}${zenIdle ? ' zen-idle' : ''}${zenAwake ? ` zen-awake-${zenAwake}` : ''}${zenScrollVisible ? ' zen-scroll-active' : ''}`}
    >
      {/* 禅模式：顶部 6px 透明拖拽带（无可见元素，只让窗口拖得动；全屏禁用） */}
      {zenMode && (
        <div
          className="zen-drag-strip"
          onMouseDown={handleZenDragStrip}
          onDoubleClick={handleZenDragStripDoubleClick}
        />
      )}
      {/* 暗角：常驻元素，靠 zen-mode 切 opacity —— 伪元素做不出「退出时淡出」 */}
      <div
        className="zen-vignette"
        aria-hidden="true"
        style={{
          ['--zen-vignette-color' as any]: isDark ? 'rgba(0,0,0,0.08)' : 'rgba(0,0,0,0.035)',
        }}
      />
      {/* 进出场的淡光晕：每次切换换 key 重播；只在动画期间可见（infinite 无，播完停） */}
      {zenHaloKey > 0 && (
        <div key={zenHaloKey} className="zen-halo" aria-hidden="true" />
      )}
      {/* 禅模式锚点按钮：与工具栏里 #zen-anchor 同位置；工具栏淡出后它留在这里，
          既是"你在禅模式里"的状态锚，也是退出通道；周围有一圈极浅的持续涟漪 */}
      {zenAnchor && (
        <button
          className="zen-anchor-float"
          style={{
            left: zenAnchor.left,
            top: zenAnchor.top,
            width: zenAnchor.width,
            height: zenAnchor.height,
          }}
          onClick={() => toggleZenMode(false)}
          title={t('zen.exit')}
          aria-label={t('zen.exit')}
        >
          <ZenIcon size={20} />
          <span className="zen-anchor-ripple" aria-hidden="true" />
        </button>
      )}
      {/* 禅模式自绘滚动条：不占布局、鼠标动才显形（原生 overlay 滚动条做不到这点）。
          右侧 AI 面板被消隐时仍占布局，细条要贴窗口右缘，否则会悬在屏幕中间。 */}
      <ZenScrollIndicator
        active={zenScrollVisible}
        suppressed={zenTransitioning}
        stickRight={zenMode && aiPanelOpen && zenAwake !== 'right'}
      />

      <Toolbar 
        onNew={handleNewFile}
        onNewFromTemplate={handleNewFromTemplate}
        onOpen={handleOpenFile}
        onSave={handleSaveFile}
        onToggleSidebar={() => setSidebarVisible(!sidebarVisible)}
        onToggleDark={() => setField('isDark', !isDark)}
        onInsertMarkdown={handleInsertMarkdown}
        onInsertFootnote={() => editorRef.current?.insertFootnote()}
        onSaveAs={handleSaveAs}
        onSaveToCloud={handleSaveToCloud}
        onExport={(format) => {
          // DOCX 先开选项弹窗（主题色 / 字号行距），确认后由弹窗回调再走保存对话框
          if (format === 'docx') { setDocxDialogOpen(true); return }
          // HTML 先选标准 / 兼容
          if (format === 'html') { setHtmlDialogOpen(true); return }
          handleExport(format)
        }}
        pluginExports={pluginExports.map(({ format, labelKey }) => ({ format, labelKey }))}
        onSearch={handleSearchToggle}
        onSettings={handleSettings}
        onPresent={startSlideshow}
        onRead={startReader}
        onAIChat={() => updateSettings({ aiPanelOpen: !aiPanelOpen })}
        onAIWrite={() => editorRef.current?.openAIWrite()}
        isDark={isDark}
        previewMode={viewMode === 'preview'}
        onUndo={() => editorRef.current?.undo()}
        onRedo={() => editorRef.current?.redo()}
        onZen={() => toggleZenMode()}
      />
      
      <TabBar onNew={handleNewFile} onPresent={startSlideshow} />
      
      <div className="app-body">
        <Sidebar 
          visible={sidebarVisible} 
          currentFile={filePath}
          currentFolder={currentFolder}
          content={content}
          onFileSelect={handleFileSelect}
          onFolderChange={handleFolderChange}
          onNavigateToLine={handleNavigateToLine}
          isRemote={!!tab?.remote}
          onOpenRemote={handleOpenRemote}
          onRequestSettings={() => { setSettingsDefaultTab('cloud'); setIsSettingsOpen(true) }}
          activeHeadingId={useEditorStore(s => s.activeHeadingId)}
        />
        
        {/* 内容区（含侧边栏切换按钮） */}
        <div 
          className="relative flex-1 min-w-0 flex flex-col"
          onMouseDown={(e) => {
            // 阻止事件冒泡到外层，防止焦点跑到非编辑元素上
            // 但不阻止默认行为，保留浏览器原生的焦点分配机制
            // （语音输入法依赖 mousedown → focus 事件链来定位输入目标）
            const target = e.target as HTMLElement
            if (!target.closest('input') && !target.closest('textarea') && !target.closest('button')) {
              e.stopPropagation()
            }
          }}
        >
          <button
            onClick={() => setSidebarVisible(!sidebarVisible)}
            className="zen-fade-aux absolute top-1 left-1 z-10 w-6 h-6 flex items-center justify-center rounded
              text-[var(--editor-text)] opacity-40 hover:opacity-100 hover:bg-[var(--editor-hover)]
              transition-opacity duration-150"
            title={sidebarVisible ? t('app.collapseSidebar') : t('app.expandSidebar')}
          >
            {sidebarVisible ? <PanelLeftClose size={14} /> : <PanelLeft size={14} />}
          </button>

          {/* 首页 or 编辑器 */}
          {activeTabId === null ? (
            <HomePage onOpenFile={handleOpenRecent} />
          ) : activePending ? (
            // 正文正从磁盘恢复：先不挂编辑器 —— 否则空内容会先进 CodeMirror，
            // 等恢复回来的正文再同步过去就与视图对不上了（编辑器有焦点时它还会跳过同步）
            <div
              className="flex-1 flex items-center justify-center gap-2 text-sm"
              style={{ background: 'var(--editor-bg)', color: 'var(--editor-text)', opacity: 0.6 }}
            >
              <Loader2 size={14} className="animate-spin" />
              <span>{t('app.restoring')}</span>
            </div>
          ) : (
            <Editor 
              ref={editorRef}
              content={content} 
              onChange={updateContent}
              isSearchOpen={isSearchOpen}
              onSearchToggle={handleSearchToggle}
              viewMode={viewMode}
              onCursorChange={(pos) => setCursorPosition({ line: pos.line, column: pos.column })}
              onToast={showToast}
              themeRevision={themeCssRevision}
              suppressSelectionToolbar={overlayOpen}
            />
          )}
        </div>

        {/* AI 侧边聊天面板（v0.2.0）：与左侧文件/大纲对称的右侧面板 */}
        {aiPanelMounted && (
          <Suspense fallback={null}>
            <AIChatPanel
              open={aiPanelOpen}
              onClose={() => updateSettings({ aiPanelOpen: false })}
              docContent={tab?.content || ''}
              docName={tab?.name || ''}
              docKey={sessionDocKey(tab)}
              onUndoTask={(steps) => editorRef.current?.undo(steps)}
              onInsert={handleAIInsert}
              onNewDoc={handleAINewDoc}
              onManageSkills={() => { setSettingsDefaultTab('skills'); setIsSettingsOpen(true) }}
              getDocument={() => {
                // 编辑器在就用它的块（带光标位置）；预览模式没有 CodeMirror,
                // 用标签页里的内容建一份 —— 只读问答仍然可用。
                const fromEditor = editorRef.current?.documentContext()
                if (fromEditor) return fromEditor
                const content = tab?.content ?? ''
                return content.trim() ? placeDocumentFromView(content) : null
              }}
              canPropose={() => editorRef.current !== null}
              workspace={agentWorkspace}
              beginAgentWrite={(target) => {
                if (target === 'new_document') {
                  const id = useEditorStore.getState().createTab('AI 生成文档', '')
                  let content = ''
                  let closed = false
                  return {
                    append: (text) => {
                      if (closed || text === '') return
                      content += text
                      const store = useEditorStore.getState()
                      store.setTabContent(id, content)
                      store.markTabUnsaved(id)
                    },
                    finish: () => {
                      if (closed) return
                      closed = true
                      // 等会话落盘（250ms）后再切到新文档，避免切标签立刻取消当前会话。
                      window.setTimeout(() => {
                        const store = useEditorStore.getState()
                        if (store.tabs.some((t) => t.id === id)) store.switchTab(id)
                      }, 450)
                    },
                    rollback: () => {
                      if (closed) return
                      closed = true
                      useEditorStore.getState().forceCloseTab(id)
                    },
                  }
                }
                return editorRef.current?.beginAgentWrite(target) ?? null
              }}
              onPropose={(edits) => {
                // 预览模式下没有 CodeMirror，卡片无处可画 —— 说一声让人切过去。
                if (tab?.viewMode === 'preview') {
                  showToast(t('ai.proposalHiddenInPreview'), 4000)
                  return
                }
                editorRef.current?.showProposals(edits)
              }}
            />
          </Suspense>
        )}
      </div>
      
      <StatusBar 
        wordCount={wordCount}
        readingTime={readingTime}
        cursorLine={cursorPosition.line}
        cursorColumn={cursorPosition.column}
        filePath={filePath}
        isSaved={isSaved}
        isPreviewMode={viewMode === 'preview'}
        onTogglePreview={(preview: boolean) => useEditorStore.getState().updateViewMode(preview ? 'preview' : 'edit')}
        onToggleSidebar={() => setSidebarVisible(!sidebarVisible)}
        onOpenAbout={() => { setSettingsDefaultTab('about'); setIsSettingsOpen(true) }}
        storageWarning={storageWarning}
        onStorageWarningClick={openStorageCleanup}
        updateVersion={updateAvailableVersion}
      />
      
      {settingsMounted && (
        <Suspense fallback={null}>
          <SettingsModal
            isOpen={isSettingsOpen}
            onClose={() => setIsSettingsOpen(false)}
            defaultTab={settingsDefaultTab as any}
          />
        </Suspense>
      )}

      {/* 远程冲突：绝不静默覆盖，交由用户决策 */}
      <Dialog
        open={conflict !== null}
        onClose={() => setConflict(null)}
        title={t('cloud.conflictTitle')}
        width={380}
      >
        <p className="text-[0.8125rem] text-[var(--editor-text)] mb-2">
          {t('cloud.conflictBody', { name: conflict?.name ?? '' })}
        </p>
        <p className="text-[0.6875rem] text-[var(--sidebar-text)] mb-3">{t('cloud.conflictHint')}</p>
        <div className="flex flex-col gap-2">
          <button onClick={handleConflictOverwrite} className="settings-btn-primary">
            {t('cloud.conflictOverwrite')}
          </button>
          <button onClick={handleConflictReload} className="settings-btn-secondary">
            {t('cloud.conflictReload')}
          </button>
        </div>
      </Dialog>

      {/* 继续上次演示：退出演示 / 切窗口被打断后再进来，不必从封面重讲 */}
      <Dialog
        open={resumePresentation !== null}
        onClose={() => setResumePresentation(null)}
        title={t('slideshow.resumeTitle')}
        width={380}
      >
        <p className="text-[0.8125rem] text-[var(--editor-text)] mb-3">
          {t('slideshow.resumeBody', {
            index: (resumePresentation?.index ?? 0) + 1,
            total: resumePresentation?.total ?? 0,
          })}
        </p>
        <div className="flex justify-end gap-2">
          {/* 左：从头开始（次要）；右：继续演示（主操作，默认聚焦，回车即继续） */}
          <button onClick={() => resumePresentationInto(true)} className="settings-btn-secondary">
            {t('slideshow.resumeRestart')}
          </button>
          <button
            autoFocus
            onClick={() => resumePresentationInto(false)}
            className="settings-btn-primary"
          >
            {t('slideshow.resumeContinue')}
          </button>
        </div>
      </Dialog>

      {/* 多屏演示：选择在哪块屏幕全屏播放（主窗口保持可用） */}
      <Dialog
        open={screenPicker !== null}
        onClose={() => setScreenPicker(null)}
        title={t('slideshow.screenTitle')}
        width={420}
      >
        <p className="text-[0.8125rem] text-[var(--editor-text)] mb-3">
          {t('slideshow.screenHint')}
        </p>
        <div className="flex flex-col gap-2 mb-3">
          {screenPicker?.screens.map((screen, i) => {
            const selected = screenPicker.selectedId === screen.id
            return (
              <button
                key={screen.id}
                onClick={() => setScreenPicker((prev) => prev ? { ...prev, selectedId: screen.id } : prev)}
                className="flex items-center justify-between gap-3 px-3 py-2 rounded text-[0.8125rem] text-left"
                style={{
                  color: 'var(--editor-text)',
                  border: `1px solid ${selected ? 'var(--editor-accent)' : 'var(--editor-border)'}`,
                  background: selected ? 'var(--editor-hover)' : 'transparent',
                }}
              >
                <span className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className="inline-block rounded-full"
                    style={{
                      width: 8,
                      height: 8,
                      background: selected ? 'var(--editor-accent)' : 'var(--editor-border)',
                    }}
                  />
                  <span>{t('slideshow.screenLabel', { n: i + 1 })}</span>
                  <span className="text-[0.6875rem] text-[var(--sidebar-text)]">
                    {screen.width}×{screen.height}
                  </span>
                </span>
                {screen.isCurrent && (
                  <span className="text-[0.6875rem] text-[var(--sidebar-text)] shrink-0">
                    {t('slideshow.screenCurrent')}
                  </span>
                )}
              </button>
            )
          })}
        </div>
        <div className="flex justify-end gap-2">
          <button onClick={() => setScreenPicker(null)} className="settings-btn-secondary">
            {t('slideshow.screenCancel')}
          </button>
          <button autoFocus onClick={confirmScreenChoice} className="settings-btn-primary">
            {t('slideshow.screenStart')}
          </button>
        </div>
      </Dialog>

      {/* 打开已缓存云端文档时的版本决策：不静默覆盖，也不用旧内容盖掉新云端版本 */}
      <Dialog
        open={remoteVersion !== null}
        onClose={handleRemoteVersionDismiss}
        title={t(remoteVersion?.missing ? 'cloud.versionMissingTitle' : 'cloud.versionTitle')}
        width={470}
      >
        {remoteVersion && (
          <>
            <p className="text-[0.8125rem] text-[var(--editor-text)] mb-2">
              {t(remoteVersion.missing ? 'cloud.versionMissingBody' : 'cloud.versionBody', {
                name: remoteVersion.name,
              })}
            </p>

            {remoteVersion.comparison && (
              <>
                <p className="text-[0.6875rem] font-medium text-[var(--sidebar-text)] mb-1.5">
                  {t('cloud.versionCompareTitle')}
                </p>
                <div className="grid grid-cols-2 gap-2 mb-2">
                  {([
                    {
                      label: t('cloud.versionLocalLabel'),
                      bytes: remoteVersion.comparison.localBytes,
                      lines: remoteVersion.comparison.localLines,
                      hash: remoteVersion.comparison.localHash,
                      savedAt: remoteVersion.comparison.localSavedAt,
                    },
                    {
                      label: t('cloud.versionCloudLabel'),
                      bytes: remoteVersion.comparison.remoteBytes,
                      lines: remoteVersion.comparison.remoteLines,
                      hash: remoteVersion.comparison.remoteHash,
                      savedAt: remoteVersion.comparison.remoteSavedAt,
                    },
                  ] as const).map((side) => (
                    <div
                      key={side.label}
                      className="rounded px-2.5 py-2 text-[0.6875rem] text-[var(--sidebar-text)]"
                      style={{ background: 'var(--editor-hover)' }}
                    >
                      <div className="font-medium text-[var(--editor-text)] mb-1">{side.label}</div>
                      <div className="flex justify-between gap-2">
                        <span>{t('cloud.versionBytes')}</span>
                        <span className="tabular-nums">{formatByteCount(side.bytes)}</span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span>{t('cloud.versionLines')}</span>
                        <span className="tabular-nums">{side.lines}</span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span>{t('cloud.versionSavedAt')}</span>
                        <span className="tabular-nums">{formatSavedAt(side.savedAt) || '—'}</span>
                      </div>
                      <div className="mt-1 break-all">
                        {t('cloud.versionHash', { hash: side.hash.slice(0, 16) })}
                      </div>
                    </div>
                  ))}
                </div>
                <p className="text-[0.6875rem] text-[var(--sidebar-text)] mb-2">
                  {remoteVersion.comparison.firstDiffLine != null
                    ? t('cloud.versionFirstDiff', { line: remoteVersion.comparison.firstDiffLine })
                    : t('cloud.versionNoLineDiff')}
                </p>
              </>
            )}

            {remoteVersion.localDirty && !remoteVersion.missing && (
              <p className="text-[0.6875rem] mb-2" style={{ color: 'var(--danger)' }}>
                {t('cloud.versionDirty')}
              </p>
            )}

            <div className="flex flex-col gap-2 mt-3">
              {remoteVersion.missing ? (
                <>
                  <button onClick={handleRemoteVersionReupload} className="settings-btn-primary">
                    {t('cloud.versionReupload')}
                  </button>
                  <button onClick={handleRemoteVersionSaveCopy} className="settings-btn-secondary">
                    {t('cloud.versionSaveCopy')}
                  </button>
                </>
              ) : (
                <>
                  <button onClick={handleRemoteVersionUseCloud} className="settings-btn-primary">
                    {t('cloud.versionUseCloud')}
                  </button>
                  <button onClick={handleRemoteVersionKeepLocal} className="settings-btn-secondary">
                    {t('cloud.versionKeepLocal')}
                  </button>
                  <button onClick={handleRemoteVersionSaveCopy} className="settings-btn-secondary">
                    {t('cloud.versionSaveCopy')}
                  </button>
                </>
              )}
              <button
                onClick={handleRemoteVersionDismiss}
                className="text-[0.75rem] text-[var(--sidebar-text)] hover:text-[var(--editor-accent)] underline"
              >
                {t('cloud.versionCancel')}
              </button>
            </div>
          </>
        )}
      </Dialog>

      {/* 清理本地缓存：状态栏那个 ⚠ 点开。「清理已保存文件的缓存」是安全动作；
          「清空全部缓存」会丢掉未保存内容的本地副本，所以要点两下 */}
      <Dialog
        open={storageCleanup !== null}
        onClose={() => setStorageCleanup(null)}
        title={t('app.storageCleanupTitle')}
        width={400}
      >
        {storageCleanup?.reason && (
          <p className="text-[0.75rem] mb-2" style={{ color: 'var(--danger)' }}>{storageCleanup.reason}</p>
        )}
        <p className="text-[0.8125rem] text-[var(--editor-text)] mb-3">
          {t('app.storageUsage', {
            chars: (storageCleanup?.usage?.chars ?? 0).toLocaleString(),
            limit: WEBVIEW2_QUOTA_CHARS.toLocaleString(),
          })}
        </p>
        <div className="flex flex-col gap-1.5">
          <button onClick={() => runStorageCleanup('safe')} className="settings-btn-primary">
            {t('app.storageCleanupSafe')}
          </button>
          <p className="text-[0.6875rem] text-[var(--sidebar-text)]">{t('app.storageCleanupSafeHint')}</p>

          {!storageCleanup?.confirmingAll ? (
            <button
              onClick={() => setStorageCleanup(s => (s ? { ...s, confirmingAll: true } : s))}
              className="settings-btn-secondary mt-2"
            >
              {t('app.storageCleanupAll')}
            </button>
          ) : (
            <div className="mt-2 flex flex-col gap-1.5">
              <p className="text-[0.6875rem]" style={{ color: 'var(--danger)' }}>{t('app.storageCleanupAllHint')}</p>
              <div className="flex gap-2">
                <button onClick={() => runStorageCleanup('all')} className="settings-btn-primary">
                  {t('common.confirm')}
                </button>
                <button
                  onClick={() => setStorageCleanup(s => (s ? { ...s, confirmingAll: false } : s))}
                  className="settings-btn-secondary"
                >
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          )}

          {storageCleanup?.result && (
            <p className="mt-2 text-[0.6875rem] text-[var(--sidebar-text)]">
              {storageCleanup.result.removed === 0
                ? t('app.storageCleanupNothing')
                : t('app.storageCleanupDone', { chars: storageCleanup.result.freedChars.toLocaleString() })}
            </p>
          )}
        </div>
      </Dialog>

      {/* 另存到云端：目录浏览器式选点（面包屑导航 + 文件夹列表 + 文件名输入） */}
      {cloudSave && (
        <Suspense fallback={null}>
          <CloudSaveDialog
            open
            initialPath={cloudSave.path}
            busy={cloudSaveBusy}
            error={cloudSaveError}
            onClose={() => setCloudSave(null)}
            onConfirm={(fullPath) => { void runCloudSave(fullPath) }}
          />
        </Suspense>
      )}
      

      
      {/* 快捷键大全面板 */}
      {showShortcutsPanel && (
        <>
          <div className="fixed inset-0 z-[2147483647]" onClick={() => setShowShortcutsPanel(false)} />
          <div 
            className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-[2147483647]
              w-[720px] max-h-[80vh] overflow-y-auto rounded-2xl shadow-2xl border border-[var(--editor-border)]
              bg-[var(--editor-bg)] text-[var(--editor-text)] px-8 py-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-2">
              <div>
                <h2 className="text-lg font-bold tracking-tight" style={{ color: 'var(--editor-text)' }}>{t('app.shortcutsTitle')}</h2>
                <p className="text-xs mt-0.5" style={{ color: 'var(--sidebar-text)' }}>{t('app.shortcutsHint')}</p>
              </div>
              <button 
                onClick={() => setShowShortcutsPanel(false)}
                className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors"
                style={{ color: 'var(--sidebar-text)', background: 'transparent' }}
                onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = 'var(--editor-hover)' }}
                onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = 'transparent' }}
                title={t('app.closeF1')}
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M3 3l8 8M11 3l-8 8"/>
                </svg>
              </button>
            </div>
            <ShortcutsPanel />
          </div>
        </>
      )}
      {/* 手动更新提示（macOS / 便携版 / Linux）：右下角卡片，Windows 安装版不会出现 */}
      <UpdateNotice />

      {toast.visible && (
        <div className="fixed bottom-12 left-1/2 -translate-x-1/2 px-4 py-2 bg-[var(--editor-text)] text-[var(--editor-bg)] text-sm rounded-lg shadow-lg z-[9999] pointer-events-none transition-opacity duration-300">
          {toast.message}
        </div>
      )}

      {/* 演示模式：应用内全屏覆盖层 */}
      {isSlideshow && (
        <Suspense fallback={fullScreenFallback}>
          <Slideshow
            content={tab?.content || ''}
            title={tab?.name || ''}
            enabledPlugins={enabledPlugins}
            pluginConfigs={pluginConfigs}
            currentTheme={currentTheme}
            isDark={isDark}
            initialSlide={slideshowStart}
            initialFragment={slideshowFragStart}
            onProgress={handleSlideshowProgress}
            jumpRequest={slideJump}
            interactionSuspended={pptxDialog !== null}
            onExportPptx={openPptxFromSlideshow}
            onExit={() => {
              setIsSlideshow(false)
              setSlideshowStart(undefined)
              setSlideshowFragStart(0)
              setSlideJump(undefined)
              setPptxDialog(null)
            }}
          />
        </Suspense>
      )}

      {/* 阅读模式：全屏、双页对开、分页阅读（Markdown 或 EPUB） */}
      {isReader && (epubSession || tab) && (
        <Suspense fallback={fullScreenFallback}>
          <Reader
            key={epubSession ? `epub:${epubSession.filePath || epubSession.title}` : tab?.id}
            content={tab?.content || ''}
            title={epubSession?.title || tab?.name || ''}
            filePath={epubSession?.filePath ?? tab?.filePath}
            book={epubSession?.book}
            windowMode={epubSession ? 'maximized' : 'fullscreen'}
            enabledPlugins={enabledPlugins}
            pluginConfigs={pluginConfigs}
            onExit={handleReaderExit}
          />
        </Suspense>
      )}

      {/* 导出 DOCX：先选主题色 / 字号行距，再走保存对话框 */}
      {docxDialogOpen && (
        <Suspense fallback={null}>
          <DocxExportDialog
            open
            onClose={() => setDocxDialogOpen(false)}
            onExport={(options) => { handleExport('docx', options) }}
          />
        </Suspense>
      )}

      {/* 导出 HTML：先选标准 / 兼容，再走保存对话框 */}
      {htmlDialogOpen && (
        <Suspense fallback={null}>
          <HtmlExportDialog
            open
            onClose={() => setHtmlDialogOpen(false)}
            onExport={(options) => { handleExport('html', undefined, options) }}
          />
        </Suspense>
      )}

      {/* 保存对话框型导出（DOCX / PDF / HTML / Markdown / TXT）的完成弹窗 */}
      {exportResultPath !== null && (
        <Suspense fallback={null}>
          <ExportResultDialog path={exportResultPath} onClose={() => setExportResultPath(null)} />
        </Suspense>
      )}

      {/* 导出 PPTX：工具栏 / 演示 HUD 共用同一个弹窗（弹窗内部先选路径再生成） */}
      {pptxDialog && tab && (
        <Suspense fallback={null}>
          <PptxExportDialog
            open
            onClose={() => setPptxDialog(null)}
          source={{
            content: tab.content,
            // 标题走与 DOCX 导出同一套推导（元信息 title → 第一个标题行），
            // 不再用 tab.name —— 未保存文档的 tab.name 是「未命名新文件」，
            // 会被当成演示标题，也会成为 PPTX 文档属性里的标题
            title: deriveDocumentTitle(tab.content) || '',
            filePath: tab.filePath,
            theme: pptxDialog.theme,
            dark: pptxDialog.dark,
            customCssBase,
            colStyle: slideColStyle,
            colAlign: slideColAlign,
            enabledPlugins,
            pluginConfigs,
            docBaseDir,
            currentSlide: pptxDialog.currentSlide,
          }}
          onPreview={() => {
            setPptxDialog(null)
            presentFromSlide(0)
          }}
          onJumpToSlide={(index) => {
            setPptxDialog(null)
            if (isSlideshow) jumpToSlide(index)
            else presentFromSlide(index)
          }}
          />
        </Suspense>
      )}

      {/* 插件导出（EPUB 等）：控制面板 → 保存路径 → 插件打包 */}
      {pluginExportDialog && tab && (() => {
        const pluginSource = buildPluginExportSource(tab)
        if (!pluginSource) return null
        return (
          <Suspense fallback={null}>
            <PluginExportDialog
              open
              pluginId={pluginExportDialog.pluginId}
              format={pluginExportDialog.format}
              source={pluginSource}
              defaultFileName={`${deriveExportBaseName({ content: tab.content, filePath: tab.filePath, fallback: 'document' })}.${pluginExportDialog.format}`}
              onClose={() => setPluginExportDialog(null)}
            />
          </Suspense>
        )
      })()}

      {/* 全应用共享右键菜单宿主（各功能区 openContextMenu 弹出） */}
      <ContextMenuHost />
    </div>
  )
}


// 快捷键大全面板内容组件（读取实时配置，非写死）
function ShortcutsPanel() {
  const { t } = useI18n()
  const map = getKeybindingsMap()
  // 文档内 AI 创作键不走 keybindings 体系（双击 Ctrl 是特殊手势），单独一行显示当前设置
  const inlineAIShortcut = useSettingsStore((s) => s.inlineAIShortcut)
  const categories = [...new Set(SHORTCUT_ACTIONS.map(a => a.categoryKey))]

  const Row = ({ kbd, label }: { kbd: string; label: string }) => (
    <div
      className="flex items-center gap-2.5 px-3 py-2 rounded-lg border cursor-default select-none"
      style={{
        borderColor: 'var(--editor-border)',
        background: 'var(--editor-surface)',
        transition: 'background 0.15s'
      }}
      onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = 'var(--editor-hover)' }}
      onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = 'var(--editor-surface)' }}
    >
      <kbd
        className="text-[0.6875rem] font-mono font-medium px-2 py-0.5 rounded shrink-0"
        style={{
          color: 'var(--editor-text)',
          background: 'var(--editor-bg)',
          border: '1px solid var(--editor-border)'
        }}
      >{kbd}</kbd>
      <span className="text-[0.8125rem] truncate" style={{ color: 'var(--editor-text)' }}>{label}</span>
    </div>
  )

  return (
    <div className="mt-4 space-y-5">
      {categories.map(cat => (
        <div key={cat}>
          <h3 className="text-[0.6875rem] font-semibold uppercase tracking-widest mb-2.5" style={{ color: 'var(--editor-accent)' }}>{t(cat)}</h3>
          <div className="grid grid-cols-3 gap-2">
            {/* 无默认键的条目：用户在设置里绑过才显示 */}
            {SHORTCUT_ACTIONS
              .filter(a => a.categoryKey === cat && (map[a.id] || a.defaultKey))
              .map(action => (
                <Row key={action.id} kbd={formatKey(map[action.id] || action.defaultKey)} label={t(action.labelKey)} />
              ))}
            {cat === 'shortcuts.view' && inlineAIShortcut !== 'off' && (
              <Row
                kbd={t('settings.inlineAIShortcutDoubleCtrl')}
                label={t('settings.inlineAIShortcut')}
              />
            )}
          </div>
        </div>
      ))}
    </div>
  )
}

export default App
